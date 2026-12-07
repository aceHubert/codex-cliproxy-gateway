import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultAuthDirectory } from "@agent-proxy/codebuddy/credentials";
import { zcodeConfigPresent } from "@agent-proxy/zcode/config";
import { syncGatewayConfigFile } from "../apps/gateway/src/cli.ts";
import { GATEWAY_CONFIG_SCHEMA_URL, GATEWAY_CONFIG_VERSION, gatewayConfigWarnings, migrateLegacyConfig } from "../apps/gateway/src/config.ts";
import { resolvePaths } from "../apps/gateway/src/paths.ts";
import test from "./host-test.ts";
import type { GatewayConfig, ResolvedPaths } from "../apps/gateway/src/types.ts";

function validConfig(paths: ResolvedPaths): GatewayConfig {
  return {
    codebuddy: false, qoder: false, agy: false, opencodeZen: false,
    configVersion: GATEWAY_CONFIG_VERSION,
    host: "127.0.0.1",
    port: 8320,
    upstreamBaseUrl: "http://127.0.0.1:8317/v1",
  };
}

function withConfigFile(run: (paths: ResolvedPaths) => void): void {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-zcode-config-"));
  try {
    const paths = resolvePaths({ HOME: home });
    fs.mkdirSync(paths.runtimeHome, { recursive: true });
    run(paths);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test("ZCode 配置为可选布尔值，拒绝对象等非法类型", () => {
  const config = validConfig(resolvePaths({ HOME: "/tmp/codex-zcode-schema" }));
  assert.deepEqual(gatewayConfigWarnings(config), []);
  for (const zcode of [false, true]) {
    assert.deepEqual(gatewayConfigWarnings({ ...config, zcode }), []);
  }
  for (const zcode of [null, {}, { enabled: true }, "true", [], 0]) {
    assert.deepEqual(gatewayConfigWarnings({ ...config, zcode }), ["$.zcode should be boolean"]);
  }
});

test("配置 schema 地址指向最新 Release 资产，$id 保持仓库规范位置", () => {
  const schema = JSON.parse(fs.readFileSync(
    path.resolve(import.meta.dir, "../apps/gateway/config.schema.json"), "utf8",
  ));
  assert.equal(GATEWAY_CONFIG_SCHEMA_URL, "https://github.com/aceHubert/codex-cliproxy-gateway/releases/latest/download/config.schema.json");
  assert.equal(schema.$id, "https://raw.githubusercontent.com/aceHubert/codex-cliproxy-gateway/main/apps/gateway/config.schema.json");
  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
});

test("ZCode 发布的 JSON Schema 声明默认开启且移除旧属性", () => {
  const schema = JSON.parse(fs.readFileSync(
    path.resolve(import.meta.dir, "../apps/gateway/config.schema.json"), "utf8",
  ));
  assert.equal(schema.required.includes("zcode"), false);
  assert.equal(schema.properties.zcode.type, "boolean");
  assert.equal(schema.properties.zcode.default, true);
  assert.equal(Object.hasOwn(schema.properties, "zai"), false);
});

test("CodeBuddy 账号 Schema：codebuddyAccount 为历史单值字符串或按地域对象，codebuddyRegion 标 deprecated", () => {
  const schema = JSON.parse(fs.readFileSync(
    path.resolve(import.meta.dir, "../apps/gateway/config.schema.json"), "utf8",
  )) as {
    properties: { codebuddyAccount: { description: string; anyOf: Array<{ type?: string; additionalProperties?: boolean; properties?: Record<string, unknown> }> }; codebuddyRegion: { deprecated?: boolean } };
  };
  const account = schema.properties.codebuddyAccount;
  assert.match(account.description, /codebuddy --switch/);
  assert.equal(schema.properties.codebuddyRegion.deprecated, true);
  // 兼容窗口：历史单值字符串仍合法（读取时自动升级）；按地域对象只允许 cn / intl 两个键。
  assert.deepEqual(account.anyOf.map((branch) => branch.type), ["string", "object"]);
  const objectBranch = account.anyOf[1]!;
  assert.equal(objectBranch.additionalProperties, false);
  assert.deepEqual(Object.keys(objectBranch.properties ?? {}), ["cn", "intl"]);
  // 合法形状不产生软告警：历史单值（账号 uid、profile 作用域值、历史 .info 文件名、
  // auto）与按地域对象（可只写一个地域）。uid 是任意无分隔符 token，schema 层不区分
  // 哨兵——"default" 由读取归一与命令前置同步改写。
  const config = validConfig(resolvePaths({ HOME: "/tmp/codex-codebuddy-schema" }));
  for (const codebuddyAccount of [
    "Tencent-Cloud.coding-copilot.info", "uid-1234", "auto", "intl-cli:uid-1234",
    { cn: "auto" }, { cn: "auto", intl: "intl-cli:uid-1234" }, { intl: "legacy-nouid.info" },
  ]) {
    assert.deepEqual(gatewayConfigWarnings({ ...config, codebuddyAccount }), [], JSON.stringify(codebuddyAccount));
  }
  // 带路径的账号值、未知地域键、非字符串的地域值，以及既非字符串也非对象的值，都只
  // 报告 codebuddyAccount 自己的问题（带路径的对象值定位到具体地域）。
  assert.deepEqual(gatewayConfigWarnings({ ...config, codebuddyAccount: "../escape.info" }), ["$.codebuddyAccount has an invalid format"]);
  assert.deepEqual(gatewayConfigWarnings({ ...config, codebuddyAccount: { cn: "../escape.info" } }), ["$.codebuddyAccount.cn has an invalid format"]);
  assert.deepEqual(gatewayConfigWarnings({ ...config, codebuddyAccount: { us: "auto" } }), ["$.codebuddyAccount.us is not a supported field"]);
  assert.deepEqual(gatewayConfigWarnings({ ...config, codebuddyAccount: { cn: 1 } }), ["$.codebuddyAccount.cn should be string"]);
  for (const codebuddyAccount of [[], 123, null]) {
    assert.deepEqual(gatewayConfigWarnings({ ...config, codebuddyAccount }), ["$.codebuddyAccount should be string or object"], JSON.stringify(codebuddyAccount));
  }
});

test("旧配置读取只提取合法 enabled，并优先保留新字段", () => {
  for (const enabled of [true, false]) {
    assert.equal(migrateLegacyConfig({ zai: { enabled } }).zcode, enabled);
    assert.equal(migrateLegacyConfig({ zai: { enabled }, zcode: !enabled }).zcode, !enabled);
  }
  for (const zai of [null, true, {}, { enabled: "true" }, []]) {
    assert.equal(Object.hasOwn(migrateLegacyConfig({ zai }), "zcode"), false);
  }
});

test("旧 codebuddyRegion 读取时归一为 codebuddyAccount=auto，且不覆盖已有账号", () => {
  for (const region of ["auto", "cn", "intl"] as const) {
    const migrated = migrateLegacyConfig({ codebuddyRegion: region });
    assert.equal(migrated.codebuddyAccount, "auto", `${region} 一律归一为 auto`);
    // 已有新值时不迁移：账号锁定优先于历史地域偏好。
    assert.equal(migrateLegacyConfig({ codebuddyRegion: region, codebuddyAccount: "locked.info" }).codebuddyAccount, "locked.info");
  }
  // 非法旧值（手改成怪类型）不迁移，交由 schema 软告警。
  for (const bogus of ["us", 42, null]) {
    assert.equal(Object.hasOwn(migrateLegacyConfig({ codebuddyRegion: bogus }), "codebuddyAccount"), false);
  }
});

test("历史哨兵 codebuddyAccount=default 读取归一为 auto，命令前置同步改写文件并记审计", () => {
  assert.equal(migrateLegacyConfig({ codebuddyAccount: "default" }).codebuddyAccount, "auto");
  assert.equal(migrateLegacyConfig({ codebuddyAccount: "locked.info" }).codebuddyAccount, "locked.info");
  for (const configVersion of ["zcode-config-test-old", GATEWAY_CONFIG_VERSION]) {
    withConfigFile((paths) => {
      const config = { ...validConfig(paths), configVersion, codebuddyAccount: "default" };
      fs.writeFileSync(paths.gatewayConfig, JSON.stringify(config));
      fs.writeFileSync(paths.stateFile, JSON.stringify({ version: 4, config }));
      syncGatewayConfigFile(paths);
      const synced = JSON.parse(fs.readFileSync(paths.gatewayConfig, "utf8"));
      // 读取归一为 auto，再由同步落成两地 auto 的按地域对象。
      assert.deepEqual(synced.codebuddyAccount, { cn: "auto", intl: "auto" });
      assert.deepEqual(gatewayConfigWarnings(synced), []);
      assert.deepEqual(JSON.parse(fs.readFileSync(paths.stateFile, "utf8")).config, synced);
      assert.match(fs.readFileSync(paths.stdoutLog, "utf8"), /codebuddyAccount \(default -> auto\)/);
      // 再同步一次：文件与审计都不再变化。
      const contents = fs.readFileSync(paths.gatewayConfig, "utf8");
      const audit = fs.readFileSync(paths.stdoutLog, "utf8");
      syncGatewayConfigFile(paths);
      assert.equal(fs.readFileSync(paths.gatewayConfig, "utf8"), contents);
      assert.equal(fs.readFileSync(paths.stdoutLog, "utf8"), audit);
    });
  }
});

test("历史单值 codebuddyAccount 经命令前置同步升级为按地域对象：锁定归入所属地域，无法归位的保留原字符串", () => {
  // 读取归一（migrateLegacyConfig）不依赖 agent 插件：单值原样读出，归属地域由同步时
  // 按登录目录判定；已是按地域对象的配置原样读出。
  assert.equal(migrateLegacyConfig({ codebuddyAccount: "cn-cli:uid-1" }).codebuddyAccount, "cn-cli:uid-1");
  assert.deepEqual(migrateLegacyConfig({ codebuddyAccount: { cn: "auto" } }).codebuddyAccount, { cn: "auto" });
  withConfigFile((paths) => {
    // 临时 home 里放一份国际站登录（uid-intl），其余账号不存在。
    const authDirectory = defaultAuthDirectory(paths.home);
    fs.mkdirSync(authDirectory, { recursive: true });
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    fs.writeFileSync(path.join(authDirectory, "intl-login.info"), JSON.stringify({
      account: { uid: "uid-intl", enterpriseId: "" },
      auth: {
        domain: "www.codebuddy.ai",
        accessToken: `${encode({ alg: "RS256" })}.${encode({ iss: "https://www.codebuddy.ai/auth/realms/copilot" })}.test`,
        refreshToken: "sync-test-refresh-token",
        expiresAt: Date.now() + 3_600_000,
        lastRefreshTime: 1_000,
      },
    }));
    const upgrade = "codebuddyAccount (single -> per region)";
    const cases: Array<[string, unknown, string | undefined]> = [
      // [文件里的历史单值, 同步后的值, 审计里的字段（undefined 表示不改写、不记审计）]
      ["auto", { cn: "auto", intl: "auto" }, upgrade],
      // profile 作用域值静态归位（账号不存在也一样）。
      ["cn-cli:uid-1", { cn: "cn-cli:uid-1", intl: "auto" }, upgrade],
      // 历史文件名 / 裸 uid 按账号当前登录归位，并换算为 profile 作用域账号值。
      ["intl-login.info", { cn: "auto", intl: "intl-cli:uid-intl" }, upgrade],
      ["uid-intl", { cn: "auto", intl: "intl-cli:uid-intl" }, upgrade],
      // 无法归位：账号不存在的历史裸 uid / 文件名保留原字符串（运行期告警并回落 auto，
      // 账号重新登录后下一次同步再升级）。
      ["uid-gone", "uid-gone", undefined],
      ["gone.info", "gone.info", undefined],
    ];
    for (const [legacy, expected, field] of cases) {
      const config = { ...validConfig(paths), configVersion: GATEWAY_CONFIG_VERSION, codebuddyAccount: legacy };
      fs.writeFileSync(paths.gatewayConfig, JSON.stringify(config));
      fs.writeFileSync(paths.stateFile, JSON.stringify({ version: 4, config }));
      fs.writeFileSync(paths.stdoutLog, "");
      syncGatewayConfigFile(paths);
      const synced = JSON.parse(fs.readFileSync(paths.gatewayConfig, "utf8"));
      assert.deepEqual(synced.codebuddyAccount, expected, legacy);
      assert.deepEqual(gatewayConfigWarnings(synced), [], legacy);
      assert.deepEqual(JSON.parse(fs.readFileSync(paths.stateFile, "utf8")).config, synced, "state.config 同步");
      const audit = fs.readFileSync(paths.stdoutLog, "utf8");
      if (field === undefined) assert.doesNotMatch(audit, /codebuddyAccount/, legacy);
      else assert.ok(audit.includes(field), `${legacy}: ${audit}`);
      // 再同步一次：已是按地域对象（或仍无法归位），文件与审计都不再变化。
      const contents = fs.readFileSync(paths.gatewayConfig, "utf8");
      syncGatewayConfigFile(paths);
      assert.equal(fs.readFileSync(paths.gatewayConfig, "utf8"), contents, `${legacy} 同步应幂等`);
      assert.equal(fs.readFileSync(paths.stdoutLog, "utf8"), audit, `${legacy} 二次同步不重复记审计`);
    }
  });
});

test("旧版本同步补齐 ZCode 默认开启，同版本缺失开关保持文件不变", () => {
  for (const configVersion of ["zcode-config-test-old", GATEWAY_CONFIG_VERSION]) {
    withConfigFile((paths) => {
      const config = { ...validConfig(paths), configVersion, customRoot: { keep: true } };
      fs.writeFileSync(paths.gatewayConfig, JSON.stringify(config));
      fs.writeFileSync(paths.stateFile, JSON.stringify({ version: 4, config, customState: "keep" }));
      syncGatewayConfigFile(paths);
      const synced = JSON.parse(fs.readFileSync(paths.gatewayConfig, "utf8"));
      const state = JSON.parse(fs.readFileSync(paths.stateFile, "utf8"));
      assert.equal(synced.zcode, configVersion === GATEWAY_CONFIG_VERSION ? undefined : true);
      assert.equal(synced.configVersion, GATEWAY_CONFIG_VERSION);
      assert.deepEqual(synced.customRoot, { keep: true });
      assert.deepEqual(state.config, synced);
      assert.equal(state.customState, "keep");
      assert.deepEqual(gatewayConfigWarnings(synced), []);
      if (configVersion === GATEWAY_CONFIG_VERSION) assert.equal(fs.existsSync(paths.stdoutLog), false);
      else assert.match(fs.readFileSync(paths.stdoutLog, "utf8"), /zcode: null -> true/);
    });
  }
});

test("新旧版本均迁移旧 enabled、清理 zai、保留新值并记录审计", () => {
  for (const configVersion of ["zcode-config-test-old", GATEWAY_CONFIG_VERSION]) {
    for (const enabled of [true, false]) {
      for (const explicit of [undefined, !enabled]) {
        withConfigFile((paths) => {
          const config = {
            ...validConfig(paths), configVersion, zai: { enabled, customField: "legacy" },
            ...(explicit === undefined ? {} : { zcode: explicit }), customRoot: "keep",
          };
          fs.writeFileSync(paths.gatewayConfig, JSON.stringify(config));
          fs.writeFileSync(paths.stateFile, JSON.stringify({ version: 4, config, customState: "keep" }));
          syncGatewayConfigFile(paths);
          const synced = JSON.parse(fs.readFileSync(paths.gatewayConfig, "utf8"));
          const state = JSON.parse(fs.readFileSync(paths.stateFile, "utf8"));
          assert.equal(synced.zcode, explicit ?? enabled);
          assert.equal(Object.hasOwn(synced, "zai"), false);
          assert.equal(synced.customRoot, "keep");
          assert.deepEqual(state.config, synced);
          assert.equal(state.customState, "keep");
          const audit = fs.readFileSync(paths.stdoutLog, "utf8");
          assert.match(audit, /zai -> zcode:/);
          assert.ok(audit.includes(` -> ${explicit ?? enabled}`));
          const contents = fs.readFileSync(paths.gatewayConfig, "utf8");
          syncGatewayConfigFile(paths);
          assert.equal(fs.readFileSync(paths.gatewayConfig, "utf8"), contents);
          assert.equal(fs.readFileSync(paths.stdoutLog, "utf8"), audit);
        });
      }
    }
  }
});

test("非法旧对象不能迁移为布尔字段，非法新字段保留以供告警", () => {
  for (const extra of [{ zai: { enabled: "true" } }, { zai: { enabled: true }, zcode: { enabled: false } }]) {
    withConfigFile((paths) => {
      fs.writeFileSync(paths.gatewayConfig, JSON.stringify({ ...validConfig(paths), ...extra }));
      syncGatewayConfigFile(paths);
      const synced = JSON.parse(fs.readFileSync(paths.gatewayConfig, "utf8"));
      assert.equal(Object.hasOwn(synced, "zai"), false);
      assert.deepEqual(synced.zcode, "zcode" in extra ? extra.zcode : undefined);
      assert.deepEqual(gatewayConfigWarnings(synced), "zcode" in extra ? ["$.zcode should be boolean"] : []);
    });
  }
});

test("zcodeConfigPresent 要求 setting.json 与 config.json 同时存在", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccp-zcode-present-"));
  try {
    const home = path.join(root, ".zcode");
    assert.equal(zcodeConfigPresent(home), false, "目录不存在视为未配置");
    fs.mkdirSync(home, { recursive: true });
    assert.equal(zcodeConfigPresent(home), false, "空目录视为未配置");
    fs.writeFileSync(path.join(home, "setting.json"), "{}");
    assert.equal(zcodeConfigPresent(home), false, "只有 setting.json 不算就绪");
    fs.writeFileSync(path.join(home, "config.json"), "{}");
    assert.equal(zcodeConfigPresent(home), true, "两个文件齐备即就绪");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("zcodeConfigPresent 认可 v2 布局与 home/v2 混合布局", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccp-zcode-present-"));
  try {
    const home = path.join(root, ".zcode");
    fs.mkdirSync(path.join(home, "v2"), { recursive: true });
    fs.writeFileSync(path.join(home, "v2", "setting.json"), "{}");
    fs.writeFileSync(path.join(home, "v2", "config.json"), "{}");
    assert.equal(zcodeConfigPresent(home), true, "v2 布局算就绪");
    fs.writeFileSync(path.join(home, "config.json"), "{}");
    fs.rmSync(path.join(home, "v2", "config.json"));
    assert.equal(zcodeConfigPresent(home), true, "setting 在 v2、config 在 home 也算就绪");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
