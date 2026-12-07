import { createClientResponse, createUndeclaredToolContinuationEvents, parseUpstreamEvents, type BridgeStreamEvent } from "@agent-proxy/llm-bridge";
import { encodeCodebuddyReasoning } from "./wire.ts";
import type { ClientProtocol } from "@agent-proxy/plugin-api";
import type { CodebuddyToolMap } from "./request.ts";

/**
 * OpenAI Chat Completions 上游 → 客户端协议输出。标准 SSE/JSON、事件外壳、usage、
 * 终态与取消由 @agent-proxy/llm-bridge 统一负责；本层只注入 CodeBuddy 服务合同：
 * DeepSeek 模型的 reasoning 信封回写与 reasoning_content 厂商字段（chat 客户端）。
 */

export interface CodebuddyResponseOptions {
  model: string;
  tools: CodebuddyToolMap;
  stream: boolean;
  signal?: AbortSignal;
  abort?: () => void;
  onComplete?: (response: Record<string, unknown>) => void;
  onChunk?: (chunk: string) => void;
  sanitizeError?: (error: Record<string, unknown>) => Record<string, unknown>;
  /**
   * 未声明工具纠错续轮：body 为已发送的上游请求体；reinvoke 返回新的上游响应。
   * 缺省保持容错层「吞调用 + 公告」的旧行为。
   */
  continuation?: {
    body: Record<string, unknown>;
    reinvoke(body: Record<string, unknown>, signal: AbortSignal): Promise<Response>;
  };
}

export async function createCodebuddyResponse(
  to: ClientProtocol,
  upstream: Response,
  responseOptions: CodebuddyResponseOptions,
): Promise<Response> {
  const deepseek = /deepseek/i.test(responseOptions.model);
  const result = await createClientResponse(to, upstream, {
    upstreamProtocol: "chat-completions",
    model: responseOptions.model,
    stream: responseOptions.stream,
    signal: responseOptions.signal,
    abort: responseOptions.abort,
    onChunk: responseOptions.onChunk,
    onComplete: responseOptions.onComplete,
    sanitizeError: responseOptions.sanitizeError,
    toolIdentities: responseOptions.tools,
    // DeepSeek：reasoning 条目关闭/截断时写回本地回放信封；chat 客户端还原
    // reasoning_content 厂商字段。两者都是服务合同，不进入公共转换核心。
    encodeReasoning: deepseek ? (text) => encodeCodebuddyReasoning(responseOptions.model, text) : undefined,
    chatReasoningField: deepseek ? "reasoning_content" : undefined,
    ...(responseOptions.continuation ? {
      transform: (events) => createUndeclaredToolContinuationEvents(events as AsyncGenerator<BridgeStreamEvent>, {
        body: responseOptions.continuation!.body,
        identities: responseOptions.tools,
        protocol: "chat-completions",
        parse: (response) => parseUpstreamEvents("chat-completions", response, responseOptions.model),
        reinvoke: responseOptions.continuation!.reinvoke,
        signal: responseOptions.signal ?? new AbortController().signal,
      }),
    } : {}),
  });
  return result.response;
}
