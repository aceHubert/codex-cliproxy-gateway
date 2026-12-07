import { remapUndeclaredToolName, undeclaredToolFeedback, undeclaredToolNotice } from "@agent-proxy/llm-bridge";
import type { ClientProtocol } from "@agent-proxy/plugin-api";
import type { AgyToolMap } from "./request.ts";

/**
 * Antigravity v1internal streamGenerateContent（SSE）→ Codex Responses 事件流。
 *
 * 上游每帧是 v1internal 包装：{"response": master.GenerateContentResponse, "traceId"}。
 * 结构对齐 zcode/codebuddy 的 response.ts：严格 SSE 解析、事件序号连续、快照聚合，
 * 客户端非流式时聚合为完整 JSON。thought=true 的 parts 映射为 reasoning 摘要；
 * 函数调用携带的 thoughtSignature 以 agn1: 信封放进 reasoning 项的 encrypted_content
 * 下发（上游要求回放调用时带回，缺失直接 400）；functionCall 部件按声明表还原
 * function_call/custom_tool_call。
 */

/** 未声明工具纠错续轮：整轮只产出无法映射的调用时，回放被吞调用（含原
 * thoughtSignature）为 functionResponse 纠错结果并换 requestId 续轮；预算耗尽
 * 回退公告降级。缺省保持公告降级的旧行为。 */
export interface AgyUndeclaredContinuationHook {
  /** 首次已发送的 agent 请求信封（含 request.contents）；驱动器克隆后追加纠错历史。 */
  request: Json;
  /** 以纠错后的信封重发上游（streamInfer）；失败抛错或返回非 ok 响应。 */
  infer(body: Json, signal?: AbortSignal): Promise<Response>;
  /** 续轮上限（0 到 2）；默认 1。 */
  maxRetries?: number;
}

export interface AgyResponseOptions {
  model: string;
  tools: AgyToolMap;
  stream: boolean;
  signal?: AbortSignal;
  abort?: () => void;
  onComplete?: (response: Record<string, unknown>) => void;
  onChunk?: (chunk: string) => void;
  sanitizeError?: (error: Record<string, unknown>) => Record<string, unknown>;
  undeclaredContinuation?: AgyUndeclaredContinuationHook;
}

type Json = Record<string, unknown>;

interface MessageBlock {
  kind: "message";
  item: Json;
  outputIndex: number;
  text: string;
}
interface ReasoningBlock {
  kind: "reasoning";
  item: Json;
  outputIndex: number;
  text: string;
}
interface ToolBlock {
  kind: "tool";
  item: Json;
  outputIndex: number;
}
type Block = MessageBlock | ReasoningBlock | ToolBlock;

const encoder = new TextEncoder();
function safely(callback: (() => void) | undefined): void {
  try { callback?.(); } catch { /* 日志回调不能中断响应。 */ }
}
function record(value: unknown, label: string): Json {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`Antigravity ${label} 必须是对象`);
  return value as Json;
}

/** 仅消费一条上游流；严格解析 SSE（多行 data 拼接、注释行忽略）。 */
export async function* readAgyFrames(reader: ReadableStreamDefaultReader<Uint8Array>): AsyncGenerator<Json> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  let data: string[] = [];
  function line(value: string): Json | undefined {
    if (value === "") {
      if (!data.length) return;
      const joined = data.join("\n");
      data = [];
      let parsed: unknown;
      try { parsed = JSON.parse(joined); }
      catch { throw new Error("Antigravity SSE 包含无效 JSON"); }
      return record(parsed, "SSE data");
    }
    if (value.startsWith(":")) return;
    const colon = value.indexOf(":");
    const field = colon < 0 ? value : value.slice(0, colon);
    let content = colon < 0 ? "" : value.slice(colon + 1);
    if (content.startsWith(" ")) content = content.slice(1);
    if (field === "data") data.push(content);
  }
  while (true) {
    const { value, done } = await reader.read();
    buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
    while (true) {
      const position = buffer.search(/[\r\n]/);
      if (position < 0) break;
      if (buffer[position] === "\r" && position + 1 === buffer.length && !done) break;
      const width = buffer[position] === "\r" && buffer[position + 1] === "\n" ? 2 : 1;
      const next = line(buffer.slice(0, position));
      buffer = buffer.slice(position + width);
      if (next) yield next;
    }
    if (done) {
      if (buffer.length || data.length) throw new Error("Antigravity SSE 在事件结束前意外 EOF");
      return;
    }
  }
}

function usageFromUpstream(value: unknown): Json | null {
  if (value === undefined || value === null) return null;
  const usage = record(value, "usageMetadata");
  const count = (key: string): number => typeof usage[key] === "number" ? usage[key] as number : 0;
  const input = count("promptTokenCount");
  const output = count("candidatesTokenCount");
  const result: Json = { input_tokens: input, output_tokens: output, total_tokens: count("totalTokenCount") || input + output };
  const thoughts = count("thoughtsTokenCount");
  if (thoughts > 0) result.output_tokens_details = { reasoning_tokens: thoughts };
  const cached = usage.promptTokensDetails;
  if (cached !== undefined && cached !== null) {
    const details = record(cached, "promptTokensDetails");
    if (typeof details.cachedTokens === "number") result.input_tokens_details = { cached_tokens: details.cachedTokens };
  }
  return result;
}

const SAFETY_FINISH = new Set(["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "RECITATION", "IMAGE_SAFETY", "LANGUAGE"]);

function finishDisposition(finishReason: string | undefined): { status: "completed" | "incomplete" | "failed"; incompleteReason?: string; failure?: string } {
  if (finishReason === undefined || finishReason === "" || finishReason === "STOP") return { status: "completed" };
  if (finishReason === "MAX_TOKENS") return { status: "incomplete", incompleteReason: "max_output_tokens" };
  if (SAFETY_FINISH.has(finishReason)) return { status: "incomplete", incompleteReason: "content_filter" };
  if (finishReason === "MALFORMED_FUNCTION_CALL") return { status: "failed", failure: "Antigravity 上游报告函数调用格式无效，请检查工具声明后重试" };
  return { status: "failed", failure: `Antigravity 上游返回不支持的 finishReason：${finishReason}` };
}

/* ====================== 四种客户端协议的独立渲染层 ====================== */

/**
 * 渲染事件迭代器 → pull 型增量 SSE 响应：客户端每拉一次消费一帧上游事件，
 * 背压沿链路回传；取消时同步取消上游流，让 streamGenerateContent 一并中止。
 */
function incrementalSseResponse(chunks: AsyncGenerator<string>, upstream: ReadableStream<Uint8Array>): Response {
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await chunks.next();
        if (next.done) { controller.close(); return; }
        controller.enqueue(encoder.encode(next.value));
      } catch (error) { controller.error(error); }
    },
    async cancel() {
      // 先取消上游以解除挂起的读取，再终结渲染迭代器释放读取锁。
      await upstream.cancel().catch(() => undefined);
      await chunks.return(undefined).catch(() => undefined);
    },
  }, { highWaterMark: 0 }), { headers: sseHeaders() });
}

interface ClientRenderState {
  model: string;
  stream: boolean;
  onChunk?: (chunk: string) => void;
}

/**
 * AGY 自产 Responses SSE → Chat Completions chunks（含 [DONE]）。本渲染器属于
 * agy 插件包：解析自身产出的受信事件流并重组为客户端协议外壳，
 * 逐帧增量下发（非流式客户端由渲染器聚合）。
 */
async function renderChatClient(responsesSse: ReadableStream<Uint8Array>, state: ClientRenderState): Promise<Response> {
  const id = `chatcmpl-${crypto.randomUUID().replaceAll("-", "")}`;
  const created = Math.floor(Date.now() / 1000);
  let usage: Json | undefined;
  let finish = "stop";
  let model = state.model;
  const frames: string[] = [];
  const push = (delta: Json): string => {
    const chunk = `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`;
    frames.push(chunk);
    return chunk;
  };
  let contentStarted = false;
  async function* iterate(): AsyncGenerator<string> {
    for await (const frame of iterateOwnSse(responsesSse)) {
      const from = frames.length;
      if (frame.type === "response.output_text.delta" && typeof frame.delta === "string") {
        contentStarted = true;
        push({ content: frame.delta, role: contentStarted && !frames.length ? "assistant" : undefined });
      } else if (frame.type === "response.reasoning_summary_text.delta" && typeof frame.delta === "string") {
        push({ reasoning_content: frame.delta });
      } else if (frame.type === "response.refusal.delta" && typeof frame.delta === "string") {
        push({ refusal: frame.delta });
      } else if (frame.type === "response.output_item.added" && record(frame.item, "item").type === "function_call") {
        const item = record(frame.item, "item");
        push({ role: "assistant", tool_calls: [{ index: Number(frame.output_index ?? 0), id: item.call_id ?? "", type: "function", function: { name: item.name ?? "", arguments: "" } }] });
      } else if (frame.type === "response.function_call_arguments.delta" && typeof frame.delta === "string") {
        push({ tool_calls: [{ index: Number(frame.output_index ?? 0), function: { arguments: frame.delta } }] });
      } else if (frame.type === "response.completed" || frame.type === "response.incomplete" || frame.type === "response.failed") {
        const response = record(frame.response, "response");
        if (typeof response.model === "string") model = state.model;
        const output = Array.isArray(response.output) ? response.output : [];
        finish = response.status === "incomplete" ? "length" : output.some((entry) => record(entry, "output").type === "function_call") ? "tool_calls" : "stop";
        if (record(response.usage ?? {}, "usage") && response.usage !== null) {
          const value = record(response.usage, "usage");
          usage = value;
        }
      }
      if (frames.length === from) continue;
      const chunk = frames.slice(from).join("");
      safely(() => state.onChunk?.(chunk));
      yield chunk;
    }
    const tail = [
      `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: {}, finish_reason: finish }] })}\n\n`,
      ...(usage ? [`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [], usage })}\n\n`] : []),
      "data: [DONE]\n\n",
    ];
    frames.push(...tail);
    const text = tail.join("");
    safely(() => state.onChunk?.(text));
    yield text;
  }
  if (!state.stream) {
    // 非流式：聚合为完整 completion JSON。
    for await (const chunk of iterate()) void chunk;
    let content = "";
    const toolCalls = new Map<number, { id: string; function: { name: string; arguments: string } }>();
    let reasoning = "";
    let refusal = "";
    for (const frame of frames) {
      if (!frame.startsWith("data: ") || frame.includes("[DONE]")) continue;
      let parsed: Json;
      try { parsed = JSON.parse(frame.slice(6)); } catch { continue; }
      const choice = Array.isArray(parsed.choices) ? record(parsed.choices[0] ?? {}, "choice") : {};
      const delta = record(choice.delta ?? {}, "delta");
      if (typeof delta.content === "string") content += delta.content;
      if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content;
      if (typeof delta.refusal === "string") refusal += delta.refusal;
      if (Array.isArray(delta.tool_calls)) {
        for (const raw of delta.tool_calls) {
          const call = record(raw, "tool_call");
          const index = typeof call.index === "number" ? call.index : 0;
          const existing = toolCalls.get(index) ?? { id: "", function: { name: "", arguments: "" } };
          if (typeof call.id === "string" && call.id) existing.id = call.id;
          const fn = record(call.function ?? {}, "function");
          if (typeof fn.name === "string" && fn.name) existing.function.name = fn.name;
          if (typeof fn.arguments === "string") existing.function.arguments += fn.arguments;
          toolCalls.set(index, existing);
        }
      }
    }
    const completion: Json = {
      id, object: "chat.completion", created, model,
      choices: [{ index: 0, message: { role: "assistant", ...(content === "" && toolCalls.size ? { content: null } : { content }), ...(reasoning ? { reasoning_content: reasoning } : {}), ...(refusal ? { refusal } : {}), ...(toolCalls.size ? { tool_calls: [...toolCalls.entries()].sort(([a], [b]) => a - b).map(([, call]) => ({ id: call.id, type: "function", function: call.function })) } : {}) }, finish_reason: finish }],
      ...(usage ? { usage } : {}),
    };
    return Response.json(completion);
  }
  return incrementalSseResponse(iterate(), responsesSse);
}

/** AGY 自产 Responses SSE → Gemini generateContent SSE / 完整 JSON，文本增量下发。 */
async function renderGeminiClient(responsesSse: ReadableStream<Uint8Array>, state: ClientRenderState): Promise<Response> {
  let finish = "STOP";
  let model = state.model;
  const parts: Json[] = [];
  const toolArgs = new Map<string, string>();
  const toolNames = new Map<string, string>();
  let usage: Json | undefined;
  const usageMetadata = (): Json | undefined => {
    if (!usage) return undefined;
    const inputTokens = typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
    const outputTokens = typeof usage.output_tokens === "number" ? usage.output_tokens : 0;
    return {
      promptTokenCount: inputTokens,
      candidatesTokenCount: outputTokens,
      totalTokenCount: typeof usage.total_tokens === "number" ? usage.total_tokens : inputTokens + outputTokens,
    };
  };
  async function* iterate(): AsyncGenerator<string> {
    const frameFor = (part: Json): string => `data: ${JSON.stringify({ candidates: [{ content: { parts: [part], role: "model" } }], modelVersion: model })}\n\n`;
    for await (const frame of iterateOwnSse(responsesSse)) {
      if (frame.type === "response.output_text.delta" && typeof frame.delta === "string") {
        const part: Json = { text: frame.delta };
        parts.push(part);
        const text = frameFor(part);
        safely(() => state.onChunk?.(text));
        yield text;
      } else if (frame.type === "response.reasoning_summary_text.delta" && typeof frame.delta === "string") {
        const part: Json = { text: frame.delta, thought: true };
        parts.push(part);
        const text = frameFor(part);
        safely(() => state.onChunk?.(text));
        yield text;
      } else if (frame.type === "response.output_item.added" && record(frame.item, "item").type === "function_call") {
        const item = record(frame.item, "item");
        const callId = typeof item.call_id === "string" ? item.call_id : "";
        toolArgs.set(callId, "");
        toolNames.set(callId, typeof item.name === "string" ? item.name : "");
      } else if (frame.type === "response.function_call_arguments.delta" && typeof frame.delta === "string") {
        const callId = [...toolArgs.keys()].at(-1) ?? "";
        toolArgs.set(callId, (toolArgs.get(callId) ?? "") + frame.delta);
      } else if (frame.type === "response.completed" || frame.type === "response.incomplete" || frame.type === "response.failed") {
        const response = record(frame.response, "response");
        if (typeof response.model === "string") model = state.model;
        finish = response.status === "incomplete" ? "MAX_TOKENS" : "STOP";
        if (response.status === "failed") finish = "OTHER";
        if (record(response.usage ?? {}, "usage") && response.usage !== null) usage = record(response.usage, "usage");
      }
    }
    // functionCall parts 依到达顺序附加在正文之后（Gemini 的候选内容是单序列）。
    for (const [callId, argsText] of toolArgs) {
      let args: Json = {};
      try {
        args = record(JSON.parse(argsText || "{}"), "args");
      } catch { args = {}; }
      const part: Json = { functionCall: { name: toolNames.get(callId) ?? "", args } };
      parts.push(part);
      const text = frameFor(part);
      safely(() => state.onChunk?.(text));
      yield text;
    }
    const terminal: Json = { candidates: [{ content: { role: "model" }, finishReason: finish }], modelVersion: model, ...(usageMetadata() ? { usageMetadata: usageMetadata() } : {}) };
    const text = `data: ${JSON.stringify(terminal)}\n\n`;
    safely(() => state.onChunk?.(text));
    yield text;
  }
  if (state.stream) return incrementalSseResponse(iterate(), responsesSse);
  // 非流式：聚合为完整 generateContent JSON。
  for await (const chunk of iterate()) void chunk;
  const completion: Json = {
    candidates: [{ content: { ...(parts.length > 0 ? { parts } : { parts: [{ text: "" }] }), role: "model" }, finishReason: finish }],
    modelVersion: model,
    ...(usageMetadata() ? { usageMetadata: usageMetadata() } : {}),
  };
  safely(() => state.onChunk?.(JSON.stringify(completion)));
  return Response.json(completion);
}

/** AGY 自产 Responses SSE → Anthropic Messages 事件（message_start/块生命周期/终态），逐帧增量下发。 */
async function renderAnthropicClient(responsesSse: ReadableStream<Uint8Array>, state: ClientRenderState): Promise<Response> {
  const id = `msg_${crypto.randomUUID().replaceAll("-", "")}`;
  let model = state.model;
  const frames: string[] = [];
  const emit = (event: string, payload: Json): void => {
    frames.push(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  };
  let started = false;
  let blockIndex = -1;
  let blockKind: "text" | "thinking" | "tool" | undefined;
  let textValue = "";
  let thinkingValue = "";
  const openTool = (item: Json): void => {
    blockIndex += 1;
    blockKind = "tool";
    emit("content_block_start", { type: "content_block_start", index: blockIndex, content_block: { type: "tool_use", id: item.call_id ?? "", name: item.name ?? "", input: {} } });
  };
  const openThinking = (): void => {
    blockIndex += 1;
    blockKind = "thinking";
    thinkingValue = "";
    emit("content_block_start", { type: "content_block_start", index: blockIndex, content_block: { type: "thinking", thinking: "", signature: "" } });
  };
  const openText = (): void => {
    blockIndex += 1;
    blockKind = "text";
    textValue = "";
    emit("content_block_start", { type: "content_block_start", index: blockIndex, content_block: { type: "text", text: "" } });
  };
  const closeBlock = (): void => {
    if (blockKind === undefined) return;
    emit("content_block_stop", { type: "content_block_stop", index: blockIndex });
    blockKind = undefined;
  };
  let usage: Json = {};
  let stopReason = "end_turn";
  async function* iterate(): AsyncGenerator<string> {
    for await (const frame of iterateOwnSse(responsesSse)) {
      const from = frames.length;
      if (frame.type === "response.created" || frame.type === "response.in_progress") {
        if (!started) {
          started = true;
          const response = record(frame.response, "response");
          if (typeof response.model === "string") model = state.model;
          emit("message_start", { type: "message_start", message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } });
          emit("ping", { type: "ping" });
        }
      } else if (frame.type === "response.output_text.delta" && typeof frame.delta === "string") {
        if (blockKind !== "text") {
          closeBlock();
          openText();
        }
        textValue += frame.delta;
        emit("content_block_delta", { type: "content_block_delta", index: blockIndex, delta: { type: "text_delta", text: frame.delta } });
      } else if (frame.type === "response.reasoning_summary_text.delta" && typeof frame.delta === "string") {
        if (blockKind !== "thinking") {
          closeBlock();
          openThinking();
        }
        thinkingValue += frame.delta;
        emit("content_block_delta", { type: "content_block_delta", index: blockIndex, delta: { type: "thinking_delta", thinking: frame.delta } });
      } else if (frame.type === "response.output_item.added") {
        const item = record(frame.item, "item");
        if (item.type === "function_call") {
          closeBlock();
          openTool(item);
        } else if (item.type === "reasoning" && typeof item.encrypted_content === "string" && item.encrypted_content.startsWith("agn1:")) {
          // thoughtSignature 信封项：渲染为带 signature 的独立 thinking 块，客户端
          // 下一轮回传后由请求侧还原挂回 functionCall（上游缺失直接 400）。
          closeBlock();
          openThinking();
          emit("content_block_delta", { type: "content_block_delta", index: blockIndex, delta: { type: "signature_delta", signature: item.encrypted_content } });
          closeBlock();
        }
      } else if (frame.type === "response.function_call_arguments.delta" && typeof frame.delta === "string") {
        emit("content_block_delta", { type: "content_block_delta", index: blockIndex, delta: { type: "input_json_delta", partial_json: frame.delta } });
      } else if (frame.type === "response.output_item.done" && record(frame.item, "item").type === "function_call") {
        closeBlock();
      } else if (frame.type === "response.completed" || frame.type === "response.incomplete" || frame.type === "response.failed") {
        const response = record(frame.response, "response");
        closeBlock();
        if (record(response.usage ?? {}, "usage") && response.usage !== null) {
          const value = record(response.usage, "usage");
          usage = { input_tokens: typeof value.input_tokens === "number" ? value.input_tokens : 0, output_tokens: typeof value.output_tokens === "number" ? value.output_tokens : 0 };
        }
        const output = Array.isArray(response.output) ? response.output : [];
        stopReason = response.status === "incomplete" ? "max_tokens" : output.some((entry) => record(entry, "output").type === "function_call") ? "tool_use" : "end_turn";
      }
      if (frames.length === from) continue;
      const chunk = frames.slice(from).join("");
      safely(() => state.onChunk?.(chunk));
      yield chunk;
    }
    emit("message_delta", { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: typeof usage.output_tokens === "number" ? usage.output_tokens : 0 } });
    emit("message_stop", { type: "message_stop" });
    const tail = frames.slice(-2).join("");
    safely(() => state.onChunk?.(tail));
    yield tail;
  }
  if (!state.stream) {
    // 非流式：聚合为完整 Message JSON。
    for await (const chunk of iterate()) void chunk;
    const content: Json[] = [];
    let current: Json | undefined;
    for (const frame of frames) {
      if (!frame.startsWith("event: content_block_start")) continue;
      const data = JSON.parse(frame.split("\ndata: ")[1]!) as Json;
      const block = record(data.content_block, "content_block");
      if (block.type === "text") current = { type: "text", text: "" };
      else if (block.type === "thinking") current = { type: "thinking", thinking: "", signature: "" };
      else current = { type: "tool_use", id: block.id ?? "", name: block.name ?? "", input: {} };
      content.push(current);
    }
    for (const frame of frames) {
      if (!frame.startsWith("event: content_block_delta")) continue;
      const data = JSON.parse(frame.split("\ndata: ")[1]!) as Json;
      const index = typeof data.index === "number" ? data.index : 0;
      const delta = record(data.delta, "delta");
      const target = content[index];
      if (!target) continue;
      if (delta.type === "text_delta" && typeof delta.text === "string") target.text = `${target.text}${delta.text}`;
      else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") target.thinking = `${target.thinking}${delta.thinking}`;
      else if (delta.type === "signature_delta" && typeof delta.signature === "string") target.signature = `${target.signature}${delta.signature}`;
      else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
        // 参数按块整段缓存后一次性解析（上游 functionCall 本就整帧到达）。
        try {
          const parsed: unknown = JSON.parse(delta.partial_json);
          if (record(parsed, "tool input")) target.input = parsed;
        } catch { target.input = {}; }
      }
    }
    const message: Json = {
      id, type: "message", role: "assistant", model,
      content: content.length ? content : [{ type: "text", text: "" }],
      stop_reason: stopReason, stop_sequence: null,
      usage: { input_tokens: typeof usage.input_tokens === "number" ? usage.input_tokens : 0, output_tokens: typeof usage.output_tokens === "number" ? usage.output_tokens : 0 },
    };
    return Response.json(message);
  }
  return incrementalSseResponse(iterate(), responsesSse);
}

/** 解析 AGY 自产的 Responses SSE（受信输入：严格 JSON，忽略 event 行）。 */
async function* iterateOwnSse(body: ReadableStream<Uint8Array>): AsyncGenerator<Json> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = frame.split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6)).join("\n");
        if (!data || data === "[DONE]") continue;
        try { yield JSON.parse(data) as Json; } catch { /* 自产流不应出现坏帧；忽略。 */ }
        boundary = buffer.indexOf("\n\n");
      }
    }
  } finally {
    try { reader.releaseLock(); } catch { /* 读取已由取消收尾。 */ }
  }
}

function sseHeaders(): Headers {
  return new Headers({ "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
}

/**
 * 四种客户端协议统一入口：responses 源沿用既有 Responses 输出；chat-completions /
 * anthropic / gemini 源由 AGY 自产 Responses SSE 独立渲染为对应协议外壳。
 */
export async function createAgyClientResponse(to: ClientProtocol, upstream: Response, options: AgyResponseOptions): Promise<Response> {
  if (to === "responses") return createAgyResponse(upstream, options);
  // 非 responses 客户端始终先取 Responses SSE 流（非流式客户端由渲染器聚合），
  // 否则非流式时 createAgyResponse 直接返回聚合 JSON，渲染层无帧可解。
  const responsesOutput = await createAgyResponse(upstream, { ...options, stream: true });
  if (!responsesOutput.body) throw new Error("Antigravity 响应缺少 body");
  const state: ClientRenderState = { model: options.model, stream: options.stream, onChunk: options.onChunk };
  if (to === "chat-completions") return renderChatClient(responsesOutput.body, state);
  if (to === "gemini") return renderGeminiClient(responsesOutput.body, state);
  return renderAnthropicClient(responsesOutput.body, state);
}

export async function createAgyResponse(upstream: Response, options: AgyResponseOptions): Promise<Response> {
  const contentType = upstream.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream")) {
    // 上游忽略 alt=sse 时可能整包返回：包装成单帧 SSE 复用同一事件合成路径。
    let payload: Json;
    try { payload = record(await upstream.json(), "上游响应"); }
    catch { throw new Error("Antigravity 上游响应不是有效 JSON"); }
    if (payload.error !== undefined) {
      const error = record(payload.error, "error");
      throw new Error(typeof error.message === "string" && error.message ? error.message : "Antigravity 上游响应失败");
    }
    const frames = [payload];
    return streamResponses(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")));
        controller.close();
      },
    }), options);
  }
  if (!upstream.body) throw new Error("Antigravity 上游响应缺少 body");
  return streamResponses(upstream.body, options);
}

async function streamResponses(body: ReadableStream<Uint8Array>, options: AgyResponseOptions): Promise<Response> {
  let reader = body.getReader();
  const blocks = new Map<string, Block>();
  const closedBlocks = new Set<Block>();
  const output: Json[] = [];
  const id = `resp_${crypto.randomUUID().replaceAll("-", "")}`;
  const createdAt = Math.floor(Date.now() / 1000);
  let sequence = 0;
  let finalResponse: Json | undefined;
  let finishReason: string | undefined;
  let blockReason: string | undefined;
  let upstreamUsage: Json | null = null;
  let canceled = false;
  let cleaned = false;
  const snapshot = (status: string): Json => ({
    id, object: "response", created_at: createdAt, model: options.model, status,
    output: structuredClone(output), error: null, incomplete_details: null, usage: null,
  });
  const event = (type: string, fields: Json = {}): Json => ({ type, sequence_number: sequence++, ...fields });
  const fields = (block: Block): Json => ({ item_id: block.item.id, output_index: block.outputIndex });

  function finish(status: "completed" | "incomplete" | "failed", error?: Json): Json | undefined {
    if (finalResponse) return;
    for (const block of blocks.values()) {
      if (closedBlocks.has(block)) continue;
      block.item.status = "incomplete";
    }
    finalResponse = { ...snapshot(status), usage: upstreamUsage };
    if (status === "incomplete") {
      finalResponse.incomplete_details = { reason: finishReason === "MAX_TOKENS" ? "max_output_tokens" : "content_filter" };
    }
    if (error) {
      try { finalResponse.error = options.sanitizeError ? options.sanitizeError(error) : error; }
      catch { finalResponse.error = { code: "upstream_error", message: "Antigravity 上游响应失败" }; }
    }
    cleanup();
    safely(() => options.onComplete?.(structuredClone(finalResponse!)));
    return event(`response.${status}`, { response: structuredClone(finalResponse) });
  }
  function cleanup(): void {
    if (cleaned) return;
    cleaned = true;
    options.signal?.removeEventListener("abort", handleAbort);
    safely(options.abort);
  }
  function handleAbort(): void {
    if (finalResponse) return;
    canceled = true;
    finish("failed", { code: "response_cancelled", message: "Antigravity 响应已取消" });
  }
  options.signal?.addEventListener("abort", handleAbort, { once: true });
  if (options.signal?.aborted) handleAbort();

  const pending: Json[] = [];
  function emit(value: Json): void { pending.push(value); }
  /** 本轮被吞的未声明调用（含原始回放部件）；轮末统一裁决续轮或公告降级。 */
  let suppressedCalls: Array<{ name: string; part: Json }> = [];
  /** 本轮是否出现客户端可见的合法调用（工具或原生搜索标记）；出现即不允许纠错续轮。 */
  let legEmittedClientCall = false;

  function ensureMessage(): MessageBlock {
    const existing = blocks.get("message");
    if (existing) return existing as MessageBlock;
    const item: Json = { id: `item_${crypto.randomUUID().replaceAll("-", "")}`, type: "message", role: "assistant", status: "in_progress", content: [] };
    const block: MessageBlock = { kind: "message", item, outputIndex: output.length, text: "" };
    blocks.set("message", block);
    output.push(item);
    emit(event("response.output_item.added", { output_index: block.outputIndex, item: structuredClone(item) }));
    return block;
  }
  function appendMessageText(value: string): void {
    if (!value) return;
    const block = ensureMessage();
    const existing = block.item.content as Json[];
    let index = existing.findIndex((part) => part.type === "output_text");
    if (index < 0) {
      const part = { type: "output_text", text: "", annotations: [], logprobs: [] };
      existing.push(part);
      index = existing.length - 1;
      emit(event("response.content_part.added", { ...fields(block), content_index: index, part: structuredClone(part) }));
    }
    block.text += value;
    existing[index]!.text = block.text;
    emit(event("response.output_text.delta", { ...fields(block), content_index: index, delta: value, logprobs: [] }));
  }
  function ensureReasoning(): ReasoningBlock {
    const existing = blocks.get("reasoning");
    if (existing) return existing as ReasoningBlock;
    const item: Json = { id: `item_${crypto.randomUUID().replaceAll("-", "")}`, type: "reasoning", status: "in_progress", summary: [] };
    const block: ReasoningBlock = { kind: "reasoning", item, outputIndex: output.length, text: "" };
    blocks.set("reasoning", block);
    output.push(item);
    emit(event("response.output_item.added", { output_index: block.outputIndex, item: structuredClone(item) }));
    return block;
  }
  function appendReasoning(value: string): void {
    if (!value) return;
    const block = ensureReasoning();
    const summary = block.item.summary as Json[];
    if (!summary.length) {
      const part = { type: "summary_text", text: "" };
      summary.push(part);
      emit(event("response.reasoning_summary_part.added", { ...fields(block), summary_index: 0, part: structuredClone(part) }));
    }
    block.text += value;
    summary[0]!.text = block.text;
    emit(event("response.reasoning_summary_text.delta", { ...fields(block), summary_index: 0, delta: value }));
  }
  function openToolCall(index: number, call: Json, signature?: string): void {
    const key = `tool:${index}`;
    if (blocks.has(key)) throw new Error(`Antigravity 重复的工具调用序号 ${index}`);
    const name = typeof call.name === "string" ? call.name : "";
    if (!name.trim()) throw new Error("Antigravity functionCall 缺少 name");
    const args = record(call.args ?? {}, "functionCall.args");
    const declaredName = options.tools.has(name) ? name : remapUndeclaredToolName(name, options.tools);
    const mapped = declaredName === undefined ? undefined : options.tools.get(declaredName);
    if (!mapped) {
      // 有纠错续轮钩子时缓冲为候选（含原 thoughtSignature，续轮回放需要），
      // 轮末统一裁决；无钩子保持立即公告降级的旧行为。
      if (options.undeclaredContinuation) {
        suppressedCalls.push({ name, part: { functionCall: { name, args }, ...(signature ? { thoughtSignature: signature } : {}) } });
      } else {
        appendMessageText(undeclaredToolNotice(name));
      }
      return;
    }
    legEmittedClientCall = true;
    // 上游要求回放函数调用时携带 thoughtSignature：以 agn1: 信封放进 reasoning 项的
    // encrypted_content 随调用下发，客户端下一轮回传后由请求侧挂回 functionCall。
    if (signature) {
      const sigItem: Json = { id: `item_${crypto.randomUUID().replaceAll("-", "")}`, type: "reasoning", status: "in_progress", summary: [], encrypted_content: `agn1:${signature}` };
      const sigBlock: ReasoningBlock = { kind: "reasoning", item: sigItem, outputIndex: output.length, text: "" };
      blocks.set(`sig:${index}`, sigBlock);
      output.push(sigItem);
      emit(event("response.output_item.added", { output_index: sigBlock.outputIndex, item: structuredClone(sigItem) }));
    }
    const callId = `call_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;
    const itemId = `item_${crypto.randomUUID().replaceAll("-", "")}`;
    const item: Json = mapped.custom
      ? { id: itemId, type: "custom_tool_call", call_id: callId, name: mapped.name, ...(mapped.namespace === undefined ? {} : { namespace: mapped.namespace }), status: "in_progress", input: "" }
      : { id: itemId, type: "function_call", call_id: callId, name: mapped.name, ...(mapped.namespace === undefined ? {} : { namespace: mapped.namespace }), status: "in_progress", arguments: "" };
    const block: ToolBlock = { kind: "tool", item, outputIndex: output.length };
    blocks.set(key, block);
    output.push(item);
    emit(event("response.output_item.added", { output_index: block.outputIndex, item: structuredClone(item) }));
    // Gemini 的 functionCall 一次给全量 args，不存在参数增量：直接整段下发。
    if (mapped.custom) {
      const input = typeof args.input === "string" ? args.input : JSON.stringify(args.input ?? null);
      block.item.input = input;
      emit(event("response.custom_tool_call_input.delta", { ...fields(block), delta: input }));
    } else {
      const argumentsText = JSON.stringify(args);
      block.item.arguments = argumentsText;
      emit(event("response.function_call_arguments.delta", { ...fields(block), delta: argumentsText }));
    }
  }
  function closeBlocks(result: Json[]): void {
    for (const block of blocks.values()) {
      if (closedBlocks.has(block)) continue;
      closedBlocks.add(block);
      const base = fields(block);
      if (block.kind === "message") {
        const textIndex = (block.item.content as Json[]).findIndex((entry) => entry.type === "output_text");
        if (textIndex >= 0 && block.text) {
          const part = (block.item.content as Json[])[textIndex]!;
          result.push(event("response.output_text.done", { ...base, content_index: textIndex, text: block.text, logprobs: [] }));
          result.push(event("response.content_part.done", { ...base, content_index: textIndex, part: structuredClone(part) }));
        }
      } else if (block.kind === "reasoning") {
        if ((block.item.summary as Json[]).length) {
          result.push(event("response.reasoning_summary_text.done", { ...base, summary_index: 0, text: block.text }));
          result.push(event("response.reasoning_summary_part.done", { ...base, summary_index: 0, part: { type: "summary_text", text: block.text } }));
        }
      } else {
        if (block.item.type === "web_search_call") {
          // 原生搜索由独立本地标记完成，不生成客户端函数参数事件。
        } else if (block.item.type === "custom_tool_call") {
          result.push(event("response.custom_tool_call_input.done", { ...base, input: block.item.input }));
        } else {
          result.push(event("response.function_call_arguments.done", { ...base, arguments: block.item.arguments }));
        }
      }
      block.item.status = "completed";
      result.push(event("response.output_item.done", { output_index: block.outputIndex, item: structuredClone(block.item) }));
    }
  }

  async function* events(): AsyncGenerator<Json> {
    try {
      if (canceled) return;
      yield event("response.created", { response: snapshot("in_progress") });
      yield event("response.in_progress", { response: snapshot("in_progress") });
      const maxRetries = options.undeclaredContinuation?.maxRetries ?? 1;
      if (!Number.isSafeInteger(maxRetries) || maxRetries < 0 || maxRetries > 2) throw new Error("Antigravity 纠错续轮上限必须是 0 到 2 的整数");
      let retries = maxRetries;
      let continuationBody: Json | undefined;
      while (true) {
      let toolIndex = 0;
      // 独立 thoughtSignature 可能跨帧到达，由紧接的调用消费，包括被忽略的调用。
      let pendingSignature: string | undefined;
      finishReason = undefined;
      blockReason = undefined;
      suppressedCalls = [];
      legEmittedClientCall = false;
      for await (const frame of readAgyFrames(reader)) {
        if (canceled) return;
        if (frame.error !== undefined) {
          const original = record(frame.error, "error");
          const terminal = finish("failed", {
            code: typeof original.code === "number" || typeof original.code === "string" ? String(original.code) : "upstream_error",
            message: typeof original.message === "string" && original.message ? original.message : "Antigravity 上游响应失败",
            upstream_error: original,
          });
          if (terminal && !canceled) yield terminal;
          return;
        }
        if (frame.agyWebSearch !== undefined) {
          // 内部调用的签名只在服务器续轮回放，不能误配给下一轮客户端函数。
          pendingSignature = undefined;
          legEmittedClientCall = true;
          const search = record(frame.agyWebSearch, "agyWebSearch");
          const searchId = typeof search.id === "string" && search.id ? search.id : undefined;
          const query = typeof search.query === "string" ? search.query : undefined;
          if (!searchId || !query || !["in_progress", "completed"].includes(String(search.status))) throw new Error("Antigravity 原生搜索标记无效");
          const key = `search:${searchId}`;
          let block = blocks.get(key) as ToolBlock | undefined;
          if (!block) {
            const item: Json = { id: searchId, type: "web_search_call", status: "in_progress", action: { type: "search", query } };
            block = { kind: "tool", item, outputIndex: output.length };
            blocks.set(key, block);
            output.push(item);
            yield event("response.output_item.added", { output_index: block.outputIndex, item: structuredClone(item) });
            yield event("response.web_search_call.in_progress", fields(block));
          }
          if (search.status === "completed") {
            if (closedBlocks.has(block)) throw new Error("Antigravity 原生搜索重复结束");
            block.item.status = "completed";
            if (Array.isArray(search.results)) block.item.results = search.results;
            closedBlocks.add(block);
            yield event("response.web_search_call.completed", fields(block));
            yield event("response.output_item.done", { output_index: block.outputIndex, item: structuredClone(block.item) });
          }
          continue;
        }
        const inner = frame.response === undefined || frame.response === null ? undefined : record(frame.response, "response");
        if (inner === undefined) continue;
        const usage = usageFromUpstream(inner.usageMetadata);
        if (usage) upstreamUsage = usage;
        const feedback = inner.promptFeedback === undefined || inner.promptFeedback === null
          ? undefined : record(inner.promptFeedback, "promptFeedback");
        if (feedback !== undefined && typeof feedback.blockReason === "string" && feedback.blockReason) {
          blockReason = feedback.blockReason;
        }
        if (!Array.isArray(inner.candidates)) continue;
        const candidate = record(inner.candidates[0] ?? {}, "candidates[0]");
        if (typeof candidate.finishReason === "string" && candidate.finishReason) finishReason = candidate.finishReason;
        const content = candidate.content === undefined || candidate.content === null
          ? {} : record(candidate.content, "candidates[0].content");
        if (!Array.isArray(content.parts)) {
          for (const value of pending.splice(0)) yield value;
          continue;
        }
        for (const raw of content.parts) {
          const part = record(raw, "candidates[0].content.parts");
          const signature = typeof part.thoughtSignature === "string" && part.thoughtSignature
            ? part.thoughtSignature : undefined;
          if (part.functionCall !== undefined && part.functionCall !== null) {
            const callSignature = signature ?? pendingSignature;
            pendingSignature = undefined;
            openToolCall(toolIndex++, record(part.functionCall, "functionCall"), callSignature);
            continue;
          }
          if (signature) pendingSignature = signature;
          if (typeof part.text !== "string" || !part.text) continue;
          if (part.thought === true) appendReasoning(part.text);
          else appendMessageText(part.text);
        }
        for (const value of pending.splice(0)) yield value;
      }
      if (canceled) return;
      if (blockReason !== undefined) {
        const terminal = finish("incomplete");
        if (terminal) yield terminal;
        return;
      }
      const disposition = finishDisposition(finishReason);
      if (disposition.status === "failed") {
        const terminal = finish("failed", { code: "agy_finish_error", message: disposition.failure });
        if (terminal && !canceled) yield terminal;
        return;
      }
      // 纠错续轮裁决：整轮只产出被吞调用时回填纠错历史并换 requestId 重发，
      // 复用 search-loop 的续轮语义（保留 sessionId、toolConfig ANY 翻 AUTO）。
      if (options.undeclaredContinuation && suppressedCalls.length > 0 && !legEmittedClientCall && retries > 0) {
        retries -= 1;
        options.signal?.throwIfAborted();
        continuationBody ??= structuredClone(options.undeclaredContinuation.request);
        const inner = record(continuationBody.request, "agent 信封");
        if (!Array.isArray(inner.contents)) throw new Error("Antigravity 纠错续轮缺少 contents");
        const feedback = undeclaredToolFeedback(suppressedCalls, [...options.tools.keys()]);
        const contents = inner.contents as unknown[];
        contents.push(
          { role: "model", parts: suppressedCalls.map((call) => structuredClone(call.part)) },
          { role: "user", parts: suppressedCalls.map((call) => ({ functionResponse: { name: call.name, response: { output: feedback } } })) },
        );
        // 首轮显式要求调用工具时，续轮允许模型直接给出最终答案（toolConfig 可选，
        // 用不抛错的守卫判断）。
        const toolConfig = inner.toolConfig;
        const callingConfig = toolConfig !== null && typeof toolConfig === "object" && !Array.isArray(toolConfig)
          ? (toolConfig as Json).functionCallingConfig : undefined;
        if (callingConfig !== null && typeof callingConfig === "object" && !Array.isArray(callingConfig)
          && (callingConfig as Json).mode === "ANY") {
          inner.toolConfig = { functionCallingConfig: { mode: "AUTO" } };
        }
        if (typeof continuationBody.requestId === "string") continuationBody.requestId = continuationBody.requestId.replace(/[^/]*$/, crypto.randomUUID());
        const next = await options.undeclaredContinuation.infer(continuationBody, options.signal);
        if (!next.ok || !next.body) throw new Error(`Antigravity 纠错续轮上游返回 HTTP ${next.status}`);
        void reader.cancel().catch(() => undefined);
        reader = next.body.getReader();
        continue;
      }
      const result: Json[] = [];
      // 未续跑的被吞调用按统一公告降级；公告先于条目收尾，保持文本流次序。
      for (const call of suppressedCalls) appendMessageText(undeclaredToolNotice(call.name));
      for (const value of pending.splice(0)) result.push(value);
      closeBlocks(result);
      const terminal = finish(disposition.status);
      for (const value of result) yield value;
      if (terminal) yield terminal;
      return;
    }
    } catch (error) {
      const terminal = finish("failed", { code: "upstream_protocol_error", message: error instanceof Error ? error.message : String(error) });
      if (terminal && !canceled) yield terminal;
    } finally {
      cleanup();
      try { reader.releaseLock(); } catch { /* 正在取消的读取由 cancel 收尾。 */ }
    }
  }

  const iterator = events();
  if (!options.stream) {
    for await (const value of iterator) safely(() => options.onChunk?.(JSON.stringify(value)));
    const response = finalResponse ?? snapshot("failed");
    return Response.json(response, { status: finalResponse?.status === "failed" || canceled ? 502 : 200 });
  }
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (canceled || next.done) { controller.close(); return; }
        const chunk = `event: ${next.value.type}\ndata: ${JSON.stringify(next.value)}\n\n`;
        safely(() => options.onChunk?.(chunk));
        controller.enqueue(encoder.encode(chunk));
      } catch (error) { if (!canceled) controller.error(error); }
    },
    async cancel() {
      handleAbort();
      cleanup();
      await iterator.return(undefined);
      reader.cancel().catch(() => undefined);
    },
  }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } });
}
