## [2026-12-07 15:16] | Task: 把 CodeBuddy 账号选择升级为按地域独立管理

### 🤖 Execution Context
* **Agent ID**: `ZCode`
* **Base Model**: `zai-api/GLM-5.4`
* **Runtime**: `ZCode Desktop`
* **Git User**: `hubert <hubert@lejian.com>`
* **Branch**: `fix/undeclared-tool-continuation`

### 📥 User Query
> codebuddyAccount: auto，但是我现在 cn 有 2 个账号，现在的逻辑是怎么选择？
> / cn/intl 如何锁定呢，现在切换成一个 cn 的账号 intl 如何执行？
> / 应该分开管理才对，因为选择框可以限时切换的
> / 兼容方案是自动把单字段变成对象，如果配置了文件，就把未配置的那个地区设置成 auto，
>   --switch 时分别选择
> / （追加）intl/cn 都要修改的话，需要设置2次？

### 🛠 Changes Overview
**Scope:** `@agent-proxy/codebuddy`（`credentials.ts`、`index.ts`）、`@agent-proxy/gateway`（配置 schema 与软校验、CLI、Web UI 后端与前端）、测试隔离

**Key Actions:**
- **凭据层按地域选取**：`codebuddyAccount` 从单值字符串升级为按地域对象 `{ cn, intl }`，每个地域的值为 `auto` 或账号选择值（`profile:uid`，无 uid 登录为 `.info` 文件名），只作用于该地域的请求；新增值校验、归位（历史单值按账号归属地域归位，另一地域 `auto`）与各地域 auto 命中解析。
- **配置与 Schema**：`config.schema.json` 的 `codebuddyAccount` 改为 `anyOf`（历史字符串 | 仅含 cn / intl 的对象），软校验器支持 `anyOf` 与 `additionalProperties`；插件校验拒绝跨地域、裸 uid 与路径形状。
- **CLI**：`codebuddy --switch` 改为一次会话——每个有登录的地域各出一页箭头菜单（CN 在前、Intl 在后），光标停在该地域当前的生效选择上，回车即保持、改选后回车进入下一页，最后一页确认后一次写盘、只走一轮重启；任一页取消放弃整次会话。`config` 输出按地域对象；命令前置同步把历史单值升级为对象并记审计（`single -> per region`）。
- **Web UI**：`/ui/api/config` 下发各地域生效选择与带地域、按地域标注 auto 命中的账号列表；保存按「形状 → 地域一致 → 登录列表」校验，部分提交时未提交的地域沿用现值；配置页改为国内 / 国际两个下拉，并单独提示无法读取的登录文件；识别旧后端载荷时整块账号选择区不显示。
- **测试隔离修复**：`runCli` 的前置配置同步早于命令自己的取值校验，三个既有用例（`test/cli-flags.test.ts`、`test/app-server.test.ts`、`test/install-rollback.test.ts`）没有隔离 HOME，每次跑测试都会同步真实的默认实例；新增 `test/isolated-home.ts` 的 `withIsolatedHome` 并用在这三处。
- **测试与文档**：既有用例改写为新语义，补充按地域、历史单值归位、部分提交、跨地域拒绝、菜单分页、一次改两地、后一页取消、保持现状等用例；更新两份 README、`docs/plugin-contract.md`，新增执行计划 `docs/exec-plans/completed/codebuddy-region-accounts.md`。

### 🧠 Design Intent (Why)
原来的账号锁定是全局的：锁定一个国内账号后国际地域的模型不再展示、显式请求返回 503，而国内有多个账号时无法做到「国内固定用一个、国际照常自动」。按地域独立后，两地互不影响。按用户指定的兼容方案，不新增字段而是把单值升级为对象：历史单值可以无损归位（账号归属哪个地域由登录决定），两个切换入口继续写同一个字段。归位与升级放在插件里，读取归一不依赖 agent 插件；纯读取不改写文件。

CLI 最初做成「一次选择只改一个地域」，两个地域都要改就得跑两次、重启两次网关；按用户反馈改成一次会话逐页确认。没有采用单列表多选加保存键的方案，因为那要引入第二种按键语义；分页方案里回车始终是「确认本页并继续」。光标停在当前选择上，是为了让「直接回车」永远表示保持现状，不会把锁定账号已登出的地域悄悄改写成 auto。

### 📊 Change Stats
> 数据来自本次任务改动文件的 `git diff --numstat`（相对暂存区，未提交）。`apps/gateway/src/cli.ts` 与
> `test/codebuddy-gateway.test.ts` 的统计包含同文件里既有的未提交改动，本任务的实际行数略少；
> 新增的三份文件按行数计入。

- **Files changed:** 26
- **Insertions:** +1750
- **Deletions:** -462

| File | +Added | -Removed |
| --- | ---: | ---: |
| `packages/codebuddy/src/credentials.ts` | +335 | -73 |
| `packages/codebuddy/src/index.ts` | +12 | -11 |
| `packages/codebuddy/README.md` | +7 | -3 |
| `apps/gateway/config.schema.json` | +24 | -3 |
| `apps/gateway/src/config.ts` | +29 | -0 |
| `apps/gateway/src/config-update.ts` | +64 | -16 |
| `apps/gateway/src/cli.ts` | +170 | -71 |
| `apps/gateway/src/webui.ts` | +41 | -19 |
| `apps/gateway/src/ui/api.ts` | +13 | -5 |
| `apps/gateway/src/ui/ConfigPage.tsx` | +103 | -51 |
| `apps/gateway/src/ui/i18n/locales/zh/config.ts` | +5 | -2 |
| `apps/gateway/src/ui/i18n/locales/en/config.ts` | +5 | -2 |
| `apps/gateway/src/ui/styles.css` | +22 | -3 |
| `apps/gateway/README.md` | +22 | -2 |
| `docs/plugin-contract.md` | +2 | -1 |
| `test/isolated-home.ts`（新增） | +27 | -0 |
| `test/codebuddy-credentials.test.ts` | +213 | -5 |
| `test/codebuddy-gateway.test.ts` | +221 | -53 |
| `test/codebuddy-switch.test.ts` | +154 | -27 |
| `test/webui.test.ts` | +144 | -83 |
| `test/zcode-config.test.ts` | +87 | -11 |
| `test/cli-flags.test.ts` | +7 | -3 |
| `test/app-server.test.ts` | +7 | -3 |
| `test/install-rollback.test.ts` | +18 | -14 |
| `test/plugin-config-types.test.ts` | +14 | -0 |
| `test/plugin-host-context.test.ts` | +4 | -1 |

### 📁 Files Modified
- `packages/codebuddy/src/credentials.ts`
- `packages/codebuddy/src/index.ts`
- `packages/codebuddy/README.md`
- `apps/gateway/config.schema.json`
- `apps/gateway/src/config.ts`
- `apps/gateway/src/config-update.ts`
- `apps/gateway/src/cli.ts`
- `apps/gateway/src/webui.ts`
- `apps/gateway/src/ui/api.ts`
- `apps/gateway/src/ui/ConfigPage.tsx`
- `apps/gateway/src/ui/i18n/locales/zh/config.ts`
- `apps/gateway/src/ui/i18n/locales/en/config.ts`
- `apps/gateway/src/ui/styles.css`
- `apps/gateway/README.md`
- `docs/plugin-contract.md`
- `test/isolated-home.ts`（新增）
- `test/codebuddy-credentials.test.ts`
- `test/codebuddy-gateway.test.ts`
- `test/codebuddy-switch.test.ts`
- `test/webui.test.ts`
- `test/zcode-config.test.ts`
- `test/cli-flags.test.ts`
- `test/app-server.test.ts`
- `test/install-rollback.test.ts`
- `test/plugin-config-types.test.ts`
- `test/plugin-host-context.test.ts`
- `docs/exec-plans/completed/codebuddy-region-accounts.md`（新增）

### ✅ Verification
- `bun run lint`、`bun run check:boundaries`、`bun run build`、`lerna run typecheck` 通过。
- `bun run test`：1476 通过，4 例失败均为既有问题（在一处只含 HEAD 与既有暂存改动的临时检出里
  同样失败）：`test/codebuddy-model-sync.test.ts` 3 例、`test/plugin-search-routing.test.ts` 1 例。
- `bunx tsc --noEmit`：只剩 `test/realtime.test.ts` 的 4 个既有类型错误（在途的 realtime 改动）。
  因此 `bun run check` 单命令仍不通过，各步骤已分别执行。
- 在隔离的临时实例里目视核对 Web UI：两个按地域下拉、auto 项按地域标出命中登录、
  不可读登录提示；只改国际地域并保存后，国内锁定原样保留。另以旧后端的载荷形态
  核对版本错位的窗口：账号选择区整块不显示，提交体不含 `codebuddyAccount`。
- 经伪终端走完整的 `agent-proxy codebuddy --switch`（隔离 HOME）：两页各按一次 ↓ 再回车，
  两地一次设好，配置落成按地域对象，审计只有一条记录。
- 测试隔离：把 `HOME` 指向一份必然需要迁移的临时配置后跑完整套测试，配置原样、没有写出审计。

### 📝 Notes
- 实施期间未主动重启网关与界面服务，也未提交。
- **测试曾改动真实的默认实例**：本轮新增的「历史单值自动升级」让前两次全量测试里的三个未隔离
  HOME 的用例把真实 `config.json` 的 `codebuddyAccount` 从 `"auto"` 改写成了两地 `auto` 的对象，
  并在真实的进程日志里追加了一条 `config sync` 审计。取值等价，没有重启网关，也没有改动其他
  字段；隔离漏洞已修复。
- 若界面服务在重建 UI 包之前就已启动且未重启，会短暂出现新前端配旧后端：此时账号选择区不显示，
  也不会提交账号选择，重启界面服务后恢复。
