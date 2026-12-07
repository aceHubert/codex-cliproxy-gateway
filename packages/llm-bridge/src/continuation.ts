/**
 * 未声明工具调用的纠错续轮驱动器。
 *
 * 上游整轮只产出无法映射回已声明工具的调用时，客户端输出渲染器内的容错层只能
 * 吞掉调用并注入公告（单向变换无法重发上游），回合以公告文本终结、模型失去同轮
 * 自纠机会（2026-11-17 opencode-zen/hy4-flash-free 事故）。本驱动器在插件层闭环：
 * 文本/思考增量照常实时流出；工具调用事件与终态 withholding 到该轮 message_end
 * 再决定——出现已声明（或骨架唯一可还原）调用即放行本轮；整轮全被吞且重试预算
 * 未耗尽时，把被吞调用按上游协议构造为「assistant 工具调用 + 纠错工具结果」追加
 * 进请求体并重发上游，让模型同轮改用已声明工具或直接回答；预算耗尽回退为容错层
 * 同款公告 + 原终态（stop_reason 降级仍由渲染器容错层完成）。
 */

import { remapUndeclaredToolName, undeclaredToolNotice } from "./output.ts";
import type { BridgeStreamEvent, BridgeUsage, ToolIdentityMap } from "./types.ts";
import type { ClientProtocol } from "@agent-proxy/plugin-api";

type Json = Record<string, unknown>;

export interface UndeclaredToolContinuationOptions {
  /** 首次已发送的上游请求体（转换后内层）；驱动器克隆后追加纠错历史，不改调用方对象。 */
  body: Json;
  /** 与该请求一致的工具身份表（安全名 → 身份）。 */
  identities: ToolIdentityMap;
  /** 上游端点协议，决定纠错历史消息形状（gemini 期望 generateContent 的 contents 体）。 */
  protocol: ClientProtocol;
  /** 续轮响应 → 桥接事件流；实现绑定 parseUpstreamEvents（或协议解包链）与展示模型。 */
  parse(response: Response): AsyncIterable<BridgeStreamEvent>;
  /** 用纠错后的请求体重发上游；实现负责信封包装、鉴权与排队恢复。 */
  reinvoke(body: Json, signal: AbortSignal): Promise<Response>;
  signal: AbortSignal;
  /** 单请求最大纠错续轮次数（0 到 2）；默认 1。 */
  maxRetries?: number;
}

interface SuppressedCall {
  /** 上游回吐的调用 id；纠错历史按它与工具结果严格配对。 */
  id: string;
  name: string;
  args: string;
}

function isRecord(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** 数值用量跨轮求和；billing 等私有字段保留最后一次观测。 */
function mergeUsage(into: BridgeUsage | undefined, from: BridgeUsage | undefined): BridgeUsage | undefined {
  if (!from) return into;
  const result: BridgeUsage = { ...into };
  for (const key of ["inputTokens", "outputTokens", "totalTokens", "cachedInputTokens", "cacheCreationInputTokens", "reasoningTokens"] as const) {
    const value = from[key];
    if (typeof value === "number") result[key] = (result[key] ?? 0) + value;
  }
  if (from.billing !== undefined) result.billing = from.billing;
  return result;
}

/** 喂给模型的纠错工具结果：说明被吞调用与可用工具，引导同轮自纠。 */
export function undeclaredToolFeedback(calls: Array<{ name: string }>, declaredNames: string[]): string {
  const suppressed = calls.map((call) => call.name).join("、");
  return declaredNames.length
    ? `[网关] 以下工具未在本次请求中声明，调用未被执行：${suppressed}。可用工具：${declaredNames.join("、")}。请改用已声明的工具，或直接回答。`
    : `[网关] 以下工具未在本次请求中声明，调用未被执行：${suppressed}。本次请求未声明任何工具，请直接回答。`;
}

function parseArgs(args: string): Json {
  if (!args.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(args);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** 按上游协议把被吞调用追加为可回放历史：调用与纠错结果严格成对，符合各上游校验。 */
function appendCorrectiveHistory(body: Json, protocol: ClientProtocol, calls: SuppressedCall[], turnText: string, feedback: string): void {
  if (protocol === "chat-completions") {
    const messages = Array.isArray(body.messages) ? body.messages as Json[] : [];
    body.messages = [...messages, {
      role: "assistant",
      content: turnText || null,
      tool_calls: calls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.args || "{}" } })),
    }, ...calls.map((call) => ({ role: "tool", tool_call_id: call.id, content: feedback }))];
    return;
  }
  if (protocol === "responses") {
    const input = Array.isArray(body.input) ? body.input as unknown[] : [];
    body.input = [...input,
      ...(turnText ? [{ type: "message", role: "assistant", content: [{ type: "output_text", text: turnText }] }] : []),
      ...calls.flatMap((call) => [
        { type: "function_call", call_id: call.id, name: call.name, arguments: call.args || "{}" },
        { type: "function_call_output", call_id: call.id, output: feedback },
      ])];
    return;
  }
  if (protocol === "anthropic") {
    const messages = Array.isArray(body.messages) ? body.messages as Json[] : [];
    body.messages = [...messages, {
      role: "assistant",
      content: [
        ...(turnText ? [{ type: "text", text: turnText }] : []),
        ...calls.map((call) => ({ type: "tool_use", id: call.id, name: call.name, input: parseArgs(call.args) })),
      ],
    }, {
      role: "user",
      content: calls.map((call) => ({ type: "tool_result", tool_use_id: call.id, content: feedback })),
    }];
    return;
  }
  const contents = Array.isArray(body.contents) ? body.contents as Json[] : [];
  body.contents = [...contents, {
    role: "model",
    parts: [
      ...(turnText ? [{ text: turnText }] : []),
      ...calls.map((call) => ({ functionCall: { name: call.name, args: parseArgs(call.args) } })),
    ],
  }, {
    role: "user",
    parts: calls.map((call) => ({ functionResponse: { name: call.name, response: { output: feedback } } })),
  }];
}

/**
 * 事件变换形态的驱动器：首轮事件由调用方管线自行解析后传入，本驱动器只负责
 * withholding 裁决与续轮重发（续轮响应用 options.parse 解析）。可直接作为渲染器
 * 的 transform 使用；渲染器容错层套在本流之外，看到的已是净化事件（声明名或纯文
 * 本），其公告与 stop_reason 降级仅在重试耗尽的兜底路径生效。
 */
export async function* createUndeclaredToolContinuationEvents(
  firstTurn: AsyncIterable<BridgeStreamEvent>,
  options: UndeclaredToolContinuationOptions,
): AsyncGenerator<BridgeStreamEvent> {
  const maxRetries = options.maxRetries ?? 1;
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0 || maxRetries > 2) {
    throw new Error("纠错续轮次数必须是 0 到 2 的整数");
  }
  const declaredNames = [...options.identities.keys()];
  let retries = maxRetries;
  let correctiveBody: Json | undefined;
  let usageTotal: BridgeUsage | undefined;
  let started = false;
  let events = firstTurn;
  while (true) {
    options.signal.throwIfAborted();
    const suppressed = new Map<string, SuppressedCall>();
    // 未决模式缓冲：被吞调用的公告文本，出现已声明调用或轮次终结时才决定去留。
    const pendingNotices: BridgeStreamEvent[] = [];
    let passedToolCall = false;
    let turnText = "";
    let finalEnd: Extract<BridgeStreamEvent, { type: "message_end" }> | undefined;
    for await (const event of events) {
      options.signal.throwIfAborted();
      if (event.type === "message_start") {
        if (!started) {
          started = true;
          yield event;
        }
        continue;
      }
      if (event.type === "content_delta" || event.type === "thinking_signature") {
        if (event.type === "content_delta" && typeof event.delta.text === "string") turnText += event.delta.text;
        yield event;
        continue;
      }
      if (event.type === "error") {
        yield event;
        return;
      }
      if (event.type === "tool_call_start") {
        const name = event.tool_call.name;
        const remapped = options.identities.has(name) ? name : remapUndeclaredToolName(name, options.identities);
        if (remapped !== undefined) {
          // 首个合法调用出现：本轮不可能再整轮全吞，冲刷缓冲公告后进入直通模式。
          for (const buffered of pendingNotices.splice(0)) yield buffered;
          passedToolCall = true;
          yield remapped === name ? event : { ...event, tool_call: { ...event.tool_call, name: remapped } };
        } else {
          suppressed.set(event.tool_call.id, { id: event.tool_call.id, name, args: "" });
          pendingNotices.push({ type: "content_delta", delta: { text: undeclaredToolNotice(name) } });
        }
        continue;
      }
      if (event.type === "tool_call_delta") {
        const entry = suppressed.get(event.tool_call.id);
        if (entry) {
          entry.args += event.tool_call.arguments_delta;
          continue;
        }
        yield event;
        continue;
      }
      if (event.type === "tool_call_end") {
        if (suppressed.has(event.tool_call.id)) continue;
        yield event;
        continue;
      }
      // message_end：该轮终态， withholding 至此统一裁决。
      usageTotal = mergeUsage(usageTotal, event.usage);
      finalEnd = event;
      break;
    }
    if (finalEnd === undefined) return;
    if (passedToolCall || suppressed.size === 0 || retries <= 0) {
      for (const buffered of pendingNotices) yield buffered;
      yield { ...finalEnd, usage: usageTotal };
      return;
    }
    retries -= 1;
    correctiveBody ??= structuredClone(options.body);
    const calls = [...suppressed.values()];
    appendCorrectiveHistory(correctiveBody, options.protocol, calls, turnText, undeclaredToolFeedback(calls, declaredNames));
    events = options.parse(await options.reinvoke(correctiveBody, options.signal));
  }
}
