# 五客户端指纹数据（fingerprint-data）取值依据与更新记录

各适配器模块各自维护自己的指纹数据文件，JSON 只存纯数据（版本、UA 模板、产品身份、内置提示词），
**取值依据（source）、差异与未决项（notes）和更新方法统一记录在本文件**；客户端发版轮换时按本文
「更新方法」重新取值并更新 JSON，同时在下表「更新记录」登记一行。

| 适配器 | 数据文件 | 运行时消费点 |
| --- | --- | --- |
| zcode | `src/zcode/fingerprint-data.json` | `request-context.ts`（来源头）+ `request.ts` 转换层（`agentSystemPrompt` 整体替换上游系统槽） |
| codebuddy | `src/codebuddy/fingerprint-data.json` | `request-context.ts`（版本常量）+ `request.ts` 转换层（`agentSystemPrompt` 整体替换上游 system 基底） |
| qoder | `src/qoder/fingerprint-data.json` | `transport.ts`（协议版本、client profiles）+ `request.ts` 转换层（`agentSystemPrompt` 整体替换信封 system） |
| agy | `src/agy/fingerprint-data.json` | `transport.ts`（UA 版本与 changelist）+ `request.ts` 转换层（`agentSystemPrompt` 整体替换 systemInstruction 基底） |
| opencode-zen | `packages/opencode-zen/src/fingerprint-data.json` | `user-agent.ts`（UA 三段，运行时按 npm dist-tags 刷新）+ `catalog.ts` 的 `buildOpencodeZenCatalog()`（条目）+ 转发路 `injectOpencodeZenFingerprintBody`（`mergeOpencodeZenGateSystem` 官方模板包裹 system + `mergeOpencodeZenGateTools(Responses)` read 保险合并，chat/Responses 双形状） |

与本机安装强相关的值（ZCode.app 版本）仍在运行时动态读取，JSON 中的 `appVersion` 只是分析快照。

## 系统提示词接线（转换层整体替换，2026-10-23 起）

**zcode / codebuddy / qoder / agy 四家的官方 agent 提示词在请求转换层整体注入**：各适配器
`request.ts` 在入口用 llm-bridge 的 `stripClientSystemPrompt(protocol, body)` 剥离客户端全部
系统级内容（responses 的 `instructions` 与 input 中的 system/developer 消息、chat 的
system/developer 消息、anthropic 的顶层 `system`、gemini 的 `systemInstruction`），再把各自的
`agentSystemPrompt` 种入上游系统槽唯一基底——zcode 为 anthropic `system`、codebuddy 为 chat 首条
system 消息、qoder 为信封 `system`（与首条消息一致）、agy 为 `systemInstruction.parts[0]`；网关
旁白（dropped 工具通告、zcode 视觉适配说明）接在其后。**任何客户端协议**（Codex Responses、
Claude Code anthropic、chat/gemini 客户端）进入都得到同一份官方提示词，上游请求体与官方客户端
实发形状一致；目录条目不再改写提示词（zcode 保持 vendor 预设空串，其余三家保持 gpt 基线快照的
官方 Codex 模板——客户端渲染的基底内容在转换层被整体丢弃）。

历史背景（2026-10-09 的目录注入方案及其真因，已被本方案取代）：Codex 发系统提示词的依据是
模型目录条目的 `model_messages.instructions_template`（真实 Codex catalog 快照
`models/codex_client_models.json` 中每个条目都带 17–21K 字符官方提示词）；**只替换
`base_instructions` 无效**——实测 qoder 会话仍发出 19,754 字符官方提示词，与模板长度一致。
目录注入只惠及读目录的 Codex 客户端，Claude Code 等自带提示词、不读 catalog 的客户端得不到注入，
故 2026-10-23 下移到转换层统一注入（原双路径不一致债务已随该迁移了结）；旧目录缓存中已注入的提示词与转换层注入
为同一文本，整体替换幂等，过渡期上游形状不变，无需强制失效缓存。

**OpenCode Zen（2026-10-26 起，门禁换代后收回例外）**：zen 的门禁恢复 system 内容校验——
system 消息必须**包含官方当前代 agent 模板全文**，转发路经 `mergeOpencodeZenGateSystem` 把客户端
system 包裹为「官方模板在前 + `# Client Instructions` 分隔 + 客户端指令在后」（包含关系校验，
实测模板在前/在后均过闸；截断或无模板即 429）。客户端操作性指令仍保留（追加在模板之后），但上游
模型会同时看到 OpenCode 官方 harness 提示词。目录条目保持 gpt-5.5 基底 Codex 提示词不变（渲染给
客户端的基底，运行时整体包裹）。2026-10-14 的「不注入」决策及
[执行计划](exec-plans/completed/zen-gate-fingerprint-reduction.md)已被本日门禁换代事实推翻。
codebuddy 适配器的 `workbuddy/*` 路由**沿用同一份 CodeBuddy 主提示词**在转换层注入（本机无
WorkBuddy IDE 与其产品配置；未做 `CODEBUDDY_BRAND_NAME` 品牌名替换——真实 WorkBuddy 客户端是把
同一模板的 CodeBuddy 字样全局替换成 WorkBuddy，盲目替换会连同文档 URL 一起改错，需拿到
WorkBuddy 产品配置后再按原样替换，见技术债）。

### 客户端缓存时序

提示词注入在请求转换层逐请求生效：更新 `agentSystemPrompt` 后**无需** `models --sync` 或重启
Codex，下一条请求即用新值（响应侧不受影响）。仅当改动目录条目本身（模型清单、能力字段）时才需
关注客户端缓存——客户端 `/v1/models` 结果有本地缓存，按设计只有 config 写盘或 `models --sync`
会主动失效（`src/cli.ts` 的 `invalidateModelsCache` 调用点）；核对会话实际系统提示词可查
`~/.codex/sessions/**/rollout-*.jsonl` 的 `session_meta.base_instructions.text`（注意 Codex 保存
自己的 `models_cache.json` 时会剥掉 `base_instructions`、只保留 `instructions_template`）。

## 模板变量剥离方法（codebuddy Jinja / agy Go template 通用）

官方提示词常以模板形式内嵌（codebuddy 在 `product.json`、agy 在二进制里），带条件与变量指令，
不能原样下发。剥离规则（下次更新沿用同一方法）：

1. **if/else 条件块**：保留 `else`（默认）分支文本，删除 `if` 分支与指令本身。
2. **无 else 守卫块**：条件默认成立的（如 `not outputStyle`）删指令留内容；默认不成立的
   （如 `cliDescription`/`cliDocsDir`/`isWsl`/`additionalDirs`/`language`/`briefMode`/
   `outputStyle`/`platform == "win32"`/`modelSupportsImages === false`/agy 的 `.IsAutonomous`）整块删除。
3. **for 循环**（列表为空，如 `additionalDirs`）整块删除。
4. **裸变量引用**（`{{workDir}}`/`{{platform}}`/`{{version}}`/`{{modelName}}` 等）删除 token；
   所在行只剩标签（`Working directory:`）或连接性骨架（`You are powered by the model named . The exact model ID is .`）
   的整行删除；由此变空的 XML 式容器（`<codebuddy_background_info>`/`<response_language>`）连标签删除。
5. 连续空行压成一个，去首尾空白；产物中不得残留 `{{`/`{%`（测试断言）。

## zcode

2026-11-11 已按本机 3.18.0.10300 安装包核对。快照升级为 3.18.0，
Desktop Context 放在首条环境附件中、模型说明之前，第二段 system 仅保留
Agent Identity。没有可视化目录时省略 Interactive views。SDK 后缀仍为 3.0.81。
项目 JWT 使用完整令牌派生签名密钥并以 accessToken 字段握手，目录映射只上报
项目 Key ID。映射可指定 X-ZCode-Authorization，但仅允许配置服务同源的
ultra 与 ultra-zai 子树，并在请求日志及错误正文中遮蔽该凭据。

凭据读取支持 enc:v2 的 OS、环境及密钥文件来源。团队套餐使用带到期时间的
项目访问令牌。协议验证覆盖模拟上游与本机只读解密，线上服务端策略另需实网验证。
系统解密密钥按凭据路径在网关进程内缓存。指纹不匹配或解密失败时重新读取一次，
密钥变化则更新缓存并重试一次，未变化或仍失败则明确报错。Ultra 必需 JWT
无法读取时返回配置错误，个人项目指针解密失败同样终止鉴权发现流程。

- **source**：ZCode.app 3.14.5（`/Applications/ZCode.app/Contents/Info.plist`）+ 本机会话请求日志
  `~/.zcode/cli/rollout/model-io-*.jsonl`（179 条真实请求：agent 177 / 标题生成 1 / 网页搜索 1）。
- **notes**：
  - 内置提示词取自真实请求的首条 system 文本，agent 身份行 177/179 一致；其余 system 块是工作区
    `AGENTS.md` 等用户内容，不属客户端指纹，不入 JSON。
  - 3.14.5 真实流量 UA 为 `ZCode/3.14.5`，**已无 `ai-sdk/anthropic` 后缀**——此结论了结
    `zcode-3.12.3-compat` 执行计划待办④（原判「待抓真实流量后决定更新或移除」）。
    `x-zcode-agent=glm` 与 `x-zcode-app-version` 经实流确认仍在，保留。
  - 真实 `X-Title` 为 `Z Code@electron`；网关沿用 `Z Code@cli` flavor（headless 代理自报 CLI 形态），
    该组合未经 zcode.z.ai 真实请求回归。
  - `appVersion` 为分析快照，运行时仍动态读本机 Info.plist，未知时 UA 段为 `unknown` 且跳过签名。
- **更新方法**：升级 ZCode.app 后抽查 `~/.zcode/cli/rollout/model-io-*.jsonl` 最新请求的
  `user-agent` / `x-title` / `x-zcode-agent` 与首条 system 文本，同步改 JSON 的
  `userAgentTemplate`（保留 `{version}` 占位符）、`title`、`agent` 与三个提示词字段。

## codebuddy

- **source**：`@tencent-ai/codebuddy-code` 2.157.0（npm 全局安装包 `package.json` 取版本；
  内置提示词取自同包 `product.json` 的 `prompts` 数组——PromptManager 的模板表，共 123 个模板，
  product commit `844f9f7b`）。
- **notes**：
  - CLI 版本已按本机安装包校准（原硬编码 2.151.0）。WorkBuddy IDE 本机未安装，
    `workbuddyVersion`/`workbuddyCliVersion` 沿用历史抓包值，待安装后复核；`workbuddy/*`
    路由在转换层沿用 CodeBuddy 主提示词（未做品牌名替换）。
  - 品牌名可经 `CODEBUDDY_BRAND_NAME` 环境变量覆盖（默认 `WorkBuddy`），UA 中的产品名随之替换。
  - **主系统提示词是 `product.json` 里的 `cli-agent-prompt` 模板**（原 19,627 字符 Jinja）：
    product.json 的 `agents` 段显示 `cli` 与 `general-purpose` 两个代理的 `instructions` 都指向它，
    经 `promptRenderer.render()` 渲染后作为 system 下发。`agentSystemPromptBase` 是 24 字符身份行
    `base-agent-instructions`；`titleSystemPrompt` 是 `terminal-title-generator-instructions`。
    JS bundle 里只有模式覆盖段（`# Code Mode` / `# Minimal Code Mode` 等 `appendInstructions`）与
    子代理提示词，主模板不在 bundle——这是初版曾误判「无静态字面量」的原因，实际在 product.json。
  - **三个模板均已按上文「模板变量剥离方法」去掉变量指令**：`agentSystemPrompt` 19,627 → 12,223
    字符（保留 else 默认分支、删运行值行与空容器），`titleSystemPrompt` 1,922 → 1,857 字符。
  - 提示词随 product 配置下发（`productManager.configuration.prompts`，可被
    `ACC_PRODUCT_CONFIG_PATH` 等环境变量指向的配置覆盖），客户端升级或服务端调配都可能轮换。
- **更新方法**：`npm ls -g @tencent-ai/codebuddy-code` 取新版本改 `cliVersion`（目录缓存键
  `catalogRevision` 同源，会自动换键）；同步从新包 `product.json` 的 `prompts` 数组重新提取
  `cli-agent-prompt` / `base-agent-instructions` / `terminal-title-generator-instructions`
  三个模板（模板增删改名时按 `agents` 段的 `instructions` 引用核对），并按上文「模板变量剥离方法」
  去掉变量指令后写入；本机安装 WorkBuddy IDE 后复核另两个版本与其产品配置下的提示词。

## qoder

- **source**：`qodercli-1.1.83`（`~/.qoder/bin/qodercli/qodercli-1.1.83`；二进制不再内嵌
  commit 短哈希，`commit` 记 `unknown`）二进制常量表、内嵌提示词与 auth WASM 行为分析提取。
- **notes**：
  - cli profile 与二进制身份常量一致：`client_type=5`、`business_product=cli`、
    `session_type=qodercli`；`business_type=agent`、`scene=assistant`。
  - CLI 内置提示词以 `# Explanatory Style Active` 段头结尾，段体运行时注入，JSON 保存模板原文
    （1.1.83 标记段头仍在，模板未换代，沿用 1.1.65 快照）。
  - desktop profile 沿用实测 COSY 签名可接受的 `app/10/app`；二进制中 IDE 真实身份为
    `client_type=6`、`business_product=qoder_work`、`session_type=qoder_work`（配套桌面提示词
    `desktopAgentSystemPrompt` 已一并提取），待桌面凭据实流验证后切换。
  - **运行时认证（2026-11-06 定案）**：CLI 1.1.83 把请求签名搬进内嵌 auth WASM
    （`qoder_auth_wasm_bg.wasm`，`QoderContext.prepareRequest`），但 `auth` 模式对外的
    `Authorization: Bearer COSY.<payload>.<md5>` 信封与 1.1.65 逐字节同构（payload 仍为
    `{version:"v1", requestId, info, cosyVersion, ideVersion:""}`，签名仍为
    `md5([payload, key, date, body, path].join("\n"))`，两地区真机 200 验证）。差异有二：
    ① `cosyVersion` 服务端按最低版本门禁，CLI 升 1.1.83 后 1.1.65 签名一律 403；② CLI 每次启动
    以 `regenerateRuntimeFields`（wasm `generate_runtime_auth_fields`）按**当前 oauth token**
    重铸 `encrypt_user_info`/`key`（AES-128-CBC 随机密钥 + RSA 公钥封密钥，载荷
    `{uid, security_oauth_token, organization_id, organization_tags, data_policy_agreed}`），
    落盘值绑定旧 token、token 轮换后即 403 code 105 Login expired——网关照此在
    `credentials.ts` 每次加载时本地重铸，不采信 `.auth/user` 存盘值。
  - 端点（国际版 `api2.qoder.sh` / 国内版 `gateway.qoder.com.cn`）不在本数据文件内，见
    `src/qoder/transport.ts` 的 `QODER_REGIONS`。
- **更新方法**：`qoder --version` 或 `~/.qoder/bin/qodercli/version.txt` 取新版本改 `version`
  与 `commit`（新版二进制若无短哈希则记 `unknown`）；身份常量变化时按二进制
  `getClientMetadata()`（`client_type`/`business_product`/`business_type`/`scene` 四元组）
  重新提取并同步 `profiles`。若再遇批量 403，优先怀疑最低版本门禁与 token 信封轮换。

## agy

- **source**：UA 取自 2026-11-13 官方 `agy models` 的实际请求：1.5.7 / cl=1019769835。
  提示词仍沿用 1.3.1 的内嵌提取快照，本轮仅修正目录所需的客户端版本标识。
- **notes**：
  - `agentSystemPrompt` 原为 Go text/template 原文（含 `{{if .IsAutonomous}}` 等指令），已按上文
    「模板变量剥离方法」处理：627 → 454 字符（inline if/else 保留 else 的「pair programming with」、
    autonomous 守卫块整块删除）。`agentSystemPromptVariant` 是另一处短身份行（无变量，原样保留）。
  - 版本与 changelist **必须成对更新**：当前为 1.5.7 / cl=1019769835。
    只读对照中，仅替换 UA 即让 `fetchAvailableModels` 返回 `gemini-pro-orchestrator-g1-pro`。
    `go version -m` 的 cl/1012564305 属于 Go 编译器，不能用作 AGY 的 UA 构建号。
  - UA 格式 `antigravity/cli/<ver> (aidev_client; os_type=…; arch=…; cl=…; auth_method=consumer)`
    经抓包固定，`os_type`/`arch` 按运行平台动态生成。
- **更新方法**：`agy --version` 取新版本号，观察官方只读目录请求的 User-Agent，
  或核对二进制实际 UA 构造路径中的版本与 changelist；不从 Go 工具链版本推导。
  成对写入 `version` 与 `changelist`；提示词变化时按二进制内嵌原文重新提取三个字段，并按上文
  「模板变量剥离方法」去掉变量指令后写入。

## opencode-zen

- **source**：官方 GA 客户端 `@opencode/cli` 2.1.4（`latest` 标签，bin 为 opencode2）。
  UA 三段沿用 `opencode/latest/<version>/cli` 形状（运行时按 dist-tags 刷新）；agent 模板
  （21,010 字符渲染产物）与标题模板（1,806 字符）取自 2026-10-26 真实请求截获（目录缓存指向
  本地转发代理，见更新记录）；工具定义 12 个与 2.0.29 快照逐字节一致。
- **notes**：
  - **GA 换过发布线**：beta 线 `@opencode-ai/cli` 停在 0.0.0-beta-19271，GA 线 `@opencode/cli` 的
    `latest` 是 2.0.26——只按旧包查"新版本"永远查不到。UA 形状未变
    （`opencode/<channel>/<version>/<clientName>`），渠道段由 `beta` 变 `latest`；`user-agent.ts`
    运行时按 dist-tags 刷新版本，渠道段取「预发布段优先，否则取标签名」，跨渠道不采信。
  - agent 模板是**渲染产物**：`system.txt` 含 `${OPENCODE_TOOL_GUIDANCE}` 插槽，按在场工具
    （shell/write/edit）注入指引行后才是客户端实际发送的文本；JSON 存渲染后版本。GA 模板
    1,474 字符，远短于 beta 快照的 17,717 字符（beta 把工具指引写在模板正文里）。
  - `titleSystemPrompt` 与 beta 快照逐字节相同；`tools` 沿用旧值——GA 的 `edit` 描述逐字节相同，
    门禁只看官方工具名在场，实测通过。GA 的工具 schema 是运行时由 Effect schema 转的 JSON
    Schema，未随包发布，要严格对齐需再抓一次真实请求体。
  - GA 标头集新增 `x-opencode-session-id`/`X-Session-Id`/`x-opencode-parent-session-id`，网关未跟随
    （现有标头集实测仍过门禁）；W3C 追踪头实测当前非必需，保留无碍。
  - **2026-10-14 门禁复测（`scripts/zen-gate-probe.ts`，8 项逐项隔离）**：三层画像部分失效——
    ① 请求体层的 system 模板匹配**已不再执行**（无模板 + 官方工具全量 200，无模板 + 仅
    read/bash 空 schema 占位也 200）；② 工具检查现为**名单制**：tools 必须同时含 `read` 与
    `bash`/`shell` 之一的名字，schema 完全不检查（空对象占位可过），未知名工具（exec_command、
    apply_patch 等）不干扰；③ 标头层放宽：两段式 UA `opencode/<semver>`（1.19.0 实测）重新
    放行，四段式 GA UA 继续可用。会话 id 格式与 `stream: true` 未重测，以 10-08 结论为准。
    对照探针（回退形态：官方模板+官方工具全量）仍 200，官方数据继续有效作回退材料。
    **已据此实施收敛（同日）**：转发路模板注入与官方工具合并移除，`injectOpencodeZenFingerprintBody`
    改为经 `padOpencodeZenGateTools` 垫补 `read`+`bash` 无参占位（客户端同名定义优先、shell 可
    替代 bash、无工具流量同样垫补）；zen 目录条目停发提示词替换（保留 gpt-5.5 基底 Codex 提示词）。
    见 [执行计划](exec-plans/completed/zen-gate-fingerprint-reduction.md)。
  - **2026-10-15 会话钉住改确定性派生（session.ts）**：Codex 入站实发 `session-id` 头
    （与 `thread-id` 同值，另有 `originator`；旧绑定表只认 `x-session-id`，Codex 流量
    此前全部落「每请求随机 session」分支）。服务端会**解码 session id 的时间段结构**：
    摘要哈希直接当前缀的 id 一律 403（[dsh 同类插件同结论](https://github.com/jiesou/dsh-opencode-zen-free-provider/commit/5de7c178d3683ce09711e18df276cfaab36184cb)，
    本仓探针 4/4 复现），counter 位（低 12 位）须为官方形状（counter=1 → hex 以 `ffe`
    结尾）。现行为 `deriveOpenCodeSessionId(external)`：SHA-256 高 36 位作 ms 段 +
    counter 固定 1 + 摘要派生 base62 尾——同一外部会话跨请求、跨进程重启恒得同一 id
    （探针 3/3 过闸；Zen 按会话计量免费额度并按它路由 prompt cache，无状态派生使
    会话粘性不依赖内存 LRU 或磁盘持久化，原 SessionBindingCache 移除）。解析优先级：
    合法 `x-opencode-session` 透传 → `x-session-id`/`session-id`/`thread-id` 确定性
    派生 → 单次随机铸币。探针含 `derived-session-id` 对照项。
  - **2026-10-15 门禁再收紧（mitm 抓官方 2.0.29 实流 + 逐项隔离实测，10-14 收敛形态被否决）**：
    ① **端点迁移**：上游 base 由 `https://opencode.ai/zen/v1` 迁至
    `https://opencode.ai/inference/v1`（旧端点一律 403；`models.opencode.ai/api.json` 的
    `opencode.api` 已自报新端点，元数据在线的网关自动跟随，缺省值同步更新）；② **标头新增
    硬性要求 `x-opencode-session-id`**（与会话 id 同值；缺失即 403，官方 2.0.29 起上行）；UA
    版本与 Accept 实测不校验（2.0.26/2.0.29 皆过）；③ **工具闸升级为实名制**：空 schema 占位
    已被拒（仅名字+空对象 403），须含**真实 schema 的官方 `read` 与 `shell` 定义**（二者即可，
    官方全量 12 定义亦可，客户端自定义工具可并存、同名客户端定义优先）；④ system 内容与
    `stream: true` 要求不变（非流式 403），**无 tools 的请求只有携带官方标题生成器模板才放行**
    （网关一律保证 tools 在场，不走该例外）；⑤ **`/responses` 端点执行同一门禁**（缺官方定义
    403、非流式 403），anthropic `/messages` 与 gemini 端点未观测到 FreeTier 门禁（分别为模型级
    400 与真实 API key 401）。已据此恢复工具合并（`mergeOpencodeZenGateTools` chat 包裹形状 /
    `mergeOpencodeZenGateToolsResponses` Responses 扁平形状）、标头集补
    `x-opencode-session-id`、同协议 responses 适配器改「上游强制流式 + 非流式聚合」；
    `fingerprint-data.json` 更新 clientVersion 2.0.29 与全量 2.0.29 工具定义（5 个定义较 10-08
    抓包有演进；实测新旧定义均可过闸，快照以新为准）。
  - **2026-10-15 终版画像（同日追加隔离实测 + [linux.do 2912664](https://linux.do/t/topic/2912664)
    同结论）**：③ 修正为 **`read` 唯一必须**——仅官方 `read` 单件即放行（bash/shell 及工具
    数量无关，仅 shell 无 read 仍 403）；其 schema 须**非空**（空 properties 403；官方完整
    定义与 `{path:{}}` 最小形均过闸，早前「read+shell 双件」是把空 schema 反例误计入件数）。
    标头最小集为 Authorization + User-Agent + `x-opencode-session-id` + `x-session-affinity`
    （最小头实验四件；完整指纹集下单缺 affinity 亦放行，存在标头互备）。帖内 `/zen/v1/responses`
    可用的 curl 为迁移间隙过时信息，复测 chat/responses 双协议全 403（`/zen/v1` 死透）。合并面
    已据此收敛为仅 `read`（`GATE_REQUIRED_TOOL_ORDER = ["read"]`），探针重写为 13 项
    （minimal-read / minimal-read-schema / read-empty-schema / shell-without-read /
    no-affinity-header 等对照），实跑 13/13 OK。
  - **2026-10-26 门禁换代（换 IP 后逐项隔离实测；10-15「read 实名 + 标头最小集」画像整体失效）**：
    ① **会话层新增时间段新鲜度校验**——哈希/随机位当时间段的派生 id 一律 429（2/2），现铸
    （当前时间）id 连续 200，新鲜度窗口宽（2026-10-30 实测 24 小时前铸造 id 仍 200，非小时级）；`deriveOpenCodeSessionId` 改为
    「铸造时刻时间段 + 外部 id 派生后缀」，跨请求粘性改由 resolver 进程内缓存提供（不再承诺
    跨进程恒定）；② **system 恢复内容校验且为包含关系**——须包含官方当前代 GA 模板全文
    （截断 500/2000 字、无模板普通长文本均 429；模板在前/在后均过闸；改模板中部一词仍过，
    非逐字哈希）；转发路恢复注入：`mergeOpencodeZenGateSystem` 包裹客户端 system；③ **tools 带 tools 时 read 为硬性在场要求**（127 客户端工具无 read 一律 429（3/3），
    垫补后同负载 200；工具数量与其它名字无关）；④ **UA 版本/渠道、多余
    标头（x-opencode-session-id）均不校验**；⑤ **端点换代**——chat 在
    `https://opencode.ai/inference/openai/v1`（元数据 provider.api 同源自报），`/models` 列表
    仍在 `/inference/v1`（新增 `OPENCODE_ZEN_MODELS_ENDPOINT`，openai 基座 404）；⑥ **匿名
    `Bearer public` 有按 IP 滚动共享池**，耗尽与形态拒绝同文案 429 FreeUsageLimitError（换出口
    即恢复、UTC 午夜重置）——批量 429 时先换 IP 复测再定性漂移（本日 SG 出口耗尽、TW 出口正常）；
    官方标题模板不在白名单（官方 CLI 自身标题生成也 429，不致命）；⑦ **tools 数组硬上限 128**
    （超出即 400 `maximum number of items is 128`，重载 MCP 客户端触发）——合并层按上限截断
    （前 127 客户端 + 垫补 read 存活），`OPENCODE_ZEN_TOOLS_MAX`。快照更新：clientVersion
    2.1.4、GA 模板 21,010 字符（2.0.29 时代的 1,474 字短模板已过期）。探针重写为 9 项新画像。
    取值捷径（新增）：改本机 opencode 目录缓存（`~/.local/share/opencode/opencode.db` kv 表
    `models-dev:catalog*` 的 `api` 字段）指向本地转发代理，跑一次 `opencode2 run` 即可截获
    当前代模板与工具（测后须还原缓存）。
  - **2026-10-30 工具名黑名单对门禁（ZCode/Codex 全量工具集 100% 429 的真因；当日凌晨曾误判
    为「CGNAT 池瞬态耗尽」，经用户原请求逐字段重放推翻）**：上游对 tools 数组做**工具名
    配对黑名单**——已确认三对：ZCode dynamic-workflow 族 `CreateWorkflow`+`GetWorkflowRun`、
    `AmendWorkflow`+`FillWorkflowHole`，与 Codex Desktop 多 agent 协作族 `spawn_agent`+
    `wait_agent`（含于 additional_tools 信封、命名空间扁平化后的名字里）；同场声明即整请求
    429 FreeUsageLimitError（与配额耗尽同文案）；匹配为**子串包含且大小写不敏感**
    （`GetWorkflowRun_z`/`GetWorkflowRun2`/含子串的 JSON 串名照挂，`Get_Workflow_Run`/
    `wait__agent`/`ToolB` 过）。同族其它组合（Create+Resume/List/Amend/Save/FillHole、
    Amend+Get、spawn/wait 单发）与名字倍增均放行，非计分模型；指令含 "Codex" 字样、核心
    工具（shell/update_plan/apply_patch/view_image）均不触发。疑似按已知客户端工具集指纹
    定向的反滥用规则（修复部署后 10:31 Codex 新会话仍 429 → 复刻其二进制 rollout 原请求
    二分出第三对）。排查方法学：zen 日志按设计不落完整负载——ZCode 侧从
    `~/.zcode/cli/rollout/model-io-session_*.jsonl`、Codex 侧从 `~/.codex/sessions/**/rollout-*.jsonl`
    （response_item 含 additional_tools 信封与消息原文）取原请求重放二分；注意带 tools 时
    read 硬性在场，漏 read 的探针全部假阳性 429。网关缓解：`breakOpencodeZenBlockedToolNamePairs`
    （fingerprint.ts）在 `adaptOpencodeZenUpstreamRequest` 出口统一对命中对 B 侧做确定性子串
    打断（禁用子串中点插 `_`，冲突追加序号），身份映射同步登记、响应侧 tool_call 还原原名；
    ZCode 186 工具与 Codex 544KB 信封原请求真机 200 复验（修复前同请求 429 对照）。
    当日凌晨 01:26 的 /v1/responses 单发 429 现可归因该第三对（Codex 同一工具族）。
    另：GA 2.2.1（10-29 发布，模板含 `${OPENCODE_TOOL_GUIDANCE}` 占位符、结构有变）未滚
    包含校验，快照 2.1.4 仍收；会话时间段新鲜度窗口实测 ≥24h 放宽；家宽匿名池当晚两次被
    诊断流量打空（~50 分钟自愈），与黑名单同文案易混淆——批量 429 时先用最小健康探针分层
    再定性。
  - **2026-12-16 不同免费模型的 429 对照记录**。同一时间、同一出口 IP 下，官方 CLI 和网关
    请求 `deepseek-v4.1-flash-free`、`big-pickle` 均返回 429 `FreeUsageLimitError`，
    请求 `iceman-free`、`flint-v1.1-free` 均返回 200。排查时应按模型核对结果，
    单个模型的 429 无法证明整个免费池都已耗尽，也无法据此确定服务端的计量方式。
    网关将包含 159 个工具、大小约 248 KB 的同一请求发给 `flint-v1.1-free` 得到 200，
    因此现有样本不支持所有模型统一限制在 177 KB 的假设。此前约 85 次探测后，14 分钟内
    仍观察到限流。建议优先用官方 CLI 对同一模型做单次对照，避免批量重放影响判断。
  - **目录与端点（双文件缓存）**：store 维护两个磁盘文件——`opencode-zen-metadata.json` 存原始
    数据（动态 ID 和描述每 10 分钟刷新，官方元数据每 6 小时刷新，探针裁决有效期 24 小时）。
    同一 ID 采用首个非空的上游描述，缺失时使用「OpenCode Zen 免费模型」加展示名。
    `opencode-zen-catalog.json` 存由上述数据生成的**成品目录**
    （条目保留 gpt-5.5 基底提示词，2026-10-14 起不再替换）。每次元数据刷新后两个
    文件同步重写；`/v1/models` 只读合并 catalog.json，不在运行时重建条目。转发上游 baseURL
    由元数据 `provider.api` 确认（全 provider 共享一份，与客户端同源），元数据缺失或非
    http(s) 时回退 `OPENCODE_ZEN_DEFAULT_ENDPOINT`；端点路径仍按模型 `provider.npm` 映射的协议拼接
    （`protocolFromNpm`；`@ai-sdk/mistral` 等 OpenAI 兼容 SDK 走缺省 chat）。
- **更新方法（两条路）**：
  1. **包内提取（首选，不必运行客户端）**：`curl https://registry.npmjs.org/-/package/@opencode/cli/dist-tags`
     取 `latest` 版本号 → 从 `@opencode/core@<ver>` 的 `dist/chunks` 找 `src/session/runner/prompt/system.txt`
     与 `PROMPT_TITLE`（`grep -rl 'You are a title generator'`）→ 取
     `@opencode/cli-<platform>-<arch>@<ver>` 平台二进制（本机 darwin-arm64 约 81MB tgz），
     `grep -a 'user-agent=opencode/'` 读 UA 三段的真实字面量。取值后必须用真实上游探针验证
     （`bun scripts/zen-gate-probe.ts`：对照探针必须 200；其余探针翻转即门禁画像漂移，按结论
     重估注入面并更新本文件与 fingerprint-data.json）。
  2. **mitm 抓包（回退，需能运行客户端）**：`HTTPS_PROXY` 指向 mitmdump 并让运行时信任自签 CA
     （`NODE_EXTRA_CA_CERTS=~/.mitmproxy/mitmproxy-ca-cert.pem`），跑一次 zen 免费模型请求即可读到
     真实标头与请求体。GA 客户端在隔离 HOME 下内部 server 可能起不来（2026-10-09 未走通），此时用方法 1。

## 更新记录

| 日期 | 客户端 | 变更 |
| --- | --- | --- |
| 2026-12-16 | opencode-zen | 目录随模型列表更新上游描述。补充不同免费模型的 429 对照记录和单次排查建议。 |
| 2026-11-17 | opencode-zen | 工具名+参数名指纹门禁发现与适配：实测 ZCode 3.18.0（无旧版 workflow 工具）的 `Read`（大小写不敏感）+ `file_path` 参数、与 `Edit`（大小写不敏感）+ `old_string`/`new_string` 参数会各自单独触发 429 `FreeUsageLimitError`（同负载在 Codex 正常）；OpenCode 官方 `read`（`filePath`）与 `edit`（`oldString`/`newString`）不受影响。`fingerprint.ts` 新增 `OPENCODE_ZEN_BLOCKED_TOOL_SIGNATURES` 在 `breakOpencodeZenBlockedToolNamePairs` 内对命中工具追加 `_z` 后缀（冲突追加 `_2`…）并同步改写历史消息中的调用名，响应侧通过 `ToolIdentityMap` 还原；ZCode 完整 153 工具原请求真机 200 复验 |
| 2026-11-13 | agy | UA 更新为官方目录请求实测的 1.5.7 / 1019769835，恢复 Orchestrator (Argon)；纠正从 Go 编译器构建号推导 AGY changelist 的方法。仅更换 UA 即获得新目录条目，提示词快照保持原值 |
| 2026-10-09 | 全部 | 初版：四客户端指纹数据拆分到各自模块，source/notes 收敛至本文件 |
| 2026-10-09 | zcode | UA 去掉 `ai-sdk/anthropic/3.0.81` 后缀（3.14.5 实流已无）；校准 appVersion 3.14.5；补 agent/标题/网页搜索三个内置提示词 |
| 2026-10-09 | codebuddy | CLI 版本 2.151.0 → 2.157.0（本机安装包）；主提示词从 product.json prompts 表提取（cli-agent-prompt 19,627 字符 + 身份行 + 标题生成器），纠正初版「无静态字面量」误判 |
| 2026-10-09 | qoder | 校准 1.1.65 / a0fb135；补 CLI 与桌面两套内置提示词 |
| 2026-10-09 | agy | 版本与 changelist 成对更新 1.2.17/993434119 → 1.3.1/985595000；补 agent 模板、短身份行、标题提示词 |
| 2026-10-09 | 全部 | codebuddy/agy 提示词按「模板变量剥离方法」去变量（12,223 / 454 字符）；四个适配器 `catalog()` 把目录条目 `base_instructions` 直接替换为各自官方提示词，Codex 据此发送系统提示词；workbuddy/* 按用户决策沿用 CodeBuddy 提示词（未做品牌名替换） |
| 2026-10-09 | opencode-zen | 同步 GA：发布线 `@opencode-ai/cli@beta` → `@opencode/cli@latest`（2.0.26），UA 三段改 `opencode/latest/2.0.26/cli`；agent 模板换 GA 渲染版（17,717 → 1,474 字符），标题模板与工具集不变；本文件补「包内提取」取值方法 |
| 2026-10-09 | opencode-zen | 目录条目 `base_instructions` 直接替换为官方 agent 提示词（与其它适配器一致），转发路对「已含模板」的 system 不再重复注入 |
| 2026-10-09 | 全部 | 系统提示词改在**合成期**替换：`base_instructions` 与 `model_messages.instructions_template` 一并替换（客户端按模板渲染，只改 base_instructions 无效——实测 qoder 会话仍发 19,754 字符官方提示词）；替换点从 serve 期下移到各适配器合成/落盘处，缓存即成品；zen 补下发模板 |
| 2026-10-09 | opencode-zen | 磁盘缓存拆双文件：`opencode-zen-metadata.json`（ids + 元数据 + 探针裁决，ids 10 分钟 / 元数据 6 小时 TTL）与 `opencode-zen-catalog.json`（成品目录，每次刷新元数据后重新生成，`/v1/models` 直接合并）；转发上游 baseURL 改由元数据 `provider.api` 确认，缺失回退缺省端点 |
| 2026-10-09 | 全部 | 运维约束：Codex Desktop picker 的 `model/list` 只取第一页（`limit:100`，不跟随 cursor），适配器模型按 priority 排在目录尾部——上游 `selectedModels` 勾选过多会把 agy/zen 等挤出首页（实测 124 条时 zen 位于第 114-124 位、首页 0 条）。上游选择需控制目录总数 ≤ 100，恢复原选择可查 `gateway.log` 的 `config changed by models --sync` 审计行 |
| 2026-10-14 | opencode-zen | 门禁复测（8 项隔离探针）：system 模板不再检查、工具检查收紧为名单制（须含 `read` 与 `bash`/`shell` 之名、schema 不查）、两段式 UA 放行；新增诊断探针 `scripts/zen-gate-probe.ts` 供指纹失效时单点重测，收敛方案见 [执行计划](exec-plans/completed/zen-gate-fingerprint-reduction.md) |
| 2026-10-14 | opencode-zen | 实施收敛：`mergeOpencodeZenTools`（官方 12 定义合并）与模板注入移除，替换为 `padOpencodeZenGateTools`（read+bash 无参占位，无工具流量同样垫补——实测名单闸不分有无工具）；zen 目录条目停发提示词替换、回落 gpt-5.5 基底 Codex 提示词；`fingerprint-data.json` 的模板/工具降级为回退材料（探针脚本含回退形态对照项）；真机已核对服务目录（`/v1/models?client_version=` 两字段均为 Codex 提示词、OpenCode 模板零残留） |
| 2026-10-15 | opencode-zen | 门禁再收紧（官方 2.0.29 抓包+隔离实测）：端点迁 `/zen/v1` → `/inference/v1`；标头硬性新增 `x-opencode-session-id`；工具闸升级实名制（空 schema 占位被拒，须官方 read+shell 真实定义，`/responses` 同门禁）；恢复工具合并（chat 包裹/Responses 扁平双形状，最小面 read+shell）；快照 2.0.26 → 2.0.29、工具定义换 2.0.29 抓包值；同协议 responses 改强制流式+非流式聚合；探针按新画像重写（10 项实测 OK） |
| 2026-10-15 | opencode-zen | 会话钉住改无状态确定性派生：入站外部会话头扩为 `x-session-id`/`session-id`/`thread-id`（Codex 实发 `session-id`，旧绑定表只认 `x-session-id` 致 Codex 落随机分支）；服务端解码 id 时间段结构（哈希前缀 403），派生 id counter 位固定官方形状（实测过闸）；`deriveOpenCodeSessionId` 替换 `SessionBindingCache`（跨重启稳定、零状态），探针补 derived-session-id 对照（11 项 OK） |
| 2026-10-15 | opencode-zen | 终版画像修正：`read` 唯一必须（schema 非空即过，官方完整定义与 `{path:{}}` 最小形均可；bash/shell 及数量无关），合并面由 read+shell 收敛为仅 read；标头最小集 Authorization+UA+session-id+affinity（完整集下单缺 affinity 互备放行）；帖子 zen/v1 curl 为迁移间隙过时信息（复测死透）；探针重写 13 项实测 OK（linux.do 2912664 同结论） |
| 2026-10-26 | opencode-zen | 门禁换代适配：会话派生改「当前时间段 + 确定性后缀」（服务端校验新鲜度，哈希时间段被拒），粘性转进程内缓存；system 恢复包含校验（须含 GA 2.1.4 模板全文 21,010 字符），转发路新增 `mergeOpencodeZenGateSystem` 包裹客户端 system；端点迁 `/inference/openai/v1`（/models 列表留 `/inference/v1`，新增 `OPENCODE_ZEN_MODELS_ENDPOINT`）；快照 2.0.29 → 2.1.4；探针重写 9 项；实测匿名池按 IP 滚动限额（与形态拒绝同文案，换出口复测再定性）；e2e 真机 200 |
| 2026-10-23 | zcode/codebuddy/qoder/agy | 提示词注入从 catalog 合成期下移到请求转换层：llm-bridge 新增 `stripClientSystemPrompt`（四协议剥离客户端系统级内容，非变更式），各适配器 `request.ts` 把 `agentSystemPrompt` 种入上游系统槽唯一基底（整体替换语义，任何客户端协议进入均生效）；目录条目停发改写提示词（zcode 保持 vendor 空串、其余保持 gpt 基线基底），plugin-api 契约移除 `withAgentSystemPrompt`；旧缓存注入值与转换层注入同一文本，替换幂等无需失效（解决 tech-debt 17-① 双路径不一致） |
| 2026-10-30 | opencode-zen | 工具名黑名单对门禁发现与适配：确认三对（ZCode `CreateWorkflow`+`GetWorkflowRun`、`AmendWorkflow`+`FillWorkflowHole`；Codex `spawn_agent`+`wait_agent`）同场声明即 429（子串包含、大小写不敏感、与配额同文案）；新增 `breakOpencodeZenBlockedToolNamePairs` 在适配出口对命中对 B 侧确定性子串打断（身份映射还原原名），配单元+网关测试；ZCode 186 工具与 Codex 544KB 信封原请求真机 200；另实测 GA 2.2.1 未滚模板校验（快照不换）、会话新鲜度窗口 ≥24h、家宽池可被测试打空（~50 分钟自愈） |
| 2026-11-01 | zcode | 快照升 3.17.1 并统一数据源：① `userAgentTemplate` 更新为 `ZCode/{version} ai-sdk/anthropic/3.0.81`——官方 3.16+ 的 AI SDK 客户端工厂（zcode.cjs `pD`）对所有 anthropic 请求（coding plan 与 start-plan 中继同一路径）统一把 ai-sdk 后缀追加到 UA，10-09「无后缀」为 3.14.5 时代实流（api.z.ai 对 UA 宽容，带后缀实测同样 200）；② `agentSystemPrompt` 更新为新开场句 "You are ZCode, an interactive agent"（`buildCliPrefixSection`，与 start-plan 的 cli_prefix 同一文本单一来源）；③ 新增 `startPlanPrompt`（start-plan 中继校验的官方段落：identity/desktopContext/dynamicBehavior/contextManagement/environment 模板，程序化提取自 zcode.cjs，各段 SHA-256 进测试）——与既有指纹数据同文件同节奏维护，不再单设 `start-plan-prompt.json`；④ 中继拒绝 Bun fetch 的 h2 画像（HTTP/1.1 200 / h2 405），start-plan 传输走 `createStartPlanFetch()`（node:https 恒 h1）。实验记录见 [调研文档](zcode-start-plan-research.md) 2026-11-01 节 |
| 2026-11-06 | qoder | CLI 自动更新 1.1.65→1.1.83 后目录与推理批量 403 的协议适配：`version` 升 1.1.83（服务端最低版本门禁，旧版本签名一律 403）；分析内嵌 auth WASM 确认 `auth` 模式 COSY 信封与签名公式同构未变，但运行时认证信封载荷须含当前 `security_oauth_token`（CLI 每次启动 `regenerateRuntimeFields` 重铸，落盘值绑定旧 token 即 403 code 105 Login expired），`credentials.ts` 改为每次加载本地重铸、不采信 `.auth/user` 落盘的 `encrypt_user_info`/`key`；两地区真机 200 验证；档位目录（仅排除 Auto、其余档位放行）同步落地，2026-11 起两地区 `performance` 档位更名 `fast` |
