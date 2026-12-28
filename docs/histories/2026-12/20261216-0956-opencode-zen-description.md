## [2026-12-16 09:56] | Task: OpenCode Zen 目录保留上游模型描述

### 🤖 Execution Context
* **Agent ID**: `codex`
* **Base Model**: `GPT-6`
* **Runtime**: `Codex`
* **Git User**: `hubert <hubert@lejian.com>`
* **Branch**: `main`

### 📥 User Query
> 使用 OpenCode Zen 上游提供的 description，删除网关附加的指纹转发和协议转换文案。

### 🛠 Changes Overview
**Scope** 涉及 `@agent-proxy/opencode-zen` 模型目录与网关目录测试。

- 从上游模型列表按 ID 读取首个非空描述，去掉首尾空白，保留原文和段落。缺少有效描述时使用「OpenCode Zen 免费模型」和展示名。
- 描述与模型 ID 一起刷新、缓存和重载。上游请求失败时保留上次成功的内容，旧缓存可继续读取。
- 测试覆盖重复 ID、无效描述、离线重载、旧缓存、仅描述变化时的客户端缓存失效，以及 Codex 完整目录响应。
- 2026-12-28 复核并归档，补充目录缓存说明及 12 月 16 日不同模型的 429 对照观察。未重放线上请求。
- OpenCode Zen 专项测试 118 项通过，`bun run check` 全量测试 1580 项通过。

### 🧠 Design Intent (Why)
上游描述包含版本和能力信息。将它与模型列表同步更新，能在模型 ID 不变时及时显示新版说明，同时保留现有免费筛选、模型名称和请求路由。

### 📊 Change Stats
> 根据 `git diff --cached --shortstat` 和 `git diff --cached --numstat` 统计代码、测试与文档，不含本记录。

- **Files changed:** 5
- **Insertions:** +141
- **Deletions:** -28

| File | +Added | -Removed |
| --- | ---: | ---: |
| `docs/exec-plans/completed/opencode-zen-catalog-description.md` | +30 | -0 |
| `docs/fingerprint-data.md` | +11 | -2 |
| `packages/opencode-zen/src/catalog.ts` | +41 | -23 |
| `test/opencode-zen-catalog.test.ts` | +56 | -2 |
| `test/opencode-zen-gateway.test.ts` | +3 | -1 |

### 📁 Files Modified
- `docs/exec-plans/completed/opencode-zen-catalog-description.md`
- `docs/fingerprint-data.md`
- `packages/opencode-zen/src/catalog.ts`
- `test/opencode-zen-catalog.test.ts`
- `test/opencode-zen-gateway.test.ts`
