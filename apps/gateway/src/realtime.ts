import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { appendProcessLog, logGatewayError, logRequestSummary } from "./process-log.ts";
import { httpLogFile, localTime, logGroupFromPath, logRealtimeEvent, maskedHeaders, type LogFileRef, type RequestLogSink } from "./request-log.ts";
import { ThreadRoutingCapacityError, ThreadRoutingError, type ThreadRouteKind } from "./thread-routing.ts";
import { MOUNT_PATH,OFFICIAL_BASE_URL, type GatewayConfig } from "./types.ts";
import type { WebSocketSession } from "@agent-proxy/plugin-api";

const MAX_REALTIME_BODY_BYTES = 16 * 1024 * 1024;
const MAX_PENDING_WEBSOCKET_BYTES = 1024 * 1024;
const OPENAI_REALTIME_BASE_URL = "https://api.openai.com/v1";

/**
 * 转发时剥离的头。这里刻意用黑名单而非白名单：代理应当默认透明，
 * 白名单每次都要追着上游/客户端新增的头补（version、openai-safety-identifier、
 * x-codex-turn-metadata 都因此漏过），漏掉就让上游按缺省行为处理。
 */
const HOP_BY_HOP_UPSTREAM_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "accept-encoding",
]);

/** WebSocket 握手头由客户端库自行生成，转发原值会让上游握手失败。 */
const WEBSOCKET_HANDSHAKE_HEADERS = new Set([
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-accept",
  "sec-websocket-protocol",
  "content-type",
]);

export interface RealtimeWebSocketTarget {
  url: string;
  headers: Record<string, string>;
}

export interface RealtimeSocketData extends RealtimeWebSocketTarget {
  pluginSession?: WebSocketSession;
  pluginId?: string;
  pluginModelFamily?: (model: string) => string | undefined;
  upstream?: WebSocket;
  queue: Array<string | Uint8Array>;
  queuedBytes: number;
  log?: RequestLogSink;
  /** 日志目标：整条 WebSocket 会话写同一个文件，建连时确定。 */
  logFile?: LogFileRef;
  /** 释放上面那个文件的"正在写入"登记；连接关闭时必须调用。 */
  releaseLog?: () => void;
  /**
   * Responses WebSocket 的连接级路由。Codex 会复用同一条连接跨 turn 发不同模型
   * （实测存活 88 秒），而上游只在握手时选定一次，因此必须逐帧校验。
   * realtime 的 live/sideband 连接不设此字段，走原有透传。
   */
  routeKind?: "cliproxy" | "official";
  /** cliproxy 模型前缀，用于逐帧校验与剥离。 */
  prefix?: string;
  /** 根线程根据真实模型帧更新路由，子线程动态读取父路由。 */
  resolveFrameRoute?: (model: string, confirmed: boolean, parentThreadId?: string) => ThreadRouteKind;
  /** 连接已经关闭或正在切换，阻止随后排队的异步帧再次发出。 */
  routingClosed?: boolean;
  /**
   * cliproxy Responses 连接逐 turn 记录 turn_id：图片请求（x-codex-image-turn-id）
   * 不带 thread-id，只能凭触发 turn 的 turn_id 继承会话路由。
   */
  noteTurnId?: (turnId: string) => void;
  /** 客户端请求路径（pathname+search）；WS 成功桥接不走 HTTP 日志包装层，进程日志摘要用它。 */
  clientUrl?: string;
  /** 客户端 session-id（诊断日志对齐用）。 */
  sessionId?: string;
  /** 拨号开始时刻；会话关闭时用它计算总时长。 */
  startedAt?: number;
  /** 握手请求时间（localTime 格式），进程日志摘要条目的时间戳。 */
  requestTime?: string;
  /** Responses WebSocket 的协议级帧处理；返回事件时不再把原帧转发给上游。 */
  handleResponseFrame?: (frame: string) => Promise<ResponseFrameAction | null>;
  /** 异步压缩帧按连接串行处理，避免摘要请求与普通帧乱序。 */
  responseFrameQueue?: Promise<void>;
}

export type ResponseFrameAction =
  | { kind: "forward"; frame: string }
  | { kind: "events"; events: string[] };

/** 帧路由判定结果：照常转发（可改写）/ 需断开重连 / 已确认 HTTP-only 需触发降级。 */
export type FrameRouting =
  | { kind: "forward"; frame: string }
  | { kind: "reconnect" }
  | { kind: "reject"; model: string; family: string };

/**
 * 校验帧的模型与连接路由是否一致。
 * 注册插件的模型不能送入默认 WebSocket 上游，断开后重新按插件能力握手；
 * 根据根线程当前选择或子线程继承的最终上游执行双向检查。
 * 无模型控制帧继续透传，upstream-only 的空前缀不进行上游切换。
 */
export function checkFrameRouting(
  frame: string,
  routeKind: "cliproxy" | "official",
  prefix: string,
  pluginModelFamily: (model: string) => string | undefined = () => undefined,
  resolveFrameRoute?: RealtimeSocketData["resolveFrameRoute"],
): FrameRouting {
  let payload: unknown;
  try {
    payload = JSON.parse(frame);
  } catch {
    if (!prefix) return { kind: "forward", frame }; // 非 JSON 帧原样透传
  }
  if (!isRecord(payload)) {
    // 非 JSON 帧无法读取 model；纯管道仍透传，普通桥按原有行为处理。
    if (!prefix || payload === undefined) return { kind: "forward", frame };
  }
  const record = isRecord(payload) ? payload : undefined;
  const model = record?.model;
  const family = typeof model === "string" ? pluginModelFamily(model) : undefined;
  if (typeof model === "string" && family) {
    // 纯转发模式也明确拦截：这些前缀是网关保留命名空间，不可能由上游服务。
    return { kind: "reject", model, family };
  }
  if (!prefix) return { kind: "forward", frame };
  if (!record || record.type !== "response.create") return { kind: "forward", frame };
  const requestedModel = typeof model === "string" && model ? model : undefined;
  const prefixed = requestedModel?.startsWith(prefix);
  const metadata = isRecord(record.client_metadata) ? record.client_metadata : undefined;
  const parent = metadata?.["x-codex-parent-thread-id"];
  const parentThreadId = typeof parent === "string" && parent.trim().length <= 128 ? parent.trim() || undefined : undefined;
  const targetKind = resolveFrameRoute?.(requestedModel ?? "", record.generate !== false, parentThreadId)
    ?? (requestedModel ? prefixed ? "cliproxy" : "official" : routeKind);
  if (targetKind !== routeKind) return { kind: "reconnect" };
  if (!prefixed || !requestedModel) return { kind: "forward", frame };
  // 前缀是网关加的，上游模型表里没有，必须与 HTTP 路径一样剥掉再转发。
  record.model = requestedModel.slice(prefix.length);
  return { kind: "forward", frame: JSON.stringify(payload) };
}

export type RealtimeProviderMode = "builtin" | "configured" | "invalid";

/**
 * 从 response.create 帧提取 turn_id。Codex Desktop 把元数据冗余放在多处
 * （client_metadata、x-codex-turn-metadata、internal_chat_message_metadata_passthrough），
 * 逐层探测；帧不是对象、字段缺失一律返回 undefined，不影响透传。
 */
export function turnIdFromResponseCreate(frame: string): string | undefined {
  let payload: unknown;
  try {
    payload = JSON.parse(frame);
  } catch {
    return undefined;
  }
  if (!isRecord(payload)) return undefined;
  // x-codex-turn-metadata 的值是双重编码的 JSON 字符串，先解一层再取字段。
  const candidates = [payload.client_metadata, payload["x-codex-turn-metadata"]];
  for (const candidate of candidates) {
    const record = typeof candidate === "string" ? parseJsonRecord(candidate) : isRecord(candidate) ? candidate : undefined;
    if (!record) continue;
    const turnId = record.turn_id;
    if (typeof turnId === "string") {
      const trimmed = turnId.trim();
      if (trimmed && trimmed.length <= 128) return trimmed;
    }
  }
  return undefined;
}

function parseJsonRecord(value: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function providerModeFromToml(source: string): RealtimeProviderMode {
  try {
    const config: unknown = Bun.TOML.parse(source);
    if (!isRecord(config)) return "invalid";
    if (config.model_provider !== undefined) {
      return typeof config.model_provider === "string" ? "configured" : "invalid";
    }
    if (config.profiles === undefined) return "builtin";
    if (!isRecord(config.profiles)) return "invalid";
    for (const profile of Object.values(config.profiles)) {
      if (!isRecord(profile)) return "invalid";
      if (profile.model_provider !== undefined) {
        return typeof profile.model_provider === "string" ? "configured" : "invalid";
      }
    }
    return "builtin";
  } catch {
    return "invalid";
  }
}

export function loadRealtimeProviderMode(configToml: string): RealtimeProviderMode {
  try {
    return providerModeFromToml(fs.readFileSync(configToml, "utf8"));
  } catch {
    return "invalid";
  }
}

function errorResponse(status: number, message: string): Response {
  return Response.json({ error: { message } }, { status });
}

function appendPath(baseUrl: string, suffix: string): URL {
  const url = new URL(baseUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/${suffix.replace(/^\/+/, "")}`;
  return url;
}

function copyQuery(target: URL, source: URL): void {
  for (const [key, value] of source.searchParams) target.searchParams.append(key, value);
}

/** includeContentType=false 用于 WebSocket 握手：不带 body，也不能复用客户端的握手头。 */
export function forwardedHeaders(headers: Headers, includeContentType: boolean): Record<string, string> {
  const forwarded: Record<string, string> = {};
  headers.forEach((value, key) => {
    const name = key.toLowerCase();
    if (HOP_BY_HOP_UPSTREAM_HEADERS.has(name)) return;
    if (!includeContentType && WEBSOCKET_HANDSHAKE_HEADERS.has(name)) return;
    forwarded[name] = value;
  });
  return forwarded;
}

function isChatGptBackend(baseUrl: string): boolean {
  return baseUrl.includes("/backend-api");
}

function realtimeBaseUrl(request: Request, config: GatewayConfig): string {
  const apiKeyAuth = !request.headers.has("chatgpt-account-id");
  return apiKeyAuth && isChatGptBackend(OFFICIAL_BASE_URL)
    ? OPENAI_REALTIME_BASE_URL
    : OFFICIAL_BASE_URL;
}

export function realtimeAccessError(
  request: Request,
  providerMode: RealtimeProviderMode,
): Response | null {
  if (providerMode === "configured") {
    return errorResponse(400, "Local Realtime supports only the built-in OpenAI provider");
  }
  if (providerMode === "invalid") {
    return errorResponse(503, "Unable to determine the configured Codex model provider");
  }
  if (!request.headers.get("authorization")) {
    return errorResponse(401, "Realtime requires Authorization from Codex");
  }
  return null;
}

function realtimePaths(config: GatewayConfig) {
  const mountPath = MOUNT_PATH;
  return {
    live: `${mountPath}/live`,
    realtime: `${mountPath}/realtime`,
    calls: `${mountPath}/realtime/calls`,
  };
}

export function isRealtimeCallRequest(request: Request, config: GatewayConfig): boolean {
  if (request.method !== "POST") return false;
  const { pathname } = new URL(request.url);
  const paths = realtimePaths(config);
  return pathname === paths.live || pathname === paths.calls;
}

function realtimeCallUrl(request: Request, config: GatewayConfig, baseUrl: string): URL {
  const incoming = new URL(request.url);
  const paths = realtimePaths(config);
  const backend = isChatGptBackend(baseUrl);
  const target = appendPath(
    baseUrl,
    backend || incoming.pathname === paths.calls ? "realtime/calls" : "live",
  );
  copyQuery(target, incoming);
  const backendMultipart = backend
    && request.headers.get("content-type")?.toLowerCase().startsWith("multipart/form-data");
  if (backendMultipart || (!backend && incoming.pathname === paths.calls)) {
    if (!target.searchParams.has("intent")) target.searchParams.set("intent", "quicksilver");
    if (!target.searchParams.has("architecture")) target.searchParams.set("architecture", "avas");
  }
  return target;
}

async function requestBytes(request: Request): Promise<Buffer> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_REALTIME_BODY_BYTES) {
    throw new RangeError("Realtime request body exceeds 16 MiB");
  }
  const bytes = Buffer.from(await request.arrayBuffer());
  if (bytes.byteLength > MAX_REALTIME_BODY_BYTES) {
    throw new RangeError("Realtime request body exceeds 16 MiB");
  }
  return bytes;
}

async function backendCallBody(request: Request, bytes: Buffer): Promise<string> {
  const contentType = request.headers.get("content-type") || "";
  if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
    throw new TypeError("Realtime call requires multipart/form-data");
  }
  const form = await new Request(request.url, {
    method: "POST",
    headers: { "content-type": contentType },
    body: arrayBuffer(bytes),
  }).formData();
  const sdp = form.get("sdp");
  const sessionValue = form.get("session");
  if (typeof sdp !== "string" || !sdp) throw new TypeError("Realtime multipart body is missing sdp");
  let session: Record<string, unknown> | undefined;
  if (sessionValue !== null) {
    if (typeof sessionValue !== "string") throw new TypeError("Realtime multipart session must be JSON text");
    const parsed: unknown = JSON.parse(sessionValue);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new TypeError("Realtime multipart session must be a JSON object");
    }
    session = { ...parsed as Record<string, unknown> };
    delete session.id;
  }
  return JSON.stringify(session ? { sdp, session } : { sdp });
}

function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function responseHeaders(headers: Headers): Headers {
  const result = new Headers(headers);
  for (const name of [
    "connection", "content-encoding", "content-length", "keep-alive", "proxy-authenticate",
    "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade",
  ]) result.delete(name);
  return result;
}

export async function proxyRealtimeCall(
  request: Request,
  config: GatewayConfig,
  providerMode: RealtimeProviderMode = "invalid",
  sink?: RequestLogSink,
  /** 把实际拨号的上游回传给调用方，供进程日志的请求摘要使用。 */
  onUpstream?: (url: string) => void,
): Promise<Response> {
  const accessError = realtimeAccessError(request, providerMode);
  if (accessError) return accessError;

  const baseUrl = realtimeBaseUrl(request, config);
  const backend = isChatGptBackend(baseUrl);
  let bytes: Buffer;
  try {
    bytes = await requestBytes(request);
  } catch (error) {
    return errorResponse(error instanceof RangeError ? 413 : 400, error instanceof Error ? error.message : String(error));
  }

  const headers = forwardedHeaders(request.headers, true);
  let body: BodyInit = arrayBuffer(bytes);
  if (backend) {
    const contentType = request.headers.get("content-type")?.toLowerCase() || "";
    if (contentType.startsWith("multipart/form-data")) {
      try {
        body = await backendCallBody(request, bytes);
      } catch (error) {
        return errorResponse(400, error instanceof Error ? error.message : String(error));
      }
      headers["content-type"] = "application/json";
    } else if (!contentType.startsWith("application/sdp")) {
      return errorResponse(400, "Realtime call requires multipart/form-data or application/sdp");
    }
  }

  // 上游可能是 ChatGPT backend 也可能是 OpenAI API，wrapper 只看得到本地路径，这里补记实际去向。
  const target = realtimeCallUrl(request, config, baseUrl);
  onUpstream?.(target.href);
  const callFile = httpLogFile(logGroupFromPath(new URL(request.url).pathname));
  const startedAt = Date.now();
  try {
    const upstream = await fetch(target, {
      method: "POST",
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(120_000)]),
    });
    const declared = Number(upstream.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_REALTIME_BODY_BYTES) {
      await upstream.body?.cancel();
      return errorResponse(502, "Realtime upstream response exceeds 16 MiB");
    }
    const responseBody = Buffer.from(await upstream.arrayBuffer());
    if (responseBody.byteLength > MAX_REALTIME_BODY_BYTES) {
      return errorResponse(502, "Realtime upstream response exceeds 16 MiB");
    }
    logRealtimeEvent(sink, callFile, {
      event: "call-create",
      url: target.href,
      detail: {
        status: upstream.status,
        durationMs: Date.now() - startedAt,
        location: upstream.headers.get("location") ?? undefined,
      },
    });
    return new Response(responseBody.byteLength > 0 ? responseBody : null, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders(upstream.headers),
    });
  } catch (error) {
    logRealtimeEvent(sink, callFile, {
      event: "call-create-failed",
      url: target.href,
      detail: {
        durationMs: Date.now() - startedAt,
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      },
    });
    return errorResponse(502, `Realtime upstream request failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function websocketUrl(url: URL): URL {
  if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol === "http:") url.protocol = "ws:";
  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new TypeError(`Unsupported Realtime WebSocket scheme: ${url.protocol}`);
  }
  return url;
}

// 经 CF 的上游握手实测 1.2–5.8s：按 5s 截断会把"慢但能成功"的握手变成 426，而 Codex 收到
// 426 后会退避到纯 SSE 约十分钟，代价远高于多等几秒；10s 覆盖实测最慢成功值约 1.7 倍。
const UPSTREAM_DIAL_TIMEOUT_MS = 10_000;

/**
 * 拨号上游 WebSocket，握手成功才 resolve。调用方必须先拨通、再 server.upgrade 客户端，
 * 否则上游拒绝（401/404/超时）会退化成客户端已收到 101 后的静默断开。
 */
export function dialUpstreamWebSocket(
  url: string,
  headers: Record<string, string>,
  timeoutMs = UPSTREAM_DIAL_TIMEOUT_MS,
): Promise<WebSocket> {
  const ClientWebSocket = WebSocket as unknown as new (
    url: string,
    options: Bun.WebSocketOptions,
  ) => WebSocket;
  return new Promise((resolve, reject) => {
    const socket = new ClientWebSocket(url, { headers, perMessageDeflate: false });
    socket.binaryType = "arraybuffer";
    const settle = (error?: Error) => {
      clearTimeout(timer);
      socket.onopen = null;
      socket.onerror = null;
      if (error) {
        socket.close();
        reject(error);
      } else {
        resolve(socket);
      }
    };
    const timer = setTimeout(() => {
      settle(new Error(`upstream WebSocket handshake timed out after ${timeoutMs}ms: ${url}`));
    }, timeoutMs);
    socket.onopen = () => settle();
    socket.onerror = () => settle(new Error(`upstream WebSocket handshake failed: ${url}`));
  });
}

export interface WebSocketHandshakeProbeResult {
  status?: number;
  upgraded?: boolean;
  retryAfter?: string;
  retryAfterMs?: string;
  headers?: Record<string, string>;
  bodySnippet?: string;
  error?: string;
}

function normalizeNodeHeaders(raw: http.IncomingHttpHeaders): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    result[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
  }
  return result;
}

/**
 * 临时诊断探针：Bun 原生 WebSocket 握手失败时不暴露 HTTP 状态码和响应头，
 * 仅在 dialUpstreamWebSocket 失败后补发一次只读 Upgrade 探针，抓取上游真实的
 * HTTP status、retry-after / retry-after-ms 及脱敏响应头，绝不抛错、不改写主流程。
 */
export function probeUpstreamWebSocketHandshake(
  url: string,
  headers: Record<string, string>,
  timeoutMs = 3_000,
): Promise<WebSocketHandshakeProbeResult> {
  let target: URL;
  try {
    target = new URL(url);
    if (target.protocol === "wss:") target.protocol = "https:";
    else if (target.protocol === "ws:") target.protocol = "http:";
    else return Promise.resolve({ error: `unsupported scheme: ${target.protocol}` });
  } catch (error) {
    return Promise.resolve({ error: error instanceof Error ? error.message : String(error) });
  }
  const requestFn = target.protocol === "https:" ? https.request : http.request;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: WebSocketHandshakeProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const req = requestFn(target, {
      method: "GET",
      headers: {
        ...headers,
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": crypto.randomBytes(16).toString("base64"),
      },
    });
    const timer = setTimeout(() => {
      req.destroy();
      finish({ error: `probe timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    req.on("response", (res) => {
      const normalized = normalizeNodeHeaders(res.headers);
      const masked = maskedHeaders(normalized);
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer | string) => {
        if (total >= 512) return;
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        chunks.push(buf);
        total += buf.byteLength;
      });
      res.on("end", () => {
        finish({
          status: res.statusCode,
          retryAfter: normalized["retry-after"],
          retryAfterMs: normalized["retry-after-ms"],
          headers: masked,
          bodySnippet: chunks.length > 0 ? Buffer.concat(chunks).toString("utf8").slice(0, 512) : undefined,
        });
      });
      res.on("error", () => {
        finish({
          status: res.statusCode,
          retryAfter: normalized["retry-after"],
          retryAfterMs: normalized["retry-after-ms"],
          headers: masked,
        });
      });
    });
    req.on("upgrade", (res, socket) => {
      const normalized = normalizeNodeHeaders(res.headers);
      socket.destroy();
      finish({
        status: res.statusCode ?? 101,
        upgraded: true,
        retryAfter: normalized["retry-after"],
        retryAfterMs: normalized["retry-after-ms"],
        headers: maskedHeaders(normalized),
      });
    });
    req.on("error", (error) => {
      finish({ error: error.message });
    });
    req.end();
  });
}

export function realtimeWebSocketTarget(request: Request, config: GatewayConfig): RealtimeWebSocketTarget | null {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return null;
  const incoming = new URL(request.url);
  const paths = realtimePaths(config);
  let target: URL;

  if (incoming.pathname.startsWith(`${paths.live}/`)) {
    let callId: string;
    try {
      callId = decodeURIComponent(incoming.pathname.slice(paths.live.length + 1));
    } catch {
      return null;
    }
    if (!callId || callId.includes("/")) return null;
    target = new URL("https://api.openai.com/v1/live");
    target.pathname = `/v1/live/${callId}`;
  } else if (incoming.pathname === paths.realtime && incoming.searchParams.has("call_id")) {
    target = new URL("https://api.openai.com/v1/realtime");
  } else if (incoming.pathname === paths.live || incoming.pathname === paths.realtime) {
    const baseUrl = realtimeBaseUrl(request, config);
    target = new URL(baseUrl);
    if (!isChatGptBackend(baseUrl)) {
      target = appendPath(target.href, incoming.pathname === paths.live ? "live" : "realtime");
    }
  } else {
    return null;
  }
  copyQuery(target, incoming);
  return {
    url: websocketUrl(target).href,
    headers: forwardedHeaders(request.headers, false),
  };
}

function closeCode(code: number, fallback = 1011): number {
  return code === 1000
    || (code >= 1001 && code <= 1014 && ![1004, 1005, 1006].includes(code))
    || (code >= 3000 && code <= 4999)
    ? code
    : fallback;
}

function frameBytes(frame: string | Uint8Array): number {
  return typeof frame === "string" ? Buffer.byteLength(frame) : frame.byteLength;
}

/** 上游过载类错误码：带 retry-after，客户端会照它退避，值得缩短。 */
const OVERLOAD_RETRY_MOD_SECONDS = 15;
const OVERLOAD_RETRY_FLOOR_SECONDS = 10;

/** max(原值 % 15, 10) 且永不拉长：原值本身低于下限时保持原值。 */
function shortenedOverloadSeconds(originalSeconds: number): number {
  return Math.min(originalSeconds, Math.max(originalSeconds % OVERLOAD_RETRY_MOD_SECONDS, OVERLOAD_RETRY_FLOOR_SECONDS));
}

/**
 * 改写 error JSON 里的 retry-after / retry-after-ms（定点替换两个字段，带引号或裸数字
 * 都兼容，键名带结尾引号不会误伤 "retry-after-ms"），帧的其余字节不动；不适用返回 null。
 * 不限定错误码与数值：流内 error 带 retry-after 即服务端明示"冷却 N 秒可重试"（历史
 * 51 帧里 retry-after 与 server_is_overloaded 一一对应），一律改写；停止重试交给客户端
 * 自身的尝试预算。
 */
function rewriteOverloadErrorJson(
  frame: string,
): { next: string; originalSeconds: number; shortenedSeconds: number } | null {
  const parsed = parseJsonRecord(frame);
  if (!parsed || parsed.type !== "error") return null;
  const error = isRecord(parsed.error) ? parsed.error : undefined;
  const headers = error && isRecord(error.headers) ? error.headers : undefined;
  const retryAfter = headers?.["retry-after"];
  if (typeof retryAfter !== "string" && typeof retryAfter !== "number") return null;
  const originalSeconds = Number.parseInt(String(retryAfter), 10);
  if (!Number.isFinite(originalSeconds) || originalSeconds <= 0) return null;
  const shortenedSeconds = shortenedOverloadSeconds(originalSeconds);
  const next = frame
    .replace(/("retry-after":)"?\d+"?/, `$1"${shortenedSeconds}"`)
    .replace(/("retry-after-ms":)"?\d+"?/, `$1"${shortenedSeconds * 1000}"`);
  if (next === frame) return null;
  return { next, originalSeconds, shortenedSeconds };
}

/**
 * 过载退避缩短（WS 帧版）：retry-after 实测 305–373s，Codex 客户端严格照办（实测 373s
 * 后分秒不差重试），一轮连拒两次就是 12 分钟纯等待。这里改写成 max(原值 % 60, 30) 秒：
 * 准入判定并不按冷却严格解锁（实测提前 71s 重试即成功），更频繁重试能更早撞进放行窗口。
 */
export function shortenOverloadRetry(data: RealtimeSocketData, frame: string): string {
  const rewritten = rewriteOverloadErrorJson(frame);
  if (!rewritten) return frame;
  logRealtimeEvent(data.log, data.logFile ?? httpLogFile("realtime"), {
    event: "ws-retry-shortened",
    url: data.url,
    detail: {
      originalSeconds: rewritten.originalSeconds,
      shortenedSeconds: rewritten.shortenedSeconds,
    },
  });
  appendProcessLog(data.log?.processLog, `--${localTime()}-- [diag:overload-retry] ws-retry-shortened ${JSON.stringify({
    path: data.clientUrl?.split("?")[0],
    sessionId: data.sessionId,
    originalSeconds: rewritten.originalSeconds,
    shortenedSeconds: rewritten.shortenedSeconds,
  })}`);
  return rewritten.next;
}

/** HTTP 响应头版：429/503 的 Retry-After 用同一公式改写，解析失败原样返回。 */
export function shortenOverloadRetryHeaderSeconds(value: string): string {
  const seconds = Number.parseInt(value, 10);
  if (!Number.isFinite(seconds) || seconds <= 0) return value;
  return String(shortenedOverloadSeconds(seconds));
}

/** 非流式响应体版（429/503 的 JSON error 体），连击超限回落原文。 */
export function shortenOverloadRetryText(text: string): string {
  const rewritten = rewriteOverloadErrorJson(text);
  if (!rewritten) return text;
  return rewritten.next;
}

export interface SseOverloadRetryDiagnostic {
  applied: boolean;
  code?: string;
  originalSeconds?: number;
  shortenedSeconds?: number;
}

/**
 * 过载退避缩短（SSE 流版）：过载错误在 HTTP 200 的流内以 `data: {"type":"error",...}`
 * 出现。逐行扫描，命中即改写，其余字节原样转发；跨 chunk 断行缓冲，\r\n 按原样保留。
 */
export function shortenOverloadRetrySseBody(
  body: ReadableStream<Uint8Array>,
  onDiagnostic?: (info: SseOverloadRetryDiagnostic) => void,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  const rewriteLine = (line: string): string => {
    const crlf = line.endsWith("\r");
    const bare = crlf ? line.slice(0, -1) : line;
    let next = bare;
    if (bare.startsWith("data:")) {
      const payload = bare.slice(5).trimStart();
      if (!payload.startsWith("{")) return line;
      const rewritten = rewriteOverloadErrorJson(payload);
      if (rewritten) {
        next = `data: ${rewritten.next}`;
        if (onDiagnostic) {
          const parsed = parseJsonRecord(payload);
          const error = parsed && isRecord(parsed.error) ? parsed.error : undefined;
          onDiagnostic({
            applied: true,
            code: typeof error?.code === "string" ? error.code : undefined,
            originalSeconds: rewritten.originalSeconds,
            shortenedSeconds: rewritten.shortenedSeconds,
          });
        }
      } else if (onDiagnostic) {
        const parsed = parseJsonRecord(payload);
        if (parsed?.type === "error") {
          const error = isRecord(parsed.error) ? parsed.error : undefined;
          onDiagnostic({
            applied: false,
            code: typeof error?.code === "string" ? error.code : undefined,
          });
        }
      }
    }
    return crlf ? `${next}\r` : next;
  };
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        controller.enqueue(encoder.encode(`${rewriteLine(line)}\n`));
        index = buffer.indexOf("\n");
      }
    },
    flush(controller) {
      buffer += decoder.decode();
      if (buffer) controller.enqueue(encoder.encode(rewriteLine(buffer)));
    },
  }));
}

function sendToClient(ws: Bun.ServerWebSocket<RealtimeSocketData>, data: unknown): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  if (typeof data === "string") ws.send(data);
  else if (data instanceof ArrayBuffer) ws.send(data);
  else if (ArrayBuffer.isView(data)) {
    ws.send(arrayBuffer(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)));
  } else if (data instanceof Blob) {
    void data.arrayBuffer().then((buffer) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(buffer);
    });
  }
}

export const realtimeWebSocketHandler: Bun.WebSocketHandler<RealtimeSocketData> = {
  maxPayloadLength: MAX_REALTIME_BODY_BYTES,
  perMessageDeflate: false,
  open(ws) {
    // upstream-first：上游在 server.upgrade 之前由 dialUpstreamWebSocket 拨通。
    const upstream = ws.data.upstream;
    if (!upstream || upstream.readyState !== WebSocket.OPEN) {
      logRealtimeEvent(ws.data.log, ws.data.logFile ?? httpLogFile("realtime"), {
        event: "ws-upstream-error",
        url: ws.data.url,
        detail: { error: "upstream socket missing or not open at bridge start" },
      });
      ws.close(1011, "Realtime upstream WebSocket is unavailable");
      return;
    }
    const bridgedAt = Date.now();
    logRealtimeEvent(ws.data.log, ws.data.logFile ?? httpLogFile("realtime"), {
      event: "ws-upstream-open",
      url: ws.data.url,
      detail: { queued: ws.data.queue.length },
    });
    for (const frame of ws.data.queue) upstream.send(frame);
    ws.data.queue = [];
    ws.data.queuedBytes = 0;
    upstream.onmessage = (event) => {
      logRealtimeEvent(ws.data.log, ws.data.logFile ?? httpLogFile("realtime"), {
        event: "ws-recv",
        url: ws.data.url,
        frame: typeof event.data === "string"
          ? event.data
          : event.data instanceof ArrayBuffer
            ? event.data.byteLength
            : ArrayBuffer.isView(event.data)
              ? event.data.byteLength
              : 0,
      });
      sendToClient(ws, typeof event.data === "string" ? shortenOverloadRetry(ws.data, event.data) : event.data);
    };
    upstream.onerror = () => {
      logRealtimeEvent(ws.data.log, ws.data.logFile ?? httpLogFile("realtime"), {
        event: "ws-upstream-error",
        url: ws.data.url,
        detail: { durationMs: Date.now() - bridgedAt },
      });
      if (ws.readyState === WebSocket.OPEN) ws.close(1011, "Realtime upstream WebSocket failed");
    };
    upstream.onclose = (event) => {
      logRealtimeEvent(ws.data.log, ws.data.logFile ?? httpLogFile("realtime"), {
        event: "ws-upstream-close",
        url: ws.data.url,
        detail: { code: event.code, reason: event.reason, durationMs: Date.now() - bridgedAt },
      });
      if (ws.readyState === WebSocket.OPEN) ws.close(closeCode(event.code, 1000), event.reason);
    };
  },
  message(ws, message) {
    if (ws.data.routingClosed) return;
    const upstream = ws.data.upstream;
    let frame = typeof message === "string" ? message : Buffer.from(message);
    // Codex 复用连接跨模型发送，握手时选定的上游可能已不适用于当前帧。
    if (ws.data.routeKind) {
      const routingFrame = typeof frame === "string" ? frame : frame.toString("utf8");
      let routed: FrameRouting;
      try {
        routed = checkFrameRouting(routingFrame, ws.data.routeKind, ws.data.prefix ?? "cliproxy/", ws.data.pluginModelFamily, ws.data.resolveFrameRoute);
      } catch (error) {
        if (!(error instanceof ThreadRoutingError)) throw error;
        ws.data.routingClosed = true;
        logRealtimeEvent(ws.data.log, ws.data.logFile ?? httpLogFile("realtime"), {
          event: "ws-route-unavailable", url: ws.data.url,
          detail: { routeKind: ws.data.routeKind, error: error.message },
        });
        ws.close(1012, error instanceof ThreadRoutingCapacityError
          ? "Thread routing capacity exhausted" : "Thread routing unavailable; retry required");
        upstream?.close(1000, "Thread routing unavailable");
        return;
      }
      if (routed.kind === "reconnect") {
        ws.data.routingClosed = true;
        logRealtimeEvent(ws.data.log, ws.data.logFile ?? httpLogFile("realtime"), {
          event: "ws-route-mismatch",
          url: ws.data.url,
          detail: { routeKind: ws.data.routeKind },
        });
        // 断开让客户端重连：新握手会按当时的 routing hint 选到正确上游。
        ws.close(1012, "Model routing changed; reconnect required");
        upstream?.close(1000, "Model routing changed");
        return;
      }
      if (routed.kind === "reject") {
        ws.data.routingClosed = true;
        // HTTP-only 族不经任何桥转发。断开让 Codex 重新协商：新握手由 gateway 侧
        // 现有闸门直接回 426，客户端随后降级 HTTPS/SSE；上游关闭避免半开连接。
        logRealtimeEvent(ws.data.log, ws.data.logFile ?? httpLogFile("realtime"), {
          event: "ws-route-mismatch",
          url: ws.data.url,
          detail: { routeKind: ws.data.routeKind, family: routed.family, model: routed.model },
        });
        logGatewayError(ws.data.log?.processLog, {
          requestTime: ws.data.requestTime ?? localTime(),
          method: "WS",
          url: ws.data.clientUrl ?? ws.data.url,
          status: 400,
          message: `Refused ${routed.family} model '${routed.model}' on ${ws.data.routeKind} WebSocket bridge; closed for HTTPS/SSE negotiation`,
        });
        upstream?.close(1000, "HTTP-only model requires HTTPS/SSE");
        ws.close(1012, "Model requires HTTPS/SSE; reconnect to negotiate");
        return;
      }
      if (routed.frame !== routingFrame) frame = routed.frame;
    }
    // cliproxy Responses 连接：逐 turn 记录 turn_id，供图片请求（x-codex-image-turn-id）继承路由。
    if (ws.data.noteTurnId) {
      const turnId = turnIdFromResponseCreate(typeof frame === "string" ? frame : frame.toString("utf8"));
      if (turnId) ws.data.noteTurnId(turnId);
    }
    if (ws.data.handleResponseFrame && typeof frame === "string") {
      const processFrame = async (): Promise<void> => {
        if (ws.data.routingClosed) return;
        const action = await ws.data.handleResponseFrame!(frame as string);
        if (ws.data.routingClosed) return;
        if (action?.kind === "events") {
          for (const event of action.events) sendToClient(ws, event);
          return;
        }
        const nextFrame = action?.kind === "forward" ? action.frame : frame;
        if (typeof nextFrame !== "string") return;
        logRealtimeEvent(ws.data.log, ws.data.logFile ?? httpLogFile("realtime"), {
          event: "ws-send",
          url: ws.data.url,
          frame: nextFrame,
        });
        if (upstream?.readyState === WebSocket.OPEN) {
          upstream.send(nextFrame);
          return;
        }
        if (upstream && upstream.readyState !== WebSocket.CONNECTING) {
          ws.close(1011, "Realtime upstream WebSocket is unavailable");
          return;
        }
        const nextBytes = ws.data.queuedBytes + frameBytes(nextFrame);
        if (nextBytes > MAX_PENDING_WEBSOCKET_BYTES) {
          ws.close(1009, "Realtime upstream connection queue exceeded 1 MiB");
          upstream?.close(1009, "Client queue limit exceeded");
          return;
        }
        ws.data.queue.push(nextFrame);
        ws.data.queuedBytes = nextBytes;
      };
      ws.data.responseFrameQueue = (ws.data.responseFrameQueue ?? Promise.resolve())
        .then(processFrame)
        .catch((error) => {
          const cause = error instanceof Error ? error : new Error(String(error));
          logRealtimeEvent(ws.data.log, ws.data.logFile ?? httpLogFile("realtime"), {
            event: "ws-upstream-error",
            url: ws.data.url,
            detail: { error: `${cause.name}: ${cause.message}` },
          });
          upstream?.close(1011, "Responses frame handling failed");
          ws.close(1011, "Responses frame handling failed");
        });
      return;
    }
    logRealtimeEvent(ws.data.log, ws.data.logFile ?? httpLogFile("realtime"), {
      event: "ws-send",
      url: ws.data.url,
      frame: typeof frame === "string" ? frame : frame.byteLength,
    });
    if (upstream?.readyState === WebSocket.OPEN) {
      upstream.send(frame);
      return;
    }
    if (upstream && upstream.readyState !== WebSocket.CONNECTING) {
      ws.close(1011, "Realtime upstream WebSocket is unavailable");
      return;
    }
    const nextBytes = ws.data.queuedBytes + frameBytes(frame);
    // ponytail: 单连接 1 MiB 握手队列；实测需要更高吞吐时再做背压协调。
    if (nextBytes > MAX_PENDING_WEBSOCKET_BYTES) {
      ws.close(1009, "Realtime upstream connection queue exceeded 1 MiB");
      upstream?.close(1009, "Client queue limit exceeded");
      return;
    }
    ws.data.queue.push(frame);
    ws.data.queuedBytes = nextBytes;
  },
  close(ws, code, reason) {
    ws.data.routingClosed = true;
    logRealtimeEvent(ws.data.log, ws.data.logFile ?? httpLogFile("realtime"), {
      event: "ws-client-close",
      url: ws.data.url,
      detail: { code, reason, pendingFrames: ws.data.queue.length },
    });
    appendProcessLog(ws.data.log?.processLog, `--${localTime()}-- [diag:overload-retry] ws-client-close ${JSON.stringify({
      path: ws.data.clientUrl?.split("?")[0],
      sessionId: ws.data.sessionId,
      code,
      reason,
      durationMs: ws.data.startedAt === undefined ? undefined : Date.now() - ws.data.startedAt,
    })}`);
    // WS 成功桥接在 startGateway fetch 层返回，绕过 HTTP 日志包装层：若不在此补摘要，
    // Codex 主流量（Responses-over-WebSocket）不会出现在 gateway.log，进程日志看起来像停写。
    // 101 即协议升级状态，与 HTTP 请求摘要同格式、同一 maxGatewayLogBytes 约束。
    if (ws.data.clientUrl) {
      logRequestSummary(ws.data.log?.processLog, {
        requestTime: ws.data.requestTime ?? localTime(),
        method: "GET",
        url: ws.data.clientUrl,
        status: 101,
        durationMs: ws.data.startedAt === undefined ? undefined : Date.now() - ws.data.startedAt,
        upstreamUrl: ws.data.url,
      });
    }
    const upstream = ws.data.upstream;
    if (upstream && (upstream.readyState === WebSocket.CONNECTING || upstream.readyState === WebSocket.OPEN)) {
      upstream.close(closeCode(code, 1000), reason);
    }
    ws.data.queue = [];
    ws.data.queuedBytes = 0;
    // 会话结束，文件重新参与按时间的保留计数。
    ws.data.releaseLog?.();
  },
};
