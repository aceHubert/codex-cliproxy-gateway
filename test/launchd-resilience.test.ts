import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  renderLaunchAgent,
  resolveStableBunPath,
  restartLaunchAgent,
  startLaunchAgent,
  type LaunchctlExecutor,
} from "../apps/gateway/src/launchd.ts";

function fixture(run: (dir: string) => void): void {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-proxy-launchd-resilience-")));
  try { run(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test("resolveStableBunPath 保留非易失路径，易失版本目录优先切换至稳定 bun 入口", () => {
  const stableCustom = resolveStableBunPath({
    execPath: "/Users/demo/.bun/bin/bun",
    homeDir: "/Users/demo",
    isExecutable: () => false,
  });
  assert.deepEqual(stableCustom, { path: "/Users/demo/.bun/bin/bun", volatile: false });

  const fromNvmToDotBun = resolveStableBunPath({
    execPath: "/Users/demo/.nvm/versions/node/v22.23.5/lib/node_modules/bun/bin/bun.exe",
    homeDir: "/Users/demo",
    isExecutable: (p) => p === "/Users/demo/.bun/bin/bun" || p === "/opt/homebrew/bin/bun",
  });
  assert.deepEqual(fromNvmToDotBun, {
    path: "/Users/demo/.bun/bin/bun",
    volatile: false,
    replacedFrom: "/Users/demo/.nvm/versions/node/v22.23.5/lib/node_modules/bun/bin/bun.exe",
  });

  const fromCellarToBrew = resolveStableBunPath({
    execPath: "/opt/homebrew/Cellar/bun/1.3.5/bin/bun",
    homeDir: "/Users/demo",
    isExecutable: (p) => p === "/opt/homebrew/bin/bun",
  });
  assert.deepEqual(fromCellarToBrew, {
    path: "/opt/homebrew/bin/bun",
    volatile: false,
    replacedFrom: "/opt/homebrew/Cellar/bun/1.3.5/bin/bun",
  });

  const fallbackVolatile = resolveStableBunPath({
    execPath: "/Users/demo/.nvm/versions/node/v22.23.5/lib/node_modules/bun/bin/bun.exe",
    homeDir: "/Users/demo",
    isExecutable: () => false,
  });
  assert.deepEqual(fallbackVolatile, {
    path: "/Users/demo/.nvm/versions/node/v22.23.5/lib/node_modules/bun/bin/bun.exe",
    volatile: true,
  });
});

test("restartLaunchAgent 在 plist 可执行路径有效且未进 penalty box 时直接 kickstart -k", () => fixture((dir) => {
  const plistPath = path.join(dir, "agent-proxy-gateway.plist");
  const content = renderLaunchAgent({
    bunPath: "/Users/demo/.bun/bin/bun",
    cliPath: "/opt/app/index.js",
    configPath: path.join(dir, "config.json"),
    codexHome: path.join(dir, ".codex"),
    logPath: path.join(dir, "gateway.log"),
    label: "agent-proxy-gateway",
  });
  fs.writeFileSync(plistPath, content, { mode: 0o644 });

  const calls: string[][] = [];
  const execute: LaunchctlExecutor = (args) => {
    calls.push(args);
    return args[0] === "print" ? "state = running\n" : "";
  };
  restartLaunchAgent(plistPath, "agent-proxy-gateway", execute, {
    execPath: "/Users/demo/.bun/bin/bun",
    isExecutable: (p) => p === "/Users/demo/.bun/bin/bun",
  });

  assert.deepEqual(calls.map((args) => args[0]), ["print", "kickstart"]);
  assert.equal(calls[1]?.[1], "-k");
  assert.equal(fs.readFileSync(plistPath, "utf8"), content);
}));

test("restartLaunchAgent 发现 plist 中的旧 nvm bun 路径失效时自动重写并 bootout+bootstrap 重载", () => fixture((dir) => {
  const plistPath = path.join(dir, "agent-proxy-gateway.plist");
  const brokenBun = "/Users/demo/.nvm/versions/node/v22.22.0/lib/node_modules/bun/bin/bun.exe";
  const stableBun = "/Users/demo/.bun/bin/bun";
  const content = renderLaunchAgent({
    bunPath: brokenBun,
    cliPath: "/opt/app/index.js",
    configPath: path.join(dir, "config.json"),
    codexHome: path.join(dir, ".codex"),
    logPath: path.join(dir, "gateway.log"),
    label: "agent-proxy-gateway",
  });
  fs.writeFileSync(plistPath, content, { mode: 0o640 });

  const calls: string[][] = [];
  const execute: LaunchctlExecutor = (args) => {
    calls.push(args);
    return args[0] === "print" ? "state = spawn scheduled\nlast exit code = 78: EX_CONFIG\nproperties = keepalive | penalty box\n" : "";
  };
  restartLaunchAgent(plistPath, "agent-proxy-gateway", execute, {
    execPath: "/Users/demo/.nvm/versions/node/v22.23.5/lib/node_modules/bun/bin/bun.exe",
    homeDir: "/Users/demo",
    isExecutable: (p) => p === stableBun,
  });

  const updated = fs.readFileSync(plistPath, "utf8");
  assert.ok(updated.includes(`<string>${stableBun}</string>`));
  assert.ok(!updated.includes(brokenBun));
  assert.ok(updated.includes("<string>/opt/app/index.js</string>"));
  assert.equal(fs.statSync(plistPath).mode & 0o777, 0o640);
  assert.deepEqual(calls.map((args) => args[0]), ["print", "bootout", "bootout", "bootstrap", "kickstart"]);
}));

test("restartLaunchAgent 与 startLaunchAgent 在 penalty box 状态时走重载避免 kickstart -k 挂起", () => fixture((dir) => {
  const plistPath = path.join(dir, "agent-proxy-gateway.plist");
  const stableBun = "/Users/demo/.bun/bin/bun";
  fs.writeFileSync(plistPath, renderLaunchAgent({
    bunPath: stableBun,
    cliPath: "/opt/app/index.js",
    configPath: path.join(dir, "config.json"),
    codexHome: path.join(dir, ".codex"),
    logPath: path.join(dir, "gateway.log"),
    label: "agent-proxy-gateway",
  }));

  const penaltyStatus = "state = spawn scheduled\nproperties = keepalive | penalty box\n";
  const restartCalls: string[][] = [];
  restartLaunchAgent(plistPath, "agent-proxy-gateway", (args) => {
    restartCalls.push(args);
    return args[0] === "print" ? penaltyStatus : "";
  }, {
    execPath: stableBun,
    isExecutable: (p) => p === stableBun,
  });
  assert.deepEqual(restartCalls.map((args) => args[0]), ["print", "bootout", "bootout", "bootstrap", "kickstart"]);

  const startCalls: string[][] = [];
  startLaunchAgent(plistPath, "agent-proxy-gateway", (args) => {
    startCalls.push(args);
    return args[0] === "print" ? "state = spawn scheduled\nlast exit code = 78: EX_CONFIG\n" : "";
  }, {
    execPath: stableBun,
    isExecutable: (p) => p === stableBun,
  });
  assert.deepEqual(startCalls.map((args) => args[0]), ["print", "bootout", "bootout", "bootstrap", "kickstart"]);
}));

test("plist 可执行文件失效且当前无可用 bun 时抛出带重装指引的错误", () => fixture((dir) => {
  const plistPath = path.join(dir, "agent-proxy-gateway.plist");
  const brokenBun = "/Users/demo/.nvm/versions/node/v22.22.0/lib/node_modules/bun/bin/bun.exe";
  fs.writeFileSync(plistPath, renderLaunchAgent({
    bunPath: brokenBun,
    cliPath: "/opt/app/index.js",
    configPath: path.join(dir, "config.json"),
    codexHome: path.join(dir, ".codex"),
    logPath: path.join(dir, "gateway.log"),
    label: "agent-proxy-gateway",
  }));

  assert.throws(
    () => restartLaunchAgent(plistPath, "agent-proxy-gateway", () => { throw new Error("should not call launchctl"); }, {
      execPath: "/missing/bun",
      homeDir: "/Users/demo",
      isExecutable: () => false,
    }),
    /LaunchAgent executable not found: .*agent-proxy install --yes/,
  );
}));
