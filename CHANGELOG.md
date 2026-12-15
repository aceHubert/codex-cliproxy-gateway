# Changelog

## v0.25.2 (2026-12-15)

#### :bug: Bug Fix
* `codebuddy`
  * [#42](https://github.com/aceHubert/codex-cliproxy-gateway/pull/42) fix(codebuddy): 同地域同名模型优先展示 WorkBuddy ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.25.1 (2026-12-11)

#### :bug: Bug Fix
* [#41](https://github.com/aceHubert/codex-cliproxy-gateway/pull/41) fix(gateway): 修复sse过载退避遗漏并支持ws握手超时配置 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.25.0 (2026-12-07)

#### :rocket: New Feature
* `agy`, `codebuddy`, `llm-bridge`, `opencode-zen`, `qoder`, `zcode`
  * [#40](https://github.com/aceHubert/codex-cliproxy-gateway/pull/40) feat(bridge): 未声明工具调用纠错续轮与 CodeBuddy 账号按地域独立选择 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.24.1 (2026-11-16)

#### :bug: Bug Fix
* `agy`, `codebuddy`, `opencode-zen`, `qoder`
  * [#39](https://github.com/aceHubert/codex-cliproxy-gateway/pull/39) fix(codebuddy): 关闭不可兑现的 web_search 能力声明并完善搜索历史回放 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.24.0 (2026-11-16)

#### :rocket: New Feature
* `agy`, `plugin-api`
  * [#38](https://github.com/aceHubert/codex-cliproxy-gateway/pull/38) feat(agy): 接入 AGY 原生搜索并重写思考级别还原 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.23.0 (2026-11-16)

#### :rocket: New Feature
* `agy`, `codebuddy`, `llm-bridge`, `qoder`, `zcode`
  * [#37](https://github.com/aceHubert/codex-cliproxy-gateway/pull/37) feat(gateway): 线程路由容量治理、ZCode 3.18 适配与 upstream-only 目录加载修复 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.22.0 (2026-11-09)

#### :rocket: New Feature
* `agy`, `codebuddy`, `llm-bridge`, `models`, `opencode-zen`, `plugin-api`, `qoder`, `zcode`
  * [#36](https://github.com/aceHubert/codex-cliproxy-gateway/pull/36) feat(gateway): 实现会话线程树的双向上游切换 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.21.0 (2026-11-06)

#### :rocket: New Feature
* `codebuddy`, `llm-bridge`, `qoder`, `zcode`
  * [#35](https://github.com/aceHubert/codex-cliproxy-gateway/pull/35) fix(qoder): 适配 CLI 1.1.83 协议，放开计费档位并加固凭据缓存 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.20.4 (2026-11-03)

#### :rocket: New Feature
* `opencode-zen`, `plugin-api`
  * [#34](https://github.com/aceHubert/codex-cliproxy-gateway/pull/34) refactor(naming): 服务标识统一更名 agent-proxy ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.20.3 (2026-11-03)

#### :bug: Bug Fix
* `agy`, `llm-bridge`
  * [#33](https://github.com/aceHubert/codex-cliproxy-gateway/pull/33) fix(llm-bridge): 无 call_id 的注入通知降级为 user 通知 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.20.2 (2026-11-03)

#### :bug: Bug Fix
* `models`, `zcode`
  * [#32](https://github.com/aceHubert/codex-cliproxy-gateway/pull/32) fix(zcode): 厂商目录改为基线整包克隆合成 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.20.1 (2026-11-02)

#### :bug: Bug Fix
* `zcode`
  * [#31](https://github.com/aceHubert/codex-cliproxy-gateway/pull/31) fix(zcode): 依据宿主日志门禁 Start Plan 目录 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.20.0 (2026-11-01)

#### :rocket: New Feature
* `agy`, `llm-bridge`, `opencode-zen`, `zcode`
  * [#30](https://github.com/aceHubert/codex-cliproxy-gateway/pull/30) feat(zcode): 重新启用 start-plan 路由并适配 zen 黑名单对门禁 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.19.0 (2026-10-26)

#### :rocket: New Feature
* `agy`, `codebuddy`, `llm-bridge`, `opencode-zen`, `plugin-api`, `qoder`, `zcode`
  * [#29](https://github.com/aceHubert/codex-cliproxy-gateway/pull/29) feat(plugins): 提示词注入下移至请求转换层并适配 zen 门禁换代 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.18.0 (2026-10-23)

#### :rocket: New Feature
* `zcode`
  * [#28](https://github.com/aceHubert/codex-cliproxy-gateway/pull/28) feat(zcode): 个人套餐适配 3.16 项目令牌在线签发 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.17.0 (2026-10-21)

#### :rocket: New Feature
* [#27](https://github.com/aceHubert/codex-cliproxy-gateway/pull/27) feat(cli): 支持 -v 与 -h 短旗标 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.16.0 (2026-10-20)

#### :rocket: New Feature
* `agy`, `codebuddy`, `llm-bridge`, `opencode-zen`, `zcode`
  * [#26](https://github.com/aceHubert/codex-cliproxy-gateway/pull/26) feat(catalog): codebuddy 双地域目录、additional_tools 适配与模型推送档位修复 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.15.1 (2026-10-19)

#### :bug: Bug Fix
* `agy`
  * [#25](https://github.com/aceHubert/codex-cliproxy-gateway/pull/25) fix(agy): 支持 macOS 钥匙串优先读取授权凭据 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.15.0 (2026-10-19)

#### :rocket: New Feature
* [#24](https://github.com/aceHubert/codex-cliproxy-gateway/pull/24) feat(cli): 新增 models --push 推送模型清单到客户端工具 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.14.2 (2026-10-19)

#### :bug: Bug Fix
* [#23](https://github.com/aceHubert/codex-cliproxy-gateway/pull/23) fix(models): 插件目录异常不阻断模型选择保存 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.14.0 (2026-10-16)

#### :rocket: New Feature
* `agy`, `codebuddy`
  * [#22](https://github.com/aceHubert/codex-cliproxy-gateway/pull/22) feat(catalog):  codebuddy 增加凭据缓存和agy 去掉 disabled 模型 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.13.0 (2026-10-15)

#### :rocket: New Feature
* `plugin-api`
  * [#21](https://github.com/aceHubert/codex-cliproxy-gateway/pull/21) feat(release): 自动化 GitHub Release 并调整资产与默认规则 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.12.3 (2026-10-15)

#### :bug: Bug Fix
* `opencode-zen`
  * [#20](https://github.com/aceHubert/codex-cliproxy-gateway/pull/20) fix(opencode-zen): 启动刷新强制重拉元数据 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.12.1 (2026-10-15)

#### :rocket: New Feature
* `agy`, `codebuddy`, `llm-bridge`, `opencode-zen`, `plugin-api`, `qoder`, `zcode`
  * [#19](https://github.com/aceHubert/codex-cliproxy-gateway/pull/19) feat: 统一多协议转换并增强 Agent 适配 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.12.0 (2026-10-15)

#### :bug: Bug Fix
* `agy`, `codebuddy`, `models`, `opencode-zen`, `qoder`
  * [#18](https://github.com/aceHubert/codex-cliproxy-gateway/pull/18) feat(codebuddy): web UI 账号下拉切换与 uid 级账号锁定 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.11.4 (2026-10-14)

#### :bug: Bug Fix
* `opencode-zen`
  * [#17](https://github.com/aceHubert/codex-cliproxy-gateway/pull/17) refactor(opencode-zen): 收敛门禁伪装面并透传上游错误 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.11.3 (2026-10-14)

#### :bug: Bug Fix
* `agy`, `codebuddy`, `opencode-zen`, `qoder`, `zcode`
  * [#16](https://github.com/aceHubert/codex-cliproxy-gateway/pull/16) refactor(gateway): 收口插件产物清单并完善默认目录迁移 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.11.2 (2026-10-14)

#### :bug: Bug Fix
* `opencode-zen`
  * [#15](https://github.com/aceHubert/codex-cliproxy-gateway/pull/15) fix(opencode-zen): 还原 custom 工具调用的响应协议 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.11.0 (2026-10-11)

#### :rocket: New Feature
* `agy`, `codebuddy`, `llm-bridge`, `models`, `opencode-zen`, `plugin-api`, `qoder`, `zcode`
  * [#13](https://github.com/aceHubert/codex-cliproxy-gateway/pull/13) feat(gateway): 迁移 monorepo 并独立发布网关与插件 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.10.0 (2026-10-10)

#### :rocket: New Feature
* [#12](https://github.com/aceHubert/codex-cliproxy-gateway/pull/12) feat(upstream-only): 重构 upstream-only 模式并支持模型配置热加载 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.9.1 (2026-10-10)

#### :bug: Bug Fix
* [#11](https://github.com/aceHubert/codex-cliproxy-gateway/pull/11) fix(qoder): 目录解析排除聚合档位 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.9.0 (2026-10-10)

#### :rocket: New Feature
* [#10](https://github.com/aceHubert/codex-cliproxy-gateway/pull/10) feat(opencode): opencode-zen support ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))

## v0.8.0 (2026-10-08)

#### :bug: Bug Fix
* [#9](https://github.com/aceHubert/codex-cliproxy-gateway/pull/9) fix(changelog): 修复 changelog 发布时的标签映射与提交遗漏 ([@aceHubert](https://github.com/aceHubert))

#### Committers: 1
- Hubert X ([@aceHubert](https://github.com/aceHubert))
