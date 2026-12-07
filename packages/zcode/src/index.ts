import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import { bindHostMethods, clearModelsCacheEntries, getHostServices, invalidateModelsCache, localTime, logExchange, logGatewayError, logGroupFromPath, logRequestSummary, requestLogDir, resolvePaths, withHostServices, type ClientProtocol,type GatewayPlugin, type HostServices, type RequestLogSink, type AgentConfig, type ModelCatalog, type ProcessLogTarget } from "@agent-proxy/plugin-api";
import {
  buildZcodeVendorCatalog,
  createZcodeCatalog,
  isZcodeModel,
  writeZcodeServedCatalog,
  zcodeAPIProviderIDFromModel,
  zcodeModelPlan,
  zcodeUpstreamModel,
} from "./catalog.ts";
import { clientSigningVerifyRejection, ZcodeClientSigning } from "./client-signing.ts";
import { createZcodeConfigCache, readZcodeAPIKeyProviders, readZcodeJwt, ZcodeConfigError,zcodeConfigPresent, type ZcodeAPIKeyProvider, type ZcodeConfigCache, type ZcodeFamily, type ZcodeProviderSnapshot, type ZcodeSelection } from "./config.ts";
import { ZcodeEndpointRouting } from "./endpoint-routing.ts";
import { zcodeStartPlanEntitledFromLog } from "./plans.ts";
import { buildZcodeModelHeaders, createZcodeContexts, decorateZcodeBody, readZcodeIdentity, zcodePlan, type ZcodeIdentity } from "./request-context.ts";
import { translateZcodeRequest, ZcodeRequestError } from "./request.ts";
import { createZcodeClientResponse, type ZcodeGatewayToolsHook } from "./response.ts";
import { createStartPlanFetch, dressZcodeStartPlanBody, startPlanUpstreamUrl, zcodeStartPlanRefusalHint } from "./start-plan-request.ts";
import { executeZcodeAnalyzeImage, matchZcodeAnalyzeImage, type ZcodeGatewayCall } from "./vision.ts";
import { isZcodeRecord } from "./wire.ts";


export interface ZcodeDependencies {
  /** 目录管理层传入策略；manual 只在启动与显式命令发布模型变更。 */
  catalogMode?: "dynamic" | "manual";
  /** 共享目录采集器可禁止启动刷新，随后显式更新一次。 */
  refreshCatalogOnStart?: boolean;
  zcodeHome?: string;
  /** 注入的自定义缓存绑定到 api-key（裸 zcode/）路由；其余套餐路由用 planCaches 覆盖。 */
  configCache?: ZcodeConfigCache;
  /** 按套餐注入的缓存（测试用）；注入模式下未覆盖的套餐不创建真实缓存。 */
  planCaches?: Partial<Record<ZcodeSelection["kind"], ZcodeConfigCache>>;
  /** 按 API Key provider 注入的多个缓存（测试用）。 */
  apiKeyCaches?: Record<string, ZcodeConfigCache>;
  identity?: ZcodeIdentity;
  /** Codex 自己的目录缓存；zcode-catalog.json 重建时过期它，让 Codex 重新拉取 /models。 */
  codexModelsCacheFile?: string;
  /** 对外目录文件 zcode-catalog.json 的存放目录；缺省为运行主目录。 */
  cacheDirectory?: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** start-plan 的出网传输；缺省 node:https 的 HTTP/1.1 适配器（中继拒绝 h2 画像）。
   * 注入 fetch（测试隔离）时自动复用同一 mock，避免真实出网。 */
  startPlanFetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** 端点动态重映射；传 null 禁用（测试用），默认按官方客户端行为启用。 */
  endpointRouting?: ZcodeEndpointRouting | null;
  /** 客户端签名；传 null 禁用（测试用），默认按官方客户端行为启用。 */
  clientSigning?: ZcodeClientSigning | null;
  /** 进程日志目标（gateway.log）；未注入时 ZCode 请求不写请求摘要。 */
  processLog?: ProcessLogTarget;
}
export type GatewayHandler = ((request: Request) => Promise<Response>) & { close(): void };

export function validateZcodeConfig(config: AgentConfig): void {
  const host = config.host;
  if (!(host === "localhost" || host === "::1" || host === "[::1]" || (isIP(host) === 4 && host.startsWith("127.")))) {
    throw new Error("启用 ZCode 时网关只能监听环回地址");
  }
}

export function zcodeError(status: number, message: string, type = "invalid_request_error"): Response {
  return Response.json({ error: { type, message } }, { status });
}

function buildZcodeAdapter(config: AgentConfig, dependencies: ZcodeDependencies = {}) {
  validateZcodeConfig(config);
  const manual = dependencies.catalogMode === "manual";
  // 自管目录文件一律放运行主目录，不从 catalogPath 位置倒推。
  const cacheDirectory = dependencies.cacheDirectory ?? resolvePaths().runtimeHome;
  // 厂商元数据只取模型包预设；账号或套餐刷新仅重新投影支持集合。
  const vendorCatalog = buildZcodeVendorCatalog();
  /** 套餐或选择变化时立即撤下 Codex 缓存里的旧 ZCode 条目，避免旧套餐模型继续可选。 */
  const dropCachedZcodeModels = () => {
    if (dependencies.codexModelsCacheFile) {
      clearModelsCacheEntries(dependencies.codexModelsCacheFile, isZcodeModel);
    }
  };
  const servedCatalogFile = path.join(cacheDirectory, ZCODE_CATALOG_FILE_NAME);
  /** 当前对外目录（各套餐作用域前缀的并集）。watch 或启动时重建，/v1/models 只读取这里。 */
  let servedCatalog: ModelCatalog = { models: [] };
  /** 已发布目录对应的各套餐快照；仅在身份变化时才重算，避免每次 /v1/models 重新求交集。 */
  let publishedSnapshots: (ZcodeProviderSnapshot | undefined)[] | undefined;
  const home = dependencies.zcodeHome ?? path.join(resolvePaths().home, ".zcode");
  const injectedCaches = dependencies.planCaches !== undefined || dependencies.apiKeyCaches !== undefined
    || dependencies.configCache !== undefined;
  /** 收敛 Codex 缓存：撤下已不在当前对外目录里的 ZCode 条目；返回是否发生了删除。 */
  const pruneCodexCache = (catalog: ModelCatalog): boolean => {
    if (!dependencies.codexModelsCacheFile) return false;
    const current = new Set(catalog.models.map((model) => model.slug.toLowerCase()));
    return clearModelsCacheEntries(
      dependencies.codexModelsCacheFile,
      (slug) => isZcodeModel(slug) && !current.has(slug.toLowerCase()),
    );
  };
  const publishServedCatalog = (catalog: ModelCatalog) => {
    // 目录条目保持 vendor 预设基底（base_instructions 为空串、无 model_messages 模板）；
    // 官方 ZCode 提示词由请求转换层整体注入（request.ts，任何客户端协议进入均生效），
    // catalog 不再改写提示词。
    servedCatalog = { models: catalog.models };
    const changed = writeZcodeServedCatalog(servedCatalogFile, servedCatalog);
    if (!changed || !dependencies.codexModelsCacheFile) return;
    // 目录变化：既撤下已下线条目，也过期新鲜度让 Codex 主动重拉一次。
    pruneCodexCache(servedCatalog);
    invalidateModelsCache(dependencies.codexModelsCacheFile);
  };
  /**
   * 会话级套餐路由：模型 slug 的套餐段（zcode-<kind>/）或 API provider 段
   * （zcode-<providerId>/）决定快照、目录与凭据来自哪条路由；每条路由一个
   * 独立配置缓存，key 的解析与上游调用本身不变。
   * start-plan 于 2026-11-01 起重新暴露：请求形态按官方客户端三段 system 块
   * 重组（start-plan-request.ts，magpie-community/plugins v0.1.40 实证可过中继
   * 形态校验）；405/3012 拒答原样透传并附中文归因。凭据仍按路由隔离，gift
   * 失败不会烧个人/团队 Coding Plan。
   */
  type ZcodeRoute = {
    plan: ZcodeSelection["kind"];
    apiProviderID?: string;
    cache?: ZcodeConfigCache;
    snapshot?: ZcodeProviderSnapshot;
  };
  const planRoutes: ZcodeRoute[] = [
    { plan: "individual-coding-plan" },
    { plan: "team-coding-plan" },
    { plan: "start-plan" },
  ];
  const identity = dependencies.identity ?? readZcodeIdentity(home);
  let synchronizeAPIKeyRoutes: (strict?: boolean) => void = () => {};
  /** 上次发布时的 Start Plan 门禁结果；undefined（无日志信号）不参与变化判定。 */
  let publishedStartPlanGate: boolean | undefined;
  const republishFromPlans = (force = false) => {
    const current = planRoutes.map((route) => route.snapshot);
    const previous = publishedSnapshots;
    // Start Plan 权益由 ZCode 宿主日志判定：无记录为 undefined（不拦截发布，沿用上游
    // 405/3012 兜底）；快照不变而门禁翻转（计划开始/结束）同样要重投影，让 get 路径
    // 也能即时增删免费档条目。
    const startPlanSnapshot = planRoutes.find((route) => route.plan === "start-plan")?.snapshot;
    const startPlanGate = startPlanSnapshot
      ? zcodeStartPlanEntitledFromLog(home, startPlanSnapshot.family)
      : undefined;
    if (!force && previous && current.length === previous.length
      && current.every((snapshot, index) => snapshot === previous[index])
      && startPlanGate === publishedStartPlanGate) return;
    publishedSnapshots = current;
    publishedStartPlanGate = startPlanGate;
    // 各可用套餐目录的并集：单套餐失效只撤下自己的条目，其余套餐继续可选。
    const models: ModelCatalog["models"] = [];
    const seen = new Set<string>();
    for (const route of planRoutes) {
      if (!route.snapshot) continue;
      // 日志判定无权益：撤下免费档条目；会话点名已撤模型仍由上游 405/3012 拒绝。
      if (route.plan === "start-plan" && startPlanGate === false) continue;
      for (const entry of createZcodeCatalog(route.snapshot, vendorCatalog).models) {
        const slug = entry.slug.toLowerCase();
        if (seen.has(slug)) continue;
        seen.add(slug);
        models.push(entry);
      }
    }
    publishServedCatalog({ models });
  };
  // 注入模式（测试）只为显式给出的套餐建缓存，避免读到真实的 ~/.zcode。
  const injected: Partial<Record<ZcodeSelection["kind"], ZcodeConfigCache>> | undefined = dependencies.planCaches
    ?? (dependencies.apiKeyCaches ? {} : dependencies.configCache ? { "api-key": dependencies.configCache } : undefined);
  for (const route of planRoutes) {
    route.cache = injected?.[route.plan]
      ?? (injected ? undefined : createZcodeConfigCache(home, {
        plan: route.plan,
        refreshOnStart: false,
        // 个人套餐项目令牌签发按官方客户端上报版本。
        clientVersion: identity.appVersion,
        // 选择变化只撤下本套餐的快照并重发并集；另一个套餐的条目不受影响。
        onSelectionChange: () => {
          if (manual) return;
          route.snapshot = undefined;
          republishFromPlans();
        },
        onSnapshotChange: (snapshot) => {
          if (manual) return;
          route.snapshot = snapshot;
          republishFromPlans();
        },
      }));
  }
  if (injected) {
    const apiCaches = dependencies.apiKeyCaches
      ?? (dependencies.planCaches?.["api-key"] || dependencies.configCache
        ? { current: dependencies.planCaches?.["api-key"] ?? dependencies.configCache! }
        : {});
    for (const [apiProviderID, cache] of Object.entries(apiCaches)) {
      planRoutes.push({ plan: "api-key", ...(apiProviderID === "current" ? {} : { apiProviderID }), cache });
    }
  } else {
    const createAPIRoute = (provider: ZcodeAPIKeyProvider): ZcodeRoute => {
      const route: ZcodeRoute = { plan: "api-key", apiProviderID: provider.providerID };
      route.cache = createZcodeConfigCache(home, {
        plan: "api-key",
        apiProviderID: provider.providerID,
        refreshOnStart: false,
        onSelectionChange: () => {
          if (manual) return;
          route.snapshot = undefined;
          republishFromPlans();
        },
        onSnapshotChange: (snapshot) => {
          if (manual) return;
          route.snapshot = snapshot;
          republishFromPlans();
        },
      });
      return route;
    };
    const synchronize = (republish = true, strict = false): void => {
      let providers: ZcodeAPIKeyProvider[] = [];
      try { providers = readZcodeAPIKeyProviders(home); }
      catch (error) {
        if (strict) throw error;
        /* 动态目录撤下无效 API Key；套餐路由不受影响。 */
      }
      const targetIDs = new Set(providers.map((provider) => provider.providerID));
      let changed = false;
      const removed = planRoutes.filter((route) => route.plan === "api-key" && route.apiProviderID && !targetIDs.has(route.apiProviderID));
      for (const route of removed) route.cache?.close();
      if (removed.length) {
        for (let index = planRoutes.length - 1; index >= 0; index--) {
          if (removed.includes(planRoutes[index]!)) planRoutes.splice(index, 1);
        }
        changed = true;
      }
      for (const provider of providers) {
        if (planRoutes.some((route) => route.plan === "api-key" && route.apiProviderID === provider.providerID)) continue;
        planRoutes.push(createAPIRoute(provider));
        changed = true;
      }
      if (changed && republish) republishFromPlans();
    };
    synchronizeAPIKeyRoutes = (strict) => synchronize(!manual, strict);
    synchronize(false);
    // /models 与未知 API 前缀请求都会重新同步，支持新增/删除 provider；现有
    // provider 的 Key 与模型变化由各自 cache 的 provider_config watcher 驱动。
  }
  const fetchUpstream = dependencies.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  // start-plan 走 node:https 的 HTTP/1.1 传输：中继按协议画像拒绝 Bun fetch 的 h2 流量。
  const startPlanFetch = dependencies.startPlanFetch
    ?? (dependencies.fetch ? dependencies.fetch : createStartPlanFetch());
  const activeRequests = new Set<AbortController>();
  const endpointRouting = dependencies.endpointRouting !== null
    ? dependencies.endpointRouting ?? new ZcodeEndpointRouting({
      identity,
      fetch: (url, init) => fetchUpstream(url, init),
      readZcodeJwt: () => readZcodeJwt(home),
    })
    : undefined;
  // coding plan 官方客户端签名：逐请求补 X-Client-* 签名头；fail-open，失败按未签名继续。
  const clientSigning = dependencies.clientSigning !== null
    ? dependencies.clientSigning ?? new ZcodeClientSigning({ fetch: (url, init) => fetchUpstream(url, init) })
    : undefined;
  const contexts = createZcodeContexts();
  const sink: RequestLogSink | undefined = config.requestLogging === true ? {
    dir: requestLogDir(),
    maxLogs: Math.max(0, Math.trunc(config.maxRequestLogs ?? 0)),
    processLog: dependencies.processLog,
  } : undefined;
  let closed = false;
  let refreshPromise: Promise<ModelCatalog> | undefined;
  const readCatalog = async (mode: "get" | "refresh" | "reload"): Promise<ModelCatalog> => {
    if (closed) return { models: [] };
    synchronizeAPIKeyRoutes(manual && mode !== "get");
    const neverPublished = publishedSnapshots === undefined;
    const results = await Promise.all(planRoutes.map(async (route) => {
      if (!route.cache) return;
      const previous = route.snapshot;
      try {
        const read = mode === "get" ? route.cache.get : route.cache[mode] ?? route.cache.get;
        return { route, snapshot: await read.call(route.cache) };
      } catch (error) {
        if (manual && mode !== "get") {
          // 固定个人/团队槽位可能尚未连接；有效目录的认证失败不能覆盖为部分快照。
          if (previous) return { route, snapshot: previous };
          if (!injectedCaches && !route.apiProviderID && !zcodeConfigPresent(home)) return { route, snapshot: undefined };
          let metadataFailure: unknown = error;
          if (mode === "refresh" && route.cache.reload) {
            try {
              await route.cache.reload();
            } catch (metadataError) { metadataFailure = metadataError; }
          }
          if (metadataFailure instanceof ZcodeConfigError
            && /没有可用的|未找到可用的官方 API Key provider/.test(metadataFailure.message)) {
            return { route, snapshot: undefined };
          }
          throw error;
        }
        return { route, snapshot: undefined };
      }
    }));
    if (closed) return { models: [] };
    for (const result of results) if (result) result.route.snapshot = result.snapshot;
    if (neverPublished && !planRoutes.some((route) => route.snapshot)) dropCachedZcodeModels();
    republishFromPlans(mode !== "get");
    return { models: servedCatalog.models };
  };
  const refreshCatalog = (): Promise<ModelCatalog> => {
    if (refreshPromise) return refreshPromise;
    const promise = readCatalog("refresh");
    refreshPromise = promise;
    void promise.finally(() => { if (refreshPromise === promise) refreshPromise = undefined; }).catch(() => {});
    return promise;
  };
  /** 启动首读仍允许凭据授权，手动策略仅停止后续目录自动发布。 */
  const startup = dependencies.refreshCatalogOnStart !== false
    ? refreshCatalog() : Promise.resolve({ models: [] });
  // 构造适配器与等待 modelsReady 之间允许异步间隙；失败由公开目录接口传递。
  void startup.catch(() => {});

  return {
    async catalog(): Promise<ModelCatalog> {
      await startup;
      if (closed) return { models: [] };
      return manual ? { models: servedCatalog.models } : readCatalog("get");
    },
    refreshCatalog,
    async reloadCatalog(): Promise<ModelCatalog> {
      await startup;
      if (refreshPromise) await refreshPromise;
      return readCatalog("reload");
    },
    async forward(request: Request, input: Record<string, unknown>, to: ClientProtocol = "responses", mapResult?: (payload: Record<string, unknown>) => Response): Promise<Response> {
      const start = Date.now();
      const requestTime = localTime();
      const incoming = new URL(request.url);
      const group = logGroupFromPath(incoming.pathname);
      const zcode = isZcodeModel(input.model);
      // 响应体由 HTTP 层在本插件的 withHostServices 之外泵送，流中段（onComplete、
      // 视觉续跑腿）再调 getHostServices 会抛「插件主机上下文未初始化」——这也是
      // 插件交换日志长期缺失的根因。捕获本次请求的主机上下文供流内回调显式重入。
      const host = getHostServices();
      const inHostContext = <T>(action: () => T): T => withHostServices(host, action);
      // 渠道（zai/bigmodel）只在转发时按当前套餐快照判定，用于鉴权与日志分流；模型 ID 不携带渠道。
      let family: ZcodeFamily | undefined;
      let key = "";
      let routingAuthorization = "";
      let upstreamUrl: string | undefined;
      let upstreamRequestHeaders: Headers | undefined;
      let upstreamRequestBody: unknown;
      let logged = false;
      const redact = (text: string) => {
        // 错误正文可能以任意 JSON 转义形式回显 key（\/、\uXXXX 及多层反斜杠嵌套）：
        // 固定枚举变体漏掉转义形式时，客户端反序列化 JSON 即可还原完整密钥。逐字符
        // 生成四种互斥形式（裸字符、反斜杠+字符、反斜杠+u 十六进制两种大小写），
        // 保证每个字符位置的匹配分解唯一，避免灾难性回溯。
        let result = text;
        for (const secret of [key, routingAuthorization.replace(/^Bearer\s+/iu, "")]) {
          if (!secret) continue;
          const pattern = [...secret].map((char) => {
            const escaped = char.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
            const hex = char.codePointAt(0)!.toString(16).padStart(4, "0");
            return `(?:${escaped}|\\\\{1,4}${escaped}|\\\\{1,4}u${hex}|\\\\{1,4}u${hex.toUpperCase()})`;
          }).join("");
          result = result.replace(new RegExp(pattern, "gu"), "***");
          let variant = secret;
          // 错误正文可能把请求又序列化成 JSON 字符串，连同转义形式一起遮蔽。
          for (let depth = 0; depth < 4; depth++) {
            result = result.replaceAll(variant, "***");
            variant = JSON.stringify(variant).slice(1, -1);
          }
        }
        return result;
      };
      const redactValue = (value: unknown): unknown => {
        if (typeof value === "string") return redact(value);
        if (Array.isArray(value)) return value.map(redactValue);
        if (isZcodeRecord(value)) return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, redactValue(item)]));
        return value;
      };
      const log = (status: number, body: string, headers = new Headers(), logicalError?: string) => {
        if (logged || !zcode || !family) return;
        logged = true;
        const durationMs = Date.now() - start;
        const at = incoming.pathname + incoming.search;
        // onComplete 等流内调用点已在主机上下文之外，落盘前显式重入。
        inHostContext(() => {
          logExchange(sink, group, {
            requestTime, method: request.method, url: at,
            reqHeaders: request.headers, reqBody: redactValue(input),
            status, resHeaders: headers, resBody: redact(body), upstreamUrl, upstreamRequestHeaders, upstreamRequestBody, durationMs,
          }, "zcode");
          // 与网关主链一样，进程日志里每条请求恰好一行：逻辑错误也算错误，走错误摘要。
          if (status >= 400 || logicalError) {
            logGatewayError(sink?.processLog, {
              requestTime, method: request.method, url: at,
              status: logicalError && status < 400 ? 502 : status,
              message: redact(logicalError ?? body), upstreamUrl, durationMs,
            });
          } else {
            logRequestSummary(sink?.processLog, {
              requestTime, method: request.method, url: at, status, upstreamUrl, durationMs,
            });
          }
        });
      };
      const fail = (status: number, message: string, type?: string) => {
        const response = zcodeError(status, redact(message), type);
        log(status, JSON.stringify({ error: { type, message: redact(message) } }), response.headers);
        return response;
      };
      if (closed || planRoutes.every((route) => !route.cache)) return fail(503, "ZCode 未启用或网关已关闭", "configuration_error");
      const abort = new AbortController();
      const onAbort = () => abort.abort(request.signal.reason);
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        request.signal.removeEventListener("abort", onAbort);
        activeRequests.delete(abort);
      };
      request.signal.addEventListener("abort", onAbort, { once: true });
      activeRequests.add(abort);
      try {
        if (request.signal.aborted) onAbort();
        abort.signal.throwIfAborted();
        // 会话级套餐选择：模型 slug 的套餐段决定走哪条路由；key 的解析与上游调用链路不变。
        const requested = typeof input.model === "string" ? input.model : "";
        const requestedPlan = zcodeModelPlan(requested);
        if (!manual && requestedPlan === "api-key") synchronizeAPIKeyRoutes();
        const requestedProviderID = requestedPlan === "api-key" ? zcodeAPIProviderIDFromModel(requested) : undefined;
        const route = planRoutes.find((entry) => {
          if (entry.plan !== requestedPlan) return false;
          if (requestedPlan !== "api-key") return true;
          if (!requestedProviderID) return !entry.apiProviderID || planRoutes.find(
            (candidate) => candidate.plan === "api-key" && candidate.apiProviderID,
          ) === entry;
          if (entry.apiProviderID === requestedProviderID) return true;
          // 注入模式只有一个 legacy api-key 缓存时先命中，再由 zcodeUpstreamModel
          // 按快照 providerID 精确拒绝不匹配的请求。
          return !entry.apiProviderID;
        });
        if (!route?.cache) { cleanup(); return fail(404, "此模型不属于 ZCode 当前套餐或厂商目录"); }
        const currentSnapshot = await route.cache.get();
        if (manual && !route.snapshot) await startup;
        // 凭据与端点继续按原机制维护；手动目录模式只固定已发布的授权模型集合。
        const snapshot = manual
          ? { ...currentSnapshot, modelIds: route.snapshot?.modelIds ?? [] }
          : currentSnapshot;
        key = snapshot.apiKey;
        family = snapshot.family;
        abort.signal.throwIfAborted();
        const model = zcodeUpstreamModel(requested, snapshot);
        if (!model) { cleanup(); return fail(404, "此模型不属于 ZCode 当前套餐或厂商目录"); }
        const translated = await translateZcodeRequest(input, model, to);
        const startPlan = snapshot.plan === "start-plan";
        // 该请求的全部上游调用（含视觉续跑腿）统一走选定的传输。
        const send = startPlan ? startPlanFetch : fetchUpstream;
        const baseUpstreamUrl = `${snapshot.baseURL}${snapshot.baseURL.endsWith("/v1") ? "/messages" : "/v1/messages"}`;
        const routing = startPlan
          // start-plan 中继地址固定且校验请求形态，不参与端点重映射；query 按官方形态剥离。
          ? { url: startPlanUpstreamUrl(baseUpstreamUrl) }
          : endpointRouting
            // 跟随 z.ai 服务端下发的端点映射（如 zcode.z.ai ultra 中继）；resolve 内部 fail-open，失败保持原 URL。
            ? await endpointRouting.resolve(baseUpstreamUrl, key)
            : { url: baseUpstreamUrl };
        const routedUrl = routing.url;
        upstreamUrl = routedUrl;
        // 从当前快照重建协议头与会话归因，不采信入站客户端的 ZCode 身份或授权头。
        const context = contexts.resolve(request, snapshot);
        const headers = buildZcodeModelHeaders(identity, context, zcodePlan(snapshot), key);
        for (const [name, value] of Object.entries("headers" in routing ? routing.headers ?? {} : {})) headers.set(name, value);
        routingAuthorization = headers.get("x-zcode-authorization") ?? "";
        // 中继按官方形态校验 start-plan 请求；官方 start-plan 流量不带 anthropic-beta。
        if (!startPlan) {
          const beta = request.headers.get("anthropic-beta")?.trim();
          if (beta && beta.length <= 1024 && /^[\x20-\x7e]+$/.test(beta)) headers.set("anthropic-beta", beta);
        }
        // 客户端签名作用域绑定 base origin 与当前会话；端点重映射发生在签名之后（先签后路由）。
        const signingScope = {
          apiKey: key,
          baseUrl: snapshot.baseURL,
          clientVersion: identity.appVersion,
          sessionId: context.sessionId,
        };
        // 版本未知（本机未装 ZCode）时无法声明可信客户端版本，跳过签名。
        const signable = clientSigning !== undefined && signingScope.clientVersion !== "unknown";
        const body = decorateZcodeBody(translated.body, context);
        // start-plan 正文按官方客户端形态重组（三段 system 块 + 日期 turn + 设备归因）。
        const upstreamBody = startPlan
          ? dressZcodeStartPlanBody(body, { family: snapshot.family, upstreamModel: model, identity, context })
          : body;
        // 图片识别适配：请求含图片时把被吸收的 analyze_image 调用落到网关执行并续跑上游。
        let gatewayTools: ZcodeGatewayToolsHook | undefined;
        let continuationLegs = 0;
        const visionAttemptNotes: string[] = [];
        // 视觉续腿与未声明工具纠错续腿共用同一次上游重发：回放 tool_use/tool_result
        // 消息对、逐次重新签名（ts/nonce/PoW 不可复用）并重发完整上游体。
        const resumeUpstream = async (calls: Array<{ call: ZcodeGatewayCall; result: string }>): Promise<Response> => {
          abort.signal.throwIfAborted();
          const toolUses = calls.map(({ call }) => ({ type: "tool_use", id: call.id, name: call.name, input: call.input }));
          const toolResults = calls.map(({ call, result }) => ({
            type: "tool_result", tool_use_id: call.id, content: [{ type: "text", text: result }],
          }));
          (upstreamBody.messages as unknown[]).push({ role: "assistant", content: toolUses }, { role: "user", content: toolResults });
          continuationLegs++;
          const legHeaders = new Headers(headers);
          if (signable) await clientSigning!.decorate(legHeaders, signingScope);
          const response = await send(routedUrl, {
            method: "POST", headers: legHeaders, body: JSON.stringify(upstreamBody), redirect: "manual", signal: abort.signal,
          });
          if (!response.ok) {
            // 与执行信封同规则：先对完整正文脱敏、后截断，避免跨边界 key 前缀泄漏。
            const text = redact(await response.text().catch(() => ""));
            throw new Error(`续跑上游返回 HTTP ${response.status}${text ? `：${text.slice(0, 200)}` : ""}`);
          }
          return response;
        };
        if (translated.vision) {
          gatewayTools = {
            maxContinuations: 3,
            execute: async (call) => {
              abort.signal.throwIfAborted();
              const prompt = typeof call.input.prompt === "string" && call.input.prompt
                ? call.input.prompt
                : "请详细识别并提取这张图片中的所有内容。";
              const image = matchZcodeAnalyzeImage(call.input.imageSource, translated.images);
              if (!image) return "analyze_image 无法定位请求中的图片（imageSource 缺少有效引用）。请向用户说明或改用其他方式。";
              try {
                return await executeZcodeAnalyzeImage({
                  url: routedUrl,
                  model,
                  image,
                  prompt,
                  headers: async () => {
                    const requestHeaders = buildZcodeModelHeaders(identity, context, zcodePlan(snapshot), key);
                    for (const [name, value] of Object.entries("headers" in routing ? routing.headers ?? {} : {})) requestHeaders.set(name, value);
                    if (signable) await clientSigning!.decorate(requestHeaders, signingScope);
                    return requestHeaders;
                  },
                  fetchImpl: send,
                  signal: abort.signal,
                  // 错误正文脱敏必须在截断之前发生（见 ZcodeExecutorOptions.redact）。
                  redact,
                  // 执行腿不经过网关交换日志：每次尝试的结局写进程日志，并在收尾时
                  // 汇入交换日志尾部，服务端瞬时故障（如 MCP 1210）才能事后取证。
                  onAttempt: (summary) => {
                    visionAttemptNotes.push(`attempt ${summary.attempt}/${summary.maxAttempts} ${summary.ok ? "ok" : "failed"}: ${summary.detail}`);
                    const entry = {
                      requestTime, method: "POST",
                      url: `${incoming.pathname}${incoming.search} [analyze_image ${summary.attempt}/${summary.maxAttempts}]`,
                      durationMs: summary.durationMs, upstreamUrl: routedUrl,
                    };
                    inHostContext(() => {
                      if (summary.ok) {
                        logRequestSummary(sink?.processLog, { ...entry, status: 200 });
                      } else {
                        logGatewayError(sink?.processLog, { ...entry, status: 502, message: `[analyze_image] ${summary.detail}` });
                      }
                    });
                  },
                });
              } catch (error) {
                if (abort.signal.aborted) throw error;
                // 降级旁白会把异常消息直接发给客户端（响应仍为 completed，失败事件的
                // sanitizeError 覆盖不到）：先按同一规则抹掉上游错误正文可能回显的 key。
                throw new Error(redact(error instanceof Error ? error.message : String(error)));
              }
            },
            nextUpstream: resumeUpstream,
          };
        }
        // 记录转换后真正发往上游的正文；未开启请求日志时不付出遍历脱敏的开销。
        upstreamRequestBody = sink ? redactValue(upstreamBody) : undefined;
        const serializedBody = JSON.stringify(upstreamBody);
        const postUpstream = async (): Promise<{ response: Response; signed: boolean }> => {
          // 每次发送都克隆基础头并现场签名；签名值（ts/nonce/PoW）不可跨请求复用。
          const requestHeaders = new Headers(headers);
          const signed = signable ? await clientSigning!.decorate(requestHeaders, signingScope) : false;
          upstreamRequestHeaders = requestHeaders;
          return {
            response: await send(routedUrl, {
              method: "POST", headers: requestHeaders, body: serializedBody, redirect: "manual", signal: abort.signal,
            }),
            signed,
          };
        };
        let sent = await postUpstream();
        let upstream = sent.response;
        let upstreamErrorText: string | undefined;
        if (!upstream.ok) {
          let rawText = await upstream.text();
          // 服务端密钥轮换会拒绝缓存的签名身份：作废重握手、重签一次；仍失败按原错误返回。
          if (sent.signed && upstream.status === 401 && clientSigningVerifyRejection(rawText)) {
            clientSigning!.invalidate(key, snapshot.baseURL);
            sent = await postUpstream();
            upstream = sent.response;
            // 只有重试仍失败才读错误正文；成功响应的流必须留给后续 SSE 解析。
            if (!upstream.ok) rawText = await upstream.text();
          }
          if (!upstream.ok) upstreamErrorText = rawText;
        }
        if (upstreamErrorText !== undefined) {
          const text = redact(upstreamErrorText);
          cleanup();
          let message = text || `ZCode 上游返回 HTTP ${upstream.status}`;
          try {
            const error: unknown = redactValue(JSON.parse(text));
            if (isZcodeRecord(error) && isZcodeRecord(error.error) && typeof error.error.message === "string") message = error.error.message;
            else message = JSON.stringify(error);
          } catch { /* 非 JSON 上游错误保留脱敏正文。 */ }
          const refusalHint = startPlan ? zcodeStartPlanRefusalHint(upstream.status, text) : undefined;
          if (refusalHint) message = `${message}\n${refusalHint}`;
          return fail(upstream.status, message, "upstream_error");
        }
        let chunks = "";
        const stream = !mapResult && input.stream === true;
        const response = await createZcodeClientResponse(to, upstream, {
          model: String(input.model), tools: translated.tools, stream, signal: abort.signal,
          gatewayTools,
          undeclaredTools: { nextUpstream: resumeUpstream, maxRetries: 1 },
          sanitizeError: (error) => ({
            code: typeof error.code === "string" ? redact(error.code) : "upstream_error",
            message: typeof error.message === "string" ? redact(error.message) : "ZCode 上游响应失败",
          }),
          abort: () => { abort.abort(); cleanup(); },
          onChunk: (chunk) => { if (sink) chunks += chunk; },
          onComplete: (payload) => {
            cleanup();
            // 剥离的内置工具与图片识别续跑腿数写进交换日志，避免“静默降级”无从排查。
            const stripped = translated.dropped.length ? `\n--- stripped built-in tools: ${translated.dropped.join(", ")} ---` : "";
            const visionLegs = continuationLegs > 0 ? `\n--- analyze_image continuation legs: ${continuationLegs} ---` : "";
            const visionAttempts = visionAttemptNotes.length ? `\n--- analyze_image attempts ---\n${visionAttemptNotes.join("\n")}` : "";
            if (!mapResult) log(stream ? 200 : payload.status === "failed" ? 502 : 200,
              stream ? `${chunks}${stripped}${visionLegs}${visionAttempts}\n--- response.${payload.status} ---\n${JSON.stringify(redactValue(payload))}` : `${JSON.stringify(redactValue(payload))}${stripped}${visionLegs}${visionAttempts}`,
              new Headers({ "content-type": stream ? "text/event-stream" : "application/json" }),
              payload.status === "failed" ? JSON.stringify(payload.error ?? "响应失败") : undefined);
          },
        });
        if (!mapResult) return response;
        const payload: unknown = await response.json();
        if (!response.ok || !isZcodeRecord(payload)) {
          cleanup();
          return fail(502, "ZCode 上游未完成上下文压缩", "invalid_response_error");
        }
        const mapped = mapResult(payload);
        log(mapped.status, await mapped.clone().text(), mapped.headers);
        cleanup();
        return mapped;
      } catch (error) {
        abort.abort();
        cleanup();
        if (error instanceof ZcodeRequestError) return fail(400, error.message);
        if (error instanceof ZcodeConfigError) return fail(503, error.message, "configuration_error");
        if (request.signal.aborted) return fail(499, "ZCode 请求已取消", "request_cancelled");
        return fail(502, "ZCode 上游请求失败", "upstream_error");
      }
    },
    close(): void {
      if (closed) return;
      closed = true;
      for (const route of planRoutes) route.cache?.close();
      contexts.close();
      for (const request of activeRequests) request.abort();
      activeRequests.clear();
    },
  };
}

export function createZcodeAdapter(config: AgentConfig, dependencies: ZcodeDependencies = {}) {
  return bindHostMethods(buildZcodeAdapter(config, dependencies));
}

export const ZCODE_MODEL_PATTERNS: readonly string[] = Object.freeze(["zcode/*","zcode-*/*"]);

/** zcode 落在运行主目录的产物清单（目录缓存，与落盘点同源）；卸载清理与受管值守卫经组合层聚合消费。 */
const ZCODE_CATALOG_FILE_NAME = "zcode-catalog.json";
export const ZCODE_RUNTIME_ARTIFACTS: readonly string[] = Object.freeze([ZCODE_CATALOG_FILE_NAME]);

/** 插件只负责本代理路由，协议转换沿用原适配器实现。 */
export function createZcodePlugin(host: HostServices<AgentConfig>, dependencies: ZcodeDependencies = {}): GatewayPlugin {
  return withHostServices(host, () => {
    const adapter = createZcodeAdapter(host.getConfig(), { fetch: host.fetch, ...dependencies });
    return bindHostMethods({
      id: "zcode",
      modelPatterns: ZCODE_MODEL_PATTERNS,
      websocket: false,
      async handleHttp(context) {
        const input = await context.body.json();
        if (!input || typeof input !== "object" || Array.isArray(input)) return Response.json({ error: { type: "invalid_request_error", message: "请求正文必须是 JSON 对象" } }, { status: 400 });
        return adapter.forward(context.request, input as Record<string, unknown>, context.to);
      },
      getCatalog: () => adapter.catalog(),
      refreshCatalog: () => adapter.refreshCatalog(),
      reloadCatalog: () => adapter.reloadCatalog(),
      ready: async () => {},
      close: () => adapter.close(),
    } satisfies GatewayPlugin, host);
  });
}
