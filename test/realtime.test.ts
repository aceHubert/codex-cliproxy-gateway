import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { managedCodexServiceToml, managedCodexToml } from "../apps/gateway/src/cli.ts";
import { gatewayConfigWarnings } from "../apps/gateway/src/config.ts";
import { createGatewayHandler } from "../apps/gateway/src/gateway-composition.ts";
import { catalogWithCacheFallback } from "../apps/gateway/src/gateway.ts";
import { renderLaunchAgent } from "../apps/gateway/src/launchd.ts";
import { resolvePaths } from "../apps/gateway/src/paths.ts";
import {
  checkFrameRouting,
  DEFAULT_UPSTREAM_DIAL_TIMEOUT_MS,
  loadRealtimeProviderMode,
  proxyRealtimeCall,
  realtimeAccessError,
  realtimeWebSocketHandler,
  realtimeWebSocketTarget,
  resolveUpstreamDialTimeoutMs,
  shortenOverloadRetry,
  shortenOverloadRetryHeaderSeconds,
  shortenOverloadRetrySseBody,
  turnIdFromResponseCreate,
} from "../apps/gateway/src/realtime.ts";
import { websocketLogFile } from "../apps/gateway/src/request-log.ts";
import { ThreadRoutingError, ThreadRoutingState } from "../apps/gateway/src/thread-routing.ts";
import { readRootTomlString, restoreRootTomlKeys } from "../apps/gateway/src/toml.ts";
import { startTestGateway } from "./gateway-start-fixture.ts";
import test from "./host-test.ts";
import { routingPluginFamily } from "./plugin-routing-fixture.ts";
import type { TestContext } from "node:test";
import type { PluginRegistry } from "@agent-proxy/plugin-api";
import type { GatewayConfig, ProcessLogTarget } from "../apps/gateway/src/types.ts";

function config(officialBaseUrl: string): GatewayConfig {
  return {
    zcode: false, codebuddy: false, qoder: false, agy: false, opencodeZen: false,
    host: "127.0.0.1",
    port: 0,
    mountPath: "/v1",
    prefix: "cliproxy/",
    officialBaseUrl,
    upstreamBaseUrl: "http://127.0.0.1:8317/v1",
    catalogPath: "/tmp/missing-catalog.json",
  };
}

function startRealtimeTestGateway(
  context: TestContext,
  gatewayConfig: GatewayConfig,
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "ccp-realtime-gateway-")),
  processLog?: ProcessLogTarget,
) {
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const paths = resolvePaths({ HOME: directory, CODEX_HOME: path.join(directory, "codex") }, directory);
  return startTestGateway({ ...gatewayConfig, catalogPath: paths.catalogFile }, paths, "builtin", { processLog });
}

test("managed config routes Realtime WebSockets through the gateway and restores prior values", () => {
  const source = [
    'openai_base_url = "https://old.example/v1"',
    'model_catalog_json = "/tmp/old.json"',
    'experimental_realtime_ws_base_url = "https://old-ws.example/v1"',
    'experimental_realtime_webrtc_call_base_url = "https://old-call.example/v1"',
    'model = "gpt-test"',
    "",
  ].join("\n");
  const gateway = "http://127.0.0.1:8320/v1";
  const managed = managedCodexToml(source, gateway);
  assert.equal(readRootTomlString(managed, "openai_base_url"), gateway);
  assert.equal(readRootTomlString(managed, "experimental_realtime_ws_base_url"), gateway);
  assert.equal(readRootTomlString(managed, "experimental_realtime_webrtc_call_base_url"), gateway);
  assert.equal(readRootTomlString(managed, "model_catalog_json"), undefined);

  const restored = restoreRootTomlKeys(managed, source, [
    "openai_base_url",
    "model_catalog_json",
    "experimental_realtime_ws_base_url",
    "experimental_realtime_webrtc_call_base_url",
  ]);
  assert.equal(readRootTomlString(restored, "openai_base_url"), "https://old.example/v1");
  assert.equal(readRootTomlString(restored, "model_catalog_json"), "/tmp/old.json");
  assert.equal(
    readRootTomlString(restored, "experimental_realtime_ws_base_url"),
    "https://old-ws.example/v1",
  );
  assert.equal(
    readRootTomlString(restored, "experimental_realtime_webrtc_call_base_url"),
    "https://old-call.example/v1",
  );
  assert.equal(readRootTomlString(restored, "model"), "gpt-test");
});

test("service config refresh preserves model catalog configuration", () => {
  const gateway = "http://127.0.0.1:9000/custom";
  const managed = managedCodexServiceToml([
    'openai_base_url = "https://old.example/v1"',
    'model_catalog_json = "/tmp/keep.json"',
    'model = "gpt-test"',
    "",
  ].join("\n"), gateway);
  assert.equal(readRootTomlString(managed, "openai_base_url"), gateway);
  assert.equal(readRootTomlString(managed, "experimental_realtime_ws_base_url"), gateway);
  assert.equal(readRootTomlString(managed, "experimental_realtime_webrtc_call_base_url"), gateway);
  assert.equal(readRootTomlString(managed, "model_catalog_json"), "/tmp/keep.json");
  assert.equal(readRootTomlString(managed, "model"), "gpt-test");
});

test("Realtime provider mode ignores external profile files", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "realtime-provider-"));
  const configToml = path.join(directory, "config.toml");
  const externalProfile = path.join(directory, "thirdparty.config.toml");
  try {
    fs.writeFileSync(configToml, 'model = "gpt-test"\n');
    assert.equal(loadRealtimeProviderMode(configToml), "builtin");
    fs.writeFileSync(configToml, 'model_provider = "openai"\n');
    assert.equal(loadRealtimeProviderMode(configToml), "configured");
    fs.writeFileSync(configToml, '[profiles.work]\nmodel_provider = "custom"\n');
    assert.equal(loadRealtimeProviderMode(configToml), "configured");
    fs.writeFileSync(configToml, 'model = "gpt-test"\n');
    fs.writeFileSync(externalProfile, 'model_provider = "thirdparty"\n');
    assert.equal(loadRealtimeProviderMode(configToml), "builtin");
    fs.rmSync(externalProfile);
    fs.writeFileSync(configToml, 'model_provider = [\n');
    assert.equal(loadRealtimeProviderMode(configToml), "invalid");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("launchd preserves custom CODEX_HOME for the provider snapshot", () => {
  const plist = renderLaunchAgent({
    bunPath: "/opt/bun",
    cliPath: "/opt/codex-cliproxy",
    configPath: "/tmp/gateway.json",
    codexHome: "/tmp/codex<&>",
    logPath: "/tmp/gateway.log",
    label: "agent-proxy-gateway",
  });
  assert.match(plist, /<key>CODEX_HOME<\/key>/);
  assert.match(plist, /<string>\/tmp\/codex&lt;&amp;&gt;<\/string>/);
  assert.doesNotMatch(plist, /CODEX_CLIPROXY_HOME/);
  // stdout 与 stderr 合并到同一个进程日志：不再有独立的 gateway.error.log。
  assert.equal(plist.match(/<key>Standard(?:Out|Error)Path<\/key>\n  <string>\/tmp\/gateway\.log<\/string>/g)?.length, 2);
});

test("ChatGPT call-create converts multipart to backend JSON and preserves protocol headers", async () => {
  const originalFetch = globalThis.fetch;
  let captured: { url: string; init: RequestInit } | undefined;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    captured = { url: String(url), init: init || {} };
    return new Response("answer-sdp", {
      status: 201,
      headers: {
        "content-type": "application/sdp",
        location: "/v1/live/rtc_test",
      },
    });
  }) as unknown as typeof fetch;
  const form = new FormData();
  form.set("sdp", "offer-sdp");
  form.set("session", JSON.stringify({ id: "remove-me", model: "gpt-realtime" }));
  try {
    const response = await proxyRealtimeCall(new Request("http://127.0.0.1:8320/v1/live?trace=1", {
      method: "POST",
      headers: {
        authorization: "Bearer oauth",
        "chatgpt-account-id": "account",
        "openai-alpha": "quicksilver=v2",
        "x-oai-attestation": "attestation",
      },
      body: form,
    }), config("https://chatgpt.com/backend-api/codex"), "builtin");

    assert.ok(captured);
    const url = new URL(captured.url);
    assert.equal(url.pathname, "/backend-api/codex/realtime/calls");
    assert.equal(url.searchParams.get("trace"), "1");
    assert.equal(url.searchParams.get("intent"), "quicksilver");
    assert.equal(url.searchParams.get("architecture"), "avas");
    assert.deepEqual(JSON.parse(String(captured.init.body)), {
      sdp: "offer-sdp",
      session: { model: "gpt-realtime" },
    });
    const headers = new Headers(captured.init.headers);
    assert.equal(headers.get("authorization"), "Bearer oauth");
    assert.equal(headers.get("chatgpt-account-id"), "account");
    assert.equal(headers.get("x-oai-attestation"), "attestation");
    assert.equal(headers.get("content-type"), "application/json");
    assert.equal(response.status, 201);
    assert.equal(response.headers.get("location"), "/v1/live/rtc_test");
    assert.equal(await response.text(), "answer-sdp");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OpenAI Frameless call-create keeps multipart and does not add AVAS query parameters", async () => {
  const originalFetch = globalThis.fetch;
  let captured: { url: string; init: RequestInit } | undefined;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    captured = { url: String(url), init: init || {} };
    return new Response("answer");
  }) as unknown as typeof fetch;
  const form = new FormData();
  form.set("sdp", "offer");
  form.set("session", "{}");
  try {
    await proxyRealtimeCall(new Request("http://127.0.0.1:8320/v1/live?model=gpt-realtime", {
      method: "POST",
      headers: { authorization: "Bearer api-key" },
      body: form,
    }), config("https://api.openai.com/v1"), "builtin");
    assert.ok(captured);
    const url = new URL(captured.url);
    assert.equal(url.pathname, "/v1/live");
    assert.equal(url.searchParams.get("model"), "gpt-realtime");
    assert.equal(url.searchParams.has("intent"), false);
    assert.equal(url.searchParams.has("architecture"), false);
    assert.match(new Headers(captured.init.headers).get("content-type") || "", /^multipart\/form-data/);
    assert.match(Buffer.from(captured.init.body as ArrayBuffer).toString("utf8"), /offer/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OpenAI AVAS call-create adds required query parameters", async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  globalThis.fetch = (async (url: string | URL | Request) => {
    capturedUrl = String(url);
    return new Response("answer");
  }) as unknown as typeof fetch;
  const form = new FormData();
  form.set("sdp", "offer");
  form.set("session", "{}");
  try {
    await proxyRealtimeCall(new Request("http://127.0.0.1:8320/v1/realtime/calls?trace=1", {
      method: "POST",
      headers: { authorization: "Bearer api-key" },
      body: form,
    }), config("https://api.openai.com/v1"), "builtin");
    const url = new URL(capturedUrl);
    assert.equal(url.pathname, "/v1/realtime/calls");
    assert.equal(url.searchParams.get("trace"), "1");
    assert.equal(url.searchParams.get("intent"), "quicksilver");
    assert.equal(url.searchParams.get("architecture"), "avas");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ChatGPT legacy application/sdp call-create remains raw", async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  let captured: RequestInit | undefined;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(url);
    captured = init;
    return new Response("answer");
  }) as unknown as typeof fetch;
  try {
    await proxyRealtimeCall(new Request("http://127.0.0.1:8320/v1/realtime/calls", {
      method: "POST",
      headers: {
        authorization: "Bearer oauth",
        "chatgpt-account-id": "account",
        "content-type": "application/sdp",
      },
      body: "offer-sdp",
    }), config("https://chatgpt.com/backend-api/codex"), "builtin");
    const url = new URL(capturedUrl);
    assert.equal(url.searchParams.has("intent"), false);
    assert.equal(url.searchParams.has("architecture"), false);
    assert.equal(new Headers(captured?.headers).get("content-type"), "application/sdp");
    assert.equal(Buffer.from(captured?.body as ArrayBuffer).toString("utf8"), "offer-sdp");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("built-in API key requests bypass the ChatGPT backend", async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  let capturedAuthorization = "";
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(url);
    capturedAuthorization = new Headers(init?.headers).get("authorization") || "";
    return new Response("answer");
  }) as unknown as typeof fetch;
  const form = new FormData();
  form.set("sdp", "offer");
  form.set("session", "{}");
  try {
    await proxyRealtimeCall(new Request("http://127.0.0.1:8320/v1/live", {
      method: "POST",
      headers: { authorization: "Bearer official-api-key" },
      body: form,
    }), config("https://chatgpt.com/backend-api/codex"), "builtin");
    assert.equal(capturedUrl, "https://api.openai.com/v1/live");
    assert.equal(capturedAuthorization, "Bearer official-api-key");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Realtime access fails closed before forwarding third-party or missing credentials", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    return new Response("unexpected");
  }) as unknown as typeof fetch;
  try {
    const configured = await proxyRealtimeCall(new Request("http://127.0.0.1:8320/v1/live", {
      method: "POST",
      headers: { authorization: "Bearer third-party" },
      body: "offer",
    }), config("https://chatgpt.com/backend-api/codex"), "configured");
    const invalid = await proxyRealtimeCall(new Request("http://127.0.0.1:8320/v1/live", {
      method: "POST",
      headers: { authorization: "Bearer token" },
      body: "offer",
    }), config("https://chatgpt.com/backend-api/codex"), "invalid");
    const missing = await proxyRealtimeCall(new Request("http://127.0.0.1:8320/v1/live", {
      method: "POST",
      body: "offer",
    }), config("https://chatgpt.com/backend-api/codex"), "builtin");
    assert.equal(configured.status, 400);
    assert.equal(invalid.status, 503);
    assert.equal(missing.status, 401);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Realtime authorization is copied from each HTTP request and WebSocket handshake", async () => {
  const originalFetch = globalThis.fetch;
  const authorizations: string[] = [];
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    authorizations.push(new Headers(init?.headers).get("authorization") || "");
    return new Response("answer");
  }) as unknown as typeof fetch;
  try {
    for (const token of ["first", "second"]) {
      await proxyRealtimeCall(new Request("http://127.0.0.1:8320/v1/realtime/calls", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/sdp",
        },
        body: "offer",
      }), config("https://api.openai.com/v1"), "builtin");
    }
    assert.deepEqual(authorizations, ["Bearer first", "Bearer second"]);

    const first = realtimeWebSocketTarget(new Request("http://127.0.0.1:8320/v1/realtime", {
      headers: { upgrade: "websocket", authorization: "Bearer first" },
    }), config("https://api.openai.com/v1"));
    const second = realtimeWebSocketTarget(new Request("http://127.0.0.1:8320/v1/realtime", {
      headers: { upgrade: "websocket", authorization: "Bearer second" },
    }), config("https://api.openai.com/v1"));
    assert.equal(first?.headers.authorization, "Bearer first");
    assert.equal(second?.headers.authorization, "Bearer second");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Realtime WebSocket access uses the same provider and authorization guard", () => {
  const request = new Request("http://127.0.0.1:8320/v1/realtime", {
    headers: { upgrade: "websocket", authorization: "Bearer third-party" },
  });
  assert.equal(realtimeAccessError(request, "configured")?.status, 400);
  assert.equal(realtimeAccessError(request, "invalid")?.status, 503);
  assert.equal(realtimeAccessError(new Request(request.url), "builtin")?.status, 401);
  assert.equal(realtimeAccessError(request, "builtin"), null);
});

test("gateway HTTP routing enforces the cached Realtime provider mode", async () => {
  const configuredHandler = createGatewayHandler(
    config("https://chatgpt.com/backend-api/codex"),
    "",
    "configured",
  );
  const request = () => new Request("http://127.0.0.1:8320/v1/live", {
    method: "POST",
    headers: { authorization: "Bearer third-party" },
    body: "offer",
  });
  assert.equal((await configuredHandler(request())).status, 400);
  assert.equal((await createGatewayHandler(
    config("https://chatgpt.com/backend-api/codex"),
    "",
  )(request())).status, 503);
});

test("Realtime WebSocket targets distinguish normal connections and sidebands", () => {
  const headers = {
    upgrade: "websocket",
    authorization: "Bearer token",
    "chatgpt-account-id": "account",
    "x-oai-attestation": "attestation",
    originator: "codex_work_desktop",
    host: "malicious.example",
    "sec-websocket-key": "client-generated",
    cookie: "secret",
  };
  // 官方上游已写死为常量：oauth 会话一律指向 chatgpt.com/backend-api/codex。
  const backend = config("https://chatgpt.com/backend-api/codex");

  const backendNormal = realtimeWebSocketTarget(new Request(
    "http://127.0.0.1:8320/v1/live?model=gpt-realtime",
    { headers },
  ), backend);
  assert.equal(backendNormal?.url, "wss://chatgpt.com/backend-api/codex?model=gpt-realtime");

  const apiNormal = realtimeWebSocketTarget(new Request(
    "http://127.0.0.1:8320/v1/realtime?model=gpt-realtime",
    { headers },
  ), backend);
  assert.equal(apiNormal?.url, "wss://chatgpt.com/backend-api/codex?model=gpt-realtime");

  const framelessSideband = realtimeWebSocketTarget(new Request(
    "http://127.0.0.1:8320/v1/live/rtc_test",
    { headers },
  ), backend);
  assert.equal(framelessSideband?.url, "wss://api.openai.com/v1/live/rtc_test");

  const v1Sideband = realtimeWebSocketTarget(new Request(
    "http://127.0.0.1:8320/v1/realtime?call_id=rtc_test",
    { headers },
  ), backend);
  assert.equal(v1Sideband?.url, "wss://api.openai.com/v1/realtime?call_id=rtc_test");
  // 转发改为黑名单式：除 hop-by-hop 与握手头外一律透传，避免上游新增头时被静默丢弃。
  // cookie 属于 end-to-end 头，HTTP 路径的 copyRequestHeaders 本来也透传，两条链路保持一致；
  // 它在日志里由 SENSITIVE_HEADERS 遮蔽，不会落盘。
  assert.deepEqual(framelessSideband?.headers, {
    authorization: "Bearer token",
    "chatgpt-account-id": "account",
    cookie: "secret",
    originator: "codex_work_desktop",
    "x-oai-attestation": "attestation",
  });
});

test("WebSocket bridge forwards client close code and reason to the upstream socket", () => {
  let forwarded: { code: number; reason: string } | undefined;
  const upstream = {
    readyState: WebSocket.OPEN,
    close(code: number, reason: string) { forwarded = { code, reason }; },
  } as unknown as WebSocket;
  const socket = {
    data: { url: "ws://example.invalid", headers: {}, upstream, queue: [], queuedBytes: 0 },
  } as unknown as Bun.ServerWebSocket<import("../apps/gateway/src/realtime.ts").RealtimeSocketData>;
  realtimeWebSocketHandler.close?.(socket, 4001, "client-done");
  assert.deepEqual(forwarded, { code: 4001, reason: "client-done" });
});

test("frame routing guards against Codex reusing one socket across upstreams", () => {
  // 实测 Codex 会复用同一条连接达 88 秒并在其上切换模型，握手时选定的上游会失配。
  assert.deepEqual(
    checkFrameRouting('{"type":"response.create","model":"gpt-5.6-luna"}', "official", "cliproxy/", routingPluginFamily),
    { kind: "forward", frame: '{"type":"response.create","model":"gpt-5.6-luna"}' },
    "official frame on an official socket passes through untouched",
  );
  assert.deepEqual(
    checkFrameRouting('{"type":"response.create","model":"cliproxy/gpt-5.6-luna"}', "official", "cliproxy/", routingPluginFamily),
    { kind: "reconnect" },
    "cliproxy frame on an official socket must trigger a reconnect, not reach the ChatGPT backend",
  );
  assert.deepEqual(
    checkFrameRouting('{"type":"response.create","model":"gpt-5.6-luna"}', "cliproxy", "cliproxy/", routingPluginFamily),
    { kind: "reconnect" },
    "an independent root choosing an official model leaves the CPA connection",
  );

  // 前缀是网关加的，CLIProxy 模型表里没有，必须与 HTTP 路径一样剥掉。
  const stripped = checkFrameRouting(
    '{"type":"response.create","model":"cliproxy/gpt-5.6-luna","input":[]}',
    "cliproxy",
    "cliproxy/", routingPluginFamily,
  );
  assert.ok(stripped.kind === "forward");
  assert.deepEqual(JSON.parse(stripped.frame), {
    type: "response.create",
    model: "gpt-5.6-luna",
    input: [],
  });

  // 无 model 字段的控制帧与非 JSON 帧原样透传。
  assert.deepEqual(
    checkFrameRouting('{"type":"response.cancel"}', "cliproxy", "cliproxy/", routingPluginFamily),
    { kind: "forward", frame: '{"type":"response.cancel"}' },
  );
  assert.deepEqual(
    checkFrameRouting("not json at all", "official", "cliproxy/", routingPluginFamily),
    { kind: "forward", frame: "not json at all" },
  );
  assert.deepEqual(
    checkFrameRouting('{"type":"response.create","model":"gpt-5.6-sol"}', "cliproxy", "", routingPluginFamily),
    { kind: "forward", frame: '{"type":"response.create","model":"gpt-5.6-sol"}' },
    "upstream-only sockets forward every model without route switching",
  );
});

test("HTTP-only model families are refused locally on every bridged socket", () => {
  // 2026-09-21 事故：official 预热桥上发 codebuddy-cn/* 帧被原样透传到 ChatGPT 后端，
  // 由后端回 400 "model is not supported when using Codex with a ChatGPT account"。
  assert.deepEqual(
    checkFrameRouting('{"type":"response.create","model":"codebuddy-cn/hy4-preview-f"}', "official", "cliproxy/", routingPluginFamily),
    { kind: "reject", model: "codebuddy-cn/hy4-preview-f", family: "codebuddy" },
    "codebuddy frame on an official socket must never reach the ChatGPT backend",
  );
  assert.deepEqual(
    checkFrameRouting('{"type":"response.create","model":"codebuddy-intl/gpt-5.6-sol"}', "official", "cliproxy/", routingPluginFamily),
    { kind: "reject", model: "codebuddy-intl/gpt-5.6-sol", family: "codebuddy" },
  );
  assert.deepEqual(
    checkFrameRouting('{"type":"response.create","model":"workbuddy-intl/auto"}', "cliproxy", "cliproxy/", routingPluginFamily),
    { kind: "reject", model: "workbuddy-intl/auto", family: "codebuddy" },
    "HTTP-only frames must not leak to the CLIProxy upstream either",
  );
  assert.deepEqual(
    checkFrameRouting('{"type":"response.create","model":"agy/gemini-3.8-flash-high"}', "official", "cliproxy/", routingPluginFamily),
    { kind: "reject", model: "agy/gemini-3.8-flash-high", family: "agy" },
    "agy frame on an official socket must never reach the ChatGPT backend",
  );
  assert.deepEqual(
    checkFrameRouting('{"type":"response.create","model":"agy/gemini-3.8-flash-high"}', "cliproxy", "cliproxy/", routingPluginFamily),
    { kind: "reject", model: "agy/gemini-3.8-flash-high", family: "agy" },
    "agy frame must not leak to the CLIProxy upstream either",
  );
  assert.deepEqual(
    checkFrameRouting('{"type":"response.create","model":"opencode-zen/nemotron-3.5-lightning-free"}', "official", "cliproxy/", routingPluginFamily),
    { kind: "reject", model: "opencode-zen/nemotron-3.5-lightning-free", family: "opencode-zen" },
    "opencode-zen frame on an official socket must never reach the ChatGPT backend",
  );
  assert.deepEqual(
    checkFrameRouting('{"type":"response.create","model":"OPENCODE-ZEN/exo-free"}', "cliproxy", "cliproxy/", routingPluginFamily),
    { kind: "reconnect" },
    "插件模式区分大小写，大写裸模型按独立根的官方路由处理",
  );
  assert.deepEqual(
    checkFrameRouting('{"type":"response.create","model":"codebuddy/deepseek-v4.1-flash"}', "official", "cliproxy/", routingPluginFamily),
    { kind: "reject", model: "codebuddy/deepseek-v4.1-flash", family: "codebuddy" },
    "legacy region-less codebuddy/ slugs are refused as well",
  );
  assert.deepEqual(
    checkFrameRouting('{"type":"response.create","model":"zcode/glm-5.3"}', "official", "cliproxy/", routingPluginFamily),
    { kind: "reject", model: "zcode/glm-5.3", family: "zcode" },
  );
  assert.deepEqual(
    checkFrameRouting('{"type":"response.create","model":"CODEBUDDY-CN/hy4-preview-f"}', "official", "cliproxy/", routingPluginFamily),
    { kind: "forward", frame: '{"type":"response.create","model":"CODEBUDDY-CN/hy4-preview-f"}' },
    "插件模式区分大小写，大写模型不属于已注册命名空间",
  );
  // upstream-only 纯转发是纯管道，不做帧路由（既有设计）：空 prefix 整体跳过。
  assert.deepEqual(
    checkFrameRouting('{"type":"response.create","model":"codebuddy-cn/hy4-preview-f"}', "cliproxy", "", routingPluginFamily),
    { kind: "reject", model: "codebuddy-cn/hy4-preview-f", family: "codebuddy" },
    "reserved HTTP-only namespaces are intercepted even in upstream-only mode",
  );
});

test("HTTP-only frames close the bridge for HTTPS/SSE negotiation and never reach upstream", () => {
  const sentToUpstream: unknown[] = [];
  const sentToClient: string[] = [];
  const clientClosed: Array<{ code: number; reason: string }> = [];
  const upstreamClosed: Array<{ code: number; reason: string }> = [];
  const upstream = {
    readyState: WebSocket.OPEN,
    send(frame: unknown) { sentToUpstream.push(frame); },
    close(code: number, reason: string) { upstreamClosed.push({ code, reason }); },
  } as unknown as WebSocket;
  const processDir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-frame-guard-"));
  const processLog = path.join(processDir, "gateway.log");
  const socket = {
    readyState: WebSocket.OPEN,
    send(frame: string) { sentToClient.push(frame); },
    close(code: number, reason: string) { clientClosed.push({ code, reason }); },
    data: {
      url: "wss://chatgpt.com/backend-api/codex/responses",
      clientUrl: "/v1/responses",
      requestTime: "2026-09-21 11:51:25.551",
      headers: {},
      upstream,
      queue: [],
      queuedBytes: 0,
      routeKind: "official",
      prefix: "cliproxy/",
      log: { processLog: { file: processLog, maxBytes: 0 } },
      pluginModelFamily: routingPluginFamily,
    },
  } as unknown as Bun.ServerWebSocket<import("../apps/gateway/src/realtime.ts").RealtimeSocketData>;
  try {
    realtimeWebSocketHandler.message?.(
      socket,
      '{"type":"response.create","model":"codebuddy-cn/hy4-preview-f","input":[]}',
    );
    assert.equal(sentToUpstream.length, 0, "the frame must not be forwarded to the pinned upstream");
    assert.deepEqual(clientClosed, [{
      code: 1012,
      reason: "Model requires HTTPS/SSE; reconnect to negotiate",
    }]);
    assert.deepEqual(upstreamClosed, [{
      code: 1000,
      reason: "HTTP-only model requires HTTPS/SSE",
    }]);
    assert.equal(sentToClient.length, 0, "the bridge must close instead of forwarding a synthetic error");
    // 拒绝必须 surfaced 到 gateway.log：事故当时只能翻 ws 会话日志才能发现。
    const logged = fs.readFileSync(processLog, "utf8");
    assert.match(logged, /Refused codebuddy model 'codebuddy-cn\/hy4-preview-f' on official WebSocket bridge/);
    assert.match(logged, /closed for HTTPS\/SSE negotiation/);
  } finally {
    fs.rmSync(processDir, { recursive: true, force: true });
  }
});

test("turn id extraction reads every metadata location Codex Desktop writes", () => {
  // Codex Desktop 把 turn_id 冗余在 client_metadata 与内嵌 x-codex-turn-metadata 字符串两处。
  const frame = JSON.stringify({
    type: "response.create",
    model: "cliproxy/gpt-5.6-luna",
    client_metadata: { turn_id: "turn-from-client-metadata", thread_id: "thread-1" },
  });
  assert.equal(turnIdFromResponseCreate(frame), "turn-from-client-metadata");

  const embedded = JSON.stringify({
    type: "response.create",
    model: "gpt-5.6-luna",
    "x-codex-turn-metadata": JSON.stringify({
      session_id: "thread-1",
      turn_id: "turn-from-embedded-metadata",
    }),
  });
  assert.equal(turnIdFromResponseCreate(embedded), "turn-from-embedded-metadata");
});

test("turn id extraction tolerates frames without usable metadata", () => {
  assert.equal(turnIdFromResponseCreate('{"type":"response.cancel"}'), undefined);
  assert.equal(turnIdFromResponseCreate("not json"), undefined);
  assert.equal(turnIdFromResponseCreate('{"type":"response.create","client_metadata":{}}'), undefined);
  assert.equal(
    turnIdFromResponseCreate('{"type":"response.create","client_metadata":{"turn_id":""}}'),
    undefined,
  );
  assert.equal(
    turnIdFromResponseCreate('{"type":"response.create","client_metadata":{"turn_id":42}}'),
    undefined,
  );
});

test("bridged cliproxy sockets record turn ids for image request routing", () => {
  const noted: string[] = [];
  const sent: string[] = [];
  const upstream = {
    readyState: WebSocket.OPEN,
    send(frame: string) { sent.push(frame); },
    close() {},
  } as unknown as WebSocket;
  const socket = {
    data: {
      url: "wss://cliproxy.example/v1/responses",
      headers: {},
      upstream,
      queue: [],
      queuedBytes: 0,
      routeKind: "cliproxy" as const,
      prefix: "cliproxy/",
      resolveFrameRoute: () => "cliproxy" as const,
      noteTurnId: (turnId: string) => noted.push(turnId),
    },
  } as unknown as Bun.ServerWebSocket<import("../apps/gateway/src/realtime.ts").RealtimeSocketData>;
  realtimeWebSocketHandler.message?.(socket, JSON.stringify({
    type: "response.create",
    model: "cliproxy/gpt-5.6-luna",
    client_metadata: { turn_id: "turn-image" },
  }));
  assert.deepEqual(noted, ["turn-image"]);
  // turn 帧照常剥前缀转发，钩子不改变帧内容。
  assert.equal(JSON.parse(sent[0]).model, "gpt-5.6-luna");

  realtimeWebSocketHandler.message?.(socket, JSON.stringify({
    type: "response.create",
    model: "gpt-5.6-luna",
    client_metadata: { turn_id: "turn-official-thread" },
  }));
  // 继承 CPA 的子线程裸模型帧仍走 CPA，turn 一并记录。
  assert.deepEqual(noted, ["turn-image", "turn-official-thread"]);

  realtimeWebSocketHandler.message?.(socket, JSON.stringify({ type: "response.cancel" }));
  assert.equal(noted.length, 2, "control frames carry no turn id");
});

test("WebSocket bridge records lifecycle events into the live route log", () => {
  const logHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-realtime-ws-log-"));
  const logDir = path.join(logHome, "logs");
  try {
    const upstream = {
      readyState: WebSocket.OPEN,
      send() {},
      close() {},
    } as unknown as WebSocket;
    const socket = {
      data: {
        url: "wss://api.openai.com/v1/live/rtc_test",
        headers: {},
        upstream,
        queue: [],
        queuedBytes: 0,
        log: { dir: logDir, maxLogs: 0 },
        logFile: websocketLogFile("v1-live", "01a01960-3a52-7311-9258-f9144ad58b65"),
      },
    } as unknown as Bun.ServerWebSocket<import("../apps/gateway/src/realtime.ts").RealtimeSocketData>;

    realtimeWebSocketHandler.message?.(socket, '{"type":"session.update"}');
    realtimeWebSocketHandler.close?.(socket, 1006, "");

    // 整条会话聚合到一个文件：文件名带 ws 传输标识与 session-id。
    const file = fs.readdirSync(logDir).find((name) => name === "cliproxy-v1-live-ws-01a01960-3a52-7311-9258-f9144ad58b65.log");
    assert.ok(file, `expected a live log, found: ${fs.readdirSync(logDir).join(", ") || "(empty)"}`);
    const log = fs.readFileSync(path.join(logDir, file), "utf8");
    assert.match(log, /\[realtime\] ws-send wss:\/\/api\.openai\.com\/v1\/live\/rtc_test \{"type":"session\.update"\}/);
    // 1006 是排查 sideband 静默挂起的关键信号，必须落盘。
    assert.match(log, /\[realtime\] ws-client-close .*"code":1006/);
  } finally {
    fs.rmSync(logHome, { recursive: true, force: true });
  }
});

test("closing a WebSocket session releases its log file for retention", () => {
  // 会话期间该文件被登记为"正在写入"，连接关闭必须释放，否则它会永远躲过 maxRequestLogs。
  let released = 0;
  const upstream = {
    readyState: WebSocket.OPEN,
    send() {},
    close() {},
  } as unknown as WebSocket;
  const socket = {
    data: {
      url: "wss://api.openai.com/v1/live/rtc_test",
      headers: {},
      upstream,
      queue: [],
      queuedBytes: 0,
      releaseLog: () => { released += 1; },
    },
  } as unknown as Bun.ServerWebSocket<import("../apps/gateway/src/realtime.ts").RealtimeSocketData>;

  realtimeWebSocketHandler.close?.(socket, 1000, "done");

  assert.equal(released, 1);
});

test("route mismatch closes downstream 1012 without sending the frame upstream", () => {
  const sent: unknown[] = [];
  let upstreamClosed: { code: number; reason: string } | undefined;
  const upstream = {
    readyState: WebSocket.OPEN,
    send(frame: unknown) { sent.push(frame); },
    close(code: number, reason: string) { upstreamClosed = { code, reason }; },
  } as unknown as WebSocket;
  const downstreamClosed: Array<{ code: number; reason: string }> = [];
  let pinned = 0;
  const socket = {
    data: {
      url: "wss://official.example/v1/responses",
      headers: {},
      upstream,
      queue: [],
      queuedBytes: 0,
      routeKind: "official",
      prefix: "cliproxy/",
      resolveFrameRoute() { pinned += 1; return "cliproxy"; },
    },
    close(code: number, reason: string) { downstreamClosed.push({ code, reason }); },
  } as unknown as Bun.ServerWebSocket<import("../apps/gateway/src/realtime.ts").RealtimeSocketData>;

  realtimeWebSocketHandler.message?.(
    socket,
    '{"type":"response.create","model":"cliproxy/gpt-5.6-luna"}',
  );

  assert.deepEqual(sent, []);
  assert.equal(pinned, 1);
  assert.deepEqual(downstreamClosed, [{ code: 1012, reason: "Model routing changed; reconnect required" }]);
  assert.deepEqual(upstreamClosed, { code: 1000, reason: "Model routing changed" });
});

test("CPA 子线程的裸模型帧继续跟随父会话上游", () => {
  const sent: unknown[] = [];
  const upstream = {
    readyState: WebSocket.OPEN,
    send(frame: unknown) { sent.push(frame); },
    close() { throw new Error("CPA title frame must not close the upstream"); },
  } as unknown as WebSocket;
  const socket = {
    data: {
      url: "wss://cliproxy.example/v1/responses",
      headers: {},
      upstream,
      queue: [],
      queuedBytes: 0,
      routeKind: "cliproxy",
      prefix: "cliproxy/",
      resolveFrameRoute() { return "cliproxy"; },
    },
    close() { throw new Error("CPA title frame must not close the downstream"); },
  } as unknown as Bun.ServerWebSocket<import("../apps/gateway/src/realtime.ts").RealtimeSocketData>;
  const frame = '{"type":"response.create","model":"gpt-5.6-luna","input":[]}';

  realtimeWebSocketHandler.message?.(socket, frame);

  assert.deepEqual(sent, [frame]);
});

test("根会话反向切换只关闭一次，不向旧上游发送任何冲突帧", () => {
  const state = new ThreadRoutingState(["root"]);
  const sent: unknown[] = [];
  const downstreamClosed: number[] = [];
  const upstreamClosed: number[] = [];
  const socket = {
    data: {
      url: "wss://proxy.invalid/v1/responses", headers: {}, queue: [], queuedBytes: 0,
      routeKind: "cliproxy", prefix: "cliproxy/",
      upstream: { readyState: WebSocket.OPEN, send: (frame: unknown) => sent.push(frame),
        close: (code: number) => upstreamClosed.push(code) },
      resolveFrameRoute(model: string, confirmed: boolean) {
        return state.resolve("root", undefined, model.startsWith("cliproxy/") ? "cliproxy" : "official", confirmed)!;
      },
    },
    close: (code: number) => downstreamClosed.push(code),
  } as unknown as Bun.ServerWebSocket<import("../apps/gateway/src/realtime.ts").RealtimeSocketData>;
  const frame = JSON.stringify({ type: "response.create", model: "gpt-official" });
  realtimeWebSocketHandler.message?.(socket, frame);
  realtimeWebSocketHandler.message?.(socket, frame);
  assert.deepEqual(sent, []);
  assert.deepEqual(downstreamClosed, [1012]);
  assert.deepEqual(upstreamClosed, [1000]);
  assert.equal(state.get("root"), "official");
});

test("动态子线程在父路由变化后重连，预热帧与控制帧不修改根选择", () => {
  const state = new ThreadRoutingState(["root"]);
  state.resolve("child", "root", "official", false);
  const resolve = (model: string, confirmed: boolean) => state.resolve(
    "child", undefined, model.startsWith("cliproxy/") ? "cliproxy" : "official", confirmed,
  )!;
  const frame = '{"type":"response.create","model":"gpt-helper"}';
  assert.deepEqual(checkFrameRouting(frame, "cliproxy", "cliproxy/", routingPluginFamily, resolve), { kind: "forward", frame });
  assert.equal(state.get("root"), "cliproxy");
  state.resolve("root", undefined, "official", true);
  assert.deepEqual(checkFrameRouting(frame, "cliproxy", "cliproxy/", routingPluginFamily, resolve), { kind: "reconnect" });
  state.resolve("root", undefined, "cliproxy", true);
  assert.deepEqual(checkFrameRouting(frame, "official", "cliproxy/", routingPluginFamily, resolve), { kind: "reconnect" });

  const rootResolve = (model: string, confirmed: boolean) => state.resolve(
    "root", undefined, model.startsWith("cliproxy/") ? "cliproxy" : "official", confirmed,
  )!;
  const prewarm = '{"type":"response.create","model":"gpt-old-default","generate":false}';
  assert.deepEqual(checkFrameRouting(prewarm, "cliproxy", "cliproxy/", routingPluginFamily, rootResolve),
    { kind: "forward", frame: prewarm });
  const control = '{"type":"response.cancel","model":"gpt-old-default"}';
  assert.deepEqual(checkFrameRouting(control, "cliproxy", "cliproxy/", routingPluginFamily,
    () => { throw new Error("控制帧不得重新选路"); }), { kind: "forward", frame: control });
  assert.equal(state.get("root"), "cliproxy");
});

test("父路由暂不可用时 WS 不转发请求并要求客户端重试", () => {
  const sent: unknown[] = [];
  const closed: number[] = [];
  const socket = {
    data: {
      url: "wss://proxy.invalid/v1/responses", headers: {}, queue: [], queuedBytes: 0,
      routeKind: "cliproxy", prefix: "cliproxy/",
      upstream: { readyState: WebSocket.OPEN, send: (frame: unknown) => sent.push(frame), close() {} },
      resolveFrameRoute() { throw new ThreadRoutingError("父路由尚未就绪"); },
    },
    close: (code: number) => closed.push(code),
  } as unknown as Bun.ServerWebSocket<import("../apps/gateway/src/realtime.ts").RealtimeSocketData>;
  realtimeWebSocketHandler.message?.(socket, '{"type":"response.create","model":"gpt-helper"}');
  assert.deepEqual(sent, []);
  assert.deepEqual(closed, [1012]);
});

test("真实 WS 桥双向重连并让已有子线程跟随根路由，旧握手 hint 不覆盖新选择", { timeout: 15_000 }, async (context) => {
  const OriginalWebSocket = globalThis.WebSocket;
  const connections: Array<{ kind: string; headers: Headers }> = [];
  const received: Array<{ kind: string; model: string }> = [];
  const upstream = (kind: string) => Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request, server) {
      connections.push({ kind, headers: request.headers });
      if (server.upgrade(request)) return;
      return new Response("upgrade failed", { status: 400 });
    },
    websocket: { message(ws, message) {
      const frame = String(message);
      received.push({ kind, model: (JSON.parse(frame) as { model: string }).model });
      ws.send(frame);
    } },
  });
  const official = upstream("official");
  const cpa = upstream("cliproxy");
  // 将生产固定官方地址映射到本地替身，测试不发起任何真实官方请求。
  globalThis.WebSocket = new Proxy(OriginalWebSocket, {
    construct(target, argumentsList) {
      const address = new URL(String(argumentsList[0]));
      if (address.hostname === "chatgpt.com") {
        address.protocol = "ws:";
        address.host = new URL(official.url).host;
      } else if (address.hostname !== "127.0.0.1") {
        throw new Error("集成测试只允许本地 WebSocket");
      }
      return Reflect.construct(target, [address.href, ...argumentsList.slice(1)]);
    },
  });
  const gateway = startRealtimeTestGateway(context, { ...config("https://chatgpt.com/backend-api/codex"), upstreamBaseUrl: `${cpa.url}v1` });
  const address = new URL("/v1/responses", gateway.url);
  address.protocol = "ws:";
  const Client = OriginalWebSocket as unknown as new (url: URL, options: Bun.WebSocketOptions) => WebSocket;
  const clients: WebSocket[] = [];
  const connect = async (thread: string | undefined, model: string | undefined, parent?: string) => {
    const headers: Record<string, string> = { authorization: "Bearer official-oauth", "chatgpt-account-id": "test-account" };
    if (thread) headers["thread-id"] = thread;
    if (model) headers["x-codex-routing-hint"] = `model=${model}`;
    if (parent) headers["x-codex-parent-thread-id"] = parent;
    const client = new Client(address, { headers });
    clients.push(client);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("本地客户端握手超时")), 2_000);
      client.onopen = () => { clearTimeout(timer); resolve(); };
      client.onerror = () => { clearTimeout(timer); reject(new Error("本地客户端握手失败")); };
    });
    return client;
  };
  const exchange = (client: WebSocket, model: string, closed: boolean) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("本地客户端响应超时")), 2_000);
    const finish = (error?: Error) => { clearTimeout(timer); if (error) reject(error); else resolve(); };
    client.onmessage = () => finish(closed ? new Error("冲突帧被旧上游接收") : undefined);
    client.onclose = (event) => finish(closed && event.code === 1012 ? undefined : new Error(`意外关闭 ${event.code}`));
    client.onerror = () => finish(new Error("本地客户端通信失败"));
    client.send(JSON.stringify({ type: "response.create", model, input: [] }));
  });
  try {
    const unknownRoot = await connect("new-root-without-hint", undefined);
    assert.equal(connections.at(-1)?.kind, "official");
    unknownRoot.close();
    let root = await connect("root-local", "cliproxy/model");
    let child = await connect("child-local", "gpt-helper", "root-local");
    const anonymousChild = await connect(undefined, "gpt-helper", "root-local");
    await exchange(child, "gpt-helper", false);
    await exchange(root, "gpt-official", true);
    assert.equal(received.some((frame) => frame.kind === "cliproxy" && frame.model === "gpt-official"), false);
    root = await connect("root-local", "cliproxy/old-default");
    assert.equal(connections.at(-1)?.kind, "official");
    assert.equal(connections.at(-1)?.headers.get("authorization"), "Bearer official-oauth");
    assert.equal(connections.at(-1)?.headers.get("chatgpt-account-id"), "test-account");
    await exchange(root, "gpt-official", false);
    await exchange(anonymousChild, "gpt-helper", true);
    const noHint = await connect("root-local", undefined);
    assert.equal(connections.at(-1)?.kind, "official");
    noHint.close();
    await exchange(child, "gpt-helper", true);
    child = await connect("child-local", "gpt-helper");
    assert.equal(connections.at(-1)?.kind, "official");
    await exchange(child, "gpt-helper", false);

    await exchange(root, "cliproxy/next-model", true);
    root = await connect("root-local", "gpt-old-official");
    assert.equal(connections.at(-1)?.kind, "cliproxy");
    assert.notEqual(connections.at(-1)?.headers.get("authorization"), "Bearer official-oauth");
    assert.equal(connections.at(-1)?.headers.get("chatgpt-account-id"), null);
    await exchange(root, "cliproxy/next-model", false);
    await exchange(child, "gpt-helper", true);
    child = await connect("child-local", "gpt-helper");
    await exchange(child, "gpt-helper", false);
    assert.deepEqual(received, [
      { kind: "cliproxy", model: "gpt-helper" },
      { kind: "official", model: "gpt-official" },
      { kind: "official", model: "gpt-helper" },
      { kind: "cliproxy", model: "next-model" },
      { kind: "cliproxy", model: "gpt-helper" },
    ]);
  } finally {
    for (const client of clients) client.close();
    gateway.stop(true);
    official.stop(true);
    cpa.stop(true);
    globalThis.WebSocket = OriginalWebSocket;
  }
});

// 升级转发的前提：拨号上游是异步的，必须确认 Bun 允许在 fetch 内 await 之后再
// server.upgrade（oven-sh/bun#8986 已修复，且仅影响带子协议的请求；这里验证本机运行时）。
test("server.upgrade completes after awaiting inside the fetch handler", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, server) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      if (server.upgrade(request)) return;
      return new Response("upgrade failed", { status: 400 });
    },
    websocket: {
      message(ws, message) { ws.send(message); },
    },
  });
  const url = new URL("/await-upgrade-spike", server.url);
  url.protocol = "ws:";
  const client = new WebSocket(url);
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("upgrade after await timed out")), 3_000);
      client.onerror = () => {
        clearTimeout(timer);
        reject(new Error("upgrade after await failed"));
      };
      client.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("echo timed out")), 3_000);
      client.onmessage = (event) => {
        clearTimeout(timer);
        resolve(event.data);
      };
      client.send("roundtrip");
    });
    assert.equal(reply, "roundtrip");
  } finally {
    client.close();
    server.stop(true);
  }
});

test("Bun gateway bridges Realtime WebSocket text, binary, headers, and close", async (context) => {
  let handshakeAuthorization: string | null = null;
  let upstreamClose: { code: number; reason: string } | undefined;
  let resolveUpstreamClose!: () => void;
  const upstreamClosed = new Promise<void>((resolve) => { resolveUpstreamClose = resolve; });
  // upstream-first 的确定性验证：上游握手被闸门挡住期间，客户端必须拿不到 101。
  let releaseUpstream!: () => void;
  const upstreamGate = new Promise<void>((resolve) => { releaseUpstream = resolve; });
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, server) {
      handshakeAuthorization = request.headers.get("authorization");
      await upstreamGate;
      if (server.upgrade(request)) return;
      return new Response("upgrade failed", { status: 400 });
    },
    websocket: {
      message(ws, message) { ws.send(message); },
      close(_ws, code, reason) {
        upstreamClose = { code, reason };
        resolveUpstreamClose();
      },
    },
  });
  const gateway = startRealtimeTestGateway(context, {
    ...config("https://chatgpt.com/backend-api/codex"), upstreamBaseUrl: `${upstream.url}v1`,
  });
  const url = new URL("/v1/responses", gateway.url);
  url.protocol = "ws:";
  const ClientWebSocket = WebSocket as unknown as new (
    url: string | URL,
    options: Bun.WebSocketOptions,
  ) => WebSocket;
  const client = new ClientWebSocket(url, {
    headers: { authorization: "Bearer bridge-test", "x-codex-routing-hint": "model=cliproxy/bridge-model" },
  });
  client.binaryType = "arraybuffer";
  const messages: Array<string | Uint8Array> = [];

  try {
    let clientOpened = false;
    const bridged = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WebSocket bridge timed out")), 3_000);
      client.onerror = () => {
        clearTimeout(timer);
        reject(new Error("WebSocket bridge failed"));
      };
      client.onopen = () => {
        clientOpened = true;
        client.send("hello");
        client.send(new Uint8Array([1, 2, 3]));
      };
      client.onmessage = (event) => {
        messages.push(typeof event.data === "string" ? event.data : new Uint8Array(event.data as ArrayBuffer));
        if (messages.length === 2) {
          clearTimeout(timer);
          resolve();
        }
      };
    });
    // 上游闸门未放开前客户端不得完成握手——upstream-first 的核心时序。
    await Bun.sleep(80);
    assert.equal(clientOpened, false);
    releaseUpstream();
    await bridged;
    // cliproxy 路由剥客户端 OAuth 并注入网关 key：上游绝不能看到 bridge-test。
    assert.notEqual(handshakeAuthorization, "Bearer bridge-test");
    assert.equal(messages[0], "hello");
    assert.deepEqual([...messages[1] as Uint8Array], [1, 2, 3]);
    client.close(1000, "done");
    await Promise.race([
      upstreamClosed,
      new Promise((_, reject) => setTimeout(() => reject(new Error("Close propagation timed out")), 3_000)),
    ]);
    assert.equal(upstreamClose?.code, 1000);
  } finally {
    client.close();
    gateway.stop(true);
    upstream.stop(true);
  }
});

test("bridge open flushes queued frames to the pre-dialed upstream", () => {
  const sent: unknown[] = [];
  const upstream = {
    readyState: WebSocket.OPEN,
    send(frame: unknown) { sent.push(frame); },
  } as unknown as WebSocket;
  const socket = {
    data: {
      url: "ws://example.invalid",
      headers: {},
      upstream,
      queue: ["queued-frame"],
      queuedBytes: 12,
    },
  } as unknown as Bun.ServerWebSocket<import("../apps/gateway/src/realtime.ts").RealtimeSocketData>;
  realtimeWebSocketHandler.open?.(socket);
  assert.deepEqual(sent, ["queued-frame"]);
  assert.equal(socket.data.queue.length, 0);
  assert.equal(socket.data.queuedBytes, 0);
});

test("bridge closes with 1011 when the upstream socket is missing", () => {
  const closed: Array<{ code: number; reason: string }> = [];
  const socket = {
    data: { url: "ws://example.invalid", headers: {}, queue: [], queuedBytes: 0 },
    close(code: number, reason: string) { closed.push({ code, reason }); },
  } as unknown as Bun.ServerWebSocket<import("../apps/gateway/src/realtime.ts").RealtimeSocketData>;
  realtimeWebSocketHandler.open?.(socket);
  assert.deepEqual(closed, [{ code: 1011, reason: "Realtime upstream WebSocket is unavailable" }]);
});

test("responses WebSocket probe is forwarded to the hinted upstream", async (context) => {
  const logHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-responses-ws-log-"));
  const logDir = path.join(logHome, "logs");
  let handshakeUrl = "";
  let handshakeAuthorization: string | null = null;
  let handshakeBeta: string | null = null;
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      handshakeUrl = request.url;
      handshakeAuthorization = request.headers.get("authorization");
      handshakeBeta = request.headers.get("openai-beta");
      if (server.upgrade(request)) return;
      return new Response("upgrade failed", { status: 400 });
    },
    websocket: {
      message(ws, message) { ws.send(message); },
    },
  });
  const gateway = startRealtimeTestGateway(
    context,
    {
      ...config("https://chatgpt.com/backend-api/codex"),
      upstreamBaseUrl: `${upstream.url}v1`,
      requestLogging: true,
    },
    logHome,
  );
  const url = new URL("/v1/responses", gateway.url);
  url.protocol = "ws:";
  const ClientWebSocket = WebSocket as unknown as new (
    url: string | URL,
    options: Bun.WebSocketOptions,
  ) => WebSocket;
  const client = new ClientWebSocket(url, {
    headers: {
      authorization: "Bearer official-oauth",
      "openai-beta": "responses_websockets=2026-02-06",
      "x-codex-routing-hint": "model=cliproxy/gpt-5.6-luna",
    },
  });
  try {
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("responses WS forwarding timed out")), 3_000);
      client.onerror = () => {
        clearTimeout(timer);
        reject(new Error("responses WS forwarding failed"));
      };
      client.onopen = () => client.send("hello-over-ws");
      client.onmessage = (event) => {
        clearTimeout(timer);
        resolve(event.data);
      };
    });
    assert.equal(reply, "hello-over-ws");
    assert.equal(handshakeUrl, `${upstream.url}v1/responses`);
    // cliproxy 路由替换鉴权：客户端 OAuth 不得透传到上游。
    assert.notEqual(handshakeAuthorization, "Bearer official-oauth");
    assert.equal(handshakeBeta, "responses_websockets=2026-02-06");
    const logFile = fs.readdirSync(logDir).find((name) => /^cliproxy-v1-responses-ws-[\w-]+\.log$/.test(name));
    assert.ok(logFile, `expected a v1-responses log, found: ${fs.readdirSync(logDir).join(", ") || "(empty)"}`);
    assert.match(fs.readFileSync(path.join(logDir, logFile), "utf8"), /\[realtime\] ws-dial ws:\/\//);
  } finally {
    client.close();
    gateway.stop(true);
    upstream.stop(true);
  }
});

test("cliproxy WebSocket compacts v2 frames and replays the summary without SSE downgrade", async (context) => {
  const upstreamMessages: string[] = [];
  const summaryRequests: Record<string, unknown>[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, server) {
      if (request.method === "POST" && new URL(request.url).pathname === "/v1/responses") {
        summaryRequests.push(await request.json() as Record<string, unknown>);
        return Response.json({
          id: "resp_summary",
          status: "completed",
          output_text: "WebSocket 摘要",
        });
      }
      if (server.upgrade(request)) return;
      return new Response("upgrade failed", { status: 400 });
    },
    websocket: {
      message(_ws, message) {
        upstreamMessages.push(typeof message === "string" ? message : new TextDecoder().decode(message));
      },
    },
  });
  const gateway = startRealtimeTestGateway(context, {
    ...config("https://official.invalid/v1"),
    upstreamBaseUrl: `${upstream.url}v1`,
  });
  const url = new URL("/v1/responses", gateway.url);
  url.protocol = "ws:";
  const ClientWebSocket = WebSocket as unknown as new (
    url: string | URL,
    options: Bun.WebSocketOptions,
  ) => WebSocket;
  const client = new ClientWebSocket(url, {
    headers: {
      authorization: "Bearer official-oauth",
      "x-codex-routing-hint": "model=cliproxy/free/space-bunny-alpha",
    },
  });
  try {
    const events = await new Promise<Record<string, unknown>[]>((resolve, reject) => {
      const received: Record<string, unknown>[] = [];
      const timer = setTimeout(() => reject(new Error("cliproxy WebSocket compaction timed out")), 3_000);
      client.onerror = () => {
        clearTimeout(timer);
        reject(new Error("cliproxy WebSocket compaction failed"));
      };
      client.onopen = () => client.send(JSON.stringify({
        type: "response.create",
        model: "cliproxy/free/space-bunny-alpha",
        input: [{ type: "message", role: "user", content: "旧上下文" }, { type: "compaction_trigger" }],
      }));
      client.onmessage = (event) => {
        const data = JSON.parse(String(event.data)) as Record<string, unknown>;
        received.push(data);
        if (data.type === "response.completed") {
          clearTimeout(timer);
          resolve(received);
        }
      };
    });
    const completed = events.find((event) => event.type === "response.completed");
    assert.ok(completed);
    const response = completed.response as { output: Array<{ type: string; encrypted_content: string }> };
    assert.equal(response.output.length, 1);
    assert.equal(response.output[0].type, "compaction");
    assert.equal(Buffer.from(response.output[0].encrypted_content.slice(5), "base64").toString("utf8"), "WebSocket 摘要");
    assert.equal(summaryRequests.length, 1);
    assert.equal(summaryRequests[0].model, "free/space-bunny-alpha");
    assert.equal(summaryRequests[0].stream, true);
    assert.equal(upstreamMessages.length, 0, "compaction_trigger 不得原样转发到 cliproxy WebSocket");

    const replay = response.output[0];
    client.send(JSON.stringify({
      type: "response.create",
      model: "cliproxy/free/space-bunny-alpha",
      input: [replay],
    }));
    for (let attempt = 0; attempt < 30 && upstreamMessages.length === 0; attempt++) await Bun.sleep(10);
    assert.equal(upstreamMessages.length, 1);
    const replayFrame = JSON.parse(upstreamMessages[0]) as { input: Array<{ type: string; content: Array<{ text: string }> }> };
    assert.equal(replayFrame.input[0].type, "message");
    assert.match(replayFrame.input[0].content[0].text, /WebSocket 摘要/);
  } finally {
    client.close();
    gateway.stop(true);
    upstream.stop(true);
  }
});

test("cliproxy WebSocket closes cleanly when compaction upstream returns an empty response", async (context) => {
  const upstreamMessages: string[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      if (request.method === "POST" && new URL(request.url).pathname === "/v1/responses") {
        return Response.json({
          background: false,
          created_at: 1,
          error: null,
          id: "resp-empty",
          incomplete_details: null,
          model: "free/space-bunny-alpha",
          object: "response",
          status: "completed",
        });
      }
      if (server.upgrade(request)) return;
      return new Response("upgrade failed", { status: 400 });
    },
    websocket: {
      message(_ws, message) {
        upstreamMessages.push(typeof message === "string" ? message : new TextDecoder().decode(message));
      },
    },
  });
  const gateway = startRealtimeTestGateway(context, {
    ...config("https://official.invalid/v1"),
    upstreamBaseUrl: `${upstream.url}v1`,
  });
  const url = new URL("/v1/responses", gateway.url);
  url.protocol = "ws:";
  const ClientWebSocket = WebSocket as unknown as new (
    url: string | URL,
    options: Bun.WebSocketOptions,
  ) => WebSocket;
  const client = new ClientWebSocket(url, {
    headers: {
      authorization: "Bearer official-oauth",
      "x-codex-routing-hint": "model=cliproxy/free/space-bunny-alpha",
    },
  });
  try {
    const closeCode = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("empty compaction response did not close WebSocket")), 3_000);
      client.onerror = () => {
        clearTimeout(timer);
        reject(new Error("empty compaction response WebSocket failed"));
      };
      client.onclose = (event) => {
        clearTimeout(timer);
        resolve(event.code);
      };
      client.onopen = () => client.send(JSON.stringify({
        type: "response.create",
        model: "cliproxy/free/space-bunny-alpha",
        input: [{ type: "compaction_trigger" }],
      }));
    });
    assert.equal(closeCode, 1011);
    assert.equal(upstreamMessages.length, 0, "failed compaction must not reach upstream WebSocket");
  } finally {
    client.close();
    gateway.stop(true);
    upstream.stop(true);
  }
});

test("responses WebSocket close writes a 101 request summary to gateway.log", async (context) => {
  const logHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-responses-ws-summary-"));
  const logDir = path.join(logHome, "logs");
  const processLog = path.join(logDir, "gateway.log");
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(_request, server) {
      if (server.upgrade(_request)) return;
      return new Response("upgrade failed", { status: 400 });
    },
    websocket: {
      message(ws, message) { ws.send(message); },
    },
  });
  const gateway = startRealtimeTestGateway(
    context,
    {
      ...config("https://chatgpt.com/backend-api/codex"),
      upstreamBaseUrl: `${upstream.url}v1`,
      requestLogging: true,
    },
    logHome,
    { file: processLog, maxBytes: 0 },
  );
  const url = new URL("/v1/responses", gateway.url);
  url.protocol = "ws:";
  const ClientWebSocket = WebSocket as unknown as new (
    url: string | URL,
    options: Bun.WebSocketOptions,
  ) => WebSocket;
  const client = new ClientWebSocket(url, {
    headers: {
      authorization: "Bearer official-oauth",
      "openai-beta": "responses_websockets=2026-02-06",
      "x-codex-routing-hint": "model=cliproxy/gpt-5.6-luna",
    },
  });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("responses WS summary handshake timed out")), 3_000);
      client.onerror = () => {
        clearTimeout(timer);
        reject(new Error("responses WS summary handshake failed"));
      };
      client.onopen = () => {
        clearTimeout(timer);
        resolve(undefined);
      };
    });
    client.close(1000, "done");
    // close 摘要写在 handler 里，等一个 tick 让 close 事件落地。
    await Bun.sleep(50);
    const digest = fs.readFileSync(processLog, "utf8");
    assert.match(digest, /GET \/v1\/responses -> 101 \(\d+ms\) upstream:/);
  } finally {
    client.close();
    gateway.stop(true);
    upstream.stop(true);
  }
});

/** 用原始 TCP 发 WebSocket 升级请求，读回首行响应头——fetch 会剥离 upgrade 头，只能走裸socket。 */
function rawUpgradeRequest(url: URL, extraHeaders: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    void Bun.connect({
      hostname: url.hostname,
      port: Number(url.port),
      socket: {
        data(socket, chunk) {
          resolve(new TextDecoder().decode(chunk));
          socket.end();
        },
        error(_socket, error) {
          reject(error);
        },
      },
    }).then((socket) => {
      const head = [
        `GET ${url.pathname} HTTP/1.1`,
        `Host: ${url.host}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
        ...Object.entries(extraHeaders).map(([name, value]) => `${name}: ${value}`),
      ].join("\r\n");
      socket.write(`${head}\r\n\r\n`);
    });
  });
}

test("responses WebSocket dial failure falls back to 426 negotiation semantics", async (context) => {
  const logHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-responses-ws-fail-"));
  const logDir = path.join(logHome, "logs");
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response("no websocket here", { status: 404 });
    },
  });
  const gateway = startRealtimeTestGateway(
    context,
    {
      ...config("https://chatgpt.com/backend-api/codex"),
      upstreamBaseUrl: `${upstream.url}v1`,
      requestLogging: true,
    },
    logHome,
  );
  try {
    const head = await rawUpgradeRequest(new URL("/v1/responses", gateway.url), {
      "x-codex-routing-hint": "model=cliproxy/gpt-5.6-luna",
    });
    assert.match(head, /^HTTP\/1\.1 426/);
    assert.match(head, /x-agent-proxy: websocket-upstream-unavailable/);
    const files = fs.readdirSync(logDir);
    // 协商失败不进错误摘要，但 ws-dial-failed 留在分组日志里可追溯。
    assert.equal(files.some((name) => name.startsWith("cliproxy-error-")), false);
    const logText = files
      .filter((name) => name.startsWith("cliproxy-v1-responses-"))
      .map((name) => fs.readFileSync(path.join(logDir, name), "utf8"))
      .join("");
    assert.match(logText, /ws-dial-failed/);
  } finally {
    gateway.stop(true);
    upstream.stop(true);
  }
});

test("slow upstream handshakes within the dial budget still bridge instead of 426", { timeout: 30_000 }, async (context) => {
  const logHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-responses-ws-slow-"));
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, server) {
      // 5.8s 卡在旧 5s 截断与新预算之间，复现经 CF 偶发的慢握手（实测 5771ms 那次）。
      await Bun.sleep(5_800);
      if (server.upgrade(request)) return;
      return new Response("upgrade failed", { status: 400 });
    },
    websocket: {
      message(ws, message) { ws.send(message); },
    },
  });
  const gateway = startRealtimeTestGateway(
    context,
    {
      ...config("https://chatgpt.com/backend-api/codex"),
      upstreamBaseUrl: `${upstream.url}v1`,
      requestLogging: true,
    },
    logHome,
  );
  const url = new URL("/v1/responses", gateway.url);
  url.protocol = "ws:";
  const ClientWebSocket = WebSocket as unknown as new (
    url: string | URL,
    options: Bun.WebSocketOptions,
  ) => WebSocket;
  const client = new ClientWebSocket(url, {
    headers: {
      "openai-beta": "responses_websockets=2026-02-06",
      "x-codex-routing-hint": "model=cliproxy/gpt-5.6-luna",
    },
  });
  try {
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("slow handshake bridge timed out")), 15_000);
      client.onerror = () => {
        clearTimeout(timer);
        reject(new Error("client socket errored; expected the slow handshake to bridge"));
      };
      client.onopen = () => client.send("slow-handshake-echo");
      client.onmessage = (event) => {
        clearTimeout(timer);
        resolve(event.data);
      };
    });
    assert.equal(reply, "slow-handshake-echo");
  } finally {
    client.close();
    gateway.stop(true);
    upstream.stop(true);
  }
});

test("realtime sideband dial failure surfaces as 502 instead of a silent 101", async (context) => {
  const logHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-sideband-fail-"));
  const logDir = path.join(logHome, "logs");
  const processLog = path.join(logDir, "gateway.log");
  const calls: string[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      calls.push(new URL(request.url).pathname);
      return new Response("gone", { status: 404 });
    },
  });
  const gateway = startRealtimeTestGateway(
    context,
    {
      ...config("https://chatgpt.com/backend-api/codex"),
      upstreamBaseUrl: `${upstream.url}v1`,
      requestLogging: true,
    },
    logHome,
    { file: processLog, maxBytes: 0 },
  );
  const originalWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = new Proxy(originalWebSocket, {
    construct(target, argumentsList) {
      const address = new URL(String(argumentsList[0]));
      assert.equal(address.hostname, "api.openai.com");
      address.protocol = "ws:";
      address.host = upstream.url.host;
      return Reflect.construct(target, [address.href, ...argumentsList.slice(1)]);
    },
  });
  try {
    const head = await rawUpgradeRequest(new URL("/v1/live", gateway.url), {
      authorization: "Bearer sideband-oauth",
    });
    assert.match(head, /^HTTP\/1\.1 502/);
    assert.match(head, /x-agent-proxy: realtime-upstream-unavailable/);
    assert.deepEqual(calls, ["/v1/live"]);
    // 真实故障必须进错误摘要（原先的表现是 101 后静默断开）：摘要在进程日志里，不再另开文件。
    assert.deepEqual(fs.readdirSync(logDir).filter((name) => name.startsWith("cliproxy-error-")), []);
    const digest = fs.readFileSync(processLog, "utf8");
    assert.match(digest, /-> 502 !!!/);
    assert.match(digest, /Realtime upstream WebSocket failed/);
  } finally {
    globalThis.WebSocket = originalWebSocket;
    gateway.stop(true);
    upstream.stop(true);
  }
});

test("shortenOverloadRetry 把过载退避改写为 max(原值%15, 10) 秒", () => {
  const data = { url: "wss://upstream/v1/responses", headers: {}, queue: [], queuedBytes: 0 };
  const frame = JSON.stringify({
    type: "error",
    error: {
      message: "Our servers are currently overloaded. Please try again later.",
      type: "service_unavailable_error",
      param: null,
      code: "server_is_overloaded",
      headers: { "retry-after": "365", "retry-after-ms": "365000" },
    },
  });

  // 365 % 15 = 5，取下限 10；两个时间字段同步改写，帧的其余结构原样保留。
  const shortened = shortenOverloadRetry(data, frame);
  assert.equal(JSON.parse(shortened).error.headers["retry-after"], "10");
  assert.equal(JSON.parse(shortened).error.headers["retry-after-ms"], "10000");
  assert.equal(JSON.parse(shortened).error.code, "server_is_overloaded");

  // 350 % 15 = 5 → 下限 10。
  const fifty = shortenOverloadRetry(data, frame.replace(/365/g, "350"));
  assert.equal(JSON.parse(fifty).error.headers["retry-after"], "10");
  assert.equal(JSON.parse(fifty).error.headers["retry-after-ms"], "10000");

  // 原值 20 > 下限 10：正常缩短到 10；原值 8 < 下限：绝不拉长，保持 8。
  const tiny = shortenOverloadRetry(data, frame.replace(/365/g, "20"));
  assert.equal(JSON.parse(tiny).error.headers["retry-after"], "10");
  const subFloor = shortenOverloadRetry(data, frame.replace(/365/g, "8"));
  assert.equal(JSON.parse(subFloor).error.headers["retry-after"], "8");

  // 不限定错误码与数值：任何带 retry-after 的 error 帧都缩短（3600 % 15 = 0 → 下限 10）。
  const otherCode = frame.replace("server_is_overloaded", "some_future_capacity_code");
  assert.equal(JSON.parse(shortenOverloadRetry(data, otherCode)).error.headers["retry-after"], "10");
  assert.equal(JSON.parse(shortenOverloadRetry(data, frame.replace(/365/g, "3600"))).error.headers["retry-after"], "10");
  // 非 error 帧、缺 retry-after 的帧一律原样返回。
  const created = JSON.stringify({ type: "response.created", sequence_number: 0 });
  assert.equal(shortenOverloadRetry(data, created), created);
  const noRetry = JSON.stringify({
    type: "error",
    error: { code: "server_is_overloaded", headers: {} },
  });
  assert.equal(shortenOverloadRetry(data, noRetry), noRetry);
});


test("shortenOverloadRetryHeaderSeconds 对 429/503 的 Retry-After 头用同一公式", () => {
  assert.equal(shortenOverloadRetryHeaderSeconds("365"), "10");
  assert.equal(shortenOverloadRetryHeaderSeconds("350"), "10");
  assert.equal(shortenOverloadRetryHeaderSeconds("12"), "12");
  assert.equal(shortenOverloadRetryHeaderSeconds("soon"), "soon");
});

test("shortenOverloadRetrySseBody 逐行改写流内错误并跨 chunk 断行", async () => {
  const errorEvent = 'event: error\ndata: {"type":"error","error":{"code":"server_is_overloaded","headers":{"retry-after":"365","retry-after-ms":"365000"}}}\n\n';
  const completedEvent = 'event: response.completed\ndata: {"type":"response.completed","sequence_number":5}\n\n';
  // 第一个错误事件从 JSON 中间断开，验证跨 chunk 缓冲。
  const cut = errorEvent.indexOf("server_is");
  const chunks = [errorEvent.slice(0, cut), errorEvent.slice(cut), completedEvent, errorEvent];
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  const text = await new Response(shortenOverloadRetrySseBody(stream)).text();

  // 两个错误事件都改写成 10s。
  assert.equal((text.match(/"retry-after":"10"/g) ?? []).length, 2);
  assert.equal((text.match(/"retry-after":"365"/g) ?? []).length, 0);
  // event 行与 completed 事件原样保留。
  assert.equal((text.match(/event: error/g) ?? []).length, 2);
  assert.ok(text.includes('"type":"response.completed","sequence_number":5'));
});

test("shortenOverloadRetry 与 SSE 流同步改写 response.failed 里的 retry-after", async () => {
  const data = { url: "wss://upstream/v1/responses", headers: {}, queue: [], queuedBytes: 0 };
  const failedFrame = JSON.stringify({
    type: "response.failed",
    sequence_number: 4,
    response: {
      id: "resp_123",
      status: "failed",
      error: {
        type: "service_unavailable_error",
        code: "server_is_overloaded",
        message: "Our servers are currently overloaded. Please try again later.",
        headers: { "retry-after": "328", "retry-after-ms": "328000" },
      },
    },
  });
  // 328 % 15 = 13，WS 帧和 SSE 流都必须改写 response.error.headers。
  const shortenedWs = JSON.parse(shortenOverloadRetry(data, failedFrame));
  assert.equal(shortenedWs.response.error.headers["retry-after"], "13");
  assert.equal(shortenedWs.response.error.headers["retry-after-ms"], "13000");

  const ssePayload = `event: response.failed\ndata: ${failedFrame}\n\n`;
  const sseStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(ssePayload));
      controller.close();
    },
  });
  const shortenedSse = await new Response(shortenOverloadRetrySseBody(sseStream)).text();
  assert.ok(shortenedSse.includes('"retry-after":"13"'));
  assert.ok(shortenedSse.includes('"retry-after-ms":"13000"'));
  assert.equal(shortenedSse.includes('"retry-after":"328"'), false);

  const failedWithoutRetry = JSON.stringify({
    type: "response.failed",
    response: { status: "failed", error: { code: "server_error" } },
  });
  assert.equal(shortenOverloadRetry(data, failedWithoutRetry), failedWithoutRetry);
});

test("HTTP SSE 响应缺失 content-type 或为 application/octet-stream 时仍改写过载退避，非 SSE 二进制不误伤", async () => {
  const sseBody = [
    'event: error',
    'data: {"type":"error","sequence_number":3,"error":{"code":"server_is_overloaded","headers":{"retry-after":"331","retry-after-ms":"331000"}}}',
    '',
    'event: response.failed',
    'data: {"type":"response.failed","sequence_number":4,"response":{"status":"failed","error":{"code":"server_is_overloaded","headers":{"retry-after":"331","retry-after-ms":"331000"}}}}',
    '',
    '',
  ].join("\n");
  const cases: Array<{ contentType: string | null; accept: string | null; stream: boolean; expectShortened: boolean }> = [
    { contentType: null, accept: "text/event-stream", stream: true, expectShortened: true },
    { contentType: "application/octet-stream", accept: "text/event-stream", stream: false, expectShortened: true },
    { contentType: "application/octet-stream", accept: null, stream: false, expectShortened: false },
  ];
  const originalFetch = globalThis.fetch;
  let currentContentType: string | null = null;
  globalThis.fetch = (async () => {
    const headers = new Headers();
    if (currentContentType !== null) headers.set("content-type", currentContentType);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sseBody));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers });
  }) as unknown as typeof fetch;
  try {
    const handler = createGatewayHandler(config("https://chatgpt.com/backend-api/codex"), "");
    for (const item of cases) {
      currentContentType = item.contentType;
      const headers = new Headers({
        "content-type": "application/json",
        authorization: "Bearer test-token",
      });
      if (item.accept) headers.set("accept", item.accept);
      const response = await handler(new Request("http://127.0.0.1:8318/v1/responses", {
        method: "POST",
        headers,
        body: JSON.stringify({ model: "gpt-6.1-terra", stream: item.stream, input: "ping" }),
      }));
      const text = await response.text();
      if (item.expectShortened) {
        assert.equal((text.match(/"retry-after":"10"/g) ?? []).length, 2);
        assert.equal((text.match(/"retry-after-ms":"10000"/g) ?? []).length, 2);
        assert.equal(text.includes('"retry-after":"331"'), false);
      } else {
        assert.equal((text.match(/"retry-after":"331"/g) ?? []).length, 2);
        assert.equal(text.includes('"retry-after":"10"'), false);
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("catalogWithCacheFallback 超时后回退插件本地缓存", async () => {
  // 被测函数只读插件的 getCatalog：其余契约成员用类型断言补齐，不构造完整插件。
  const registry = {
    plugins: [
      { getCatalog: () => Promise.resolve({ models: [{ slug: "cached-a" }, { slug: "cached-b" }] }) },
      { getCatalog: () => ({ models: [] }) },
    ],
  } as unknown as Pick<PluginRegistry, "plugins">;
  // 实时目录永远不返回（模拟网络挂起）：50ms 超时后必须拿到缓存目录。
  const hung = catalogWithCacheFallback(
    registry, undefined, "/v1",
    () => new Promise(() => {}), 50,
  );
  const started = Date.now();
  const catalog = await hung;
  assert.ok(Date.now() - started < 2000);
  assert.deepEqual(catalog.models.map((model) => model.slug), ["cached-a", "cached-b"]);
  // 正常路径：实时目录成功时直接用，不碰缓存。
  const fresh = await catalogWithCacheFallback(
    registry, undefined, "/v1",
    () => Promise.resolve({ models: [{ slug: "live" }] }), 50,
  );
  assert.deepEqual(fresh.models.map((model) => model.slug), ["live"]);
});

test("wsDialTimeoutMs 缺省走 10s，合法配置覆盖且与 config.schema.json 校验一致", () => {
  assert.equal(DEFAULT_UPSTREAM_DIAL_TIMEOUT_MS, 10_000);
  assert.equal(resolveUpstreamDialTimeoutMs(undefined), 10_000);
  assert.equal(resolveUpstreamDialTimeoutMs(30_000), 30_000);
  assert.equal(resolveUpstreamDialTimeoutMs(1_000), 1_000);
  assert.equal(resolveUpstreamDialTimeoutMs(999), 10_000);
  assert.equal(resolveUpstreamDialTimeoutMs(0), 10_000);
  assert.equal(resolveUpstreamDialTimeoutMs(-5_000), 10_000);
  assert.equal(resolveUpstreamDialTimeoutMs(12_345.5), 10_000);

  const baseConfig = {
    host: "127.0.0.1",
    port: 8320,
    upstreamBaseUrl: "http://127.0.0.1:8317/v1",
    configVersion: "0.24.1",
  };
  assert.deepEqual(gatewayConfigWarnings({ ...baseConfig, wsDialTimeoutMs: 30_000 }), []);
  assert.ok(gatewayConfigWarnings({ ...baseConfig, wsDialTimeoutMs: 500 }).some((w) => w.includes("wsDialTimeoutMs")));
  assert.ok(gatewayConfigWarnings({ ...baseConfig, wsDialTimeoutMs: "30000" }).some((w) => w.includes("wsDialTimeoutMs")));
});

test("startRealtimeTestGateway 将配置的 wsDialTimeoutMs 生效到上游 WS 握手超时", async (context) => {
  const logHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-ws-dial-timeout-"));
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, server) {
      await Bun.sleep(1_500);
      if (server.upgrade(request)) return;
      return new Response("upgrade failed", { status: 400 });
    },
    websocket: { message() {} },
  });
  const gateway = startRealtimeTestGateway(
    context,
    {
      ...config("https://chatgpt.com/backend-api/codex"),
      upstreamBaseUrl: `${upstream.url}v1`,
      wsDialTimeoutMs: 1_000,
    },
    logHome,
  );
  try {
    const started = Date.now();
    const head = await rawUpgradeRequest(new URL("/v1/responses", gateway.url), {
      "x-codex-routing-hint": "model=cliproxy/gpt-5.6-luna",
    });
    const elapsed = Date.now() - started;
    assert.match(head, /^HTTP\/1\.1 426/);
    assert.ok(elapsed >= 900 && elapsed < 1_450, `expected timeout near 1000ms, got ${elapsed}ms`);
  } finally {
    gateway.stop(true);
    upstream.stop(true);
    fs.rmSync(logHome, { recursive: true, force: true });
  }
});
