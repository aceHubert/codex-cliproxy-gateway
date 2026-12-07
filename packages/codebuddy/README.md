# @agent-proxy/codebuddy

[![Deploy](https://github.com/aceHubert/codex-cliproxy-gateway/actions/workflows/deploy.yml/badge.svg?branch=main)](https://github.com/aceHubert/codex-cliproxy-gateway/actions/workflows/deploy.yml)
[![npm 版本](https://img.shields.io/npm/v/@agent-proxy/codebuddy)](https://www.npmjs.com/package/@agent-proxy/codebuddy)

Agent Proxy 的 CodeBuddy / WorkBuddy 插件，读取本地已有凭据，
拉取各产品模型目录并处理模型路由和请求、响应转换。
通过 `createCodebuddyPlugin` 接入宿主服务。

## 安装

```sh
bun add @agent-proxy/codebuddy
```

插件由 [@agent-proxy/gateway](https://www.npmjs.com/package/@agent-proxy/gateway)
显式装配，并依赖宿主注入 `HostServices`；使用前需在对应客户端完成登录。
模型预设已内联到发布产物，无需安装私有 `@agent-proxy/models` 包。

账号选择 `codebuddyAccount` 按地域（国内 `cn`、国际 `intl`）独立，每个地域为 `auto`
或账号选择值（`profile:uid`，固定该账号在该地域的最新登录），只作用于该地域。
地域为 `auto` 时，插件依据本地 `.info` 登录凭据拉取该地域目录；两地都有可用登录时，
`codebuddy-cn/*` 与 `codebuddy-intl/*` 同时展示和参与模型同步。地域锁定账号时只展示
该账号在该地域的登录所支持的目录，另一地域不受影响；所选账号不存在时该地域回退 `auto`
并告警一次，不改写配置。历史单值字符串按账号归属地域读取，另一地域视为 `auto`。
每个产品的缓存文件内部按 profile 独立保存目录，
单侧拉取失败会回退该侧缓存，不影响另一侧；客户端模型推送同样保留两个地域的模型 ID。

CodeBuddy 和 WorkBuddy 目录默认过滤服务端自动选模档位：`default-model`、`auto`、
`fast-model`、`balanced-model`、`primary-model`、`deep-model`、`max-model`。
按完整 ID 匹配且不区分大小写，已有目录缓存和刷新失败回退同样应用此规则。

[项目源码与文档](https://github.com/aceHubert/codex-cliproxy-gateway)
