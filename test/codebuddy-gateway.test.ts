import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test as testOutsideHostScope } from "node:test";
import { createCodebuddyAdapter, createCodebuddyPlugin, validateCodebuddyConfig } from "@agent-proxy/codebuddy";
import { createCodebuddyCatalogStore } from "@agent-proxy/codebuddy/catalog";
import { CodebuddyCredentialError, type CodebuddyAccountConfig, type CodebuddyCredential } from "@agent-proxy/codebuddy/credentials";
import fingerprintData from "@agent-proxy/codebuddy/fingerprint-data.json";
import { CODEBUDDY_AGENT_SYSTEM_PROMPT, CODEBUDDY_CLI_VERSION, CODEBUDDY_WORKBUDDY_CLI_VERSION, CODEBUDDY_WORKBUDDY_VERSION } from "@agent-proxy/codebuddy/request-context";
import { getHostServices, withHostServices } from "@agent-proxy/plugin-api";
import { agentConfigEnabled } from "../apps/gateway/src/config.ts";
import { createConfiguredPluginRegistry, createGatewayHandler } from "../apps/gateway/src/gateway-composition.ts";
import { createGatewayHostServices } from "../apps/gateway/src/host-services.ts";
import { validateConfiguredPlugins } from "../apps/gateway/src/plugin-config.ts";
import { ThreadRoutingState } from "../apps/gateway/src/thread-routing.ts";
import { gatewayFixturePaths, withFixtureAdapterHost } from "./gateway-fixture-paths.ts";
import test from "./host-test.ts";
import { matchesPluginUpgrade } from "./plugin-routing-fixture.ts";
import type { GatewayConfig } from "../apps/gateway/src/types.ts";

type Json = Record<string, any>;

const ACCESS_TOKEN = "header.eyJpc3MiOiJodHRwczovL3d3dy5jb2RlYnVkZHkuYWkvYXV0aC9yZWFsbXMvY29waWxvdCJ9.sig";
const REFRESH_TOKEN = "header.eyJyZWZyZXNoIjp0cnVlfQ.sig2";
const INBOUND_OAUTH = "fake-chatgpt-oauth-for-test";

test("CodeBuddy manual 等待启动目录且不挂心跳，reload 更新请求模型校验", { timeout: 60_000 }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cb-manual-adapter-"));
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  let fetched = 0;
  let schedules = 0;
  const config: GatewayConfig = {
    zcode: false, qoder: false, agy: false, opencodeZen: false,
    host: "127.0.0.1", port: 8320, mountPath: "/v1", prefix: "cliproxy/", codebuddy: true, upstreamOnly: true,
    officialBaseUrl: "https://official.invalid/v1", upstreamBaseUrl: "https://cpa.invalid/v1", catalogPath: path.join(directory, "catalog.json"),
  };
  const adapter = withFixtureAdapterHost(config, gatewayFixturePaths(directory), () => createCodebuddyAdapter(config, {
    cacheDirectory: directory, catalogMode: "manual",
    credentialCache: { forProduct: internationalCredential, refresh: () => {}, close: () => {} },
    setInterval: (() => { schedules++; throw new Error("manual 不应创建心跳"); }) as typeof setInterval,
    fetch: async (url) => {
      if (!url.endsWith("/v3/config")) return chatUpstream();
      fetched++;
      await ready;
      return Response.json(configData());
    },
  }));
  try {
    const initial = adapter.catalog();
    const explicit = adapter.refreshCatalog();
    release();
    assert.equal((await initial).models[0]!.slug, "codebuddy-intl/gpt-5.6-luna");
    await explicit;
    assert.equal(fetched, 1, "启动与显式刷新复用同一轮");
    assert.equal(schedules, 0);
    const data = configData();
    data.data.models = [{ id: "new-model", name: "New", supportsToolCall: true }];
    data.data.agents = [{ name: "cli", models: ["new-model"] }];
    await createCodebuddyCatalogStore({
      cacheDirectory: directory, credentials: async () => [credential()],
      fetch: async () => Response.json(data),
    }).refresh();
    assert.equal((await adapter.reloadCatalog()).models[0]!.slug, "codebuddy-intl/new-model");
    assert.equal(fetched, 1);
    const rejected = await adapter.forward(request("codebuddy-intl/gpt-5.6-luna"), { model: "codebuddy-intl/gpt-5.6-luna", input: "你好" });
    assert.equal(rejected.status, 404, "reload 同时更新推理校验");
    await adapter.catalog();
    assert.equal(fetched, 1);
  } finally {
    adapter.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("CodeBuddy manual 显式刷新无缓存失败会报错", { timeout: 60_000 }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cb-manual-fail-"));
  const adapterConfig: GatewayConfig = {
    zcode: false, qoder: false, agy: false, opencodeZen: false,
    host: "127.0.0.1", port: 8320, mountPath: "/v1", prefix: "cliproxy/", codebuddy: true,
    officialBaseUrl: "https://official.invalid/v1", upstreamBaseUrl: "https://cpa.invalid/v1", catalogPath: path.join(directory, "catalog.json"),
  };
  const adapter = withFixtureAdapterHost(adapterConfig, gatewayFixturePaths(directory), () => createCodebuddyAdapter(adapterConfig, {
    cacheDirectory: directory, catalogMode: "manual", refreshCatalogOnStart: false,
    credentialCache: { forProduct: internationalCredential, refresh: () => {}, close: () => {} },
    fetch: async () => { throw new Error("network down"); },
  }));
  try {
    await assert.rejects(adapter.refreshCatalog(), /没有可用的本地缓存/);
  } finally {
    adapter.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("CodeBuddy plugin 三个目录出口统一去重，refresh/reload 保留各自生命周期语义", { timeout: 60_000 }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cb-plugin-dedupe-"));
  const config: GatewayConfig = {
    zcode: false, qoder: false, agy: false, opencodeZen: false,
    host: "127.0.0.1", port: 8320, mountPath: "/v1", prefix: "cliproxy/", codebuddy: true, upstreamOnly: true,
    officialBaseUrl: "https://official.invalid/v1", upstreamBaseUrl: "https://cpa.invalid/v1", catalogPath: path.join(directory, "catalog.json"),
  };
  let fetched = 0;
  const host = createGatewayHostServices(config, undefined, gatewayFixturePaths(directory));
  const plugin = createCodebuddyPlugin(host, {
    cacheDirectory: directory,
    catalogMode: "manual",
    refreshCatalogOnStart: false,
    credentialCache: {
      forProduct: async (product, region) => {
        if (region !== "intl") throw new CodebuddyCredentialError("没有可用的国内 CodeBuddy/WorkBuddy 登录凭据");
        return { ...credential(), profile: product === "work" ? "intl-work" : "intl-cli" };
      },
      refresh: () => {},
      close: () => {},
    },
    fetch: async (url) => {
      if (!url.endsWith("/v3/config")) return chatUpstream();
      fetched++;
      const payload = configData();
      payload.data.models = [
        { id: "hy4flash-free", name: "Hy4 flash", supportsToolCall: true, supportsImages: false, credits: "x0 credits" },
        { id: "hy4flash", name: "Hy4 flash", supportsToolCall: true, supportsImages: false, credits: "x0.03 credits" },
      ];
      payload.data.agents = [{ name: "cli", models: ["hy4flash-free", "hy4flash"] }];
      return Response.json(payload);
    },
  });
  try {
    const expected = ["workbuddy-intl/hy4flash-free", "workbuddy-intl/hy4flash"];
    assert.deepEqual((await plugin.refreshCatalog()).models.map((model) => model.slug), expected);
    assert.equal(fetched, 2, "cli/work 两族各显式刷新一次上游");
    assert.deepEqual((await plugin.getCatalog()).models.map((model) => model.slug), expected);
    assert.equal(fetched, 2, "getCatalog 只读取当前缓存");
    assert.deepEqual((await plugin.reloadCatalog()).models.map((model) => model.slug), expected);
    assert.equal(fetched, 2, "reloadCatalog 不请求网络");
  } finally {
    await plugin.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function credential(profile: CodebuddyCredential["profile"] = "intl-cli"): CodebuddyCredential {
  const endpoints: Record<CodebuddyCredential["profile"], string> = {
    "cn-cli": "https://copilot.tencent.com",
    "cn-work": "https://www.workbuddy.cn",
    "intl-cli": "https://www.codebuddy.ai",
    "intl-work": "https://www.workbuddy.ai",
  };
  return {
    profile,
    endpoint: endpoints[profile],
    accessToken: ACCESS_TOKEN,
    refreshToken: REFRESH_TOKEN,
    domain: "www.codebuddy.ai",
    accountUid: "uid-1",
    enterpriseId: "",
    accountNickname: "",
    accountUsername: "",
    accountEmail: "",
    expiresAt: Date.now() + 3_600_000,
  };
}

/** 单凭据适配器用例只模拟国际站登录，两个产品继续复用同一份凭据。 */
async function internationalCredential(_product: "cli" | "work", region?: "cn" | "intl"): Promise<CodebuddyCredential> {
  if (region === "cn") throw new CodebuddyCredentialError("没有可用的国内 CodeBuddy/WorkBuddy 登录凭据");
  return credential();
}

type SelectKey = "up" | "down" | "enter" | "cancel" | "other";

/** 脚本化按键源（codebuddy --switch 的箭头菜单）：按序回放，耗尽后一直返回最后一个键。 */
function scriptedKeys(keys: SelectKey[]) {
  let index = 0;
  return {
    read: async (): Promise<SelectKey> => keys[Math.min(index++, keys.length - 1)] ?? "cancel",
    close: () => {},
  };
}

function chatUpstream(text = "测试答案"): Response {
  const frames: Json[] = [
    { id: "chatcmpl-fx", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
    { id: "chatcmpl-fx", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
  ];
  return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}

function configData(): Json {
  const model = (id: string, name: string): Json => ({ id, name, supportsToolCall: true, supportsImages: true, credits: "x1 credits" });
  return {
    code: 0,
    msg: "OK",
    data: {
      models: [model("gpt-5.6-luna", "GPT-5.6-Luna"), model("default-model", "Auto")],
      agents: [{ name: "cli", models: ["default-model", "gpt-5.6-luna"] }],
    },
  };
}

function request(model: string, extra: Json = {}, pathname = "/v1/responses", headers: Record<string, string> = {}): Request {
  return new Request(`http://127.0.0.1:8320${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${INBOUND_OAUTH}`, "chatgpt-account-id": "private-account", ...headers },
    body: JSON.stringify({ model, input: "你好", ...extra }),
  });
}

async function decoded(response: Response): Promise<Json> {
  if (!response.headers.get("content-type")?.includes("text/event-stream")) return await response.json() as Json;
  const events = (await response.text()).split("\n\n").flatMap((chunk) => {
    const raw = chunk.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
    return raw && raw !== "[DONE]" ? [JSON.parse(raw)] : [];
  });
  const final = events.findLast((item: Json) => item.type === "response.completed");
  assert.ok(final, "SSE 必须结束于完成事件");
  return final.response;
}

interface ChatCall {
  url: string;
  headers: Headers;
  body: Json;
}

interface FixtureOptions {
  config?: Partial<GatewayConfig>;
  profile?: CodebuddyCredential["profile"];
  regions?: Array<"cn" | "intl">;
  missingRegion?: "cn" | "intl";
  authDirectory?: string;
  chatResponse?: () => Response;
  catalogResponse?: (url: string) => Response;
}

interface FixtureContext {
  config: GatewayConfig;
  directory: string;
  chats: ChatCall[];
  catalogFetches: Headers[];
  create: (options?: FixtureOptions) => ReturnType<typeof createGatewayHandler>;
  primeCatalog: (handler: ReturnType<typeof createGatewayHandler>) => Promise<void>;
}

async function fixture(run: (context: FixtureContext) => Promise<void>): Promise<void> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cb-gateway-"));
  const paths = gatewayFixturePaths(directory);
  const config: GatewayConfig = {
    qoder: false, agy: false, opencodeZen: false,
    host: "127.0.0.1", port: 8320, mountPath: "/v1", prefix: "cliproxy/", zcode: false, codebuddy: true, upstreamOnly: false,
    officialBaseUrl: "https://official.invalid/v1", upstreamBaseUrl: "https://cpa.invalid/v1",
    catalogPath: path.join(directory, "catalog.json"), logDir: path.join(directory, "logs"),
  };
  fs.writeFileSync(path.join(directory, "cliproxy-catalog.json"), JSON.stringify({ models: [{ slug: "test-cpa", priority: 0 }] }));
  const handlers: ReturnType<typeof createGatewayHandler>[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).includes("/models")) return Response.json({ models: [{ slug: "gpt-native", priority: 0 }] });
    throw new Error("测试禁止未模拟的网络请求");
  }) as unknown as typeof fetch;
  const chats: ChatCall[] = [];
  const catalogFetches: Headers[] = [];
  const primeCatalog = async (handler: ReturnType<typeof createGatewayHandler>): Promise<void> => {
    const models = await handler(new Request("http://127.0.0.1:8320/v1/models"));
    const catalog = await models.json() as Json;
    // 无 client_version 的请求返回 OpenAI list 形状。
    assert.ok(catalog.data.some((model: Json) => model.id === "workbuddy-intl/gpt-5.6-luna"), "/v1/models 必须合并 codebuddy 目录");
  };
  try {
    await run({
      config, directory, chats, catalogFetches,
      create(options: FixtureOptions = {}) {
        const handler = createGatewayHandler(
          { ...config, ...options.config },
          "fake-cpa-key",
          "invalid",
          new ThreadRoutingState(), new Set<string>(),
          paths.modelsCacheFile,
          undefined,
          undefined,
          {
            authDirectory: options.authDirectory,
            credentialCache: options.authDirectory ? undefined : {
              // 默认只有指定 profile 的地域；双地域用例显式提供 regions。
              forProduct: async (product, region) => {
                const resolvedRegion = region
                  ?? ((options.profile ?? "intl-cli").startsWith("cn-") ? "cn" : "intl");
                const availableRegions = options.regions
                  ?? [(options.profile ?? "intl-cli").startsWith("cn-") ? "cn" : "intl"];
                if (resolvedRegion === options.missingRegion || !availableRegions.includes(resolvedRegion)) {
                  throw new CodebuddyCredentialError(`没有可用的 ${resolvedRegion === "cn" ? "国内" : "国际"} CodeBuddy/WorkBuddy 登录凭据`);
                }
                return credential(`${resolvedRegion}-${product}` as CodebuddyCredential["profile"]);
              },
              refresh: () => {},
              close: () => {},
            },
            cacheDirectory: directory,
            codexModelsCacheFile: paths.modelsCacheFile,
            fetch: async (url, init) => {
              if (url.endsWith("/v3/config")) {
                catalogFetches.push(new Headers(init.headers));
                return options.catalogResponse?.(url) ?? Response.json(configData());
              }
              if (url.endsWith("/v2/chat/completions")) {
                chats.push({ url, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
                return options.chatResponse?.() ?? chatUpstream();
              }
              throw new Error(`测试未模拟的上游请求: ${url}`);
            },
          }, undefined, undefined, undefined, paths,
        );
        handlers.push(handler);
        return handler;
      },
      primeCatalog,
    });
  } finally {
    globalThis.fetch = originalFetch;
    handlers.forEach((handler) => handler.close());
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test("codebuddy-intl/ 前缀在 /v1/responses 被拦截并转发官方 chat/completions", async () => {
  await fixture(async ({ create, primeCatalog }) => {
    const handler = create({});
    await primeCatalog(handler);
    for (const stream of [false, true]) {
      const response = await handler(request("codebuddy-intl/gpt-5.6-luna", { stream }));
      assert.equal(response.status, 200);
      const result = await decoded(response);
      assert.equal(result.status, "completed");
      assert.equal(result.model, "codebuddy-intl/gpt-5.6-luna");
      assert.equal(result.output[0].type, "message");
      assert.equal(result.output[0].content[0].text, "测试答案");
      assert.deepEqual(result.usage, { input_tokens: 3, output_tokens: 2, total_tokens: 5 });
    }
  });
});

test("DeepSeek 两腿工具调用完整回放 reasoning_content", async () => {
  await fixture(async ({ create, chats }) => {
    let leg = 0;
    const handler = create({
      chatResponse: () => {
        leg++;
        if (leg > 1) return chatUpstream("完成");
        const frames: Json[] = [
          { id: "chatcmpl-ds", choices: [{ index: 0, delta: { reasoning_content: "先读取文件。" }, finish_reason: null }] },
          { id: "chatcmpl-ds", choices: [{ index: 0, delta: { content: "我来读取。" }, finish_reason: null }] },
          { id: "chatcmpl-ds", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.txt\"}" } }] }, finish_reason: null }] },
          { id: "chatcmpl-ds", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
        ];
        return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n", {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    const tools = [{ type: "function", name: "read_file", parameters: { type: "object" } }];
    const first = await handler(request("codebuddy-intl/deepseek-v4.1-flash", { input: "读取文件", tools, stream: false }));
    assert.equal(first.status, 200);
    const firstPayload = await first.json() as Json;
    const call = firstPayload.output.find((item: Json) => item.type === "function_call");
    assert.ok(call, "第一腿必须返回工具调用");

    const secondInput = [
      ...firstPayload.output,
      { type: "function_call_output", call_id: call.call_id, output: "文件内容" },
      { type: "message", role: "user", content: "继续" },
    ];
    const second = await handler(request("codebuddy-intl/deepseek-v4.1-flash", { input: secondInput, tools, stream: false }));
    assert.equal(second.status, 200);
    assert.equal(chats.length, 2);
    const replayed = (chats[1]!.body.messages as Json[]).find((message) => Array.isArray(message.tool_calls));
    assert.ok(replayed, "第二腿必须回放第一腿的 assistant 工具消息");
    assert.equal(replayed.reasoning_content, "先读取文件。");
    assert.deepEqual(replayed.content, [{ type: "text", text: "我来读取。" }]);
    assert.equal(replayed.tool_calls[0].id, "call_a");
  });
});

test("转发内容：上游 URL、model 前缀剥离与身份头；入站 OAuth 不透传", async () => {
  await fixture(async ({ create, primeCatalog, chats }) => {
    const handler = create({});
    await primeCatalog(handler);
    const response = await handler(request("codebuddy-intl/gpt-5.6-luna", { stream: true }, "/v1/responses", { "thread-id": "thread-1" }));
    await decoded(response);
    assert.equal(chats.length, 1);
    const chat = chats[0]!;
    assert.equal(chat.url, "https://www.codebuddy.ai/v2/chat/completions");
    assert.equal(chat.body.model, "gpt-5.6-luna", "上游 model 必须剥离前缀、无档位展开");
    assert.equal(chat.body.stream, true);
    assert.equal(chat.headers.get("authorization"), `Bearer ${ACCESS_TOKEN}`);
    assert.equal(chat.headers.get("x-user-id"), "uid-1");
    assert.equal(chat.headers.get("x-domain"), "www.codebuddy.ai");
    assert.equal(chat.headers.get("x-product"), "SaaS");
    assert.equal(chat.headers.get("x-conversation-id"), chat.headers.get("x-conversation-id"));
    assert.ok(chat.headers.get("user-agent")?.startsWith("CLI/"));
    assert.equal(chat.headers.get("x-client-platform"), null, "chat 请求不得携带目录专属的平台头");
    assert.equal(chat.headers.get("chatgpt-account-id"), null);
    chat.headers.forEach((value, name) => assert.ok(!value.includes(INBOUND_OAUTH), `入站 OAuth 不得透传：${name}`));
  });
});

test("workbuddy-intl/ 前缀路由到 WorkBuddy 端点", async () => {
  await fixture(async ({ create, chats }) => {
    const handler = create({ profile: "intl-work" });
    const models = await handler(new Request("http://127.0.0.1:8320/v1/models"));
    const catalog = await models.json() as Json;
    // 两族同裸 ID 时展示层只保留 work 条目（去重规则），cli 族重名条目不重复展示。
    assert.ok(catalog.data.some((model: Json) => model.id === "workbuddy-intl/gpt-5.6-luna"), "同裸 ID 保留 work 族条目");
    assert.ok(!catalog.data.some((model: Json) => model.id === "codebuddy-intl/gpt-5.6-luna"), "cli 族重名条目被去重");
    assert.ok(!catalog.data.some((model: Json) => model.id === "workbuddy-intl/default-model"), "档位模型被目录过滤");
    // 去重只影响展示：workbuddy-intl/ 前缀仍按产品路由到 WorkBuddy 端点。
    const response = await handler(request("workbuddy-intl/gpt-5.6-luna", { stream: false }));
    assert.equal(response.status, 200);
    assert.equal((await response.json() as Json).model, "workbuddy-intl/gpt-5.6-luna");
    assert.equal(chats[0]!.url, "https://www.workbuddy.ai/v2/chat/completions");
    assert.ok(chats[0]!.headers.get("user-agent")?.startsWith("WorkBuddy/"));
  });
});

test("目录请求头：cli 接口加 x-client-platform，work 接口严禁携带", async () => {
  await fixture(async ({ create, catalogFetches }) => {
    const handler = create({ profile: "intl-cli" });
    await handler(new Request("http://127.0.0.1:8320/v1/models"));
    // 同地域回退让 cli 登录也供 work 接口拉目录：两个产品接口各拉一次。
    assert.equal(catalogFetches.length, 2);
    const platforms = catalogFetches.map((headers) => headers.get("x-client-platform"));
    assert.equal(platforms.filter((value) => value === "cli").length, 1, "cli 目录请求必须带平台头");
    assert.equal(platforms.filter((value) => value === null).length, 1, "work 目录请求不得带 cli 平台头");
  });
});

test("错误码：未知模型 404、凭据失败 503、非法正文 400", async () => {
  await fixture(async ({ create, primeCatalog }) => {
    const handler = create({});
    await primeCatalog(handler);
    const missing = await handler(request("codebuddy-intl/not-in-catalog", { stream: false }));
    assert.equal(missing.status, 404);
    assert.match(JSON.stringify(await missing.json()), /可服务目录/);

    const invalid = new Request("http://127.0.0.1:8320/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", "x-codex-routing-hint": "model=codebuddy-intl/gpt-5.6-luna" },
      body: "{broken json",
    });
    assert.equal((await handler(invalid)).status, 400);

    const broken = create({
      catalogResponse: () => new Response("denied", { status: 403 }),
      config: {},
    });
    // 目录拉取失败 + 无缓存 → 目录为空，knownModels 为空集合时透传（不再 404）。
    const fallback = await broken(request("codebuddy-intl/anything", { stream: false }));
    assert.equal(fallback.status, 200, "空目录时透传由上游判定");
  });
});

test("旧无地域前缀本地拒绝；显式地域缺凭据不回退", async () => {
  await fixture(async ({ create }) => {
    const handler = create({});
    const legacy = await handler(request("codebuddy/gpt-5.6-luna", { stream: false }));
    assert.equal(legacy.status, 400);
    const legacyPayload = await legacy.json() as Json;
    assert.match(legacyPayload.error.message, /codebuddy-cn/);

    const missing = await create({ missingRegion: "cn" })(request("codebuddy-cn/gpt-5.6-luna", { stream: false }));
    assert.equal(missing.status, 503);
    const payload = await missing.json() as Json;
    assert.match(payload.error.message, /国内.*登录凭据/);
    assert.equal(payload.error.type, "configuration_error");
  });
});

test("凭据错误返回 503 configuration_error，带重新登录指引", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cb-gw-cred-"));
  const paths = gatewayFixturePaths(directory);
  let handler: ReturnType<typeof createGatewayHandler> | undefined;
  try {
    handler = createGatewayHandler(
      {
        qoder: false, agy: false, opencodeZen: false,
        host: "127.0.0.1", port: 8320, mountPath: "/v1", prefix: "cliproxy/", zcode: false, codebuddy: true, upstreamOnly: false,
        officialBaseUrl: "https://official.invalid/v1", upstreamBaseUrl: "https://cpa.invalid/v1",
        catalogPath: path.join(directory, "catalog.json"), logDir: path.join(directory, "logs"),
      },
      "fake-cpa-key", "invalid", new ThreadRoutingState(), new Set<string>(),
      paths.modelsCacheFile, undefined, undefined,
      {
        credentialCache: {
          forProduct: async () => { throw new CodebuddyCredentialError("CodeBuddy 凭据已过期；请在桌面端重新登录"); },
          refresh: () => {},
          close: () => {},
        },
        cacheDirectory: directory,
        fetch: async () => { throw new Error("不得发起上游请求"); },
      }, undefined, undefined, undefined, paths,
    );
    const response = await handler(request("codebuddy-intl/gpt-5.6-luna", { stream: false }));
    assert.equal(response.status, 503);
    const payload = await response.json() as Json;
    assert.match(payload.error.message, /重新登录/);
    assert.equal(payload.error.type, "configuration_error");
  } finally {
    handler?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("上游错误正文回显 token 时被彻底遮蔽（含转义形式）", async () => {
  await fixture(async ({ create, primeCatalog }) => {
    const echo = JSON.stringify({
      error: { message: `auth failed for ${ACCESS_TOKEN} and \\u0022${ACCESS_TOKEN}\\u0022 and ${JSON.stringify(ACCESS_TOKEN)} refresh=${REFRESH_TOKEN}` },
    });
    const handler = create({ chatResponse: () => new Response(echo, { status: 401, headers: { "content-type": "application/json" } }) });
    await primeCatalog(handler);
    const response = await handler(request("codebuddy-intl/gpt-5.6-luna", { stream: false }));
    assert.equal(response.status, 401);
    const body = await response.text();
    assert.ok(!body.includes(ACCESS_TOKEN), "accessToken 明文不得回显");
    assert.ok(!body.includes(JSON.stringify(ACCESS_TOKEN).slice(1, -1)), "JSON 转义形式不得回显");
    assert.ok(!body.includes(REFRESH_TOKEN), "refreshToken 不得回显");
    assert.match(body, /重新登录/);
  });
});

/** 测试用 JWT 形 accessToken：payload 携带指定 iss；签名后缀区分新旧 token。 */
function authJwt(iss: string, suffix = ""): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iss })}.sig${suffix}`;
}

const INTL_ISSUER = "https://www.codebuddy.ai/auth/realms/copilot";
const CN_ISSUER = "https://www.codebuddy.cn/auth/realms/copilot";
const STALE_TOKEN = authJwt(INTL_ISSUER);
const FRESH_TOKEN = authJwt(INTL_ISSUER, "-rotated");

/** 同一账号分别登录国内与国际站，国际登录刷新时间更近。 */
function writeRegionalLogins(authDirectory: string): void {
  fs.mkdirSync(authDirectory);
  for (const region of ["cn", "intl"] as const) {
    const issuer = region === "cn" ? CN_ISSUER : INTL_ISSUER;
    fs.writeFileSync(path.join(authDirectory, `${region}.info`), JSON.stringify({
      account: { uid: "uid-shared", enterpriseId: "" },
      auth: {
        accessToken: authJwt(issuer), refreshToken: REFRESH_TOKEN,
        domain: region === "cn" ? "www.codebuddy.cn" : "www.codebuddy.ai",
        expiresAt: Date.now() + 3_600_000,
        lastRefreshTime: region === "cn" ? 1_000 : 2_000,
      },
    }));
  }
}

test("CodeBuddy auto 同时展示双地域同名模型，并按各自地域成功路由", async () => {
  await fixture(async ({ create, directory, chats, catalogFetches }) => {
    const authDirectory = path.join(directory, "auth");
    writeRegionalLogins(authDirectory);
    const handler = create({ authDirectory, config: { codebuddyAccount: "auto" } });
    const response = await handler(new Request("http://127.0.0.1:8320/v1/models"));
    assert.equal(response.status, 200);
    const catalog = await response.json() as Json;
    assert.deepEqual(
      catalog.data.filter((model: Json) => /^(codebuddy|workbuddy)-(cn|intl)\//.test(model.id)).map((model: Json) => model.id).sort(),
      ["workbuddy-cn/gpt-5.6-luna", "workbuddy-intl/gpt-5.6-luna"],
      "同地域的产品重名仍去重，不同地域的同名模型必须各自保留",
    );
    assert.equal(catalogFetches.length, 4, "两个地域的 cli/work 产品目录各拉一次");
    for (const region of ["cn", "intl"] as const) {
      const model = `codebuddy-${region}/gpt-5.6-luna`;
      const result = await handler(request(model, { stream: false }));
      assert.equal(result.status, 200);
      assert.equal((await result.json() as Json).model, model);
    }
    assert.deepEqual(chats.map((chat) => chat.url), [
      "https://copilot.tencent.com/v2/chat/completions",
      "https://www.codebuddy.ai/v2/chat/completions",
    ]);
  });
});

test("CodeBuddy 单地域目录请求失败仍展示并服务另一地域", async () => {
  await fixture(async ({ create, chats }) => {
    const catalogUrls: string[] = [];
    const handler = create({
      regions: ["cn", "intl"],
      catalogResponse: (url) => {
        catalogUrls.push(url);
        const domestic = ["copilot.tencent.com", "www.workbuddy.cn"].includes(new URL(url).hostname);
        return domestic ? new Response("暂时不可用", { status: 503 }) : Response.json(configData());
      },
    });
    const response = await handler(new Request("http://127.0.0.1:8320/v1/models"));
    assert.equal(response.status, 200);
    const catalog = await response.json() as Json;
    assert.deepEqual(
      catalog.data.filter((model: Json) => /^(codebuddy|workbuddy)-(cn|intl)\//.test(model.id)).map((model: Json) => model.id),
      ["workbuddy-intl/gpt-5.6-luna"],
    );
    assert.equal(catalogUrls.length, 4, "单地域失败不应中断其他地域与产品的目录拉取");
    const result = await handler(request("codebuddy-intl/gpt-5.6-luna", { stream: false }));
    assert.equal(result.status, 200);
    await result.json();
    assert.equal(chats[0]!.url, "https://www.codebuddy.ai/v2/chat/completions");
  });
});

test("CodeBuddy 账号锁定只作用于所选地域：同账号双地域登录时另一地域照常 auto（历史单值与按地域对象等价）", async () => {
  const endpoints = {
    cn: "https://copilot.tencent.com/v2/chat/completions",
    intl: "https://www.codebuddy.ai/v2/chat/completions",
  };
  for (const region of ["cn", "intl"] as const) {
    const locked = `${region}-cli:uid-shared`;
    for (const codebuddyAccount of [locked, { [region]: locked }] as CodebuddyAccountConfig[]) {
      await fixture(async ({ create, directory, chats, catalogFetches }) => {
        const authDirectory = path.join(directory, "auth");
        writeRegionalLogins(authDirectory);
        const handler = create({ authDirectory, config: { codebuddyAccount } });
        const response = await handler(new Request("http://127.0.0.1:8320/v1/models"));
        assert.equal(response.status, 200);
        const catalog = await response.json() as Json;
        assert.deepEqual(
          catalog.data.filter((model: Json) => /^(codebuddy|workbuddy)-(cn|intl)\//.test(model.id)).map((model: Json) => model.id),
          ["workbuddy-cn/gpt-5.6-luna", "workbuddy-intl/gpt-5.6-luna"],
          "锁定地域固定使用所选账号，未涉及的地域按 auto 照常可选",
        );
        assert.equal(catalogFetches.length, 4, "锁定地域按同地域产品回退拉取 cli/work 目录，另一地域 auto 各拉一次");
        for (const target of ["cn", "intl"] as const) {
          const result = await handler(request(`codebuddy-${target}/gpt-5.6-luna`, { stream: false }));
          assert.equal(result.status, 200, `${target} 地域请求应成功`);
          await result.json();
        }
        assert.deepEqual(chats.map((chat) => chat.url), [endpoints.cn, endpoints.intl], "每个地域的请求只用该地域的登录，锁定不串地域");
      });
    }
  }
});

/** 真实凭据缓存 + 可轮换 .info 的网关夹具：验证请求路径的缓存过期重试。 */
async function retryFixture(
  run: (context: {
    handler: ReturnType<typeof createGatewayHandler>;
    authDir: string;
    chats: ChatCall[];
    writeLogin: (file: string, accessToken: string, domain: string, issuer: string) => void;
  }) => Promise<void>,
  chat?: (authorization: string | null, writeLogin: (file: string, accessToken: string, domain: string, issuer: string) => void) => Response,
): Promise<void> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cb-gw-retry-"));
  const paths = gatewayFixturePaths(directory);
  const authDir = path.join(directory, "auth");
  fs.mkdirSync(authDir);
  const chats: ChatCall[] = [];
  const writeLogin = (file: string, accessToken: string, domain: string, issuer: string) => {
    fs.writeFileSync(path.join(authDir, file), JSON.stringify({
      account: { uid: "uid-1", enterpriseId: "" },
      auth: { accessToken, refreshToken: REFRESH_TOKEN, domain, expiresAt: Date.now() + 3_600_000 },
    }));
  };
  // 初始只有国际站登录：凭据缓存在 handler 构造时完成首次扫描。
  writeLogin("intl.info", STALE_TOKEN, "www.codebuddy.ai", INTL_ISSUER);
  const handler = createGatewayHandler(
    {
      qoder: false, agy: false, opencodeZen: false,
      host: "127.0.0.1", port: 8320, mountPath: "/v1", prefix: "cliproxy/", zcode: false, codebuddy: true, upstreamOnly: false,
      officialBaseUrl: "https://official.invalid/v1", upstreamBaseUrl: "https://cpa.invalid/v1",
      catalogPath: path.join(directory, "catalog.json"), logDir: path.join(directory, "logs"),
    },
    "fake-cpa-key", "invalid", new ThreadRoutingState(), new Set<string>(),
    paths.modelsCacheFile, undefined, undefined,
    {
      authDirectory: authDir,
      cacheDirectory: directory,
      codexModelsCacheFile: paths.modelsCacheFile,
      fetch: async (url, init) => {
        if (url.endsWith("/v3/config")) return Response.json(configData());
        if (url.endsWith("/v2/chat/completions")) {
          chats.push({ url, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
          const authorization = new Headers(init.headers).get("authorization");
          return chat?.(authorization, writeLogin) ?? chatUpstream("重试后的回答");
        }
        throw new Error(`测试未模拟的上游请求: ${url}`);
      },
    }, undefined, undefined, undefined, paths,
  );
  try {
    await run({ handler, authDir, chats, writeLogin });
  } finally {
    handler.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test("上游 401 时强制重扫缓存：token 已被 CLI 轮换则重试一次成功", async () => {
  await retryFixture(async ({ handler, chats }) => {
    const response = await handler(request("codebuddy-intl/gpt-5.6-luna", { stream: false }));
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.ok(!body.includes("重新登录"), "重试成功后不得出现登录指引");
    assert.equal(chats.length, 2, "恰好重试一次");
    assert.equal(chats[1]!.headers.get("authorization"), `Bearer ${FRESH_TOKEN}`, "重试携带轮换后的 token");
  }, (authorization, writeLogin) => {
    if (authorization === `Bearer ${STALE_TOKEN}`) {
      // 模拟本机 CLI 在网关两次尝试之间轮换了 .info 里的 token。
      writeLogin("intl.info", FRESH_TOKEN, "www.codebuddy.ai", INTL_ISSUER);
      return new Response(JSON.stringify({ error: { message: "login expired" } }), { status: 401, headers: { "content-type": "application/json" } });
    }
    return chatUpstream("重试后的回答");
  });
});

test("上游 401 且重扫后 token 未变：不重发上游，透传错误与登录指引", async () => {
  await retryFixture(async ({ handler, chats }) => {
    const response = await handler(request("codebuddy-intl/gpt-5.6-luna", { stream: false }));
    assert.equal(response.status, 401);
    const body = await response.text();
    assert.match(body, /重新登录/);
    assert.equal(chats.length, 1, "token 未变化不得对上游重发");
  }, () => new Response(JSON.stringify({ error: { message: "login expired" } }), { status: 401, headers: { "content-type": "application/json" } }));
});

test("缓存缺少国内登录时请求自愈：凭据错误触发重扫发现新登录", async () => {
  await retryFixture(async ({ handler, chats, writeLogin }) => {
    // 构造后 CLI 完成国内站登录；fs.watch 去抖未到，缓存仍是旧快照，由请求路径
    // 的凭据错误重试在单次请求内自愈。
    writeLogin("cn.info", authJwt(CN_ISSUER), "www.codebuddy.cn", CN_ISSUER);
    const response = await handler(request("codebuddy-cn/gpt-5.6-luna", { stream: false }));
    assert.equal(response.status, 200);
    assert.equal(chats.length, 1);
    assert.ok(chats[0]!.url.startsWith("https://copilot.tencent.com/"), "cn 前缀路由到国内端点");
  });
});

test("Codex 多智能体历史：agent_message 与 additional_tools 信封可正常转换", async () => {
  // Codex 实发（2026-10-30 抓包 codebuddy-v1-responses-http-*.log）：多智能体会话的
  // input 历史带 agent_message（author/recipient 路由元数据 + input_text +
  // encrypted_content 私有载荷）与 additional_tools 信封（tools 为空的请求里工具只
  // 在历史内声明）。真实反例：400「不支持的 Responses history 项类型 agent_message」。
  await fixture(async ({ create, chats }) => {
    const handler = create({});
    const response = await handler(request("codebuddy-intl/gpt-5.6-luna", {
      stream: false,
      input: [
        { type: "additional_tools", id: "at_1", role: "developer", tools: [
          { type: "namespace", name: "functions", description: "", tools: [
            { type: "custom", name: "exec", description: "Run JavaScript code to orchestrate tool calls" },
          ] },
        ] },
        { type: "message", role: "user", content: "跑一下" },
        { type: "agent_message", id: "amsg_1", author: "/root/app_code", recipient: "/root",
          content: [
            { type: "input_text", text: "Message Type: MESSAGE\nTask name: /root\n" },
            { type: "encrypted_content", encrypted_content: "gAAAAAB-private" },
          ] },
        { type: "custom_tool_call", id: "tc_1", call_id: "tc_1", name: "exec", namespace: "functions", input: "{\"timeout_ms\":20000}" },
        { type: "custom_tool_call_output", id: "tco_1", call_id: "tc_1", output: [{ type: "output_text", text: "Wait completed." }] },
      ],
    }));
    assert.equal(response.status, 200, JSON.stringify(await response.text()));
    assert.equal(chats.length, 1);
    const upstream = JSON.stringify(chats[0]!.body);
    assert.ok(upstream.includes("Message Type: MESSAGE"), "agent_message 文本按 assistant 回放");
    assert.ok(upstream.includes("Wait completed."), "信封声明的 custom 工具调用/输出成对回放");
    assert.ok(!upstream.includes("gAAAAAB-private"), "加密载荷不得外发上游");
    const tools = (chats[0]!.body as { tools?: unknown[] }).tools;
    assert.equal(Array.isArray(tools) ? tools.length : 0, 1, "additional_tools 声明并入本轮工具");
  });
});

test("请求日志不落 token 明文", async () => {
  await fixture(async ({ create, directory }) => {
    const handler = create({ config: { requestLogging: true } });
    await handler(new Request("http://127.0.0.1:8320/v1/models"));
    const response = await handler(request("codebuddy-intl/gpt-5.6-luna", { stream: false }));
    await response.json();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const files = fs.existsSync(path.join(directory, "logs")) ? fs.readdirSync(path.join(directory, "logs")) : [];
    const codebuddyLogs = files.filter((name) => name.startsWith("codebuddy-"));
    assert.ok(codebuddyLogs.length >= 1, "codebuddy 请求日志已写入");
    for (const name of codebuddyLogs) {
      const text = fs.readFileSync(path.join(directory, "logs", name), "utf8");
      assert.ok(!text.includes(ACCESS_TOKEN), `accessToken 不得出现在请求日志 ${name}`);
      assert.ok(!text.includes(REFRESH_TOKEN), `refreshToken 不得出现在请求日志 ${name}`);
      assert.ok(!text.includes(INBOUND_OAUTH), "入站 OAuth 不得出现在请求日志");
    }
  });
});

testOutsideHostScope("CodeBuddy 在宿主作用域外交错消费两个实例的响应时写入各自日志", { timeout: 60_000 }, async () => {
  await fixture(async ({ config, directory }) => {
    const enabled = { ...config, requestLogging: true };
    const model = "codebuddy-intl/gpt-5.6-luna";
    let aborts = 0;
    const instances = ["甲", "乙", "关闭请求日志", "上游失败", "取消响应"].map((marker, index) => {
      const home = path.join(directory, marker);
      const paths = gatewayFixturePaths(home);
      const instanceConfig = { ...enabled, requestLogging: index !== 2 };
      const processLog = { file: path.join(home, "gateway.log"), maxBytes: 100_000 };
      const host = createGatewayHostServices(instanceConfig, processLog, paths);
      const adapter = withHostServices(host, () => createCodebuddyAdapter(instanceConfig, {
        processLog, cacheDirectory: home, refreshCatalogOnStart: false,
        credentialCache: { forProduct: internationalCredential, refresh: () => {}, close: () => {} },
        fetch: async (_url, init) => {
          if (index === 4) init?.signal?.addEventListener("abort", () => { aborts++; }, { once: true });
          if (index === 3) {
            return new Response(`data: ${JSON.stringify({ error: { message: `${marker}: ${ACCESS_TOKEN}` } })}\n\n`,
              { headers: { "content-type": "text/event-stream" } });
          }
          return chatUpstream(marker);
        },
      }));
      return { adapter, marker, paths, processLog };
    });
    try {
      // 使用原生 node:test，避免测试宿主掩盖适配器回调丢失上下文。
      assert.throws(getHostServices, /插件主机上下文未初始化/);
      const responses = await Promise.all(instances.map(({ adapter }) =>
        adapter.forward(request(model), { model, stream: true, input: "你好" }),
      ));
      assert.throws(getHostServices, /插件主机上下文未初始化/);
      const results = await Promise.all(responses.map((response, index) =>
        index === 4 ? response.body!.cancel() : index === 3 ? response.text() : decoded(response),
      ));
      assert.equal(aborts, 1);
      for (const [index, { marker, paths, processLog }] of instances.entries()) {
        if (index === 3) {
          assert.match(results[index] as string, /event: response.failed/);
          assert.ok(!(results[index] as string).includes(ACCESS_TOKEN));
        } else if (index !== 4) {
          assert.equal((results[index] as Json).output[0].content[0].text, marker);
        }
        if (index === 2) {
          assert.equal(fs.existsSync(paths.logDir), false);
          assert.equal(fs.existsSync(processLog.file), false);
          continue;
        }
        const files = fs.readdirSync(paths.logDir);
        assert.equal(files.length, 1);
        assert.match(files[0]!, /^codebuddy-v1-responses-http-\d{14}\.log$/);
        const log = fs.readFileSync(path.join(paths.logDir, files[0]!), "utf8");
        assert.equal(log.match(/--- response status: /g)?.length, 1);
        assert.match(log, index === 4 ? /--- response status: 499/ : /--- response status: 200/);
        assert.ok(log.includes(index === 4 ? "response_cancelled" : marker));
        for (const other of instances) if (other.marker !== marker) assert.ok(!log.includes(other.marker));
        for (const token of [ACCESS_TOKEN, REFRESH_TOKEN, INBOUND_OAUTH, "private-account"]) assert.ok(!log.includes(token));
        const summary = fs.readFileSync(processLog.file, "utf8");
        assert.equal(summary.match(/POST \/v1\/responses -> \d{3}/g)?.length, 1);
        assert.ok(summary.includes(`POST /v1/responses -> ${index === 4 ? 499 : index === 3 ? 502 : 200}`));
        assert.ok(!summary.includes(ACCESS_TOKEN));
      }
    } finally {
      for (const { adapter } of instances) adapter.close();
    }
  });
});

test("upstream-only 模式下 CodeBuddy 消费静态目录并拦截插件请求", async () => {
  await fixture(async ({ create, directory }) => {
    // 先模拟模型命令已发布的静态快照，再验证启动刷新只改写当前实例。
    fs.writeFileSync(path.join(directory, "codex-catalog.json"), JSON.stringify({ models: [
      { slug: "test-cpa", priority: 0 },
      { slug: "codebuddy-intl/gpt-5.6-luna", priority: 100 },
    ] }));
    let fetched = 0;
    const handler = create({
      config: { upstreamOnly: true, prefix: "" },
      chatResponse: () => chatUpstream(),
      catalogResponse: () => { fetched++; return Response.json(configData()); },
    });
    const models = await handler(new Request("http://127.0.0.1:8320/v1/models"));
    const catalog = await models.json() as Json;
    assert.ok(JSON.stringify(catalog).includes("codebuddy-intl/"), "插件目录不受 default 模式影响");
    assert.deepEqual(catalog.data.map((model: Json) => model.id), ["test-cpa", "codebuddy-intl/gpt-5.6-luna"]);
    await handler.modelsReady();
    // 静态快照仍是旧命令发布的 cli 条目；modelsReady 按当前去重规则重新发布（work 族胜出）。
    const published = JSON.parse(fs.readFileSync(path.join(directory, "codex-catalog.json"), "utf8")) as Json;
    assert.deepEqual(published.models.map((model: Json) => model.slug),
      ["test-cpa", "workbuddy-intl/gpt-5.6-luna"]);
    const response = await handler(request("codebuddy-intl/gpt-5.6-luna", { stream: false }));
    assert.equal(response.status, 200);
    assert.equal(fetched, 2, "两个产品各刷新一次，启动与目录查询复用同一轮刷新");
  });
});

test("WebSocket 升级按 codebuddy 前缀本地拒绝，不桥接上游", async () => {
  await fixture(async ({ create, config }) => {
    const handler = create({});
    const wsRequest = new Request("http://127.0.0.1:8320/v1/responses", {
      method: "GET",
      headers: { upgrade: "websocket", "x-codex-routing-hint": "model=codebuddy-intl/gpt-5.6-luna" },
    });
    assert.ok(matchesPluginUpgrade(wsRequest, config, "codebuddy"));
    const response = await handler(wsRequest);
    assert.equal(response.status, 426);
    assert.equal(response.headers.get("x-agent-proxy"), "codebuddy-http-only");
  });
});

test("compaction 触发时走压缩请求路径并返回摘要", async () => {
  await fixture(async ({ create, primeCatalog }) => {
    const handler = create({ chatResponse: () => chatUpstream("这是压缩摘要") });
    await primeCatalog(handler);
    const response = await handler(request("codebuddy-intl/gpt-5.6-luna", {
      input: [{ type: "compaction_trigger" }, { type: "message", role: "user", content: "旧上下文" }],
      stream: false,
    }));
    assert.equal(response.status, 200);
    const result = await response.json() as Json;
    assert.equal(result.status, "completed");
    const item = result.output.find((entry: Json) => entry.type === "compaction");
    assert.ok(item, "compaction 触发时返回合成压缩条目");
    assert.ok(typeof item.encrypted_content === "string" && item.encrypted_content.length > 0);
  });
});

test("validateCodebuddyConfig：环回与账号约束，过时 prefix 不影响校验", () => {
  const base: GatewayConfig = {
    zcode: false, codebuddy: false, qoder: false, agy: false, opencodeZen: false,
    host: "127.0.0.1", port: 8320, mountPath: "/v1", prefix: "cliproxy/",
    officialBaseUrl: "https://official.invalid/v1", upstreamBaseUrl: "https://cpa.invalid/v1", catalogPath: "/tmp/catalog.json",
  };
  validateCodebuddyConfig({ ...base, codebuddy: true });
  validateConfiguredPlugins({ ...base, codebuddy: false, host: "0.0.0.0" });
  validateCodebuddyConfig({ ...base, codebuddy: true, codebuddyAccount: "auto" });
  validateCodebuddyConfig({ ...base, codebuddy: true, codebuddyAccount: "uid-1234" });
  validateCodebuddyConfig({ ...base, codebuddy: true, codebuddyAccount: "Tencent-Cloud.coding-copilot.info" });
  assert.throws(() => validateCodebuddyConfig({ ...base, codebuddy: true, host: "0.0.0.0" }), /环回/);
  for (const prefix of ["codebuddy/", "workbuddy/", "codebuddy-cn/", "workbuddy-cn/", "codebuddy-intl/", "workbuddy-intl/"]) {
    assert.doesNotThrow(() => validateCodebuddyConfig({ ...base, codebuddy: true, prefix }), prefix);
  }
  assert.throws(() => validateConfiguredPlugins({ ...base, codebuddy: "on" } as unknown as GatewayConfig), /boolean/);
  assert.throws(() => validateCodebuddyConfig({ ...base, codebuddy: "on" } as unknown as GatewayConfig), /boolean/);
  assert.throws(() => validateCodebuddyConfig({ ...base, codebuddyAccount: "../escape.info" } as unknown as GatewayConfig), /codebuddyAccount/);
  assert.throws(() => validateCodebuddyConfig({ ...base, codebuddyAccount: 42 } as unknown as GatewayConfig), /codebuddyAccount/);
  // 旧 codebuddyRegion 已过时：不再是校验或分派依据（读取路径会迁移为 codebuddyAccount）。
  validateCodebuddyConfig({ ...base, codebuddy: true, codebuddyRegion: "cn" });
  // default 模式不豁免插件凭据的环回安全边界。
  const cbLoopback = { ...base, codebuddy: true, host: "0.0.0.0", upstreamOnly: true };
  assert.throws(() => validateCodebuddyConfig(cbLoopback), /环回/);
});

test("适配器目录投影与网关关闭时不装配插件", async () => {  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cb-adapter-"));
  try {
    const base: GatewayConfig = {
      zcode: false, codebuddy: false, qoder: false, agy: false, opencodeZen: false,
      host: "127.0.0.1", port: 8320, mountPath: "/v1", prefix: "cliproxy/",
      officialBaseUrl: "https://official.invalid/v1", upstreamBaseUrl: "https://cpa.invalid/v1", catalogPath: path.join(directory, "catalog.json"),
    };
    const paths = gatewayFixturePaths(directory);
    const enabledConfig = { ...base, codebuddy: true };
    const enabled = withFixtureAdapterHost(enabledConfig, paths, () => createCodebuddyAdapter(enabledConfig, {
      credentialCache: { forProduct: internationalCredential, refresh: () => {}, close: () => {} },
      cacheDirectory: directory,
      refreshCatalogOnStart: false,
      fetch: async (url) => {
        if (url.endsWith("/v3/config")) return Response.json(configData());
        return chatUpstream("ok");
      },
    }));
    try {
      const catalog = await enabled.catalog();
      assert.deepEqual(catalog.models.map((model) => model.slug).sort(), ["codebuddy-intl/gpt-5.6-luna"]);
    } finally { enabled.close(); }
    const disabled = createConfiguredPluginRegistry({ ...base, codebuddy: false }, {}, undefined, paths);
    try {
      assert.deepEqual(disabled.plugins, []);
    } finally { await disabled.close(); }
    const cbUpstreamOnly = { ...base, codebuddy: true, upstreamOnly: true };
    assert.equal(agentConfigEnabled(cbUpstreamOnly, "codebuddy"), true);
    assert.equal(agentConfigEnabled({ ...base, codebuddy: true }, "codebuddy"), true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("适配器启动即刷新目录，并注册可回收的定时刷新", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cb-adapter-refresh-"));
  const scheduled: Array<() => void> = [];
  const delays: number[] = [];
  const cleared: unknown[] = [];
  let fetches = 0;
  try {
    const base: GatewayConfig = {
      zcode: false, codebuddy: false, qoder: false, agy: false, opencodeZen: false,
      host: "127.0.0.1", port: 8320, mountPath: "/v1", prefix: "cliproxy/",
      officialBaseUrl: "https://official.invalid/v1", upstreamBaseUrl: "https://cpa.invalid/v1",
      catalogPath: path.join(directory, "catalog.json"),
    };
    const adapterConfig = { ...base, codebuddy: true };
    const adapter = withFixtureAdapterHost(adapterConfig, gatewayFixturePaths(directory), () => createCodebuddyAdapter(adapterConfig, {
      credentialCache: { forProduct: internationalCredential, refresh: () => {}, close: () => {} },
      cacheDirectory: directory,
      setInterval: ((callback: () => void, delay: number) => {
        scheduled.push(callback);
        delays.push(delay);
        return { unref: () => {} } as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval,
      clearInterval: ((timer: unknown) => { cleared.push(timer); }) as typeof clearInterval,
      fetch: async () => {
        fetches++;
        return Response.json(configData());
      },
    }));
    // 启动刷新是 fire-and-forget：等待一轮微任务后应已落到磁盘缓存。
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(fetches, 1, "构造适配器时强制刷新一次");
    assert.ok(fs.existsSync(path.join(directory, "codebuddy-catalog.json")));
    assert.equal(scheduled.length, 1, "注册 16 分钟定时刷新");
    assert.deepEqual(delays, [16 * 60 * 1000]);
    scheduled[0]!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(fetches, 2, "定时回调强制刷新");
    adapter.close();
    assert.equal(cleared.length, 1, "close 必须清理定时器");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("config --codebuddy 只管开关并写入审计；codebuddy --switch 是账号选择的唯一入口", { skip: process.platform !== "darwin", timeout: 60_000 }, async () => {
  const { runCli, codebuddyCommand } = await import("../apps/gateway/src/cli.ts");
  const { GATEWAY_CONFIG_SCHEMA_URL, GATEWAY_CONFIG_VERSION } = await import("../apps/gateway/src/config.ts");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cb-cli-"));
  const oldHome = process.env.HOME;
  const oldCodexHome = process.env.CODEX_HOME;
  const oldRuntimeHome = process.env.CODEX_CLIPROXY_HOME;
  const oldLog = console.log;
  process.env.HOME = home;
  delete process.env.CODEX_HOME;
  delete process.env.CODEX_CLIPROXY_HOME;
  const printed: string[] = [];
  console.log = (value?: unknown) => { printed.push(String(value)); };
  const oldWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((text: string | Uint8Array) => { printed.push(String(text)); return true; }) as typeof process.stdout.write;
  try {
    const runtimeHome = path.join(home, ".agent-proxy-gateway");
    fs.mkdirSync(runtimeHome, { recursive: true });
    const gatewayConfig = path.join(runtimeHome, "config.json");
    const stateFile = path.join(runtimeHome, "state.json");
    const config = {
      qoder: false, agy: false, opencodeZen: false,
      $schema: GATEWAY_CONFIG_SCHEMA_URL,
      configVersion: GATEWAY_CONFIG_VERSION,
      host: "127.0.0.1", port: 8320, mountPath: "/v1", prefix: "cliproxy/",
      officialBaseUrl: "https://official.example/codex", upstreamBaseUrl: "http://127.0.0.1:8317/v1",
      catalogPath: path.join(runtimeHome, "cliproxy-catalog.json"),
      selectedModels: [], requestLogging: false, maxRequestLogs: 0, maxGatewayLogBytes: 0,
      upstreamOnly: false, zcode: false, codebuddy: false, logDir: path.join(runtimeHome, "logs"),
    };
    fs.writeFileSync(gatewayConfig, `${JSON.stringify(config)}\n`);
    fs.writeFileSync(stateFile, `${JSON.stringify({ version: 4, config })}\n`);

    await runCli(["config", "--codebuddy", "on"]);
    assert.equal((JSON.parse(fs.readFileSync(gatewayConfig, "utf8")) as Json).codebuddy, true);
    assert.match(fs.readFileSync(path.join(runtimeHome, "gateway.log"), "utf8"), /codebuddy: false -> true/);

    // 账号选择只在 codebuddy --switch：注入脚本化按键源走完整写盘管线（校验→写盘→state→审计）。
    const authDir = path.join(home, "auth");
    fs.mkdirSync(authDir, { recursive: true });
    const writeLogin = (file: string, nickname: string, lastRefreshTime: number) => {
      fs.writeFileSync(path.join(authDir, file), JSON.stringify({
        account: { uid: `uid-${nickname}`, nickname, enterpriseId: "" },
        auth: { accessToken: ACCESS_TOKEN, refreshToken: REFRESH_TOKEN, domain: "www.codebuddy.ai", expiresAt: Date.now() + 90 * 24 * 3600 * 1000, lastRefreshTime },
      }));
    };
    writeLogin("alpha.info", "Alpha", 1_000);
    writeLogin("beta.info", "Beta", 5_000);
    const pick = (keys: SelectKey[]) =>
      codebuddyCommand({ interactive: true, keySource: scriptedKeys(keys), authDirectory: authDir });
    // 国际地域 auto 命中 beta → 菜单 = Intl Auto(Beta), uid-alpha；↓ + Enter 锁定 alpha。
    // 选择只写所选地域，未涉及的国内地域显式落 auto（按地域对象）。
    await pick(["down", "enter"]);
    const locked = { cn: "auto", intl: "intl-cli:uid-Alpha" };
    assert.deepEqual((JSON.parse(fs.readFileSync(gatewayConfig, "utf8")) as Json).codebuddyAccount, locked);
    assert.deepEqual((JSON.parse(fs.readFileSync(stateFile, "utf8")) as Json).config.codebuddyAccount, locked, "state.config 同步");
    assert.match(fs.readFileSync(path.join(runtimeHome, "gateway.log"), "utf8"), /codebuddyAccount: null -> \{"cn":"auto","intl":"intl-cli:uid-Alpha"\}/);

    printed.length = 0;
    await runCli(["config"]);
    const accountStatus = JSON.parse(printed.join("\n")) as Json;
    assert.deepEqual(accountStatus.codebuddyAccount, locked);

    // 光标停在当前锁定的 Alpha 上：向上再回车把国际地域切回 auto；取消不改配置。
    const allAuto = { cn: "auto", intl: "auto" };
    await pick(["up", "enter"]);
    assert.deepEqual((JSON.parse(fs.readFileSync(gatewayConfig, "utf8")) as Json).codebuddyAccount, allAuto);
    printed.length = 0;
    await pick(["cancel"]);
    assert.deepEqual((JSON.parse(fs.readFileSync(gatewayConfig, "utf8")) as Json).codebuddyAccount, allAuto);
    assert.ok(printed.some((line) => /switch cancelled/.test(line)), "取消要有明确提示");

    printed.length = 0;
    await runCli(["config"]);
    let status = JSON.parse(printed.join("\n")) as Json;
    assert.equal(status.codebuddy, true);

    // upstream-only 不影响 CodeBuddy 开关的生效值。
    await runCli(["config", "--codebuddy", "on"]);
    const upstreamOnlyConfig = { ...JSON.parse(fs.readFileSync(gatewayConfig, "utf8")), upstreamOnly: true };
    fs.writeFileSync(gatewayConfig, JSON.stringify(upstreamOnlyConfig));
    printed.length = 0;
    await runCli(["config"]);
    status = JSON.parse(printed.join("\n")) as Json;
    assert.equal(status.codebuddy, true, "状态输出必须报告生效值");
    assert.equal(status.codebuddyConfigured, undefined, "开关与生效值一致时无需另报原始值");

    await assert.rejects(runCli(["config", "--codebuddy", "maybe"]), /on or off/);
    // config 只管开关：账号直选与 --codebuddy-switch 都不再是 config 的选项。
    await assert.rejects(runCli(["config", "--codebuddy", "auto"]), /on or off/);
    await assert.rejects(runCli(["config", "--codebuddy", "alpha.info"]), /on or off/);
    await assert.rejects(runCli(["config", "--codebuddy-switch"]), /--codebuddy-switch requires a value/);
    await assert.rejects(runCli(["config", "--codebuddy-switch", "on"]), /Unknown option --codebuddy-switch/);
    // 顶层 codebuddy --switch 在非交互终端报错且不写配置（不选即 auto）；必须带 --switch。
    await assert.rejects(runCli(["codebuddy", "--switch"]), /interactive terminal.*auto/s);
    assert.deepEqual((JSON.parse(fs.readFileSync(gatewayConfig, "utf8")) as Json).codebuddyAccount, allAuto);
    await assert.rejects(runCli(["codebuddy"]), /requires --switch/);
  } finally {
    console.log = oldLog;
    process.stdout.write = oldWrite;
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    if (oldCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = oldCodexHome;
    if (oldRuntimeHome === undefined) delete process.env.CODEX_CLIPROXY_HOME;
    else process.env.CODEX_CLIPROXY_HOME = oldRuntimeHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("promptCodebuddyAccountSelection：只有一个地域有登录时只有一页——箭头选择/取消，光标停在当前选择，auto 置顶且不重复列出它命中的登录", async () => {
  const { promptCodebuddyAccountSelection } = await import("../apps/gateway/src/cli.ts");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cb-switch-"));
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const token = `header.${encode({ iss: "https://www.codebuddy.ai/auth/realms/copilot" })}.sig`;
  const writeLogin = (file: string, uid: string, lastRefreshTime: number) => {
    fs.writeFileSync(path.join(directory, file), JSON.stringify({
      account: { uid, enterpriseId: "" },
      auth: { accessToken: token, refreshToken: token, domain: "www.codebuddy.ai", expiresAt: Date.now() + 90 * 24 * 3600 * 1000, lastRefreshTime },
    }));
  };
  const pick = (keys: SelectKey[], authDirectory = directory, currentAccount?: CodebuddyAccountConfig) =>
    promptCodebuddyAccountSelection({ interactive: true, keySource: scriptedKeys(keys), authDirectory, currentAccount });
  const oldLog = console.log;
  const oldWrite = process.stdout.write.bind(process.stdout);
  const lines: string[] = [];
  console.log = (value?: unknown) => { lines.push(String(value)); };
  process.stdout.write = ((text: string | Uint8Array) => { lines.push(String(text)); return true; }) as typeof process.stdout.write;
  try {
    // 国际地域两份登录，beta 更近刷新 → 该地域 auto 命中 beta，它不再单独列出；本页 = Auto(Beta), uid-alpha。
    writeLogin("alpha.info", "uid-alpha", 1_000);
    writeLogin("beta.info", "uid-beta", 5_000);
    fs.writeFileSync(path.join(directory, "broken.info"), "{ not json");

    // 未配置即 auto：光标停在 auto 上，直接回车确认的就是它。
    assert.deepEqual(await pick(["enter"]), [{ region: "intl", account: "auto" }], "回车确认光标所在的当前选择");
    assert.deepEqual(await pick(["down", "enter"]), [{ region: "intl", account: "intl-cli:uid-alpha" }], "选中项的值是 profile 作用域账号值");
    // 到底不环绕：第二次 down 仍停在 alpha。
    assert.deepEqual(await pick(["down", "down", "enter"]), [{ region: "intl", account: "intl-cli:uid-alpha" }]);
    assert.deepEqual(await pick(["up", "enter"]), [{ region: "intl", account: "auto" }], "到顶不环绕");
    assert.deepEqual(await pick(["other", "enter"]), [{ region: "intl", account: "auto" }], "无关按键忽略");
    assert.equal(await pick(["down", "cancel"]), undefined, "取消不返回任何选择");
    // 光标停在该地域当前的生效选择上：已锁定 alpha 时直接回车即保持 alpha，向上才切回 auto。
    assert.deepEqual(await pick(["enter"], directory, "intl-cli:uid-alpha"), [{ region: "intl", account: "intl-cli:uid-alpha" }]);
    assert.deepEqual(await pick(["up", "enter"], directory, "intl-cli:uid-alpha"), [{ region: "intl", account: "auto" }]);

    // 去掉 ANSI 后收集出现过的菜单项：auto 置顶并标出当前命中账号，beta 不单独出现。
    const items = [...new Set(
      lines.join("").split("\n")
        .map((line) => line.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ""))
        .filter((line) => /^[> ] /.test(line))
        .map((line) => line.slice(2)),
    )];
    assert.ok(items.includes("*Auto(uid-beta / intl)"), items.join(" | "));
    assert.ok(items.includes(" uid-alpha / intl"), items.join(" | "));
    assert.ok(!items.includes(" uid-beta / intl"), "auto 命中的登录不再单独列出");
    assert.match(lines.join("\n"), /Select the CodeBuddy\/WorkBuddy account for Intl \(\* = current\):/);
    assert.match(lines.join("\n"), /↑\/↓ move · Enter confirm and save · Esc cancel \(nothing saved\)/);
    // 无法判定地域的损坏登录进不了任何地域的菜单：菜单上方单独一行只读提示。
    assert.match(lines.join(""), /Unreadable logins \(not selectable\): broken.info（.*） \(unusable\)/);
    // 菜单期间隐藏光标，结束后恢复。
    assert.ok(lines.includes("\x1b[?25l") && lines.includes("\x1b[?25h"));

    // 非交互终端：报错且说明缺省即 auto；空目录按取消处理。
    await assert.rejects(
      promptCodebuddyAccountSelection({ interactive: false, authDirectory: directory }),
      /interactive terminal.*auto/s,
    );
    lines.length = 0;
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "cb-switch-empty-"));
    try {
      assert.equal(await pick(["enter"], empty), undefined);
      assert.match(lines.join("\n"), /No CodeBuddy\/WorkBuddy logins found/);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  } finally {
    console.log = oldLog;
    process.stdout.write = oldWrite;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("promptCodebuddyAccountSelection：一次会话按地域分页，各地域的光标停在当前选择，全部确认后一并返回", async () => {
  const { promptCodebuddyAccountSelection } = await import("../apps/gateway/src/cli.ts");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cb-switch-regions-"));
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const writeLogin = (file: string, domain: string, uid: string, lastRefreshTime: number) => {
    const token = `header.${encode({ iss: `https://${domain}/auth/realms/copilot` })}.sig`;
    fs.writeFileSync(path.join(directory, file), JSON.stringify({
      account: { uid, enterpriseId: "" },
      auth: { accessToken: token, refreshToken: token, domain, expiresAt: Date.now() + 90 * 24 * 3600 * 1000, lastRefreshTime },
    }));
  };
  const pick = (keys: SelectKey[], currentAccount?: CodebuddyAccountConfig) =>
    promptCodebuddyAccountSelection({ interactive: true, keySource: scriptedKeys(keys), authDirectory: directory, currentAccount });
  const oldLog = console.log;
  const oldWrite = process.stdout.write.bind(process.stdout);
  const lines: string[] = [];
  console.log = (value?: unknown) => { lines.push(String(value)); };
  process.stdout.write = ((text: string | Uint8Array) => { lines.push(String(text)); return true; }) as typeof process.stdout.write;
  /** 按页切分本轮输出：标题到下一个标题之间是该页的菜单行（去 ANSI、去掉光标列）与提示行。 */
  const pages = () => {
    const output: Array<{ header: string; rows: string[]; footers: string[] }> = [];
    const headed = lines.join("").replace(/Select the CodeBuddy\/WorkBuddy account for [^\n]*?:/g, "\n$&\n");
    for (const raw of headed.split("\n")) {
      if (raw.startsWith("Select the CodeBuddy/WorkBuddy account for ")) {
        output.push({ header: raw, rows: [], footers: [] });
        continue;
      }
      const page = output.at(-1);
      if (page === undefined) continue;
      const line = raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
      if (/^[> ] [ *]/.test(line) && !page.rows.includes(line.slice(2))) page.rows.push(line.slice(2));
      else if (line.includes("↑/↓") && !page.footers.includes(line.trim())) page.footers.push(line.trim());
    }
    return output;
  };
  try {
    // 国内两份（cn-b 更新）、国际一份（全局最新）；国内显式锁定了较旧的 cn-a。
    writeLogin("cn-a.info", "www.codebuddy.cn", "uid-cn-a", 1_000);
    writeLogin("cn-b.info", "www.codebuddy.cn", "uid-cn-b", 5_000);
    writeLogin("intl.info", "www.codebuddy.ai", "uid-intl", 9_000);
    const current: CodebuddyAccountConfig = { cn: "cn-cli:uid-cn-a", intl: "auto" };
    const intlPage = { header: "Select the CodeBuddy/WorkBuddy account for Intl (step 2 of 2) (* = current):", rows: ["*Auto(uid-intl / intl)"] };

    // 国内一页、国际一页：每页的 auto 标出它在该地域命中的登录，当前选择用 * 标出且光标停在
    // 它上面；当前显式锁定的 cn-a 即使不是 auto 命中的那份也单独列出、可重新选中。
    // 两页都直接回车 = 两地都保持现状；全部确认后按页序一并返回。
    lines.length = 0;
    assert.deepEqual(await pick(["enter", "enter"], current), [{ region: "cn", account: "cn-cli:uid-cn-a" }, { region: "intl", account: "auto" }]);
    assert.deepEqual(pages(), [
      {
        header: "Select the CodeBuddy/WorkBuddy account for CN (step 1 of 2) (* = current):",
        rows: [" Auto(uid-cn-b / cn)", "*uid-cn-a / cn"],
        footers: ["↑/↓ move · Enter confirm (next: Intl) · Esc cancel (nothing saved)"],
      },
      { ...intlPage, footers: ["↑/↓ move · Enter confirm and save · Esc cancel (nothing saved)"] },
    ]);
    // 第一页改选国内的 auto，第二页直接回车保持国际的 auto。
    assert.deepEqual(await pick(["up", "enter", "enter"], current), [{ region: "cn", account: "auto" }, { region: "intl", account: "auto" }]);

    // 历史单值字符串同样分页：锁定的账号归入它所属的地域，另一地域为 auto。
    lines.length = 0;
    assert.deepEqual(await pick(["enter", "enter"], "cn-cli:uid-cn-a"), [{ region: "cn", account: "cn-cli:uid-cn-a" }, { region: "intl", account: "auto" }]);
    assert.deepEqual(pages()[0]?.rows, [" Auto(uid-cn-b / cn)", "*uid-cn-a / cn"]);

    // 当前锁定的账号已登出：国内页补一条「保持现状」项，光标停在它上面——直接回车不会把这个
    // 地域改写成 auto；向上才改选 auto。后一页取消会放弃整次会话（包括前一页已确认的选择）。
    fs.rmSync(path.join(directory, "cn-a.info"));
    lines.length = 0;
    assert.deepEqual(await pick(["enter", "enter"], current), [{ region: "cn", account: "cn-cli:uid-cn-a" }, { region: "intl", account: "auto" }]);
    assert.deepEqual(pages()[0]?.rows, [" Auto(uid-cn-b / cn)", "*cn-cli:uid-cn-a (login not found; falls back to auto)"]);
    assert.deepEqual(await pick(["up", "enter", "enter"], current), [{ region: "cn", account: "auto" }, { region: "intl", account: "auto" }]);
    assert.equal(await pick(["up", "enter", "cancel"], current), undefined, "后一页取消整次会话");
  } finally {
    console.log = oldLog;
    process.stdout.write = oldWrite;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("CodeBuddy 账号按地域独立选择：国内锁定某账号时国际照常 auto（含历史单值字符串）", { timeout: 60_000 }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cb-region-accounts-"));
  const authDirectory = path.join(directory, "auth");
  fs.mkdirSync(authDirectory);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const writeLogin = (file: string, domain: string, uid: string, lastRefreshTime: number) => {
    const token = `header.${encode({ iss: `https://${domain}/auth/realms/copilot` })}.sig`;
    fs.writeFileSync(path.join(authDirectory, file), JSON.stringify({
      account: { uid, enterpriseId: "" },
      auth: { accessToken: token, refreshToken: token, domain, expiresAt: Date.now() + 90 * 24 * 3600 * 1000, lastRefreshTime },
    }));
  };
  const MODELS = ["codebuddy-cn/gpt-5.6-luna", "codebuddy-intl/gpt-5.6-luna", "workbuddy-cn/gpt-5.6-luna", "workbuddy-intl/gpt-5.6-luna"];
  /** 按给定配置跑一遍：刷新目录后依次请求四个前缀，记录模型列表、状态码与各请求发往上游的账号。 */
  const scenario = async (codebuddyAccount: CodebuddyAccountConfig | undefined) => {
    const runDirectory = fs.mkdtempSync(path.join(directory, "run-"));
    const config: GatewayConfig = {
      zcode: false, qoder: false, agy: false, opencodeZen: false,
      host: "127.0.0.1", port: 8320, mountPath: "/v1", prefix: "cliproxy/", codebuddy: true,
      ...(codebuddyAccount === undefined ? {} : { codebuddyAccount }),
      officialBaseUrl: "https://official.invalid/v1", upstreamBaseUrl: "https://cpa.invalid/v1", catalogPath: path.join(runDirectory, "catalog.json"),
    };
    let upstreamUser = "";
    const adapter = withFixtureAdapterHost(config, gatewayFixturePaths(runDirectory), () => createCodebuddyAdapter(config, {
      authDirectory, cacheDirectory: runDirectory, catalogMode: "manual", refreshCatalogOnStart: false,
      fetch: async (url, init) => {
        upstreamUser = new Headers(init.headers).get("x-user-id") ?? "";
        if (!url.endsWith("/v3/config")) return chatUpstream();
        const data = configData();
        data.data.agents = [{ name: "cli", models: ["gpt-5.6-luna"] }, { name: "workbuddy", models: ["gpt-5.6-luna"] }];
        return Response.json(data);
      },
    }));
    try {
      await adapter.refreshCatalog();
      const listed = (await adapter.catalog()).models.map((entry) => entry.slug).sort();
      const statuses: Record<string, number> = {};
      const upstreamUsers: string[] = [];
      for (const slug of MODELS) {
        const response = await adapter.forward(request(slug), { model: slug, input: "你好" });
        statuses[slug] = response.status;
        upstreamUsers.push(upstreamUser);
        await response.text().catch(() => "");
      }
      return { listed, statuses, upstreamUsers };
    } finally {
      adapter.close();
    }
  };
  try {
    // 国内两份登录（cn-b 更新）、国际一份（全局最新）。
    writeLogin("cn-a.info", "www.codebuddy.cn", "uid-cn-a", 1_000);
    writeLogin("cn-b.info", "www.codebuddy.cn", "uid-cn-b", 5_000);
    writeLogin("intl.info", "www.codebuddy.ai", "uid-intl", 9_000);
    const auto = await scenario(undefined);
    assert.deepEqual(auto, {
      listed: [...MODELS].sort(),
      statuses: Object.fromEntries(MODELS.map((slug) => [slug, 200])),
      upstreamUsers: ["uid-cn-b", "uid-intl", "uid-cn-b", "uid-intl"],
    });
    // 按地域对象与历史单值字符串语义一致：国内请求改用锁定的账号，国际地域照常 auto。
    for (const codebuddyAccount of [{ cn: "cn-cli:uid-cn-a" }, "cn-cli:uid-cn-a"] as CodebuddyAccountConfig[]) {
      const locked = await scenario(codebuddyAccount);
      assert.deepEqual(locked.listed, auto.listed, "锁定国内账号不影响国际地域的目录");
      assert.deepEqual(locked.statuses, auto.statuses, "国际地域照常可用，不再因地域不符报错");
      assert.deepEqual(locked.upstreamUsers, ["uid-cn-a", "uid-intl", "uid-cn-a", "uid-intl"], "只有国内请求改用锁定的账号");
    }
    // 两地同时锁定：互不影响。
    const both = await scenario({ cn: "cn-cli:uid-cn-a", intl: "intl-cli:uid-intl" });
    assert.deepEqual(both.upstreamUsers, ["uid-cn-a", "uid-intl", "uid-cn-a", "uid-intl"]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("CodeBuddy 版本常量取自本模块指纹数据文件，主提示词标注为运行时拼装", () => {
  const data = fingerprintData as {
    cliVersion: string; workbuddyVersion: string; workbuddyCliVersion: string;
    agentSystemPrompt: string; agentSystemPromptBase: string; titleSystemPrompt: string;
  };
  assert.equal(CODEBUDDY_CLI_VERSION, data.cliVersion);
  assert.equal(CODEBUDDY_WORKBUDDY_VERSION, data.workbuddyVersion);
  assert.equal(CODEBUDDY_WORKBUDDY_CLI_VERSION, data.workbuddyCliVersion);
  for (const version of [data.cliVersion, data.workbuddyVersion, data.workbuddyCliVersion]) {
    assert.match(version, /^\d+\.\d+\.\d+$/);
  }
  // 主提示词在包内 product.json 的 prompts 数组（PromptManager 模板表），模板变量已按 docs/fingerprint-data.md 规则剥离。
  assert.ok(data.agentSystemPrompt.startsWith("You are CodeBuddy Code."));
  assert.ok(data.agentSystemPrompt.includes("<content_policy>"), "主模板含内容政策段");
  assert.ok(!data.agentSystemPrompt.includes("{{") && !data.agentSystemPrompt.includes("{%"), "Jinja 变量指令已剥离");
  assert.ok(!data.agentSystemPrompt.includes("Working directory:"), "运行值行整行删除");
  assert.ok(data.agentSystemPrompt.includes("Is directory a git repo: No"), "if/else 保留 else（默认）分支");
  assert.equal(data.agentSystemPromptBase, "You are CodeBuddy Code.\n");
  assert.ok(data.titleSystemPrompt.startsWith("Generate a concise, sentence-case title"));
  assert.ok(!data.titleSystemPrompt.includes("{{") && !data.titleSystemPrompt.includes("<response_language>"), "标题模板变量与空容器已剥离");
});

test("目录条目不再注入官方 CLI 主提示词，cli/work 共用 Codex 基线基底", async () => {
  await fixture(async ({ create }) => {
    const cli = create({ profile: "intl-cli" });
    const cliCatalog = await (await cli(new Request("http://127.0.0.1:8320/v1/models?client_version=1.0.0"))).json() as Json;
    // 两族同裸 ID 时 work 族胜出，cli profile 下透出的也是 workbuddy- 前缀条目。
    const cliEntries = (cliCatalog.models as Json[]).filter((entry) => /^(codebuddy|workbuddy)-/.test(String(entry.slug)));
    assert.ok(cliEntries.length > 0, "cli profile 必须产出 CodeBuddy 家族目录");
    // 目录不再改写提示词：条目保持基线基底，官方 CLI 主提示词由请求转换层整体
    // 注入（见 codebuddy-request 测试），客户端渲染的基底内容在上游被替换。
    assert.ok(cliEntries.every((entry) => entry.base_instructions !== CODEBUDDY_AGENT_SYSTEM_PROMPT), "目录不再携带 CodeBuddy 官方提示词");
    assert.ok(cliEntries.every((entry) => (entry.model_messages as { instructions_template?: string } | undefined)?.instructions_template !== CODEBUDDY_AGENT_SYSTEM_PROMPT),
      "instructions_template 保持基底不改写");
    const work = create({ profile: "intl-work" });
    const workCatalog = await (await work(new Request("http://127.0.0.1:8320/v1/models?client_version=1.0.0"))).json() as Json;
    // 同裸 ID 的 cli 条目会在合并去重时被 work 顶掉，能透出的条目同样保持基底。
    const family = (workCatalog.models as Json[]).filter((entry) => /^(codebuddy|workbuddy)-/.test(String(entry.slug)));
    assert.ok(family.length > 0, "work profile 必须产出 CodeBuddy 家族目录");
    for (const entry of family) {
      assert.notEqual(entry.base_instructions, CODEBUDDY_AGENT_SYSTEM_PROMPT, `work 目录条目保持基底：${entry.slug}`);
      assert.notEqual((entry.model_messages as { instructions_template?: string } | undefined)?.instructions_template,
        CODEBUDDY_AGENT_SYSTEM_PROMPT, `work 目录条目模板保持基底：${entry.slug}`);
    }
  });
});

test("CodeBuddy 整轮只调用未声明工具时，纠错续轮同轮改用已声明工具", { timeout: 60_000 }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cb-continuation-"));
  const adapterConfig: GatewayConfig = {
    zcode: false, qoder: false, agy: false, opencodeZen: false,
    host: "127.0.0.1", port: 8320, mountPath: "/v1", prefix: "cliproxy/", codebuddy: true, upstreamOnly: true,
    officialBaseUrl: "https://official.invalid/v1", upstreamBaseUrl: "https://cpa.invalid/v1", catalogPath: path.join(directory, "catalog.json"),
  };
  const inferBodies: Json[] = [];
  let inferCount = 0;
  const sseTurn = (frames: Json[]): Response => new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
  const adapter = withFixtureAdapterHost(adapterConfig, gatewayFixturePaths(directory), () => createCodebuddyAdapter(adapterConfig, {
    cacheDirectory: directory,
    credentialCache: { forProduct: internationalCredential, refresh: () => {}, close: () => {} },
    fetch: async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/v3/config")) return Response.json(configData());
      if (target.endsWith("/v2/chat/completions")) {
        inferBodies.push(JSON.parse(String(init?.body)));
        inferCount += 1;
        if (inferCount === 1) {
          return sseTurn([
            { id: "cb", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "我查一下。" }, finish_reason: null }] },
            { id: "cb", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_bad", function: { name: "tool_functions___exec_command", arguments: '{"q":1}' } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
          ]);
        }
        return sseTurn([
          { id: "cb", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] },
          { id: "cb", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_ok", function: { name: "edit", arguments: '{"path":"a.txt"}' } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
        ]);
      }
      throw new Error(`未模拟的 CodeBuddy 上游调用：${target}`);
    },
  }));
  try {
    await adapter.catalog();
    const response = await adapter.forward(request("codebuddy-intl/gpt-5.6-luna", {
      stream: true,
      input: [{ type: "message", role: "user", content: "查一下" }],
      tools: [{ type: "function", name: "edit", parameters: { type: "object", properties: { path: { type: "string" } } } }],
    }), {
      model: "codebuddy-intl/gpt-5.6-luna",
      stream: true,
      input: [{ type: "message", role: "user", content: "查一下" }],
      tools: [{ type: "function", name: "edit", parameters: { type: "object", properties: { path: { type: "string" } } } }],
    } as unknown as Json);
    assert.equal(response.status, 200);
    const text = await response.text();

    assert.equal(inferBodies.length, 2, "首轮 + 一次纠错续轮");
    const retryMessages = inferBodies[1]!.messages as Json[];
    const assistant = retryMessages.find((message) => Array.isArray(message.tool_calls) && message.tool_calls[0]?.function?.name === "tool_functions___exec_command");
    assert.ok(assistant, "续轮体必须回填被吞调用");
    const tool = retryMessages.find((message) => message.role === "tool");
    assert.ok(tool, "续轮体必须包含纠错工具结果");
    assert.equal(tool.tool_call_id, "call_bad");
    assert.match(String(tool.content), /可用工具：edit/);

    assert.ok(text.includes("\"name\":\"edit\""), "续轮后的合法调用必须外发");
    assert.ok(text.includes("response.completed"), "回合必须正常终结");
    assert.ok(!text.includes("未声明的工具"), "续轮成功不外泄公告");
  } finally {
    adapter.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
