## [2026-12-01 12:11] | Task: 稳定 LaunchAgent 的 bun 路径并加固 launchctl 重启防护

### 🤖 Execution Context
* **Agent ID**: `antigravity`
* **Base Model**: `Gemini 4 Neon (High)`
* **Runtime**: `Antigravity`
* **Git User**: `hubert <hubert@lejian.com>`
* **Branch**: `fix/undeclared-tool-continuation`

### 📥 User Query
> upstream-only off 怎么没有生效？ / 这是卡死了吗？ / bun是不是不要指定绝对路径啊，nvm升级了就报错了 / 先更新plist 再修复以上2点

### 🛠 Changes Overview
**Scope:** `@agent-proxy/gateway`（`launchd.ts`、`cli.ts`、`default-install-migration.ts`）、`test/launchd-resilience.test.ts`

**Key Actions:**
- **恢复本机 LaunchAgent plist**：使用 `/Users/hubert/.bun/bin/bun` 原地重装网关并同步更新 Web UI plist 中失效的 nvm 旧路径，确认 `http://127.0.0.1:8320/healthz` 恢复正常且 `upstreamOnly: false` 生效。
- **优先选用稳定 bun 绝对路径**：在 `apps/gateway/src/launchd.ts` 新增 `resolveStableBunPath()`，当 `process.execPath` 落在 nvm / fnm / volta / asdf / mise / Homebrew Cellar 等易失版本目录时，优先切换至 `~/.bun/bin/bun` → `/opt/homebrew/bin/bun` → `/usr/local/bin/bun`；若无稳定路径则回退并在安装时打印警告。`cli.ts`（网关安装、Web UI 后台启动）与 `default-install-migration.ts` 统一接入。
- **加固 launchd 启动与重启逻辑**：为 `launchctl` 执行增加 15 秒超时并附带可执行重装提示；在 `startLaunchAgent` / `restartLaunchAgent` 中增加 plist `ProgramArguments[0]` 有效性校验与自动修复（失效时原子替换可执行路径，找不到可用 bun 时直接报错提示重装），且在刚修复 plist 或服务处于 `penalty box` / `EX_CONFIG(78)` 时改走 `bootout + bootstrap + kickstart` 重载脱困，避免 `kickstart -k` 永久挂死。
- **补充单元测试**：新增 `test/launchd-resilience.test.ts` 覆盖路径选择、正常重启、失效路径自愈、`penalty box` 脱困及无可用 bun 报错分支。

### 🧠 Design Intent (Why)
macOS `launchd` 默认 `PATH` 仅包含系统目录，不能省略绝对路径；此前直接写入 `process.execPath` 导致经 `npm i -g bun` 安装时将带 nvm Node 版本号的路径写入 plist，nvm 升级后引发 `EX_CONFIG(78)`、`penalty box` 及 `launchctl kickstart -k` 无超时挂死，进而导致 `config --upstream-only off` 回滚或卡死。

### 📊 Change Stats
> 数据来自本次任务改动文件的 `git diff --shortstat` / `git diff --numstat`（含新增测试文件）。

- **Files changed:** 4
- **Insertions:** +330
- **Deletions:** -18

| File | +Added | -Removed |
| --- | ---: | ---: |
| `apps/gateway/src/launchd.ts` | +143 | -14 |
| `apps/gateway/src/cli.ts` | +11 | -2 |
| `apps/gateway/src/default-install-migration.ts` | +2 | -2 |
| `test/launchd-resilience.test.ts` | +174 | -0 |

### 📁 Files Modified
- `apps/gateway/src/launchd.ts`
- `apps/gateway/src/cli.ts`
- `apps/gateway/src/default-install-migration.ts`
- `test/launchd-resilience.test.ts`
