import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { codebuddyCommand } from "../apps/gateway/src/cli.ts";
import { GATEWAY_CONFIG_SCHEMA_URL, GATEWAY_CONFIG_VERSION } from "../apps/gateway/src/config.ts";
import { resolvePaths, runWithInstancePaths } from "../apps/gateway/src/paths.ts";
import test from "./host-test.ts";
import type { CodebuddyAccountConfig } from "@agent-proxy/codebuddy/credentials";
import type { GatewayConfig } from "../apps/gateway/src/types.ts";

type SelectKey = "up" | "down" | "enter" | "cancel";

interface Login {
  file: string;
  nickname: string;
  uid: string;
  region: "cn" | "intl";
  lastRefreshTime: number;
}

/** 国际地域两份登录：Beta 更近刷新（该地域 auto 命中它），Alpha 较旧。 */
const INTL_LOGINS: Login[] = [
  { file: "alpha.info", nickname: "Alpha", uid: "uid-Alpha", region: "intl", lastRefreshTime: 1_000 },
  { file: "beta.info", nickname: "Beta", uid: "uid-Beta", region: "intl", lastRefreshTime: 5_000 },
];

/** 双地域登录：国内有 Gamma 与更近刷新的 Delta，国际有 Alpha 与更近刷新的 Beta。一次会话两页：
 *  国内页 = Auto(Delta), Gamma，国际页 = Auto(Beta), Alpha；每页光标停在该地域当前的生效选择上。 */
const DUAL_REGION_LOGINS: Login[] = [
  ...INTL_LOGINS,
  { file: "gamma.info", nickname: "Gamma", uid: "uid-Gamma", region: "cn", lastRefreshTime: 3_000 },
  { file: "delta.info", nickname: "Delta", uid: "uid-Delta", region: "cn", lastRefreshTime: 9_000 },
];

interface FileSnapshot {
  name: string;
  content: string;
  inode: number;
}

interface SwitchRun {
  output: string;
  /** 命令结束后落盘的网关配置。 */
  stored: Record<string, unknown>;
  /** 审计日志 gateway.log 在命令后的完整内容。 */
  audit: string;
  /** 受管文件在命令前后的快照，用于断言「什么都没写」。 */
  files: Array<{ name: string; before: FileSnapshot; after: FileSnapshot }>;
}

interface SwitchScenario {
  /** 写入配置的 codebuddyAccount；undefined 表示配置里没有该字段。 */
  account?: CodebuddyAccountConfig;
  keys: SelectKey[];
  /** 缺省只有国际地域的 Alpha/Beta。 */
  logins?: Login[];
}

/** 在临时实例里跑一次 `codebuddy --switch`；check 在清理临时目录之前执行。 */
async function runSwitch<T>(scenario: SwitchScenario, check: (run: SwitchRun) => T): Promise<T> {
  const { account, keys, logins = INTL_LOGINS } = scenario;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cb-switch-"));
  // 所有实例路径均由虚拟环境解析，不修改进程 HOME，也不接触真实安装。
  const paths = resolvePaths({ HOME: home, CODEX_HOME: path.join(home, ".codex") });
  const authDirectory = path.join(home, "auth");
  const printed: string[] = [];
  const oldLog = console.log;
  const oldWrite = process.stdout.write;
  const snapshot = (name: string): FileSnapshot => ({ name, content: fs.readFileSync(name, "utf8"), inode: fs.statSync(name).ino });
  try {
    fs.mkdirSync(paths.runtimeHome, { recursive: true });
    fs.mkdirSync(paths.codexHome, { recursive: true });
    fs.mkdirSync(authDirectory);
    const config: GatewayConfig = {
      $schema: GATEWAY_CONFIG_SCHEMA_URL,
      configVersion: GATEWAY_CONFIG_VERSION,
      host: "127.0.0.1", port: 8320, mountPath: "/v1", prefix: "cliproxy/",
      officialBaseUrl: "https://official.invalid/v1", upstreamBaseUrl: "https://upstream.invalid/v1",
      catalogPath: paths.catalogFile, logDir: paths.logDir,
      zcode: false, codebuddy: true, qoder: false, agy: false, opencodeZen: false,
      ...(account === undefined ? {} : { codebuddyAccount: account }),
    };
    fs.writeFileSync(paths.gatewayConfig, `${JSON.stringify(config)}\n`);
    fs.writeFileSync(paths.stateFile, `${JSON.stringify({ version: 4, config })}\n`);
    fs.writeFileSync(paths.stdoutLog, "既有审计记录\n");
    fs.writeFileSync(paths.modelsCacheFile, '{"models":[{"slug":"existing-model"}]}');

    for (const { file, nickname, uid, region, lastRefreshTime } of logins) {
      const domain = region === "cn" ? "www.codebuddy.cn" : "www.codebuddy.ai";
      const token = `header.${Buffer.from(JSON.stringify({ iss: `https://${domain}/auth/realms/copilot` })).toString("base64url")}.sig`;
      fs.writeFileSync(path.join(authDirectory, file), JSON.stringify({
        account: { uid, nickname, enterpriseId: "" },
        auth: {
          accessToken: token, refreshToken: token, domain,
          expiresAt: Date.now() + 90 * 24 * 3600 * 1000, lastRefreshTime,
        },
      }));
    }
    const managed = [paths.gatewayConfig, paths.stateFile, paths.stdoutLog, paths.modelsCacheFile];
    const before = managed.map(snapshot);
    console.log = (value?: unknown) => { printed.push(String(value)); };
    process.stdout.write = ((value: string | Uint8Array) => {
      printed.push(String(value));
      return true;
    }) as typeof process.stdout.write;
    let keyIndex = 0;
    await runWithInstancePaths(paths, () => codebuddyCommand({
      interactive: true,
      authDirectory,
      keySource: {
        read: async () => keys[keyIndex++] ?? "cancel",
        close: () => {},
      },
    }));

    return check({
      output: printed.join("\n"),
      stored: JSON.parse(fs.readFileSync(paths.gatewayConfig, "utf8")) as Record<string, unknown>,
      audit: fs.readFileSync(paths.stdoutLog, "utf8"),
      files: before.map((entry) => ({ name: entry.name, before: entry, after: snapshot(entry.name) })),
    });
  } finally {
    console.log = oldLog;
    process.stdout.write = oldWrite;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function assertFilesUntouched(run: SwitchRun): void {
  for (const { name, before, after } of run.files) {
    assert.equal(after.content, before.content, `${path.basename(name)} 内容必须不变`);
    assert.equal(after.inode, before.inode, `${path.basename(name)} 不应被原子替换`);
  }
  assert.doesNotMatch(run.output, /restarted|configuration saved/i);
}

function assertNothingWritten(run: SwitchRun): void {
  assertFilesUntouched(run);
  assert.match(run.output, /CodeBuddy account unchanged; nothing to save\./);
}

test("codebuddy --switch 重复选择显式 Auto 不写配置、状态、审计或缓存", { skip: process.platform !== "darwin", timeout: 60_000 }, async () => {
  await runSwitch({ account: "auto", keys: ["enter"] }, (run) => {
    assertNothingWritten(run);
    assert.match(run.output, /Auto\(Beta \/ intl\)/, "最近刷新的 Beta 必须折叠进 Auto，Alpha 仍可单独选择");
  });
});

test("codebuddy --switch 缺省 Auto 再选 Auto 不补写字段或重启", { skip: process.platform !== "darwin", timeout: 60_000 }, async () => {
  await runSwitch({ keys: ["enter"] }, (run) => {
    assertNothingWritten(run);
    assert.equal(Object.hasOwn(run.stored, "codebuddyAccount"), false, "缺省 Auto 不应补写账号字段");
  });
});

test("codebuddy --switch 重复选择已锁定账号不写配置、状态、审计或缓存", { skip: process.platform !== "darwin", timeout: 60_000 }, async () => {
  // 光标停在该地域当前锁定的 Alpha 上：直接回车即保持；上下移动再回到它也一样。
  // Beta 作为最近登录折叠进 Auto，向下到底不环绕。
  await runSwitch({ account: "intl-cli:uid-Alpha", keys: ["enter"] }, assertNothingWritten);
  await runSwitch({ account: "intl-cli:uid-Alpha", keys: ["down", "enter"] }, assertNothingWritten);
  await runSwitch({ account: "intl-cli:uid-Alpha", keys: ["up", "down", "enter"] }, assertNothingWritten);
});

test("codebuddy --switch 重复选择按地域对象里某地域的当前锁定不写配置、状态、审计或缓存", { skip: process.platform !== "darwin", timeout: 60_000 }, async () => {
  // 配置已是按地域对象：回车确认国际地域当前锁定的 Alpha，国内地域保持 auto，整份配置都不动。
  await runSwitch({ account: { cn: "auto", intl: "intl-cli:uid-Alpha" }, keys: ["enter"] }, assertNothingWritten);
});

test("codebuddy --switch 两地均已锁定时一次会话逐页保持当前账号，不写配置", { skip: process.platform !== "darwin", timeout: 60_000 }, async () => {
  const account: CodebuddyAccountConfig = { cn: "cn-cli:uid-Gamma", intl: "intl-cli:uid-Alpha" };
  // 国内页光标停在 Gamma、国际页停在 Alpha：两页直接回车；上下移动到顶/到底不环绕后再回车也一样。
  await runSwitch({ account, keys: ["enter", "enter"], logins: DUAL_REGION_LOGINS }, assertNothingWritten);
  await runSwitch({ account, keys: ["down", "enter", "down", "enter"], logins: DUAL_REGION_LOGINS }, assertNothingWritten);
  await runSwitch({ account, keys: ["up", "down", "enter", "up", "down", "enter"], logins: DUAL_REGION_LOGINS }, assertNothingWritten);
});

test("codebuddy --switch 一次会话同时修改两个地域：只写一次盘、只记一条审计、只走一次重启流程", { skip: process.platform !== "darwin", timeout: 60_000 }, async () => {
  // 两地都是 auto：国内页向下选 Gamma，国际页向下选 Alpha，最后一次确认才落盘。
  await runSwitch({ account: { cn: "auto", intl: "auto" }, keys: ["down", "enter", "down", "enter"], logins: DUAL_REGION_LOGINS }, (run) => {
    assert.deepEqual(run.stored.codebuddyAccount, { cn: "cn-cli:uid-Gamma", intl: "intl-cli:uid-Alpha" });
    assert.match(run.output, /CodeBuddy CN account locked to cn-cli:uid-Gamma\./);
    assert.match(run.output, /CodeBuddy Intl account locked to intl-cli:uid-Alpha\./);
    assert.equal(run.audit.match(/config changed by `codebuddy --switch`/g)?.length, 1, "两个地域的改动记在同一条审计里");
    assert.match(run.audit, /codebuddyAccount: \{"cn":"auto","intl":"auto"\} -> \{"cn":"cn-cli:uid-Gamma","intl":"intl-cli:uid-Alpha"\}/);
    // 临时实例没装 LaunchAgent：每次写盘收尾打印一次「未安装、不重启」，恰好一次即只走了一轮重启流程。
    assert.equal(run.output.match(/configuration saved without restart\./g)?.length, 1);
  });
});

test("codebuddy --switch 只改一页、另一页直接回车：未变的地域保持原锁定", { skip: process.platform !== "darwin", timeout: 60_000 }, async () => {
  // 国内锁定 Gamma：国内页回车保持，国际页向下选 Alpha → 只有国际地域变化。
  await runSwitch({ account: { cn: "cn-cli:uid-Gamma", intl: "auto" }, keys: ["enter", "down", "enter"], logins: DUAL_REGION_LOGINS }, (run) => {
    assert.deepEqual(run.stored.codebuddyAccount, { cn: "cn-cli:uid-Gamma", intl: "intl-cli:uid-Alpha" });
    assert.match(run.output, /CodeBuddy Intl account locked to intl-cli:uid-Alpha\./);
    assert.doesNotMatch(run.output, /CodeBuddy CN account/, "未变的地域不打印变更");
  });
});

test("codebuddy --switch 后一页取消会放弃整次会话：前一页已确认的改动也不落盘", { skip: process.platform !== "darwin", timeout: 60_000 }, async () => {
  await runSwitch({ account: { cn: "auto", intl: "auto" }, keys: ["down", "enter", "cancel"], logins: DUAL_REGION_LOGINS }, (run) => {
    assertFilesUntouched(run);
    assert.match(run.output, /switch cancelled; no account change was saved\./);
  });
});

test("codebuddy --switch 当前锁定的账号已登出：直接回车保持现状，不把该地域改写成 auto", { skip: process.platform !== "darwin", timeout: 60_000 }, async () => {
  // 国内锁定的账号不在登录列表：国内页的光标停在「保持现状」项上，回车不改它；国际页选 Alpha。
  await runSwitch({ account: { cn: "cn-cli:uid-gone", intl: "auto" }, keys: ["enter", "down", "enter"], logins: DUAL_REGION_LOGINS }, (run) => {
    assert.deepEqual(run.stored.codebuddyAccount, { cn: "cn-cli:uid-gone", intl: "intl-cli:uid-Alpha" });
    assert.match(run.output, /cn-cli:uid-gone \(login not found; falls back to auto\)/);
  });
});

test("codebuddy --switch 历史单值字符串下选择另一地域：原锁定留在所属地域并写成按地域对象", { skip: process.platform !== "darwin", timeout: 60_000 }, async () => {
  // 配置仍是历史单值字符串（国际锁定 Alpha，国内未配置即 auto）；国内页向下选 Gamma，国际页
  // 光标停在历史锁定的 Alpha 上、回车保持 → 整份字段升级为按地域对象，审计如实记录这次升级。
  await runSwitch({ account: "intl-cli:uid-Alpha", keys: ["down", "enter", "enter"], logins: DUAL_REGION_LOGINS }, (run) => {
    assert.deepEqual(run.stored.codebuddyAccount, { cn: "cn-cli:uid-Gamma", intl: "intl-cli:uid-Alpha" });
    assert.match(run.output, /CodeBuddy CN account locked to cn-cli:uid-Gamma\./);
    assert.match(run.audit, /codebuddy --switch[\s\S]*codebuddyAccount: "intl-cli:uid-Alpha" -> \{"cn":"cn-cli:uid-Gamma","intl":"intl-cli:uid-Alpha"\}/);
  });
});
