## [2026-12-11 17:09] | Task: 修复 SSE 过载退避缩短与 response.failed 改写并支持配置 wsDialTimeoutMs

### 🤖 Execution Context
* **Agent ID**: `antigravity`
* **Base Model**: `Gemini 4 Neon`
* **Runtime**: `Antigravity`
* **Git User**: `hubert <hubert@lejian.com>`
* **Branch**: `fix/undeclared-tool-continuation`

### 📥 User Query
> 排查客户端 WS 收到 `server_is_overloaded` 后降级 SSE 仍退避约 6 分钟的问题（先加诊断日志验证，再实施修复），并在排查 WS 慢握手超时触发 426 降级后，将上游 WS 握手超时 `wsDialTimeoutMs` 接入网关配置文件（默认 10s，可按需放宽）。

### 🛠 Changes Overview
**Scope:** `@agent-proxy/gateway`（`realtime.ts`、`gateway.ts`、`types.ts`、`cli.ts`、`config.schema.json`）、`test/realtime.test.ts`

**Key Actions:**
- **修复 HTTP SSE 过载退避缩短遗漏**：在 `apps/gateway/src/gateway.ts` 放宽 SSE 流识别条件——除响应头 `content-type` 包含 `text/event-stream` 外，当响应缺失 `content-type` 或为 `application/octet-stream` 且客户端请求携带 `accept: text/event-stream` 或 `stream: true` 时，同样经过 `shortenOverloadRetrySseBody`；同时在 HTTP `429/503` 命中过载改写时同步缩短 `retry-after-ms` 响应头。
- **补齐 `response.failed` 过载退避改写**：在 `apps/gateway/src/realtime.ts` 扩展 `rewriteOverloadErrorJson`，同时改写 `type: "error"`（`error.headers`）与紧随其后的 `type: "response.failed"`（`response.error.headers`）中的 `retry-after` 和 `retry-after-ms`，并兼容冒号前后空白。
- **清理临时诊断日志**：移除排查阶段在 `realtime.ts` 与 `gateway.ts` 中临时加入的握手探针及 `[diag:overload-retry]` 日志输出。
- **将 WS 握手超时接入配置文件**：在 `types.ts`、`config.schema.json`、`cli.ts`（审计字段）新增可选字段 `wsDialTimeoutMs`（正整数毫秒，`minimum: 1000`，默认 `10000`）；`realtime.ts` 导出 `DEFAULT_UPSTREAM_DIAL_TIMEOUT_MS` 与 `resolveUpstreamDialTimeoutMs()`，`gateway.ts` 将 `config.wsDialTimeoutMs` 透传至 Realtime sideband 与 Responses WS 拨号入口。
- **补充回归测试**：在 `test/realtime.test.ts` 新增 4 条测试，覆盖 `response.failed` 改写、缺 `content-type` / `application/octet-stream` SSE 改写与非 SSE 二进制不误伤、`wsDialTimeoutMs` 归一化与 Schema 校验，以及端到端 WS 握手超时生效。

### 🧠 Design Intent (Why)
1. 线上日志实证 ChatGPT backend 返回的 HTTP 200 SSE 响应头缺失 `content-type`（部分代理会兜底为 `application/octet-stream`），此前严格匹配 `content-type.includes("text/event-stream")` 导致降级 SSE 后过载退避缩短完全跳过，客户端按原始 304–369s 反复干等；同时上游每次过载会紧接着下发含原始 `retry-after` 的 `response.failed` 帧，需要同步改写消除隐患。
2. 节点/代理偶发抖动时 WS 握手可能超过默认 10s 被回 426，迫使客户端退避到全量重传上下文的 HTTP-SSE；该网关通过 `launchd` 常驻运行，将 `wsDialTimeoutMs` 放入 `config.json`（并同步 `config.schema.json`）比环境变量更便于长期维护与审计。

### 📊 Change Stats
> 数据来自 `git diff HEAD --shortstat` 与 `git diff HEAD --numstat`（针对本次任务改动文件；含清理此前提交的临时诊断日志）。

- **Files changed:** 6
- **Insertions:** +236
- **Deletions:** -297

| File | +Added | -Removed |
| --- | ---: | ---: |
| `apps/gateway/config.schema.json` | +6 | -0 |
| `apps/gateway/src/cli.ts` | +1 | -0 |
| `apps/gateway/src/gateway.ts` | +32 | -125 |
| `apps/gateway/src/realtime.ts` | +35 | -172 |
| `apps/gateway/src/types.ts` | +5 | -0 |
| `test/realtime.test.ts` | +157 | -0 |

### 📁 Files Modified
- `apps/gateway/config.schema.json`
- `apps/gateway/src/cli.ts`
- `apps/gateway/src/gateway.ts`
- `apps/gateway/src/realtime.ts`
- `apps/gateway/src/types.ts`
- `test/realtime.test.ts`
