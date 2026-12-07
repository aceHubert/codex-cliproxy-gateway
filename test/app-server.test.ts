import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isCodexAppServerProcess,
  parseWindowsCommandLine,
  stopCodexAppServers, type ProcessIdentity
} from "../apps/gateway/src/app-server.ts";
import { runCli } from "../apps/gateway/src/cli.ts";
import { GATEWAY_CONFIG_SCHEMA_URL, GATEWAY_CONFIG_VERSION } from "../apps/gateway/src/config.ts";
import { resolvePaths } from "../apps/gateway/src/paths.ts";
import test from "./host-test.ts";
import { withIsolatedHome } from "./isolated-home.ts";


function appServer(pid: number, overrides: Partial<ProcessIdentity> = {}): ProcessIdentity {
  return {
    pid,
    owner: "501",
    startedAt: "start-1",
    executable: "/Applications/Codex.app/Contents/Resources/codex",
    args: ["codex", "app-server"],
    ...overrides,
  };
}

test("app-server matching accepts only explicit Codex executables and subcommands", () => {
  assert.equal(isCodexAppServerProcess(appServer(1)), true);
  assert.equal(isCodexAppServerProcess(appServer(1, {
    executable: "/opt/codex-aarch64-apple-darwin",
    args: ["codex-aarch64-apple-darwin", "--enable", "feature", "-c", "x=1", "app-server"],
  })), true);
  assert.equal(isCodexAppServerProcess(appServer(1, {
    executable: "C:\\tools\\codex.cmd",
    args: ["codex.cmd", "--profile=work", "app-server"],
  })), true);
  assert.equal(isCodexAppServerProcess(appServer(1, {
    executable: "/Applications/Codex.app/Contents/Resources/codex-code-mode-host",
    args: ["codex-code-mode-host"],
  })), true);
  assert.equal(isCodexAppServerProcess(appServer(1, {
    executable: "/tmp/my-codex-helper",
    args: ["my-codex-helper", "app-server"],
  })), false);
  assert.equal(isCodexAppServerProcess(appServer(1, {
    args: ["codex", "exec", "app-server"],
  })), false);
  assert.equal(isCodexAppServerProcess(appServer(1, {
    args: ["codex", "--unknown", "app-server"],
  })), false);
});

test("Windows command lines preserve quoted executable paths and arguments", () => {
  assert.deepEqual(
    parseWindowsCommandLine('"C:\\Program Files\\Codex\\codex.exe" --config "model=foo bar" app-server'),
    ["C:\\Program Files\\Codex\\codex.exe", "--config", "model=foo bar", "app-server"],
  );
});

test("stop revalidates identity, waits once, and classifies survivors", async () => {
  const first = appServer(10);
  const second = appServer(20);
  const scans = [[first, second], [first, second], [first]];
  const terminated: number[] = [];
  const waits: number[] = [];

  const result = await stopCodexAppServers({
    listProcesses: () => scans.shift()!,
    terminate: (pid) => terminated.push(pid),
    wait: async (milliseconds) => { waits.push(milliseconds); },
  });

  assert.deepEqual(terminated, [10, 20]);
  assert.deepEqual(waits, [2_000]);
  assert.deepEqual(result, {
    scan: "ok",
    results: [
      { pid: 10, status: "surviving" },
      { pid: 20, status: "stopped" },
    ],
  });
});

test("changed process identity is never signaled", async () => {
  const original = appServer(10);
  const changed = appServer(10, { startedAt: "start-2" });
  const scans = [[original], [changed]];
  const terminated: number[] = [];

  const result = await stopCodexAppServers({
    listProcesses: () => scans.shift()!,
    terminate: (pid) => terminated.push(pid),
    wait: async () => undefined,
  });

  assert.deepEqual(terminated, []);
  assert.deepEqual(result, { scan: "ok", results: [{ pid: 10, status: "failed" }] });
});

test("process enumeration failure remains unknown", async () => {
  const result = await stopCodexAppServers({
    listProcesses: () => { throw new Error("denied"); },
    terminate: () => assert.fail("must not terminate"),
    wait: async () => assert.fail("must not wait"),
  });
  assert.deepEqual(result, { scan: "unknown", results: [], error: "denied" });
});

test("restart-codex requires an explicit catalog sync", async () => {
  await assert.rejects(runCli(["models", "--restart-codex"]), /--restart-codex requires models --sync/);
});

test("config.toml-mutating commands accept restart-codex", {
  skip: process.platform !== "darwin",
}, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "restart-codex-options-"));
  const previousHome = process.env.HOME;
  const previousCodexHome = process.env.CODEX_HOME;
  process.env.HOME = home;
  delete process.env.CODEX_HOME;
  const paths = resolvePaths();
  fs.mkdirSync(paths.runtimeHome, { recursive: true });

  try {
    fs.writeFileSync(paths.stateFile, "{}");
    const originalLog = console.log;
    const printed: string[] = [];
    console.log = (line?: unknown) => { printed.push(String(line)); };
    try {
      await runCli(["install", "--upstream-only", "--restart-codex"]);
    } finally {
      console.log = originalLog;
    }
    // 已存在安装时不再直接报错：非 TTY 下提示用 --yes 原地更新并中止，state 保持不动。
    assert.match(printed.join("\n"), /(rerun with --yes|Install aborted)/);
    assert.equal(fs.existsSync(paths.stateFile), true);

    fs.rmSync(paths.stateFile);
    await assert.rejects(runCli(["uninstall", "--restart-codex"]), /No managed installation found/);
    await assert.rejects(runCli(["restart", "--restart-codex"]), /Gateway is not installed/);
    await assert.rejects(runCli(["models", "--sync", "--restart-codex"]), /Gateway is not installed/);
    await assert.rejects(runCli(["status", "--restart-codex"]), /Unknown option --restart-codex/);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("误改的 codex-restart 参数不再作为别名接受", async () => {
  await assert.rejects(runCli(["models", "--codex-restart"]), /--codex-restart requires a value/);
  for (const command of ["install", "uninstall", "restart", "models"]) {
    await assert.rejects(runCli([command, "--codex-restart", "true"]), /Unknown option --codex-restart/);
  }
});

test("models 模式参数统一引导迁移到 config", async () => {
  for (const option of ["--upstream-only", "--cpa-only"]) {
    for (const arguments_ of [["models", option], ["models", "--sync", option]]) {
      await assert.rejects(runCli(arguments_), /models no longer accepts.*config --upstream-only on\|off/);
    }
  }
});

test("config upstream-only 要求 on 或 off，restart-codex 要求同时修改配置", async () => {
  // runCli 的前置配置同步早于命令自己的取值校验：隔离 HOME，注定失败的调用不改动真实安装。
  await withIsolatedHome(async () => {
    await assert.rejects(runCli(["config", "--upstream-only"]), /--upstream-only requires a value/);
    await assert.rejects(runCli(["config", "--upstream-only", "true"]), /--upstream-only expects on or off/);
    await assert.rejects(runCli(["config", "--restart-codex"]), /config --restart-codex requires a configuration change/);
  });
});

test("unknown options are rejected instead of silently ignored", async () => {
  await assert.rejects(runCli(["models", "--log", "on"]), /Unknown option --log for command "models"/);
  await assert.rejects(runCli(["models", "--sync", "--websocket", "on"]), /Unknown option --websocket for command "models"/);
  await assert.rejects(runCli(["config", "--logg", "on"]), /Unknown option --logg for command "config"/);
  // 隔离 HOME 确认 config 命令止步于未安装错误，而非参数报错。
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "config-command-"));
  const previousHome = process.env.HOME;
  const previousCodexHome = process.env.CODEX_HOME;
  process.env.HOME = home;
  delete process.env.CODEX_HOME;
  try {
    await assert.rejects(runCli(["config", "--log", "on"]), /Gateway is not installed/);
    for (const mode of ["on", "off"]) {
      await assert.rejects(runCli(["config", "--upstream-only", mode, "--restart-codex"]), /Gateway is not installed/);
    }
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousCodexHome !== undefined) process.env.CODEX_HOME = previousCodexHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("config writes every requested update while a query stays read-only", {
  skip: process.platform !== "darwin",
}, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "config-always-reload-"));
  const previousHome = process.env.HOME;
  const previousCodexHome = process.env.CODEX_HOME;
  const previousLog = console.log;
  process.env.HOME = home;
  delete process.env.CODEX_HOME;
  console.log = () => {};
  const paths = resolvePaths();
  fs.mkdirSync(paths.runtimeHome, { recursive: true });
  fs.writeFileSync(paths.gatewayConfig, JSON.stringify({
    zcode: false, codebuddy: false, qoder: false, agy: false, opencodeZen: false,
    $schema: GATEWAY_CONFIG_SCHEMA_URL,
    configVersion: GATEWAY_CONFIG_VERSION,
    host: "127.0.0.1",
    port: 8320,
    mountPath: "/v1",
    prefix: "cliproxy/",
    officialBaseUrl: "https://official.example/codex",
    upstreamBaseUrl: "http://127.0.0.1:8317/v1",
    catalogPath: paths.catalogFile,
    selectedModels: [],
    requestLogging: true,
    maxRequestLogs: 0,
    upstreamOnly: false,
    logDir: paths.logDir,
  }));

  try {
    const beforeUpdate = fs.statSync(paths.gatewayConfig).ino;
    await runCli(["config", "--log", "on"]);
    const afterUpdate = fs.statSync(paths.gatewayConfig).ino;
    assert.notEqual(afterUpdate, beforeUpdate, "matching config updates must still rewrite the config");

    await runCli(["config"]);
    assert.equal(
      fs.statSync(paths.gatewayConfig).ino,
      afterUpdate,
      "a config query must not rewrite the config",
    );
  } finally {
    console.log = previousLog;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("config invalidates the Codex models cache only for catalog-affecting options", {
  skip: process.platform !== "darwin",
}, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "config-invalidate-cache-"));
  const previousHome = process.env.HOME;
  const previousCodexHome = process.env.CODEX_HOME;
  process.env.HOME = home;
  delete process.env.CODEX_HOME;
  const paths = resolvePaths();
  fs.mkdirSync(paths.runtimeHome, { recursive: true });
  fs.writeFileSync(paths.gatewayConfig, JSON.stringify({
    zcode: false, codebuddy: false, qoder: false, agy: false, opencodeZen: false,
    $schema: GATEWAY_CONFIG_SCHEMA_URL,
    configVersion: GATEWAY_CONFIG_VERSION,
    host: "127.0.0.1",
    port: 8320,
    mountPath: "/v1",
    prefix: "cliproxy/",
    officialBaseUrl: "https://official.example/codex",
    upstreamBaseUrl: "http://127.0.0.1:8317/v1",
    catalogPath: paths.catalogFile,
    selectedModels: [],
    requestLogging: false,
    maxRequestLogs: 0,
    upstreamOnly: false,
    logDir: paths.logDir,
  }));
  const originalLog = console.log;
  console.log = () => {};

  try {
    // 纯日志选项不改目录：不得产生失效写入。
    await runCli(["config", "--log", "on", "--max-log-size", "1MB"]);
    assert.equal(fs.existsSync(paths.modelsCacheFile), false, "log-only options must not touch the models cache");

    // 目录相关选项（zcode/codebuddy/qoder/agy 开关任一）命中即统一失效一次。
    await runCli(["config", "--codebuddy", "off"]);
    assert.equal(fs.existsSync(paths.modelsCacheFile), true, "catalog-affecting options must invalidate the models cache");
    const cache = JSON.parse(fs.readFileSync(paths.modelsCacheFile, "utf8")) as Record<string, unknown>;
    assert.equal(cache.fetched_at, "2000-01-01T00:00:00Z");
    assert.equal(cache.client_version, "0.0.0");
  } finally {
    console.log = originalLog;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("websocket and bare select flags no longer exist", async () => {
  await assert.rejects(runCli(["models", "--sync", "--websocket"]), /--websocket requires a value/);
  await assert.rejects(runCli(["models", "--sync", "--select"]), /--select requires a value/);
});
