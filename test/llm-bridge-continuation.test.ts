import assert from "node:assert/strict";
import test from "node:test";
import { createUndeclaredToolContinuationEvents, parseUpstreamEvents, sseFrameBytes, type BridgeStreamEvent, type ToolIdentity, type ToolIdentityMap } from "@agent-proxy/llm-bridge";

type Json = Record<string, unknown>;

/** 与声明侧一致的函数身份表：key 是发给上游的安全名。 */
function identities(): ToolIdentityMap {
  return new Map<string, ToolIdentity>([
    ["tool_functions___exec__", { name: "exec", namespace: "functions", custom: false }],
    ["edit", { name: "edit", custom: false }],
  ]);
}

function upstream(frames: Array<Uint8Array>): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(frame);
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
}

function chat(delta: Json, finishReason: string | null = null): Uint8Array {
  return sseFrameBytes(undefined, { id: "chat", choices: [{ index: 0, delta, finish_reason: finishReason }] });
}

function usageFrame(prompt: number, completion: number): Uint8Array {
  return sseFrameBytes(undefined, { choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion } });
}

/** 上游调用安全名 name 的工具一轮（含参数拆帧、finish 与 usage）。 */
function chatToolTurn(id: string, name: string, argsSplit: [string, string]): Array<Uint8Array> {
  return [
    chat({ tool_calls: [{ index: 0, id, function: { name, arguments: argsSplit[0] } }] }),
    chat({ tool_calls: [{ index: 0, function: { arguments: argsSplit[1] } }] }, "tool_calls"),
    usageFrame(10, 5),
    sseFrameBytes(undefined, "[DONE]"),
  ];
}

interface Drive {
  events: AsyncGenerator<BridgeStreamEvent>;
  bodies: Json[];
}

function drive(upstreams: Response[], body: Json, map: ToolIdentityMap, options?: { maxRetries?: number }): Drive {
  let index = 0;
  const bodies: Json[] = [];
  return {
    bodies,
    events: createUndeclaredToolContinuationEvents(parseUpstreamEvents("chat-completions", upstreams[0]!, "test-model"), {
      body,
      identities: map,
      protocol: "chat-completions",
      parse: (response) => parseUpstreamEvents("chat-completions", response, "test-model"),
      reinvoke: async (next) => {
        bodies.push(next);
        index += 1;
        return upstreams[index]!;
      },
      signal: new AbortController().signal,
      ...(options?.maxRetries === undefined ? {} : { maxRetries: options.maxRetries }),
    }),
  };
}

async function collect(events: AsyncGenerator<BridgeStreamEvent>): Promise<BridgeStreamEvent[]> {
  const result: BridgeStreamEvent[] = [];
  for await (const event of events) result.push(event);
  return result;
}

const BASE_BODY: Json = { model: "m", messages: [{ role: "user", content: "查一下" }], tools: [] };

test("已声明工具调用整轮直通，不触发续轮", async () => {
  const { events, bodies } = drive([upstream(chatToolTurn("call_ok", "edit", ['{"path":"a', '.txt"}']))], structuredClone(BASE_BODY), identities());
  const collected = await collect(events);
  assert.deepEqual(collected.map((event) => event.type), ["message_start", "tool_call_start", "tool_call_delta", "tool_call_delta", "tool_call_end", "message_end"]);
  assert.equal(bodies.length, 0);
  const end = collected.at(-1)!;
  assert.equal(end.type, "message_end");
  if (end.type === "message_end") assert.equal(end.stop_reason, "tool_calls");
});

test("混合轮：被吞调用公告在首个合法调用前冲刷，不续轮", async () => {
  const frames = [
    chat({ content: "先查" }),
    ...chatToolTurn("call_bad", "tool_functions___exec_command", ['{"q":', "1}"]),
    ...chatToolTurn("call_ok", "edit", ['{"path":"b', '.txt"}']),
  ];
  // 混合轮需要单轮流内两次调用：手工合成一条流（去掉中间 [DONE]）。
  const mixed = [
    chat({ content: "先查" }),
    chat({ tool_calls: [{ index: 0, id: "call_bad", function: { name: "tool_functions___exec_command", arguments: '{"q":1}' } }] }),
    chat({ tool_calls: [{ index: 1, id: "call_ok", function: { name: "edit", arguments: '{"path":"b.txt"}' } }] }, "tool_calls"),
    usageFrame(10, 5),
    sseFrameBytes(undefined, "[DONE]"),
  ];
  assert.equal(frames.length > 0, true);
  const { events, bodies } = drive([upstream(mixed)], structuredClone(BASE_BODY), identities());
  const collected = await collect(events);
  assert.equal(bodies.length, 0);
  const notice = collected.find((event) => event.type === "content_delta" && event.delta.text?.includes("未声明的工具"));
  assert.ok(notice, "被吞调用必须保留公告");
  const declared = collected.findIndex((event) => event.type === "tool_call_start" && event.tool_call.name === "edit");
  const noticeIndex = collected.indexOf(notice!);
  assert.ok(noticeIndex < declared, "公告先于合法调用冲刷");
});

test("整轮全吞：纠错历史回填重发，模型同轮改用已声明工具", async () => {
  const first = upstream([
    chat({ content: "我查一下" }),
    ...chatToolTurn("call_bad", "tool_functions___exec_command", ['{"q":', "1}"]),
  ]);
  const second = upstream(chatToolTurn("call_ok", "tool_functions___exec__", ['{"cmd":"l', 's"}']));
  const body = structuredClone(BASE_BODY);
  const { events, bodies } = drive([first, second], body, identities());
  const collected = await collect(events);

  // 续轮请求体：原始消息 + assistant(文本+被吞调用) + 纠错 tool 结果。
  assert.equal(bodies.length, 1);
  const messages = bodies[0]!.messages as Json[];
  assert.equal(messages.length, 3);
  assert.deepEqual(messages[0], { role: "user", content: "查一下" });
  assert.deepEqual(messages[1], {
    role: "assistant",
    content: "我查一下",
    tool_calls: [{ id: "call_bad", type: "function", function: { name: "tool_functions___exec_command", arguments: '{"q":1}' } }],
  });
  assert.equal(messages[2]!.role, "tool");
  assert.equal(messages[2]!.tool_call_id, "call_bad");
  const feedback = String(messages[2]!.content);
  assert.match(feedback, /tool_functions___exec_command/);
  assert.match(feedback, /可用工具：tool_functions___exec__、edit/);

  // 原始请求体不被修改。
  assert.deepEqual(body, BASE_BODY);

  // 客户端流：单 message_start，首轮文本 + 续轮合法调用 + 合并用量终态。
  assert.equal(collected.filter((event) => event.type === "message_start").length, 1);
  assert.equal(collected.some((event) => event.type === "content_delta" && event.delta.text?.includes("未声明的工具")), false, "续轮成功不外泄公告");
  assert.equal(collected.some((event) => event.type === "tool_call_start" && event.tool_call.name === "tool_functions___exec__"), true);
  const end = collected.at(-1)!;
  assert.equal(end.type, "message_end");
  assert.deepEqual(end.usage, { inputTokens: 20, outputTokens: 10, totalTokens: 30 });
});

test("骨架唯一可还原的调用名改写后放行，不续轮", async () => {
  // 声明名 edit 无哈希；上游回吐 "edit_"（骨架一致）应改写回 edit。
  const { events, bodies } = drive([upstream(chatToolTurn("call_ok", "edit_", ['{"path":"a', '.txt"}']))], structuredClone(BASE_BODY), identities());
  const collected = await collect(events);
  assert.equal(bodies.length, 0);
  const start = collected.find((event) => event.type === "tool_call_start");
  assert.equal(start?.tool_call.name, "edit");
});

test("重试预算耗尽回退公告兜底，终态原样交由渲染器降级", async () => {
  const first = upstream([
    chat({ content: "我查一下" }),
    ...chatToolTurn("call_bad", "tool_functions___exec_command", ['{"q":', "1}"]),
  ]);
  const { events, bodies } = drive([first], structuredClone(BASE_BODY), identities(), { maxRetries: 0 });
  const collected = await collect(events);
  assert.equal(bodies.length, 0);
  assert.ok(collected.some((event) => event.type === "content_delta" && event.delta.text?.includes("未声明的工具 tool_functions___exec_command")));
  const end = collected.at(-1)!;
  assert.equal(end.type, "message_end");
  assert.equal(end.stop_reason, "tool_calls", "驱动器不降级，渲染器容错层负责");
});

test("续轮后模型直接回答：文本回合正常终结", async () => {
  const first = upstream(chatToolTurn("call_bad", "tool_functions___exec_command", ['{"q":', "1}"]));
  const second = upstream([
    chat({ content: "根据已知信息直接回答。" }),
    chat({}, "stop"),
    usageFrame(10, 5),
    sseFrameBytes(undefined, "[DONE]"),
  ]);
  const { events, bodies } = drive([first, second], structuredClone(BASE_BODY), identities());
  const collected = await collect(events);
  assert.equal(bodies.length, 1);
  assert.ok(collected.some((event) => event.type === "content_delta" && event.delta.text?.includes("根据已知信息直接回答。")));
  assert.equal(collected.at(-1)!.type, "message_end");
});

test("取消信号在续轮边界抛出", async () => {
  const controller = new AbortController();
  const first = upstream(chatToolTurn("call_bad", "tool_functions___exec_command", ['{"q":', "1}"]));
  const events = createUndeclaredToolContinuationEvents(parseUpstreamEvents("chat-completions", first, "test-model"), {
    body: structuredClone(BASE_BODY),
    identities: identities(),
    protocol: "chat-completions",
    parse: (response) => parseUpstreamEvents("chat-completions", response, "test-model"),
    reinvoke: async () => { throw new Error("不应到达"); },
    signal: controller.signal,
  });
  const iterator = events[Symbol.asyncIterator]();
  await iterator.next();
  controller.abort();
  await assert.rejects(() => iterator.next(), /abort/i);
});

test("responses 协议纠错历史按 call_id 成对追加", async () => {
  const responsesFrames: Array<Uint8Array> = [
    sseFrameBytes("response.created", { response: { id: "resp_1" } }),
    sseFrameBytes("response.output_item.added", { output_index: 0, item: { type: "function_call", id: "item_1", call_id: "call_bad", name: "tool_functions___exec_command" } }),
    sseFrameBytes("response.function_call_arguments.delta", { item_id: "item_1", delta: '{"q":1}' }),
    sseFrameBytes("response.output_item.done", { output_index: 0, item: { type: "function_call", id: "item_1", call_id: "call_bad", name: "tool_functions___exec_command", arguments: '{"q":1}' } }),
    sseFrameBytes("response.completed", { response: { id: "resp_1", status: "completed", usage: { input_tokens: 8, output_tokens: 4 } } }),
  ];
  const done = upstream([
    sseFrameBytes("response.created", { response: { id: "resp_2" } }),
    sseFrameBytes("response.output_text.delta", { delta: "直接回答。" }),
    sseFrameBytes("response.completed", { response: { id: "resp_2", status: "completed", usage: { input_tokens: 8, output_tokens: 4 } } }),
  ]);
  const body: Json = { model: "m", input: [{ type: "message", role: "user", content: "查一下" }] };
  let corrective: Json | undefined;
  const events = createUndeclaredToolContinuationEvents(parseUpstreamEvents("responses", upstream(responsesFrames), "test-model"), {
    body,
    identities: new Map<string, ToolIdentity>([["tool_web", { name: "web_search", custom: false }]]),
    protocol: "responses",
    parse: (response) => parseUpstreamEvents("responses", response, "test-model"),
    reinvoke: async (next) => {
      corrective = next;
      return done;
    },
    signal: new AbortController().signal,
  });
  const collected = await collect(events);
  assert.ok(collected.some((event) => event.type === "content_delta" && event.delta.text === "直接回答。"));
  const input = corrective!.input as Json[];
  assert.equal(input.length, 3);
  assert.deepEqual(input[1], { type: "function_call", call_id: "call_bad", name: "tool_functions___exec_command", arguments: '{"q":1}' });
  assert.equal(input[2]!.type, "function_call_output");
  assert.equal(input[2]!.call_id, "call_bad");
  assert.match(String(input[2]!.output), /可用工具：tool_web/);
});
