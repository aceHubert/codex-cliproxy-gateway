# CodeBuddy 账号按地域独立选择（codebuddyAccount 升级为按地域对象）

状态：已完成（2026-12-07 实施完毕。lint、包边界、构建、九个 workspace 的类型检查通过，
测试 1476 通过 / 4 失败；这 4 例与 `test/realtime.test.ts` 的 4 个类型错误同属工作区里
与本计划无关的在途改动，已在不含本计划的检出里复现，详见「验证方式」）
创建日期：2026-12-07

## 目标

`codebuddyAccount` 从「全局单值锁定」升级为**按地域（国内 `cn`、国际 `intl`）独立选择**：
对象 `{ cn, intl }`，每个地域的值为 `auto` 或账号选择值，只作用于该地域的请求，另一地域
不受影响。历史单值字符串自动归位为对象语义——锁定的账号归入它所属的地域，未配置的另一
地域为 `auto`；`codebuddy --switch` 与 Web UI 都按地域分别选择，且**一次操作就能把两个
地域都改掉**：CLI 是一次会话逐页确认、只写一次盘只重启一次，Web UI 是两个下拉一起保存。

## 范围

- 包含：
  - 凭据层 `packages/codebuddy/src/credentials.ts`：类型（`CodebuddyAccountConfig` 等）、
    值校验（`validateCodebuddyAccountValue` / `isCodebuddyRegionAccountValue`）、
    归位（`codebuddyRegionAccounts` / `upgradeLegacyCodebuddyAccount`）、
    各地域 auto 命中（`resolveCodebuddyAutoFiles`）、凭据缓存按地域选取。
  - 配置：`codebuddyAccount?: string | { cn?: string; intl?: string }` 的类型增强；
    `apps/gateway/config.schema.json` 改为 `anyOf`（字符串 | 对象）；
    软校验器支持 `anyOf` 与 `additionalProperties`。
  - CLI：`codebuddy --switch` 一次会话按地域分页的箭头菜单，全部确认后统一写盘；
    `config` 输出按地域对象；命令前置同步（`syncGatewayConfigFile`）把历史单值升级为对象并记审计。
  - Web UI：`GET /ui/api/config` 下发各地域生效选择与带地域的账号列表；`POST` 校验并写按地域对象；
    配置页两个地域下拉、不可读登录提示、i18n 与样式。
  - 测试与文档（`apps/gateway/README.md`、`packages/codebuddy/README.md`、`docs/plugin-contract.md`）。
  - 修复三个既有用例的隔离漏洞：它们经 `runCli` 的前置同步改动真实的默认实例。
- 不包含：
  - 凭据的登录 / 登出 / 刷新（网关仍只读 `.info`）。
  - 其他 agent（zcode / qoder / agy / opencode-zen）的账号切换。
  - 新增配置字段：不引入按地域的新字段，`codebuddyRegion` 保持 deprecated 不动。
  - 非交互地一次指定多个地域的命令行参数（例如给 `--switch` 传值）；测试运行器层面的 HOME 隔离。

## 背景

- 相关文档：
  - `docs/exec-plans/completed/codebuddy-account-switch.md`、
    `docs/exec-plans/completed/webui-codebuddy-account-select.md`：单值锁定的来历与两个切换入口。
  - `AGENTS.md`：配置字段变化须同步 schema 与测试；UI 改动后须 `bun run build:ui`；
    配置写入保留备份、原子写与审计；凭据不得进日志 / UI / API；测试涉及文件系统时使用临时目录。
- 相关代码路径：
  - `packages/codebuddy/src/credentials.ts`（`createCodebuddyCredentialCache().forProduct`、
    `resolveCodebuddyAccountFile`、`listCodebuddyAccounts`）。
  - `packages/codebuddy/src/index.ts`（`AgentConfig` 类型增强、`validateCodebuddyAccount`、装配）。
  - `apps/gateway/src/config.ts`、`config-update.ts`、`webui.ts`、`cli.ts`（`runCli` 的
    `syncGatewayConfig`、`promptCodebuddyAccountSelection`、`codebuddyCommand`）、
    `ui/ConfigPage.tsx`、`ui/api.ts`。
- 已知约束：
  - 读取归一（`migrateLegacyConfig`）不得依赖 agent 插件：账号归属地域要看登录目录，归位与
    升级都放在插件里，由 CLI 与 Web UI 调用。
  - 跨包导入只走包 exports；`packages/*/dist` 与 `apps/gateway/dist` 是构建产物。
  - 本工作区同时是本机网关的运行源码，真实的默认实例就在当前用户的 HOME 下；实施期间
    不主动重启服务、不提交。

## 风险

- 风险：历史单值锁定的行为变化——原先锁定是全局的（另一地域的模型不展示、显式请求返回
  503），现在只作用于账号所属的地域，另一地域按 `auto` 服务。
  缓解：这是本次的目标行为（用户决策），网关层与适配器端到端测试逐项断言新语义。
- 风险：账号已不存在的历史裸 uid / 文件名无法判定归属地域。
  缓解：保留原字符串不改写；运行期告警一次并回落 `auto`；账号重新登录后下一次命令前置
  同步再升级。`profile:uid` 形态可静态归位，不受登录是否存在影响。
- 风险：`POST /ui/api/config` 只提交一个地域时，另一地域被当成 `auto` 写回。
  缓解：路由先把未提交的地域补成它当前的生效选择，再交给通用的配置写入；要切回 `auto`
  必须显式提交。
- 风险：CLI 每次只确认一个地域，两个地域都要改就得跑两次、重启两次网关。
  缓解：改成一次会话逐页确认（见决策记录），只有实际变化的地域才算变更，最后一页确认后
  一次写盘、只走一轮重启；任一页取消放弃整次会话。
- 风险：会话里「直接回车」被当成改选 `auto`，把一个锁定账号已登出的地域悄悄改写。
  缓解：每页光标停在该地域当前的生效选择上；锁定账号已登出时补一条「保持现状」项并让
  光标停在它上面。
- 风险：界面服务进程在重建 UI 包之前就已启动且未重启时，会下发新前端而后端仍是旧代码。
  缓解：前端识别旧载荷（有效登录条目不带地域），此时整个账号选择区不显示，也不会提交
  账号选择，只在浏览器里核对过；重启界面服务后前后端一致。发布包自带成对的界面与后端，
  不存在这种混跑。
- 风险：判定不出地域的损坏 `.info` 进不了任何地域的下拉，损坏文件在界面里不再可见。
  缓解：在下拉下方单独列出一行不可读登录提示；CLI 在菜单上方单独打印一行只读提示。
- 风险：测试改动真实的默认实例。`runCli` 对 start / stop / restart / serve / models / config /
  codebuddy / status / web 会先同步默认实例的 `config.json`，这一步早于命令自己的取值校验；
  `test/cli-flags.test.ts`、`test/app-server.test.ts`、`test/install-rollback.test.ts` 里有三个
  用例依赖「校验失败就不会碰安装」的假设、没有隔离 HOME，于是每次跑测试都会对真实的
  `~/.agent-proxy-gateway/config.json` 执行一次同步。真实配置本来是最新的，同步是空操作，
  问题一直没暴露；本次新增的「历史单值自动升级」让它第一次真的改写了文件。
  缓解：三个用例改用 `test/isolated-home.ts` 的 `withIsolatedHome`；用一份必然需要迁移的
  配置作为 HOME 跑完整套测试，确认默认实例不再被触碰。

## 里程碑

1. 凭据层：类型、值校验、归位、各地域 auto 命中、缓存按地域选取；单独构建 codebuddy 包。
2. 配置层：schema `anyOf`、软校验器、Web UI 配置写入接受对象。
3. 入口：CLI 一次会话分页确认与统一写盘、命令前置同步升级；Web UI 载荷、保存、下拉与文案。
4. 测试、文档、执行计划与历史记录；修复测试对默认实例的隔离漏洞。

## 验证方式

- 命令：
  - `bun run lint`、`bun run check:boundaries`、`bun run build`、`lerna run typecheck`：全部通过。
  - `bunx tsc --noEmit`：只剩 `test/realtime.test.ts` 的 4 个既有错误（在途的 realtime 改动）。
  - `bun run test`：1476 通过，4 例失败均为既有问题——在一处只含 HEAD 与既有暂存改动的
    临时检出里同样失败，与本计划无关：
    - `test/codebuddy-model-sync.test.ts` 3 例：`refreshCatalog` / `reloadCatalog` 接上
      `dedupeCodebuddyCatalog` 后，同地域 cli / work 的同名模型被合并，用例仍期待四个 slug。
    - `test/plugin-search-routing.test.ts` 1 例：`deepEqual(Uint8Array, Buffer)` 原型不同。
  - 因为 `bun run check` 先跑类型检查再跑测试，单命令会在上述既有类型错误处退出；
  各步骤已分别执行并记录结果。
  - 隔离核对：把 `HOME` 指向一个临时目录，其中放一份必然需要迁移的配置（历史单值
    `"auto"` 加已移除的 `websocket` 键）后跑完整套测试——配置原样、没有写出审计，
    即测试不再触碰 HOME 下的默认实例。
- 重点回归：`test/codebuddy-credentials.test.ts`（39）、`test/codebuddy-gateway.test.ts`（34）、
  `test/codebuddy-switch.test.ts`（10）、`test/webui.test.ts`（59）、`test/zcode-config.test.ts`（13）、
  `test/plugin-config-types.test.ts`、`test/plugin-host-context.test.ts`。
- 手工检查（均在隔离的临时实例里完成，不触碰真实安装）：
  - Web UI：认证目录放国内两份、国际两份登录与一个损坏文件，配置为国内锁定较旧的一份、
    国际 `auto`：界面出现「国内 (cn)」「国际 (intl)」两个下拉；国内选中锁定账号，`auto` 项
    标出该地域最近刷新的另一份登录且该登录不再单独列出；国际 `auto` 项标出它自己的命中
    登录；损坏文件以下方提示行展示。只改国际地域并保存：提交体为完整的按地域对象，落盘后
    国内锁定原样保留。
  - Web UI 版本错位：用旧后端的载荷形态（单值字符串、账号条目不带地域）核对——账号选择区
    整块不显示；只改请求日志开关并保存，提交体只有 `{"requestLogging":…}`。
  - CLI：经伪终端走完整的 `agent-proxy codebuddy --switch`（隔离 HOME）——命令前置同步先把
    历史 `"auto"` 升级为两地 `auto`；国内页、国际页各按一次 ↓ 再回车；输出两行变更说明，
    配置成为两地各自锁定的按地域对象，审计只有一条 `codebuddy --switch` 记录。
- 观测检查：`/ui/api/config` 响应只含文件名与展示标签，测试断言不含 accessToken；
  审计记为 `codebuddyAccount: <旧值> -> {"cn":…,"intl":…}`。

## 进度记录

- [x] 调研：确认单值锁定的全部读取路径（网关选取、展示标签、CLI 菜单、Web UI 载荷、配置校验）。
- [x] 凭据层：按地域选取、归位、各地域 auto 命中、值校验；codebuddy 包单独类型检查与构建。
- [x] 配置层：schema `anyOf`、软校验器 `anyOf` / `additionalProperties`、配置写入接受对象。
- [x] CLI：按地域菜单与写盘、`config` 输出、命令前置同步升级并记审计、帮助文案。
- [x] Web UI：载荷、保存校验（形状 → 地域一致 → 登录列表）与部分提交补齐、两个下拉、
      不可读登录提示、i18n、样式；`bun run build:ui`。
- [x] 测试：既有用例改写为新语义，补充按地域、历史单值归位、部分提交、跨地域拒绝等用例。
- [x] 文档与隔离实例的手工检查；分步执行 lint / 边界 / 构建 / 类型检查 / 测试并记录结果。
- [x] 追加（用户反馈两个地域都要改得设置两次）：CLI 改为一次会话逐页确认、统一写盘只重启
      一次；光标停在当前选择，锁定账号已登出时直接回车保持现状；补菜单分页、一次改两地、
      后一页取消、保持现状的用例；伪终端核对完整命令。
- [x] 追加：发现并修复三个既有用例经 `runCli` 前置同步改动真实默认实例的隔离漏洞，
      新增 `test/isolated-home.ts`；用必然触发迁移的临时 HOME 跑完整套测试确认不再触碰。
- [x] 实施期间未主动重启服务，也未提交。

## 决策记录

- 2026-12-07：不新增按地域的配置字段，而是把 `codebuddyAccount` 的单值升级为对象
  `{ cn, intl }`。理由：历史单值可以无损归位（锁定的账号归属哪个地域由登录决定），两个切换
  入口继续写同一个字段；代价是读取路径要同时接受两种形态，等历史值都升级完后可以收敛。
- 2026-12-07：地域专属值不接受裸 uid。裸 uid 的归属要看账号当前的登录，放进对象里会出现
  「键说是一个地域、登录在另一个地域」的矛盾；对象里只接受 `auto`、同地域的 `profile:uid`，
  以及无 uid 登录的 `.info` 文件名。
- 2026-12-07：归位与升级放在插件里，`migrateLegacyConfig` 保持不依赖 agent 插件；
  文件级升级由命令前置同步完成并记审计，纯读取不改写文件。
- 2026-12-07：对象里的 `.info` 值即使是损坏文件也留在所属地域（键已给出地域），与运行期
  「直读报错」一致；历史单值的损坏文件无法判定地域，沿用原有的全局直读报错。
- 2026-12-07：Web UI 的部分提交按「只改所选地域」处理，未提交的地域沿用它当前的生效选择，
  与 `codebuddy --switch` 同一语义；整个字段的新值语义（缺省地域即 `auto`）只保留给直接
  调用配置写入的编程路径。
- 2026-12-07：按地域对象指向损坏的锁定文件时，展示标签给出诊断文案并优先于另一地域的正常
  命中，与历史单值一致（网关对该地域同样直读报错，不能显示成「未选择」或回落账号）。
- 2026-12-07（用户反馈后）：CLI 由「一次选择只改一个地域」改为「一次会话依次为每个有登录的
  地域各出一页」。没有采用单列表多选加保存键的方案：那样要引入第二种按键语义，且「在已是
  当前选择的项上回车」没有可见反馈；分页方案里回车始终是「确认本页并继续」，最后一页自然
  结束并保存。代价是只想改一个地域时要多按一次回车保持另一页，比多重启一次网关便宜。
- 2026-12-07（用户反馈后）：每页光标停在该地域当前的生效选择上，而不是固定停在首项。
  只有国际登录、且当前为 auto 的用户，首项即当前，按键次数不变；锁定了账号的用户直接回车
  即保持，不会误切回 auto。
- 2026-12-07：任一页取消放弃整次会话（包括此前各页已确认的选择）。会话中间态只存在内存里，
  取消后配置、状态、审计都保持原样，语义最简单。
- 2026-12-07：测试隔离漏洞修在测试侧（临时 HOME），没有调整 `runCli` 里「前置同步先于命令
  取值校验」的顺序。前置同步本来就是每条命令都会做的幂等维护，先做后做对真实使用没有差别；
  而测试不该依赖真实 HOME，这是测试自己的问题。测试运行器层面的统一 HOME 隔离没有做，
  留待决定。
