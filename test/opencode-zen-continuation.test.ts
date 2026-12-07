import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createOpencodeZenAdapter, type OpencodeZenDependencies } from "@agent-proxy/opencode-zen";
import { OPENCODE_ZEN_CLIENT_USER_AGENT } from "@agent-proxy/opencode-zen/fingerprint";
import { gatewayFixturePaths, withFixtureAdapterHost } from "./gateway-fixture-paths.ts";
import test from "./host-test.ts";
import type { GatewayConfig } from "../apps/gateway/src/types.ts";

type Json = Record<string, any>;
const TIMEOUT = { timeout: 30_000 };
const MODEL = "opencode-zen/nemotron-3.5-lightning-free";

/** 单帧 SSE 流；frames 为 data 载荷对象序列。 */
function sse(frames: Json[], done = true): Response {
  const body = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + (done ? "data: [DONE]\n\n" : "");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function chunk(delta: Json, finish: string | null = null): Json {
  return { id: "zen-continuation", object: "chat.completion.chunk", created: 1_790_000_000, model: "nemotron-3.5-lightning-free", choices: [{ index: 0, delta, finish_reason: finish }] };
}

/**
 * 事故复演夹具：chat 上游两段式——首轮只调用未声明工具（历史工具名），续轮改用
 * 已声明工具。断言纠错续轮把回合接续起来，客户端收到合法调用而不是公告终态。
 */
test("Zen chat 上游整轮全吞未声明工具时，纠错续轮接续回合", TIMEOUT, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "zen-continuation-"));
  const config: GatewayConfig = {
    host: "127.0.0.1", port: 8327, mountPath: "/v1", prefix: "cliproxy/",
    zcode: false, codebuddy: false, qoder: false, agy: false, opencodeZen: true,
    officialBaseUrl: "https://official.invalid/v1", upstreamBaseUrl: "https://cpa.invalid/v1",
    catalogPath: path.join(directory, "catalog.json"), logDir: path.join(directory, "logs"),
  };
  const upstreamBodies: Json[] = [];
  const dependencies: Partial<OpencodeZenDependencies> = {
    cacheDirectory: directory,
    apiKey: "public",
    projectId: "a".repeat(40),
    refreshCatalogOnStart: false,
    fetchMetadata: async () => ({}),
    userAgentStore: { current: () => OPENCODE_ZEN_CLIENT_USER_AGENT, refresh: async () => {} },
    setInterval: (() => ({ unref() {} })) as unknown as typeof setInterval,
    clearInterval: (() => {}) as typeof clearInterval,
    fetch: (async (url: string | URL, init?: RequestInit): Promise<Response> => {
      const target = String(url);
      if (target.endsWith("/inference/v1/models")) {
        return Response.json({ object: "list", data: [{ id: "nemotron-3.5-lightning-free" }] });
      }
      if (target.includes("/chat/completions")) {
        upstreamBodies.push(JSON.parse(String(init?.body)));
        if (upstreamBodies.length === 1) {
          return sse([
            chunk({ role: "assistant", content: "我查一下。" }),
            chunk({ tool_calls: [{ index: 0, id: "call_bad", function: { name: "tool_functions___exec_command", arguments: '{"q":1}' } }] }),
            chunk({}, "tool_calls"),
          ]);
        }
        return sse([
          chunk({ role: "assistant", content: "" }),
          chunk({ tool_calls: [{ index: 0, id: "call_ok", function: { name: "edit", arguments: '{"path":"a.txt"}' } }] }),
          chunk({}, "tool_calls"),
        ]);
      }
      throw new Error(`未模拟的 zen 上游调用：${target}`);
    }) as typeof fetch,
  };
  const adapter = withFixtureAdapterHost(config, gatewayFixturePaths(directory), () => createOpencodeZenAdapter(config, dependencies));
  try {
    const response = await adapter.forwardResponses(new Request("http://127.0.0.1:8327/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
    }), {
      model: MODEL,
      stream: true,
      input: [{ type: "message", role: "user", content: "查一下" }],
      tools: [{ type: "function", name: "edit", parameters: { type: "object", properties: { path: { type: "string" } } } }],
    } as unknown as Json, "responses");
    assert.equal(response.status, 200);
    const text = await response.text();

    // 续轮请求成对：assistant 文本+被吞调用 → 纠错 tool 结果。
    assert.equal(upstreamBodies.length, 2);
    const messages = upstreamBodies[1]!.messages as Json[];
    const correctiveAssistant = messages.find((message) => Array.isArray(message.tool_calls) && message.tool_calls[0]?.function?.name === "tool_functions___exec_command");
    assert.ok(correctiveAssistant, "续轮体必须回填被吞调用");
    assert.equal(correctiveAssistant.role, "assistant");
    assert.equal(correctiveAssistant.content, "我查一下。");
    const correctiveTool = messages.find((message) => message.role === "tool");
    assert.ok(correctiveTool, "续轮体必须包含纠错工具结果");
    assert.equal(correctiveTool.tool_call_id, "call_bad");
    assert.match(String(correctiveTool.content), /可用工具：edit/);

    // 客户端收到合法调用（还原为原始名 edit）与完成终态，公告不出现在成功路径。
    assert.ok(text.includes("\"type\":\"response.output_item.added\"") && text.includes("\"name\":\"edit\""), "续轮后的合法调用必须外发");
    assert.ok(text.includes("response.completed"), "回合必须正常终结");
    assert.ok(!text.includes("未声明的工具"), "续轮成功不外泄公告");
  } finally {
    adapter.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("Zen 续轮预算耗尽回退公告终态，不中断流", TIMEOUT, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "zen-continuation-"));
  const config: GatewayConfig = {
    host: "127.0.0.1", port: 8327, mountPath: "/v1", prefix: "cliproxy/",
    zcode: false, codebuddy: false, qoder: false, agy: false, opencodeZen: true,
    officialBaseUrl: "https://official.invalid/v1", upstreamBaseUrl: "https://cpa.invalid/v1",
    catalogPath: path.join(directory, "catalog.json"), logDir: path.join(directory, "logs"),
  };
  let calls = 0;
  const dependencies: Partial<OpencodeZenDependencies> = {
    cacheDirectory: directory,
    apiKey: "public",
    projectId: "a".repeat(40),
    refreshCatalogOnStart: false,
    fetchMetadata: async () => ({}),
    userAgentStore: { current: () => OPENCODE_ZEN_CLIENT_USER_AGENT, refresh: async () => {} },
    setInterval: (() => ({ unref() {} })) as unknown as typeof setInterval,
    clearInterval: (() => {}) as typeof clearInterval,
    fetch: (async (url: string | URL): Promise<Response> => {
      const target = String(url);
      if (target.endsWith("/inference/v1/models")) {
        return Response.json({ object: "list", data: [{ id: "nemotron-3.5-lightning-free" }] });
      }
      if (target.includes("/chat/completions")) {
        calls += 1;
        // 两次都只回吐同一未声明名：重试后仍无法自纠，应回退公告而不是死循环。
        return sse([
          chunk({ role: "assistant", content: "" }),
          chunk({ tool_calls: [{ index: 0, id: "call_bad", function: { name: "tool_functions___exec_command", arguments: '{"q":1}' } }] }),
          chunk({}, "tool_calls"),
        ]);
      }
      throw new Error(`未模拟的 zen 上游调用：${target}`);
    }) as typeof fetch,
  };
  const adapter = withFixtureAdapterHost(config, gatewayFixturePaths(directory), () => createOpencodeZenAdapter(config, dependencies));
  try {
    const response = await adapter.forwardResponses(new Request("http://127.0.0.1:8327/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
    }), {
      model: MODEL,
      stream: true,
      input: [{ type: "message", role: "user", content: "查一下" }],
      tools: [{ type: "function", name: "edit", parameters: { type: "object", properties: { path: { type: "string" } } } }],
    } as unknown as Json, "responses");
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.equal(calls, 2, "首次 + 1 次纠错续轮后必须停止");
    assert.ok(text.includes("未声明的工具 tool_functions___exec_command"), "耗尽后回退公告");
    assert.ok(text.includes("response.completed"), "兜底路径同样正常终结");
  } finally {
    adapter.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
