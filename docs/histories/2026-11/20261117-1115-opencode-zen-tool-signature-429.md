## [2026-11-17 11:15] | Task: 排查并破除 OpenCode Zen 工具名与参数名指纹 429 门禁

### 🤖 Execution Context
* **Agent ID**: `antigravity`
* **Base Model**: `Gemini 4 Hydrogen (High)`
* **Runtime**: `Antigravity CLI`
* **Git User**: `hubert <hubert@lejian.com>`
* **Branch**: `main`

### 📥 User Query
> 同一个模型 `opencode-zen/hy4-flash-free`，在 Codex 中调用正常（200），在 ZCode 中一直返回 429 `FreeUsageLimitError`（`Too Many Requests`），排查原因并按确认方案修复。

### 🛠 Changes Overview
**Scope:** packages/opencode-zen、test、docs

**Key Actions:**
- **[工具指纹破除]**: 在 `packages/opencode-zen/src/fingerprint.ts` 新增 `OPENCODE_ZEN_BLOCKED_TOOL_SIGNATURES`（精确工具名小写匹配 + 参数属性存在性检测：`read` + `file_path`、`edit` + `old_string`/`new_string`），并合入 `breakOpencodeZenBlockedToolNamePairs` 统一出口对命中工具追加 `_z` 后缀（冲突追加 `_2`、`_3`…），不触及官方垫补的 `read`（`filePath`）与 `edit`（`oldString`/`newString`）。
- **[历史消息一致性]**: 抽取 `nextAvailableToolName`、`applyToolRename` 与 `rewriteHistoryToolCallNames`，当工具声明被改名时同步替换 `messages`（chat `tool_calls` 与 anthropic `tool_use`）、Responses `input`（`function_call`）及 Gemini `contents`（`functionCall`）中的对应历史调用名。
- **[测试与文档]**: 在 `test/opencode-zen-fingerprint.test.ts` 与 `test/opencode-zen-gateway.test.ts` 补充单测与 `/v1/messages` 网关验收测试，验证改名过闸与响应侧 `ToolIdentityMap` 原名还原；同步更新 `docs/fingerprint-data.md` 变更记录。

### 🧠 Design Intent (Why)
通过 ZCode 会话真实请求逐项隔离实测证实：`hy4-flash-free` 返回 429 并非 IP 配额耗尽，而是 OpenCode Zen 上游新增了按「工具名 + snake_case 参数名」识别 Claude Code / ZCode 工具集的反滥用规则（`Read`+`file_path` 与 `Edit`+`old_string`/`new_string` 均会单独触发 `FreeUsageLimitError`，而 Codex 工具集不含此类工具）。复用现有 `breakOpencodeZenBlockedToolNamePairs` 与 `ToolIdentityMap` 映射链路对命中工具确定性改名并在响应流还原，可最小改动消除 ZCode 侧 429 且不影响官方 `read` 门禁垫补。

### 📊 Change Stats
> 数据来自 `git diff --numstat`（仅统计本任务修改的文件，不含同工作区其它未提交任务的在途变更）。

- **Files changed:** 4 (plus this history record)
- **Insertions:** +276
- **Deletions:** -29

| File | +Added | -Removed |
| --- | ---: | ---: |
| `packages/opencode-zen/src/fingerprint.ts` | +179 | -29 |
| `test/opencode-zen-fingerprint.test.ts` | +55 | -0 |
| `test/opencode-zen-gateway.test.ts` | +41 | -0 |
| `docs/fingerprint-data.md` | +1 | -0 |

### 📁 Files Modified
- `packages/opencode-zen/src/fingerprint.ts`
- `test/opencode-zen-fingerprint.test.ts`
- `test/opencode-zen-gateway.test.ts`
- `docs/fingerprint-data.md`
- `docs/histories/2026-11/20261117-1115-opencode-zen-tool-signature-429.md`
