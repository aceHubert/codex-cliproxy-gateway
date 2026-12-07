## [2026-12-07 18:24] | Task: 归档未声明工具续轮执行计划并修正分支上的类型与用例问题

### 🤖 Execution Context
* **Agent ID**: `ZCode`
* **Base Model**: `zai-api/GLM-5.4`
* **Runtime**: `ZCode Desktop`
* **Git User**: `hubert <hubert@lejian.com>`
* **Branch**: `fix/undeclared-tool-continuation`

### 📥 User Query
> 创建 pr
> undeclared-tool-continuation 这个任务已完成，可归档
> undeclared-tool-continuation 这个还没归档

### 🛠 Changes Overview
**Scope:** `docs/exec-plans/`（计划归档与技术债登记）、`test/`（类型与期望值修正）

**Key Actions:**
- **归档执行计划**：`undeclared-tool-continuation.md` 从 `active/` 移入 `completed/`，补上状态行与「归档补记」（归档范围、验证结果、顺带修正的三处用例）。
- **技术债登记**：把该计划明确留下的两个覆盖边界（opencode-zen 同协议字节透传路径未接入纠错续轮；agy 原生搜索模式下不叠加续轮、两套续轮混跑边界未取证）登记到 `docs/exec-plans/tech-debt-tracker.md`。
- **类型修正**：`test/realtime.test.ts` 的 `catalogWithCacheFallback` 用例此前用字面量假 registry（不满足 `GatewayPlugin`）与 `id` 字段的假模型（真实 `ModelEntry` 为 `slug`），`tsc` 报 4 个错误、会挡住 PR 的 CI；改为 `slug` 字段、按契约类型断言假 registry。
- **期望值对齐**：`test/codebuddy-model-sync.test.ts` 的 3 个用例还期待去重前的四个 slug，跟上本分支「目录三个出口统一去重」后的语义（同地域 cli/work 同名模型合并、cli 族胜出），并新增断言守住「两族各自的 profile 缓存仍各存一份同名模型」。
- **断言健壮性**：`test/plugin-search-routing.test.ts` 的压缩请求体断言改为按字节内容比较——运行时返回 `Buffer` 时与裸 `Uint8Array` 原型不同，`deepEqual` 失败；该失败在主干上同样复现，与本分支无关。

### 🧠 Design Intent (Why)
分支上两个提交已推送但尚未开 PR。`release-check.yml` 对 PR 设了 `CODEX_CLIPROXY_SKIP_TESTS=1`，只跑包边界、类型检查、构建与打包检查，因此挡住 CI 的是类型错误而不是测试失败。模型同步的 3 个失败是本分支有意行为的用例滞后（去重由提交自身新增的插件级用例守着），不是回归；按字节内容比较的断言修正不改变断言含义，只是不再依赖运行时返回的缓冲区原型。执行计划的两个未覆盖边界在原计划的决策记录里已写明，按仓库规范归档时登记为技术债。

### 📊 Change Stats
> 数据来自本次任务的 `git diff --shortstat` / `git diff --numstat`（相对归档前的 HEAD，含重命名）。

- **Files changed:** 5
- **Insertions:** +42
- **Deletions:** -14

| File | +Added | -Removed |
| --- | ---: | ---: |
| `docs/exec-plans/completed/undeclared-tool-continuation.md`（自 `active/` 移入） | +19 | -0 |
| `docs/exec-plans/tech-debt-tracker.md` | +1 | -0 |
| `test/codebuddy-model-sync.test.ts` | +13 | -8 |
| `test/plugin-search-routing.test.ts` | +2 | -1 |
| `test/realtime.test.ts` | +7 | -5 |

### 📁 Files Modified
- `docs/exec-plans/completed/undeclared-tool-continuation.md`（自 `active/` 移入）
- `docs/exec-plans/tech-debt-tracker.md`
- `test/codebuddy-model-sync.test.ts`
- `test/plugin-search-routing.test.ts`
- `test/realtime.test.ts`
- `docs/histories/2026-12/20261207-1824-archive-continuation-plan-and-pr-fixes.md`（新增）

### ✅ Verification
- 全部在临时 HOME 下执行，未触碰本机默认实例（真实配置文件的修改时间保持不变）。
- `bun run check` 全量通过：lint、包边界、构建、九个 workspace 类型检查、1480 个测试 0 失败。
- `CODEX_CLIPROXY_SKIP_TESTS=1 bun run release:check`（PR 的 CI 口径）通过。
- 修正前：`bun run typecheck` 报 4 个 `test/realtime.test.ts` 类型错误；全量测试 1479 通过 / 1 失败
  （该失败在主干的干净检出里同样复现）。
