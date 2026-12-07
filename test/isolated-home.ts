import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 在一次性的临时 HOME 下执行会走到 runCli 前置同步的用例。runCli 对 start / stop /
 * restart / serve / models / config / codebuddy / status / web 会先同步默认实例的
 * config.json（迁移历史字段、升级旧取值并记审计），这一步早于命令自己的取值校验——
 * 不隔离 HOME 时，注定失败的调用也会改动真实的默认安装。finally 里恢复环境并清理目录。
 */
export async function withIsolatedHome(run: () => Promise<void>): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccp-isolated-home-"));
  const previousHome = process.env.HOME;
  const previousRuntimeHome = process.env.CODEX_CLIPROXY_HOME;
  process.env.HOME = home;
  // 显式实例目录优先于 HOME，同样要清掉，否则路径仍会落到真实实例。
  delete process.env.CODEX_CLIPROXY_HOME;
  try {
    await run();
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousRuntimeHome === undefined) delete process.env.CODEX_CLIPROXY_HOME;
    else process.env.CODEX_CLIPROXY_HOME = previousRuntimeHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
}
