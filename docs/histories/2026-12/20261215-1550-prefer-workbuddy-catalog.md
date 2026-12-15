## [2026-12-15 15:50] | Task: 同地域同名模型优先展示 WorkBuddy

### 🤖 Execution Context
* **Agent ID**: `codex`
* **Base Model**: `GPT-6`
* **Runtime**: `Codex`
* **Git User**: `hubert <hubert@lejian.com>`
* **Branch**: `fix/prefer-workbuddy-catalog`

### 📥 User Query
> 按 WorkBuddy 优先规则审查并提交现有改动，创建 PR，保留上游模型 ID。

### 🛠 Changes Overview
**Scope** 涉及 `@agent-proxy/codebuddy` 目录去重及网关、模型同步测试。

- 同地域且裸模型 ID 相同时优先保留 WorkBuddy 条目，同产品内仍按倍率升序选择。
- 更新目录查询、刷新、重载、静态目录重新发布及双地域模型同步的预期结果。
- 保留各产品的独立缓存和显式前缀路由。已有精确排除规则仍按完整 ID 匹配。

### 🧠 Design Intent (Why)
同地域的两个产品可能返回相同模型。目录统一展示 WorkBuddy 条目，同时保留另一地域和各产品独有的模型。已有客户端仍可用 CodeBuddy 前缀请求可服务的模型。

### 📊 Change Stats
> 根据 `git diff --shortstat` 和 `git diff --numstat` 统计本次代码与测试，不含本记录。

- **Files changed:** 4
- **Insertions:** +31
- **Deletions:** -29

| File | +Added | -Removed |
| --- | ---: | ---: |
| `packages/codebuddy/src/catalog.ts` | +5 | -5 |
| `test/codebuddy-catalog.test.ts` | +7 | -7 |
| `test/codebuddy-gateway.test.ts` | +14 | -12 |
| `test/codebuddy-model-sync.test.ts` | +5 | -5 |

### 📁 Files Modified
- `packages/codebuddy/src/catalog.ts`
- `test/codebuddy-catalog.test.ts`
- `test/codebuddy-gateway.test.ts`
- `test/codebuddy-model-sync.test.ts`
