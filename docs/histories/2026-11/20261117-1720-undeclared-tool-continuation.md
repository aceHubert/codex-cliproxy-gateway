## [2026-11-17 17:20] | Task: 未声明工具调用的纠错续轮

### 🤖 Execution Context
* **Agent ID**: `zcode`
* **Base Model**: `GLM-5.3`
* **Runtime**: `ZCode Desktop`
* **Git User**: `hubert <hubert@lejian.com>`
* **Branch**: `main`

### 📥 User Query
> 「[网关] 上游调用了未声明的工具 tool_functions___exec_command，已忽略该调用」这个问题会导致直接中断，不会继续执行选择其它工具。开始实施（按已批准的执行计划，直接在当前分支修改）。

### 🛠 Changes Overview
**Scope:** packages/llm-bridge、packages/opencode-zen、packages/qoder、packages/codebuddy、packages/agy、test

**Key Actions:**
- **[桥接驱动器]**: 新增 `continuation.ts`——transform 形态的事件驱动器：文本/思考增量实时流出；工具调用事件与终态 withholding 到 message_end 裁决；出现已声明（或骨架唯一可还原）调用即冲刷缓冲公告并直通；整轮全吞且预算未耗尽时按上游协议构造「assistant 调用 + 纠错工具结果」追加进请求体并重发（chat/responses/anthropic/gemini 四种历史形状，call_id 严格配对）；用量跨轮求和、billing 取末次；预算默认 1 次（上限 2），耗尽回退容错层公告兜底。导出 `undeclaredToolNotice` 供统一文案。
- **[opencode-zen 接入]**: `renderOpencodeZenClientOutput` 新增可选 `continuation` 参数；五个渲染调用点（chat/responses/anthropic/gemini 客户端的跨协议路径与 responses 非流式聚合）统一以已发送体为基底重发。
- **[qoder 接入]**: `translateQoderResponse` 支持 continuation（计费增补套在驱动器外层，续轮解包共享 billing）；reinvoke 重走排队恢复层并重建模型配置。
- **[codebuddy 接入]**: `createCodebuddyResponse` 同款接入；reinvoke 凭据与身份头按当前请求同源重建。
- **[agy 公告统一]**: 响应层未声明工具公告改用桥接 `undeclaredToolNotice`（含工具名回显，参数与畸形名变体继续屏蔽）；边界白名单测试同步更新。agy 驱动器级续轮列为技术债。
- **[测试]**: 桥接驱动器 8 个合成事件单测；opencode-zen/qoder/codebuddy 各 1-2 个两段式事故复演验收（首轮全吞 → 续轮改用已声明工具 / 预算耗尽回退）；agy 文案断言对齐统一口径。

### 🧠 Design Intent (Why)
事故复盘（`opencode-zen-v1-responses-http-20261117095900.log`）：模型调用历史见过的未声明工具名时，容错层只能吞掉调用并注入公告——公告以 assistant 文本终结回合，客户端视为最终回复，模型失去同轮自纠机会。单向变换无法重发上游，因此纠错续轮必须由持有重发能力的插件层闭环：桥接提供裁决与纠错历史构造（transform 可套入各插件既有 parse 链），插件提供 reinvoke（信封、鉴权、排队恢复各归其主）。预算限 1 次以平衡 194k 级上下文的重复计费。

### 📊 Change Stats
> 数据来自 `git diff --shortstat`（单提交）。

- **Files changed:** 19
- **Insertions:** +981
- **Deletions:** -42

| File | +Added | -Removed |
| --- | ---: | ---: |
| `packages/llm-bridge/src/continuation.ts` | +216 | -0 |
| `test/llm-bridge-continuation.test.ts` | +238 | -0 |
| `test/opencode-zen-continuation.test.ts` | +159 | -0 |
| `packages/opencode-zen/src/index.ts` | +76 | -20 |
| `test/codebuddy-gateway.test.ts` | +68 | -0 |
| `test/qoder-gateway.test.ts` | +49 | -0 |
| `packages/qoder/src/response.ts` | +33 | -6 |
| `docs/exec-plans/active/undeclared-tool-continuation.md` | +52 | -0 |
| `packages/codebuddy/src/response.ts` | +19 | -1 |
| `packages/codebuddy/src/index.ts` | +16 | -0 |
| `packages/qoder/src/index.ts` | +16 | -0 |
| `packages/opencode-zen/src/convert.ts` | +20 | -1 |
| 其余 8 个文件 | +64 | -14 |

### 📁 Files Modified
- `packages/llm-bridge/src/continuation.ts`（新增）、`index.ts`、`output.ts`
- `packages/opencode-zen/src/convert.ts`、`index.ts`
- `packages/qoder/src/response.ts`、`index.ts`
- `packages/codebuddy/src/response.ts`、`index.ts`
- `packages/agy/src/response.ts`
- `test/llm-bridge-continuation.test.ts`（新增）、`test/opencode-zen-continuation.test.ts`（新增）
- `test/qoder-gateway.test.ts`、`test/codebuddy-gateway.test.ts`、`test/agy-protocol.test.ts`、`test/agy-response.test.ts`、`test/llm-bridge-boundaries.test.ts`
- `docs/exec-plans/active/undeclared-tool-continuation.md`（新增）、`docs/exec-plans/tech-debt-tracker.md`

### ✅ Verification
- `bun run check`：构建 + 类型检查 + 1445 个测试全部通过（0 fail），含 12 个新增/调整用例。
- 两段式验收覆盖：opencode-zen（事故通道）、qoder（含计费增补与用量合并断言）、codebuddy；预算耗尽回退路径不中断流。
