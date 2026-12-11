import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import bytes from "bytes";
import { compileModelFilter, fetchUpstreamCatalog, filterExcludedModels, invalidateModelsCache } from "./catalog.ts";
import { assertCodexHomeAvailable, claimCodexHome, codexOwnerRuntimeHome, releaseCodexHome,resolveInstalledCodexPaths } from "./codex-ownership.ts";
import { resolveCodexClientVersion } from "./codex-version.ts";
import {
  AGENT_DEFAULTS,
  agentConfigEnabled,
  effectiveAgentConfig,
  GATEWAY_CONFIG_SCHEMA_URL,
  GATEWAY_CONFIG_VERSION,
  gatewayConfigWarnings,
  isJsonObject,
  LEGACY_FIELD_MIGRATIONS,
  mergeMissingConfig,
  migrateLegacyConfig,
} from "./config.ts";
import { prepareDefaultInstallMigration } from "./default-install-migration.ts";
import { createDshPushTarget } from "./dsh-client-sync.ts";
import { isInstalledPluginModel, isLoopbackUrl, managedRuntimeCatalogFiles, startGateway } from "./gateway-composition.ts";
import { assertHealthyInstance, InstanceHealthError } from "./instance-health.ts";
import { deleteApiKey,readApiKey, saveApiKey } from "./keychain.ts";
import { applyModelCatalogToml, codexCatalogFile, collectAdapterModels, rebuildStaticCatalog,updateCodexModelCatalog, type ModelCatalogDependencies } from "./model-composition.ts";
import { reloadGatewayModels } from "./model-reload.ts";
import { pushModelsToTargets,type ModelPushTarget } from "./models-push.ts";
import { chooseModels, selectedModelsFromCatalog } from "./models.ts";
import { instanceMarker, LEGACY_STDERR_LOG, legacyLaunchAgentPaths,realPathOrResolve, resolvePaths, runWithInstancePaths } from "./paths.ts";
import {
  atomicWrite,
  hasRootTomlKey,
  patchRootToml,
  readRootTomlString,
  restoreRootTomlKeys,
} from "./toml.ts";
import {
  configuredCatalogFile,
  configuredModelPrefix,
  configuredUpstreamType,
  loadModelOverrideRules,
  newapiCatalogOptions,
  rebuildCatalog,
  upstreamClientVersion,
} from "./upstream-catalog.ts";
import { createZcodePushTarget } from "./zcode-client-sync.ts";
export { applyModelCatalogToml, codexCatalogFile } from "./model-state.ts";
import { clearPendingRestart, normalizeExcludedModels, parseExcludedModels, parseMaxLogSize, parseMaxRequestLogs, sanitizeUrlValue } from "./config-update.ts";
import { requestLogDir } from "./request-log.ts";
import { ensureUiToken, isLoopbackHost, startWebUiServer, webUiContextForInstance, webUiPort } from "./webui.ts";
export { parseMaxLogSize, parseMaxRequestLogs } from "./config-update.ts";
import {
  codebuddyRegionAccounts,
  defaultAuthDirectory,
  listCodebuddyAccounts,
  resolveCodebuddyAutoFiles,
  upgradeLegacyCodebuddyAccount, type CodebuddyAccountConfig, type CodebuddyAccountRegion,
} from "@agent-proxy/codebuddy/credentials";
import { stopCodexAppServers } from "./app-server.ts";
import {
  adoptLegacyLaunchAgents,
  gatewayServiceLabel,
  installLaunchAgent,
  launchAgentStatus,
  plistServiceLabel,
  reloadLaunchAgent,
  removeLegacyLaunchAgents,
  resolveStableBunPath,
  restartLaunchAgent,
  startLaunchAgent,
  startWebUiLaunchAgent,
  stopLaunchAgent,
  uninstallLaunchAgent,
  webUiServiceLabel,
} from "./launchd.ts";
import { validateConfiguredPlugins } from "./plugin-config.ts";
import { capGatewayLog, logConfigChange, type ConfigChange } from "./process-log.ts";
import { loadRealtimeProviderMode } from "./realtime.ts";
import { MOUNT_PATH,
  type CliOptions,
  type GatewayConfig,
  type ModelCatalog,
  type ModelEntry,
  type ResolvedPaths,
  type UpstreamType } from "./types.ts";
import type { AgyDependencies } from "@agent-proxy/agy";
import type { CodebuddyDependencies } from "@agent-proxy/codebuddy";
import type { OpencodeZenDependencies } from "@agent-proxy/opencode-zen";
import type { QoderDependencies } from "@agent-proxy/qoder";
import type { ZcodeDependencies } from "@agent-proxy/zcode";

const DEFAULTS = {
  host: "127.0.0.1",
  port: 8320,
  upstreamBaseUrl: "http://127.0.0.1:8317/v1",
  upstreamType: "cliproxy",
  requestLogging: false,
  maxRequestLogs: 0,
  maxGatewayLogBytes: 0,
  upstreamOnly: false,
  codexStaticCatalog: false,
  ...AGENT_DEFAULTS,
} satisfies GatewayConfig;

interface BackupRecord {
  existed: boolean;
  backup: string;
}

interface InstallState {
  version: number;
  installedAt: string;
  /** 安装时绑定的客户端目录；后续管理不随调用者遗漏环境变量而改变。 */
  codexHome?: string;
  /** 卸载的客户端阶段已完成；重试时只清理本网关，不再改写已交还的客户端。 */
  uninstallClientRestored?: boolean;
  /** 首次托管安装前的 config.toml 纯净备份；手动模式安装（codexConfigManaged=false）没有。 */
  configBackup?: BackupRecord;
  /** 最近一次写入 config.toml 后的哈希；手动模式安装不跟踪。 */
  installedConfigHash?: string;
  gatewayBaseUrl: string;
  config: GatewayConfig;
  /** 配置已写入但网关重启未成功；下一次写配置或 models --sync 会再次重启。 */
  pendingRestart?: boolean;
  /**
   * 是否由 agent-proxy 托管 ~/.codex/config.toml 的受管键。缺省视为 true（旧 state 兼容）；
   * false 对应 install --manual-codex-config：所有命令不得改写 config.toml，
   * 需要改写时以 warning + 设置方法的形式告知用户。
   */
  codexConfigManaged?: boolean;
}

/** 该安装是否托管 config.toml；缺省（旧安装或字段缺失）一律按托管处理。 */
function isCodexConfigManaged(state: Pick<InstallState, "codexConfigManaged">): boolean {
  return state.codexConfigManaged !== false;
}

const MANAGED_CONFIG_KEYS = [
  "openai_base_url",
  "model_catalog_json",
  "experimental_realtime_ws_base_url",
  "experimental_realtime_webrtc_call_base_url",
];

function usage() {
  console.log(`agent-proxy - Bun gateway for Codex Desktop and CLI

Usage:
  agent-proxy -v | --version
  agent-proxy -h | --help
  agent-proxy install [options] [--upstream-only] [--restart-codex]
  agent-proxy uninstall [--restart-codex]
  agent-proxy start|stop
  agent-proxy restart [--restart-codex]
  agent-proxy serve [--config PATH]
  agent-proxy models [--sync] [--select SELECTOR] [--exclude [PATTERNS]] [--push [TARGETS]] [--restart-codex]
  agent-proxy config [--zcode on|off] [--codebuddy on|off] [--qoder on|off] [--agy on|off] [--opencode-zen on|off] [--log on|off] [--debug on|off] [--max-request-logs N] [--max-log-size SIZE]
  agent-proxy codebuddy --switch
  agent-proxy web
  agent-proxy status

Install options:
  --upstream-url URL   third-party upstream URL; default: ${DEFAULTS.upstreamBaseUrl}
                        (--cliproxy-url is a deprecated alias)
  --upstream-type TYPE third-party upstream: cliproxy (default) uses its Codex
                        catalog; newapi synthesizes the catalog from its
                        OpenAI /models list
  --port PORT          default: ${DEFAULTS.port}
  --key-env NAME       read the API key from this environment variable
                        (default: API_KEY)
  --select SELECTOR     model numbers/ranges, IDs/globs, all, or none
  --upstream-only       initialize default upstream-only routing at install
  --manual-codex-config leave ~/.codex/config.toml untouched and print the keys
                        to configure by hand; combined with --upstream-only it
                        asks whether to manage config.toml directly (answering
                        yes installs in managed mode instead)
  --model-merge-json URL  GitHub repository or HTTP(S) models.json URL
  --restart-codex       stop Codex app-server after config.toml is updated
  --yes                 update an existing installation in place without asking

  Re-running install when an installation already exists updates it in place
  after confirmation: it merges the new options into config.json, rebuilds the
  catalog, rewrites the managed config.toml keys, and restarts the gateway.
  If the upstream URL and type are unchanged, its saved API key is reused
  without prompting, unless API_KEY or --key-env explicitly selects a key.
  Refusing leaves the existing installation untouched.

Models:
  models                list active compatible models (full IDs with vendor
                        prefixes and display names) plus the current exclusion
                        rules
  models --sync         refresh models from the upstream
  --select SELECTOR     model numbers/ranges, IDs/globs, all, or none
  --exclude [PATTERNS]  manage excluded models for the local compatibility
                        endpoints; every rule must start with a full adapter
                        prefix (zcode/, zcode-<plan>/, codebuddy-intl|cn/,
                        workbuddy-intl|cn/, qoder-intl|cn/, agy/,
                        opencode-zen/; the product family globs zcode*/,
                        codebuddy-*/, workbuddy-*/, qoder-*\/ cover every
                        plan/region prefix at once) and wildcards may only
                        follow it (e.g. codebuddy-intl/gpt-4o, qoder-cn/qoder-*);
                        upstream models are selected via
                        models --sync and official models are not excludable;
                        family-wide patterns (prefix/ or prefix/*) are
                        rejected — turn that endpoint off instead;
                        --exclude none (or "") clears it; without a value an
                        interactive checkbox picker lists every local
                        compatibility model (space toggles exclusion, enter
                        saves)
  --model-merge-json URL  update the cached models.json override
  --push [TARGETS]     push the local agent plugin models into client tools;
                        a checkbox picker confirms the list first (unchecks saved
                        in latestPushExcludedModels; new models selected — press
                        Enter; requires a terminal) and the managed
                        provider's model list is then fully replaced by ID
                        (manual additions inside the managed provider are
                        removed); upstream cliproxy/newapi and official models
                        are not pushed (authorization); the zcode plugin's own
                        models are never pushed to zcode; each tool gets a
                        managed "agent-proxy" provider created on first push;
                        targets: zcode, dsh; without a value every target is
                        pushed; each modified file is backed up first; always
                        runs after --sync/--exclude
  --restart-codex       stop Codex app-server after sync or exclusion changes
                        to refresh the model picker; active tasks may error
                        and require recovery or reopening

Config:
  config                print the current gateway settings
  config --zcode on|off toggle ZCode Responses-to-Anthropic compatibility
  config --codebuddy on|off
                        toggle CodeBuddy/WorkBuddy Responses compatibility
                        (account selection lives in codebuddy --switch)
  config --qoder on|off toggle local Qoder Responses compatibility (intl + China editions)
  config --agy on|off    toggle local Antigravity (agy/) Responses compatibility
  config --opencode-zen on|off
                        toggle OpenCode Zen (opencode-zen/) free-model chat-completions compatibility
  config --log on|off   toggle request logging
  config --debug on|off toggle debug dumps (full request body on upstream
                        errors, e.g. agy 400; written to the log directory)
  config --max-request-logs N
                        max request log files kept across the directory; 0 (default) means unlimited
  config --max-log-size SIZE
                        size cap for the gateway.log process log (stdout, stderr,
                        config audit, and per-request summaries; e.g. 512KB,
                        10MB, or 1M); overflow copies to gateway-<timestamp>.log
                        (5 newest backups kept) and truncates the live file in
                        place; 0 (default) means unlimited
  config --upstream-only on|off [--restart-codex]
                        change default routing to upstream only (models served
                        live via the gateway /models endpoint)
  config --codex-static-catalog on|off
                        with --upstream-only on: point Codex at the static
                        codex-catalog.json via model_catalog_json instead of
                        the live /models endpoint (Codex only re-reads it on
                        restart, so plugin catalog hot reloads are not picked
                        up); off (default) keeps live loading
  options may be combined; every change restarts the gateway automatically

CodeBuddy:
  codebuddy --switch    pick the CodeBuddy/WorkBuddy account for each region (CN, Intl)
                        in one arrow-key session; press Enter to keep a region's
                        current choice. Changes are saved once at the end.
                        Each region lists its own auto entry (the default), which
                        follows the most recently refreshed login of that region

Routing:
  cliproxy/*  -> CLIProxyAPI; prefix stripped and auth replaced
  everything else -> official Codex backend; OAuth header preserved
  --upstream-only -> default uses upstream original IDs; agent plugins stay enabled
  --upstream-type newapi -> same routing, but the upstream is an OpenAI-compatible
  new-api gateway whose catalog is synthesized locally at models --sync
  CPA Responses WebSocket is always bridged to CLIProxy; the upstream decides
  per request whether to accept it or fall back to HTTP/SSE.

Web UI:
  web [--start]       run the web ui in the foreground (default): check the
                      gateway (start it if needed), serve the ui on its own
                      port (gateway port + 1), and open the browser;
                      Ctrl-C stops the ui
  web --daemon        start the web ui in the background via launchd, then
                      open the browser and return to the shell
  web [--status | --stop | --restart]
                      inspect, stop, or restart the background ui service
                      only (the gateway is never touched)
  access is loopback-only and token-gated; stopping/uninstalling the gateway also
  stops the web ui
`);
}

function parseArgs(args: string[]): { positional: string[]; options: CliOptions } {
  const positional: string[] = [];
  const options: CliOptions = {};
  for (let i = 0; i < args.length; i += 1) {
    const value = args[i];
    // -v/-h 是 --version/--help 的唯一短别名；其余单杠写法仍按位置参数处理，由未知命令报错兜底。
    if (value === "-v" || value === "-h") {
      options[value === "-v" ? "version" : "help"] = true;
      continue;
    }
    if (!value.startsWith("--")) {
      positional.push(value);
      continue;
    }
    const key = value.slice(2);
    if (["help", "version", "sync", "restart-codex", "yes", "manual-codex-config", "start", "daemon", "status", "stop", "restart", "switch"].includes(key)
      || (["upstream-only", "cpa-only"].includes(key) && args[0] !== "config")) {
      options[key] = true;
      continue;
    }
    const next = args[i + 1];
    if (key === "exclude") {
      // --exclude 的值可选：无值进入交互勾选，有值按逗号/空白拆分为追加规则；
      // 空串与 none 是清空排除列表的显式哨兵，必须在取值阶段原样保留。
      if (next === undefined || next.startsWith("--")) options.exclude = true;
      else {
        options.exclude = next;
        i += 1;
      }
      continue;
    }
    if (key === "push") {
      // --push 的值可选：无值推送全部内置目标，有值按逗号拆分为目标子集。
      if (next === undefined || next.startsWith("--")) options.push = true;
      else {
        options.push = next;
        i += 1;
      }
      continue;
    }
    if (next === undefined || next.startsWith("--")) throw new Error(`--${key} requires a value`);
    options[key] = next;
    i += 1;
  }
  return { positional, options };
}

function requireMacOS() {
  if (process.platform !== "darwin") {
    throw new Error("Automated install/uninstall currently supports macOS only");
  }
}

function requireBun() {
  if (typeof Bun === "undefined") {
    throw new Error("Run this command with Bun");
  }
}

function readSecretFromTerminal() {
  const script = 'read -r -s -p "Upstream API key: " key; printf "\\n%s" "$key"';
  return execFileSync("/bin/bash", ["-c", script], {
    encoding: "utf8",
    stdio: ["inherit", "pipe", "inherit"],
  }).trim();
}

/**
 * 已存在安装时原地更新的确认提示：读一行 stdin，y/Y 开头视为同意。
 * EOF、读失败或其余输入一律视为拒绝，绝不静默覆盖现有安装。
 */
function confirmInstallOverwrite(): boolean {
  console.log("An existing installation was found. Install will update its configuration");
  console.log("in place (config, catalog, managed config.toml keys) and restart the gateway.");
  process.stdout.write("Continue? [y/N] ");
  const buffer = Buffer.alloc(256);
  let bytes = 0;
  try {
    while (bytes < buffer.length) {
      const read = fs.readSync(0, buffer, bytes, buffer.length - bytes, null);
      if (read <= 0) break; // EOF / stdin 不可用
      bytes += read;
      if (buffer.subarray(0, bytes).includes(0x0a)) break;
    }
  } catch {
    bytes = 0; // 非 TTY 读失败按拒绝处理
  }
  return /^y/i.test(buffer.subarray(0, bytes).toString("utf8").trim());
}

/**
 * 「upstream-only 必须修改 codex 配置，是否修改？」的交互询问：y/Y 视为同意直接托管写入。
 * 与 confirmInstallOverwrite 同一安全默认——EOF、读失败或其余输入一律视为不修改。
 */
function promptModifyCodexConfig(): boolean {
  process.stdout.write("Modify ~/.codex/config.toml directly? [N/y] ");
  const buffer = Buffer.alloc(256);
  let bytes = 0;
  try {
    while (bytes < buffer.length) {
      const read = fs.readSync(0, buffer, bytes, buffer.length - bytes, null);
      if (read <= 0) break;
      bytes += read;
      if (buffer.subarray(0, bytes).includes(0x0a)) break;
    }
  } catch {
    bytes = 0;
  }
  return /^y/i.test(buffer.subarray(0, bytes).toString("utf8").trim());
}

/** 箭头菜单的按键动作；缺省从 raw mode 的 stdin 读取，测试注入脚本化序列。 */
export type SelectKey = "up" | "down" | "enter" | "cancel" | "other";

export interface SelectKeySource {
  /** 等待下一次按键并映射为菜单动作；EOF 或读失败视为取消。 */
  read(): Promise<SelectKey>;
  /** 菜单结束时恢复终端模式；必须在 finally 里调用。 */
  close(): void;
}

/** 单次按键字节 → 菜单动作：↑/↓ 移动、Enter 确认；单独 Esc、q、Ctrl-C、Ctrl-D 取消。 */
function mapSelectKey(chunk: string): SelectKey {
  if (chunk === "\x1b[A" || chunk === "\x1bOA") return "up";
  if (chunk === "\x1b[B" || chunk === "\x1bOB") return "down";
  if (chunk === "\r" || chunk === "\n" || chunk === "\r\n") return "enter";
  if (chunk === "\x1b" || chunk === "q" || chunk === "Q" || chunk === "\x03" || chunk === "\x04") return "cancel";
  return "other";
}

/**
 * 打开 raw mode 的按键源：按键经 stdin 的 data 事件逐块到达（箭头的 ESC 序列一次到达），
 * 不用 fs.readSync（tty 流一旦创建 fd 0 即为非阻塞，同步读会 EAGAIN）。raw mode 下
 * Ctrl-C 不再触发 SIGINT，由菜单自己按取消处理并在 close 恢复终端。
 */
function openRawKeySource(): SelectKeySource {
  const stdin = process.stdin;
  const raw = typeof stdin.setRawMode === "function";
  if (raw) stdin.setRawMode(true);
  const queue: SelectKey[] = [];
  let waiter: ((key: SelectKey) => void) | undefined;
  const push = (key: SelectKey): void => {
    if (waiter === undefined) { queue.push(key); return; }
    const resolve = waiter;
    waiter = undefined;
    resolve(key);
  };
  const onData = (chunk: Buffer | string): void => { push(mapSelectKey(chunk.toString())); };
  const onEnd = (): void => { push("cancel"); };
  stdin.on("data", onData);
  stdin.on("end", onEnd);
  stdin.on("error", onEnd);
  stdin.resume();
  return {
    read() {
      const queued = queue.shift();
      if (queued !== undefined) return Promise.resolve(queued);
      return new Promise((resolve) => { waiter = resolve; });
    },
    close() {
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("error", onEnd);
      if (raw) stdin.setRawMode(false);
      stdin.pause();
    },
  };
}

/**
 * --manual-codex-config 与 --upstream-only 冲突的抉择（不报错、不中止安装）：
 * - "managed"：用户答 y，直接托管写入 config.toml，本次 --manual-codex-config 不生效；
 * - "manual"：默认答案 N（含非交互与 --yes），不改写 config.toml，装完打印手动配置方法。
 */
export function resolveCodexConfigConflict(
  options: { skipPrompt?: boolean; interactive?: boolean },
  prompt: () => boolean = promptModifyCodexConfig,
): "manual" | "managed" {
  console.log(
    "WARNING: --upstream-only requires managed config.toml keys (model_catalog_json) in ~/.codex/config.toml, which --manual-codex-config does not write.",
  );
  const interactive = options.interactive ?? Boolean(process.stdin.isTTY);
  if (options.skipPrompt === true || !interactive) {
    console.log("Keeping ~/.codex/config.toml untouched; manual configuration instructions will be printed after install.");
    return "manual";
  }
  return prompt() ? "managed" : "manual";
}

function stringOption(options: CliOptions, key: string): string | undefined {
  const value = options[key];
  return typeof value === "string" ? value : undefined;
}

/** --upstream-only 开关（旧别名 --cpa-only 仍接受）。 */
function upstreamOnlyOption(options: CliOptions): boolean {
  return options["upstream-only"] === true || options["cpa-only"] === true;
}

/** --upstream-type 取值校验：非法值直接报错，避免拼写错误被静默当作 cliproxy。 */
export function parseUpstreamTypeOption(value: string | undefined): UpstreamType | undefined {
  if (value === undefined) return undefined;
  if (value !== "cliproxy" && value !== "newapi") {
    throw new Error(`--upstream-type expects cliproxy or newapi, got "${value}"`);
  }
  return value;
}

function upstreamLabel(config: GatewayConfig): string {
  return configuredUpstreamType(config) === "newapi" ? "NewApi" : "CLIProxyAPI";
}

/** 显式空选择：必须在读取上游目录前识别，避免为了清空选择而访问上游。 */
function isSelectNone(selector: string | undefined): boolean {
  return selector?.trim().toLowerCase() === "none";
}

type InstallUpstreamConfig = Pick<GatewayConfig, "upstreamBaseUrl" | "upstreamType">;

/** 比较完整上游地址；仅规范化 URL 本身及路径尾斜杠，保留 query 等身份信息。 */
function sameInstallUpstream(current: InstallUpstreamConfig, previous: InstallUpstreamConfig): boolean {
  if (configuredUpstreamType(current) !== configuredUpstreamType(previous)) return false;
  const normalize = (value: string): string => {
    const url = new URL(value);
    url.pathname = url.pathname.replace(/\/+$/, "");
    return url.href;
  };
  try { return normalize(current.upstreamBaseUrl) === normalize(previous.upstreamBaseUrl); }
  catch { return false; }
}

/** 显式密钥来源优先；同一上游重装复用当前实例的凭据，不向新上游发送旧密钥。 */
export function getInstallApiKey(
  config: InstallUpstreamConfig,
  previousConfig?: InstallUpstreamConfig,
  keyEnv?: string,
  dependencies: { env?: NodeJS.ProcessEnv; readStoredKey?: () => string; prompt?: () => string } = {},
): string {
  const env = dependencies.env ?? process.env;
  const prompt = dependencies.prompt ?? readSecretFromTerminal;
  const envName = keyEnv || "API_KEY";
  let value: string;
  if (Object.hasOwn(env, envName)) {
    value = env[envName] || "";
  } else if (keyEnv === undefined && previousConfig && sameInstallUpstream(config, previousConfig)) {
    const saved = (dependencies.readStoredKey ?? (() => readApiKey(true)))().trim();
    if (saved) {
      console.log("Reusing the saved upstream API key.");
      value = saved;
    } else value = prompt();
  } else value = prompt();
  value = value.trim();
  if (!value && !isLoopbackUrl(config.upstreamBaseUrl)) {
    throw new Error("Upstream API key may be empty only for a loopback URL");
  }
  return value;
}

function timestamp() {
  return new Date().toISOString().replace(/[-:]/g, "").slice(0, 15).replace("T", "");
}

function backupConfig(file: string): BackupRecord {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const existed = fs.existsSync(file);
  const backup = `${file}.bak-cliproxy-gateway-${timestamp()}`;
  if (existed) fs.copyFileSync(file, backup);
  else fs.writeFileSync(backup, "", { mode: 0o600 });
  return { existed, backup };
}

function hash(contents: string): string {
  return createHash("sha256").update(contents).digest("hex");
}

function restoreBackup(file: string, record: BackupRecord): void {
  if (record.existed) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(record.backup, file);
  } else {
    fs.rmSync(file, { force: true });
  }
}

/**
 * 按 uninstall 语义把 config.toml 还原到托管前的状态：安装后未被手改过就整文件还原
 * 纯净备份，否则仅还原受管键。uninstall 与「托管切手动」的 install 共用这一份逻辑。
 */
export function restoreManagedCodexToml(
  paths: ResolvedPaths,
  state: Pick<InstallState, "configBackup" | "installedConfigHash">,
  currentToml: string,
): void {
  if (!state.configBackup) {
    throw new Error(
      `Installation state has no config.toml backup; restore these keys in ${paths.configToml} manually: ${MANAGED_CONFIG_KEYS.join(", ")}`,
    );
  }
  if (state.installedConfigHash !== undefined && hash(currentToml) === state.installedConfigHash) {
    restoreBackup(paths.configToml, state.configBackup);
  } else {
    const backupToml = fs.readFileSync(state.configBackup.backup, "utf8");
    atomicWrite(paths.configToml, restoreRootTomlKeys(currentToml, backupToml, MANAGED_CONFIG_KEYS));
  }
}

function loadJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}

function writeJson(file: string, value: unknown): void {
  atomicWrite(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function formatErrorLog(
  error: unknown,
  at = new Date(),
  options: { label?: string; stack?: boolean } = {},
): string {
  const name = error instanceof Error ? error.name : "Error";
  const message = error instanceof Error ? error.message : String(error);
  const label = options.label ? `${options.label}: ` : "";
  let stack = "";
  if (options.stack && error instanceof Error && error.stack) {
    // stack 首行通常是 "Name: message"，与消息行重复，只保留调用位置。
    const frames = error.stack.split(/\r?\n/);
    if (frames[0]?.trim() === `${name}: ${message}`) frames.shift();
    stack = `\n${frames.join("\n")}`;
  }
  const lines = `${label}${name}: ${message}${stack}`
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .join("\n");
  return `--${at.toISOString()}--\n${lines}`;
}

function warnGatewayConfig(file: string, value: unknown): void {
  for (const warning of gatewayConfigWarnings(value)) {
    console.warn(`Warning: ${file}: ${warning}`);
  }
}

function loadGatewayConfig(file: string, applyDefaults = true): GatewayConfig {
  const value = loadJson<unknown>(file);
  if (!isJsonObject(value)) throw new Error(`Gateway config must be a JSON object: ${file}`);
  // 历史字段更名（见 LEGACY_FIELD_MIGRATIONS）在此补齐为新键；文件级迁移见 syncGatewayConfigFile。
  migrateLegacyConfig(value);
  return (applyDefaults ? effectiveAgentConfig(value) : value) as unknown as GatewayConfig;
}

function writeGatewayConfig(file: string, value: GatewayConfig): void {
  warnGatewayConfig(file, value);
  writeJson(file, value);
}

export function removeManagedRuntimeFiles(
  paths: ResolvedPaths,
  options: { preserveGatewayConfig?: boolean; preserveState?: boolean } = {},
): void {
  for (const file of [
    ...(options.preserveGatewayConfig ? [] : [paths.gatewayConfig]),
    ...(options.preserveState ? [] : [paths.stateFile]),
    ...managedRuntimeCatalogFiles(paths),
    path.join(paths.runtimeHome, "catalog-metadata.json"),
    paths.modelMergeFile,
    paths.stdoutLog,
    path.join(paths.runtimeHome, "webui.log"),
    // 旧安装的独立 stderr 日志：现已合并进 gateway.log，卸载时一并清掉残留。
    path.join(paths.runtimeHome, LEGACY_STDERR_LOG),
  ]) {
    fs.rmSync(file, { force: true });
  }
}

/**
 * 等待网关 healthz 就绪。expectedMarker 是本进程实例的标记（主目录哈希）；
 * 响应携带实例标记时必须一致——端口被另一个 agent-proxy 实例占用时，把它的
 * 健康响应当作本实例启动成功是误判。无标记进程需要更新并重启，不能凭 HTTP 200 放行。
 */
export async function waitForHealth(url: string, attempts = 100, expectedMarker = instanceMarker(resolvePaths().runtimeHome)): Promise<void> {
  let lastError: unknown;
  for (let i = 0; i < attempts; i += 1) {
    try {
      const response = await fetch(url);
      assertHealthyInstance(response, expectedMarker);
      return;
    } catch (error) {
      if (error instanceof InstanceHealthError) throw error;
      lastError = error;
    }
    await Bun.sleep(300);
  }
  throw new Error(
    `Gateway health check failed: ${lastError instanceof Error ? lastError.message : "unknown error"}`,
  );
}

function gatewayStartupDiagnostics(paths: ResolvedPaths): string {
  const status = launchAgentStatus(gatewayServiceLabel(paths.instanceSuffix));
  const details: string[] = [];
  if (status) {
    const state = status.match(/\bstate = ([^\n]+)/)?.[1]?.trim();
    const exitCode = status.match(/\blast exit code = ([^\n]+)/)?.[1]?.trim();
    details.push(`LaunchAgent state: ${state || "loaded"}`);
    if (exitCode) details.push(`last exit code: ${exitCode}`);
  } else {
    details.push("LaunchAgent is not loaded");
  }

  // 进程日志只剩 gateway.log（stdout 与 stderr 合并），启动失败时它的尾部就是诊断入口；
  // 这里不再单独读 stderr 文件，避免展示旧安装残留的过期内容。
  return details.join("; ");
}

function gatewayDefaults(paths: ResolvedPaths): GatewayConfig {
  return {
    $schema: GATEWAY_CONFIG_SCHEMA_URL,
    configVersion: GATEWAY_CONFIG_VERSION,
    ...DEFAULTS,
  };
}

export function applyRoutingMode(
  config: GatewayConfig,
  paths: ResolvedPaths,
  upstreamOnly: boolean,
): void {
  config.upstreamOnly = upstreamOnly;
}

/** 审计只跟踪这些字段；其余键（如 $schema、configVersion）不属于用户可见配置。 */
const AUDITED_FIELDS = [
  "zcode",
  "codebuddy",
  "qoder",
  "agy",
  "opencodeZen",
  "codebuddyAccount",
  "upstreamOnly",
  "codexStaticCatalog",
  "requestLogging",
  "debug",
  "maxRequestLogs",
  "maxGatewayLogBytes",
  "wsDialTimeoutMs",
  "port",
  "upstreamBaseUrl",
  "upstreamType",
  "modelMergeJson",
  "selectedModels",
  "latestPushExcludedModels",
  "excludedModels",
] as const;

function diffConfig(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): ConfigChange[] {
  return AUDITED_FIELDS.flatMap((field) =>
    JSON.stringify(before[field] ?? null) === JSON.stringify(after[field] ?? null)
      ? []
      : [{ field, before: before[field] ?? null, after: after[field] ?? null }]);
}

/** 审计写入网关进程日志 gateway.log，单文件追加，不依赖 requestLogging 与 maxRequestLogs。 */
function recordConfigAudit(
  command: string,
  config: GatewayConfig,
  before: Record<string, unknown>,
  paths: ResolvedPaths,
  extraChanges: ConfigChange[] = [],
): void {
  const changes = [...diffConfig(before, config as unknown as Record<string, unknown>), ...extraChanges]
    .map((change) => ({
      field: change.field,
      before: sanitizeUrlValue(change.before),
      after: sanitizeUrlValue(change.after),
    }));
  logConfigChange(paths.stdoutLog, { command, changes }, config.maxGatewayLogBytes ?? 0);
}

/**
 * config.toml 的 model_catalog_json 增删：upstream-only 指向当前上游的目录文件，split 模式移除。
 * models --sync 共用，含非受管值守卫；任何受管目录文件（含其他上游类型的）都允许改写指向。
 */
/** 重启网关并在 state.json 留 pendingRestart 标记：失败后重跑同一命令会自动重试。 */
async function restartGatewayOnce(paths: ResolvedPaths, config: GatewayConfig): Promise<void> {
  const markPending = (pending: boolean): void => {
    if (!fs.existsSync(paths.stateFile)) return;
    const state = loadJson<InstallState>(paths.stateFile);
    state.pendingRestart = pending;
    writeJson(paths.stateFile, state);
  };
  markPending(true);
  try {
    restartLaunchAgent(paths.launchAgent, gatewayServiceLabel(paths.instanceSuffix));
    await waitForHealth(`http://${config.host}:${config.port}/healthz`);
  } catch (error) {
    // 标记保留：重跑同一命令或 agent-proxy restart 都会补上这次重启。
    throw error;
  }
  markPending(false);
}

/** 上次配置写入后重启未成功时，先补一次重启再继续当前操作。 */
async function retryPendingRestart(paths: ResolvedPaths, config: GatewayConfig): Promise<void> {
  if (!fs.existsSync(paths.stateFile) || !fs.existsSync(paths.launchAgent)) return;
  const state = loadJson<InstallState>(paths.stateFile);
  if (state.pendingRestart !== true) return;
  await restartGatewayOnce(paths, config);
  console.log("Gateway restarted to apply previously saved configuration.");
}

/** config.toml 变更后可选停止旧 app-server，由 Codex 自行拉起新进程重读配置。 */
async function refreshCodexAppServer(): Promise<void> {
  console.log("Stopping Codex app-server may interrupt active turns. This command does not start a replacement process.");
  const stopResult = await stopCodexAppServers();
  for (const result of stopResult.results) console.log(`Codex app-server PID ${result.pid}: ${result.status}`);
  console.log("The Codex App may relaunch app-server and re-fetch the catalog, but an open model picker can still render a stale snapshot; fully quit and reopen the Codex App to refresh it.");
  if (stopResult.scan === "unknown") throw new Error(`Codex app-server state is unknown: ${stopResult.error}`);
  if (stopResult.results.length === 0) console.log("No matching current-user Codex app-server process was found.");
  if (stopResult.results.some(({ status }) => status !== "stopped")) {
    throw new Error("One or more Codex app-server processes were not stopped");
  }
}

function mergedGatewayConfig(
  paths: ResolvedPaths,
  current: Record<string, unknown>,
  overrides: Partial<GatewayConfig> = {},
): { config: GatewayConfig; added: string[] } {
  const merged = mergeMissingConfig(
    current,
    gatewayDefaults(paths) as unknown as Record<string, unknown>,
  );
  return {
    config: Object.assign(merged.config, overrides) as unknown as GatewayConfig,
    added: merged.added,
  };
}

export function managedCodexServiceToml(source: string, gatewayBaseUrl: string): string {
  return patchRootToml(source, {
    openai_base_url: gatewayBaseUrl,
    experimental_realtime_ws_base_url: gatewayBaseUrl,
    experimental_realtime_webrtc_call_base_url: gatewayBaseUrl,
  });
}

export function managedCodexToml(source: string, gatewayBaseUrl: string): string {
  return managedCodexServiceToml(
    restoreRootTomlKeys(source, "", ["model_catalog_json"]),
    gatewayBaseUrl,
  );
}

/**
 * 回滚后应探测的 healthz 地址：已回写旧配置时用恢复后的 host/port，
 * 否则磁盘上仍是新配置，沿用候选 host/port。
 */
export function restoredHealthUrl(
  previous: Record<string, unknown> | undefined,
  next: { host: string; port: number },
): string {
  const host = typeof previous?.host === "string" && previous.host ? previous.host : next.host;
  const rawPort = previous?.port;
  const port = typeof rawPort === "number" && Number.isInteger(rawPort) && rawPort > 0
    ? rawPort
    : next.port;
  return `http://${host}:${port}/healthz`;
}

/** 安装失败的最终错误：原始错误为主，diagnostics 与 LaunchAgent 恢复问题只附加。 */
export function composeInstallFailureMessage(
  message: string,
  options: { diagnostics?: string; restoreIssues?: string[] } = {},
): string {
  const parts = [message];
  if (options.diagnostics) parts.push(options.diagnostics);
  if (options.restoreIssues && options.restoreIssues.length > 0) {
    parts.push(`launch agent restore incomplete: ${options.restoreIssues.join("; ")}`);
  }
  return parts.join("; ");
}

async function install(options: CliOptions): Promise<void> {
  requireMacOS();
  requireBun();
  const migration = prepareDefaultInstallMigration(resolvePaths(), process.env, process.platform, undefined, options["manual-codex-config"] === true);
  if (!migration) return installCurrent(options);
  if (options.yes !== true) {
    if (!process.stdin.isTTY) {
      console.log("An installation already exists; rerun with --yes to migrate it to the new default directory.");
      return;
    }
    if (!confirmInstallOverwrite()) {
      console.log("Install aborted; the existing installation was left unchanged.");
      return;
    }
  }
  // 确认更新后、执行迁移前收养旧命名 plist：目录迁移内的 Web UI 迁移按新路径读写。
  adoptLegacyLaunchAgents({
    gatewayPlist: migration.paths.launchAgent,
    webUiPlist: migration.paths.webUiLaunchAgent,
    ...legacyLaunchAgentPaths(migration.paths),
    instanceSuffix: migration.paths.instanceSuffix,
  });
  const rollback = migration.apply();
  try {
    await runWithInstancePaths(migration.paths, () => installCurrent({ ...options, yes: true }, () => migration.complete()));
  } catch (error) {
    try { rollback(); } catch (restoreError) {
      throw new Error(`${String(error)}; default installation restore incomplete: ${String(restoreError)}`, { cause: error });
    }
    throw error;
  }
}

async function installCurrent(options: CliOptions, completeMigration?: () => void): Promise<void> {
  requireMacOS();
  requireBun();
  const requestedUpstreamOnly = upstreamOnlyOption(options);
  const previousConfig = fs.existsSync(resolvePaths().gatewayConfig)
    ? loadGatewayConfig(resolvePaths().gatewayConfig) : undefined;
  const upstreamOnly = options["upstream-only"] !== undefined || options["cpa-only"] !== undefined
    ? requestedUpstreamOnly : previousConfig?.upstreamOnly ?? requestedUpstreamOnly;
  // 手动模式：所有命令不改写 ~/.codex/config.toml，需要改写处一律 warning + 设置方法打印。
  // 与 --upstream-only 同时出现时先问「是否修改 codex 配置」：y 转托管写入，默认 N 走手动。
  const priorInstallState = fs.existsSync(resolvePaths().stateFile)
    ? loadJson<InstallState>(resolvePaths().stateFile) : undefined;
  let manualCodexConfig = options["manual-codex-config"] === true || priorInstallState?.codexConfigManaged === false;
  if (options["manual-codex-config"] === true && upstreamOnly
    && resolveCodexConfigConflict({ skipPrompt: options.yes === true }) === "managed") {
    manualCodexConfig = false;
    console.log("Managing ~/.codex/config.toml for this installation (--manual-codex-config ignored).");
  }
  const paths = resolvePaths();
  assertCodexHomeAvailable(paths, manualCodexConfig);
  const switching = fs.existsSync(paths.stateFile);

  const portValue = stringOption(options, "port");
  const port = portValue ? Number(portValue) : undefined;
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error("Invalid port");
  }
  const currentToml = fs.existsSync(paths.configToml) ? fs.readFileSync(paths.configToml, "utf8") : "";
  const modelMergeJson = stringOption(options, "model-merge-json");
  const previousGatewayConfig = fs.existsSync(paths.gatewayConfig)
    ? fs.readFileSync(paths.gatewayConfig, "utf8")
    : undefined;
  const currentGatewayConfig = previousGatewayConfig === undefined
    ? {}
    : loadGatewayConfig(paths.gatewayConfig) as unknown as Record<string, unknown>;
  const overrides: Partial<GatewayConfig> = {};
  if (port !== undefined) overrides.port = port;
  const upstreamUrl = stringOption(options, "upstream-url") ?? stringOption(options, "cliproxy-url");
  if (upstreamUrl) overrides.upstreamBaseUrl = upstreamUrl.replace(/\/+$/, "");
  const upstreamType = parseUpstreamTypeOption(stringOption(options, "upstream-type"));
  if (upstreamType) overrides.upstreamType = upstreamType;
  if (modelMergeJson) overrides.modelMergeJson = modelMergeJson;
  // 已存在安装：确认（或 --yes）后原地更新；拒绝则不改动任何文件。
  if (switching && options.yes !== true) {
    if (!process.stdin.isTTY) {
      console.log("An installation already exists; rerun with --yes to update it in place.");
      return;
    }
    const changes = [
      upstreamUrl ? `upstream ${upstreamUrl}` : null,
      upstreamType ? `type ${upstreamType}` : null,
      port !== undefined ? `port ${port}` : null,
    ].filter(Boolean).join(", ");
    if (changes) console.log(`Will change: ${changes}.`);
    if (!confirmInstallOverwrite()) {
      console.log("Install aborted; the existing installation was left unchanged.");
      return;
    }
  }
  // 确认门之后、写 plist 之前收养旧命名 plist：拒绝安装则零改动，纯改名不扰服务。
  adoptLegacyLaunchAgents({
    gatewayPlist: paths.launchAgent,
    webUiPlist: paths.webUiLaunchAgent,
    ...legacyLaunchAgentPaths(paths),
    instanceSuffix: paths.instanceSuffix,
  });
  const { config } = mergedGatewayConfig(paths, currentGatewayConfig, overrides);
  config.configVersion = GATEWAY_CONFIG_VERSION;
  // 配置规范由当前程序维护，安装时覆盖用户残留的旧地址或自定义地址。
  config.$schema = GATEWAY_CONFIG_SCHEMA_URL;
  applyRoutingMode(config, paths, upstreamOnly);
  const installSelector = stringOption(options, "select");
  // 先保留原有的受管 model_catalog_json 守卫（写入或移除在后续真正改写时确定）。
  // 手动模式对 config.toml 只读，守卫一并跳过。
  if (!manualCodexConfig) {
    applyModelCatalogToml(
      currentToml,
      upstreamOnly && config.codexStaticCatalog === true && !isSelectNone(installSelector),
      paths,
      managedRuntimeCatalogFiles(paths),
    );
  }
  // 凭据快照同时用于复用和失败恢复；即便 state 缺失也不能丢掉已有密钥。
  const previousApiKey = readApiKey(true);
  const apiKey = getInstallApiKey(config, previousConfig, stringOption(options, "key-env"), {
    readStoredKey: () => previousApiKey,
  });
  const { modelsConfigFile, rules } = await loadModelOverrideRules(paths, config, Boolean(modelMergeJson));

  // 目录文件按上游类型分开；原地更新时若该类型的目录已存在且用户未显式要求重选
  // （--select / --model-merge-json），则复用现有目录，只校验密钥、改配置并重启。
  const explicitSelect = stringOption(options, "select") !== undefined;
  const reuseCatalog = switching
    && !explicitSelect
    && !Boolean(modelMergeJson)
    && fs.existsSync(configuredCatalogFile(paths, config));

  let selectedModels: string[];
  const selectNone = isSelectNone(installSelector);
  const proxyCatalog: ModelCatalog = selectNone
    ? { models: [] }
    : await fetchUpstreamCatalog(
      config.upstreamBaseUrl,
      apiKey,
      configuredUpstreamType(config),
      upstreamClientVersion(paths, configuredUpstreamType(config)),
      newapiCatalogOptions(configuredUpstreamType(config), rules),
    );
  if (selectNone) {
    selectedModels = [];
    console.log(`${upstreamLabel(config)} model catalog fetch skipped by --select none.`);
  } else {
    console.log(`${upstreamLabel(config)} authentication verified; ${proxyCatalog.models.length} models found.`);
    selectedModels = reuseCatalog
      ? configuredSelectedModels(paths, config)
      : await chooseModels({
        availableModels: proxyCatalog.models,
        currentSelection: Array.isArray(config.selectedModels) ? config.selectedModels : undefined,
        selector: stringOption(options, "select"),
        requireNonEmpty: upstreamOnly,
      });
  }
  if (!selectNone && reuseCatalog) {
    console.log(`Reusing the existing ${upstreamLabel(config)} catalog; model selection unchanged.`);
  } else if (!selectNone) {
    console.log(`Selected ${selectedModels.length} ${upstreamLabel(config)} models.`);
  }
  config.selectedModels = selectedModels;
  // 手动模式不增删 config.toml 的 model_catalog_json，改写产物与原文一致。
  const { patchedToml: modelCatalogToml } = manualCodexConfig
    ? { patchedToml: currentToml }
    : applyModelCatalogToml(
      currentToml,
      upstreamOnly && config.codexStaticCatalog === true,
      paths,
      managedRuntimeCatalogFiles(paths),
    );

  // 切换模式不动纯净备份；旧密钥/旧 state 先留底，失败时恢复。
  const previousState = switching ? fs.readFileSync(paths.stateFile, "utf8") : undefined;
  const priorState = switching ? loadJson<InstallState>(paths.stateFile) : undefined;
  const previousManaged = priorState ? isCodexConfigManaged(priorState) && priorState.uninstallClientRestored !== true : true;
  // 手动模式不写 config.toml、不需要备份；手动切回托管时从「开始托管那一刻」重新取
  // 纯净备份，让 uninstall 的还原语义从新的托管周期重新起算。
  let configBackup: BackupRecord | undefined;
  let rollbackCodexClaim: (() => void) | undefined;
  let installationTouched = false;
  let launchInstalled = false;
  // LaunchAgent 的恢复责任从开始替换 plist 时即成立：installLaunchAgent 内部会先覆盖
  // plist 并 bootout 原服务，若 bootstrap/kickstart 抛错，launchInstalled 尚未置位，
  // 但旧 plist 已被覆盖、原服务已停止——先留底原内容与加载态，失败时回写并拉回服务。
  // 留底的是 plist 内声明的真实 Label（更名前的安装是旧 label），加载态与恢复拉起都按它判定。
  const previousPlist = fs.existsSync(paths.launchAgent) ? fs.readFileSync(paths.launchAgent, "utf8") : undefined;
  const previousServiceLabel = previousPlist !== undefined
    ? plistServiceLabel(previousPlist, gatewayServiceLabel(paths.instanceSuffix))
    : gatewayServiceLabel(paths.instanceSuffix);
  const previousServiceLoaded = previousPlist !== undefined && launchAgentStatus(previousServiceLabel) !== null;
  let launchTouched = false;
  let tomlUnchanged = false;

  try {
    // 独占声明先于备份和任何配置写入；失败时不碰另一实例的客户端目录。
    if (!manualCodexConfig) rollbackCodexClaim = claimCodexHome(paths);
    if (!manualCodexConfig && (!switching || !previousManaged)) configBackup = backupConfig(paths.configToml);
    installationTouched = true;
    if (apiKey) saveApiKey(apiKey);
    else deleteApiKey();
    if (reuseCatalog) {
      console.log("Existing catalog reused; skipping rebuild.");
    } else {
      const catalogResult = await rebuildCatalog(
        paths,
        config,
        proxyCatalog.models.filter((model) => selectedModels.includes(model.slug)),
        modelsConfigFile,
      );
      console.log(upstreamOnly
        ? `Upstream-only catalog synced: ${catalogResult.proxyCount} models.`
        : `Dynamic CLIProxy overlay synced: ${catalogResult.proxyCount} models.`);
    }

    if (upstreamOnly) await rebuildStaticCatalog(paths, config);
    writeGatewayConfig(paths.gatewayConfig, config);

    const gatewayBaseUrl = `http://${config.host}:${config.port}${MOUNT_PATH}`;
    let writtenTomlHash: string | undefined;
    if (manualCodexConfig) {
      // 托管切手动：先把此前写入的受管键按 uninstall 语义还原，让 config.toml 回到
      // 不含 agent-proxy 改动的状态后交还用户；此后所有命令只读不改。
      // 失败回滚会写回 currentToml，与「现有安装保持原样」的语义一致。
      if (switching && previousManaged) {
        restoreManagedCodexToml(paths, loadJson<InstallState>(paths.stateFile), currentToml);
        tomlUnchanged = false;
      } else {
        tomlUnchanged = true;
      }
    } else {
      const patchedToml = managedCodexServiceToml(modelCatalogToml, gatewayBaseUrl);
      // 网关 host/port/mount 与 upstreamOnly 未变时 config.toml 的受管键已指向本网关，
      // 无需重写（patchRootToml 对相同值产物一致，可用字符串相等判断）。
      tomlUnchanged = patchedToml === currentToml;
      if (!tomlUnchanged) atomicWrite(paths.configToml, patchedToml);
      writtenTomlHash = hash(patchedToml);
    }

    if (switching) {
      const state = loadJson<InstallState>(paths.stateFile);
      state.version = 4;
      state.gatewayBaseUrl = gatewayBaseUrl;
      state.config = config;
      state.codexConfigManaged = !manualCodexConfig;
      state.codexHome = paths.codexHome;
      delete state.uninstallClientRestored;
      if (manualCodexConfig) {
        // 手动模式不再跟踪 config.toml：uninstall/restart/models --sync 依据
        // codexConfigManaged=false 跳过改写与还原，备份与 hash 一并作废。
        delete state.configBackup;
        delete state.installedConfigHash;
      } else if (!previousManaged) {
        // 手动切回托管：新的托管周期从当前 config.toml 重新起算备份与 hash。
        state.configBackup = configBackup;
        state.installedConfigHash = writtenTomlHash;
      } else if (!tomlUnchanged && hash(currentToml) === state.installedConfigHash) {
        // 保留首次安装的纯净备份：只有实际重写了 config.toml 且其未被手改过才推进 hash，
        // 保证后续 uninstall 的整文件还原语义不变（与 models --sync 一致）。
        state.installedConfigHash = writtenTomlHash;
      }
      writeJson(paths.stateFile, state);
    } else {
      const state: InstallState = {
        version: 4,
        installedAt: new Date().toISOString(),
        gatewayBaseUrl,
        config,
        codexConfigManaged: !manualCodexConfig,
        codexHome: paths.codexHome,
      };
      if (!manualCodexConfig) {
        state.configBackup = configBackup!;
        state.installedConfigHash = writtenTomlHash;
      }
      writeJson(paths.stateFile, state);
    }

    const cliPath = fs.realpathSync(process.argv[1]);
    const resolvedBun = resolveStableBunPath();
    if (resolvedBun.volatile) {
      console.warn(
        `WARNING: LaunchAgent uses version-managed bun path (${resolvedBun.path}); `
        + `upgrading your version manager may break service restarts until you rerun "agent-proxy install --yes".`,
      );
    }
    launchTouched = true;
    installLaunchAgent({
      bunPath: resolvedBun.path,
      cliPath,
      configPath: paths.gatewayConfig,
      codexHome: paths.codexHome,
      logPath: paths.stdoutLog,
      plistPath: paths.launchAgent,
      // 非默认实例把运行主目录写进 plist：launchd 进程与本次安装解析到同一目录；
      // 默认实例保持历史 plist 形状（不嵌入该变量）。
      label: gatewayServiceLabel(paths.instanceSuffix),
      ...(paths.instanceSuffix ? { runtimeHome: paths.runtimeHome } : {}),
    });
    launchInstalled = true;

    await waitForHealth(`http://${config.host}:${config.port}/healthz`);
    if (!upstreamOnly) invalidateModelsCache(paths.modelsCacheFile);
    recordConfigAudit(switching ? "install (in-place)" : "install", config, currentGatewayConfig, paths);
    completeMigration?.();
    // 也回收此前托管转手动或卸载中断留下的自身声明，绝不释放其他实例的归属。
    if (manualCodexConfig) releaseCodexHome(paths);

  } catch (error) {
    if (!installationTouched) {
      rollbackCodexClaim?.();
      throw error;
    }
    const diagnostics = launchInstalled ? gatewayStartupDiagnostics(paths) : "";
    const restoreIssues: string[] = [];
    if (switching) {
      // 原地更新失败：把 config.toml/config.json/密钥/state/LaunchAgent 全部恢复到尝试前
      // 内容；服务在本阶段未被重启，若启动过则尽力用恢复后的配置拉回。
      if (!tomlUnchanged) atomicWrite(paths.configToml, currentToml);
      if (previousApiKey) saveApiKey(previousApiKey);
      else deleteApiKey();
      if (previousGatewayConfig !== undefined) atomicWrite(paths.gatewayConfig, previousGatewayConfig);
      if (previousState !== undefined) atomicWrite(paths.stateFile, previousState);
      if (launchTouched) {
        try {
          if (previousPlist !== undefined) {
            atomicWrite(paths.launchAgent, previousPlist, 0o644);
            // launchd 里已加载的是新任务定义：kickstart 只会按它重启，必须
            // bootout + bootstrap 才能让恢复到磁盘的旧 plist 重新生效；旧任务
            // 本就未加载时只需卸载新任务，回到安装前的未加载状态。
            if (previousServiceLoaded) reloadLaunchAgent(paths.launchAgent, previousServiceLabel);
            else stopLaunchAgent(paths.launchAgent);
          } else {
            restartLaunchAgent(paths.launchAgent, gatewayServiceLabel(paths.instanceSuffix));
          }
        } catch (restoreError) {
          restoreIssues.push(restoreError instanceof Error ? restoreError.message : String(restoreError));
        }
        try {
          // 已回写旧配置时探测恢复后的 host/port；未回写则磁盘上仍是新配置。
          await waitForHealth(restoredHealthUrl(
            previousGatewayConfig !== undefined ? currentGatewayConfig : undefined,
            config,
          ));
        } catch (healthError) {
          restoreIssues.push(healthError instanceof Error ? healthError.message : String(healthError));
        }
      }
    } else {
      if (launchTouched) {
        if (previousPlist !== undefined) {
          atomicWrite(paths.launchAgent, previousPlist, 0o644);
          // 安装尝试已 bootout 原服务：若它之前处于加载态，按旧 plist 重新加载拉回；
          // 本就未加载的残留 plist 只恢复文件并卸载新任务，不凭空拉起服务。
          if (previousServiceLoaded) reloadLaunchAgent(paths.launchAgent, previousServiceLabel);
          else stopLaunchAgent(paths.launchAgent);
        } else {
          uninstallLaunchAgent(paths.launchAgent);
        }
      }
      // 手动模式全程未写 config.toml（托管切手动除外，走 tomlUnchanged 回写），没有备份也不需要还原。
      if (!manualCodexConfig) restoreBackup(paths.configToml, configBackup!);
      if (previousApiKey) saveApiKey(previousApiKey);
      else deleteApiKey();
      removeManagedRuntimeFiles(paths);
      if (previousGatewayConfig !== undefined) atomicWrite(paths.gatewayConfig, previousGatewayConfig);
    }
    try { rollbackCodexClaim?.(); } catch (restoreError) {
      restoreIssues.push(restoreError instanceof Error ? restoreError.message : String(restoreError));
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(composeInstallFailureMessage(message, { diagnostics, restoreIssues }));
  }

  const gatewayBaseUrl = `http://${config.host}:${config.port}${MOUNT_PATH}`;
  if (switching) {
    console.log(`Installation updated in place. Gateway: ${gatewayBaseUrl}`);
  } else {
    console.log(`Installed. Gateway: ${gatewayBaseUrl}`);
  }
  console.log("Codex ChatGPT OAuth was not modified.");
  if (manualCodexConfig) {
    const currentTomlAfterInstall = fs.existsSync(paths.configToml)
      ? fs.readFileSync(paths.configToml, "utf8")
      : "";
    const configuredCatalog = readRootTomlString(currentTomlAfterInstall, "model_catalog_json");
    console.log("WARNING: --manual-codex-config keeps ~/.codex/config.toml untouched. Configure it manually:");
    for (const key of MANAGED_CONFIG_KEYS.filter((managedKey) => managedKey !== "model_catalog_json")) {
      console.log(`  ${key} = "${gatewayBaseUrl}"`);
    }
    if (upstreamOnly && config.codexStaticCatalog === true) {
      if (configuredCatalog !== codexCatalogFile(paths)) {
        console.log(`  model_catalog_json = "${codexCatalogFile(paths)}"`);
        console.log("WARNING: without model_catalog_json Codex will not load the static upstream-only catalog.");
      }
    } else if (configuredCatalog !== undefined) {
      console.log("WARNING: remove model_catalog_json from ~/.codex/config.toml; the catalog is served live via the gateway /models endpoint.");
    }
    console.log("Uninstall and later commands will not modify ~/.codex/config.toml.");
  }
  if (options["restart-codex"] === true) await refreshCodexAppServer();
  else if (manualCodexConfig) console.log("After updating ~/.codex/config.toml, fully quit and reopen Codex Desktop.");
  else if (upstreamOnly) console.log("Upstream-only catalog configured; fully quit and reopen Codex Desktop, or reinstall with --restart-codex.");
  else console.log("Fully quit and reopen Codex Desktop, or reinstall with --restart-codex.");
}

async function uninstall(options: CliOptions): Promise<void> {
  requireMacOS();
  const paths = resolvePaths();
  if (!fs.existsSync(paths.stateFile)) throw new Error("No managed installation found");
  const state = loadJson<InstallState>(paths.stateFile);

  const restoresClient = isCodexConfigManaged(state) && state.uninstallClientRestored !== true;
  if (restoresClient) assertCodexHomeAvailable(paths, false);

  uninstallLaunchAgent(paths.launchAgent);
  // Web UI 是独立 LaunchAgent：卸载时一并回收其任务与 plist（未安装时静默忽略）。
  uninstallLaunchAgent(paths.webUiLaunchAgent);
  // 更名前的旧命名任务与 plist 同属本产品，卸载语义是彻底移除（未安装时静默忽略）。
  removeLegacyLaunchAgents({ ...legacyLaunchAgentPaths(paths), instanceSuffix: paths.instanceSuffix });
  const legacyCatalogFile = path.join(paths.codexHome, "cliproxy-catalog.json");
  // 手动模式的 config.toml 属于用户：不还原受管键，也不清理其引用的目录文件。
  if (restoresClient) {
    const currentToml = fs.existsSync(paths.configToml) ? fs.readFileSync(paths.configToml, "utf8") : "";
    restoreManagedCodexToml(paths, state, currentToml);
    if (readRootTomlString(currentToml, "model_catalog_json") === legacyCatalogFile) {
      fs.rmSync(legacyCatalogFile, { force: true });
    }
    invalidateModelsCache(paths.modelsCacheFile);
    state.uninstallClientRestored = true;
    writeJson(paths.stateFile, state);
  }
  deleteApiKey();
  // 状态保留到所有清理结束，便于重试；手动模式也清理上次转换中断遗留的自身声明。
  removeManagedRuntimeFiles(paths, { preserveGatewayConfig: true, preserveState: true });
  releaseCodexHome(paths);
  fs.rmSync(paths.stateFile, { force: true });

  if (isCodexConfigManaged(state)) {
    console.log("Uninstalled. Managed config.toml values were restored; config.json was preserved.");
  } else {
    console.log("Uninstalled. ~/.codex/config.toml was left untouched (--manual-codex-config installation); config.json was preserved.");
    console.log(`Remove these keys from ~/.codex/config.toml yourself if the gateway is no longer needed: ${MANAGED_CONFIG_KEYS.join(", ")}`);
  }
  console.log("Codex auth.json was never changed.");
  if (options["restart-codex"] === true) await refreshCodexAppServer();
}

function configuredSelectedModels(paths: ResolvedPaths, config: GatewayConfig): string[] {
  if (Array.isArray(config.selectedModels)) return config.selectedModels;
  const catalogFile = configuredCatalogFile(paths, config);
  if (!fs.existsSync(catalogFile)) return [];
  const prefix = configuredModelPrefix(config);
  try {
    return selectedModelsFromCatalog(loadJson<ModelCatalog>(catalogFile), "")
      .map((model) => model.startsWith(prefix) ? model.slice(prefix.length) : model);
  } catch {
    return [];
  }
}

function printCurrentModels(config: GatewayConfig, selectedModels: string[]): void {
  console.log(`Selected CLIProxy models (${selectedModels.length}):`);
  if (selectedModels.length === 0) {
    console.log("  (none)");
    return;
  }
  for (const model of selectedModels) {
    console.log(`  ${config.upstreamOnly === true ? "" : configuredModelPrefix(config)}${model}`);
  }
}

/** 适配器依赖注入：CLI 直连收集目录时保持与网关一致的缺省行为，测试可整体替换。 */
export interface CompatibleModelsDependencies {
  zcode?: ZcodeDependencies;
  codebuddy?: CodebuddyDependencies;
  qoder?: QoderDependencies;
  agy?: AgyDependencies;
  opencodeZen?: OpencodeZenDependencies;
}

export interface CompatibleModelsSnapshot {
  /** 当前可用的全部兼容模型（完整 ID 含厂商前缀，zcode/、codebuddy-intl/、qoder-cn/、agy/、cliproxy/）。 */
  entries: ModelEntry[];
  /** 收集失败的来源标签；单个来源失败只提示，不影响其余来源。 */
  failures: string[];
}

/**
 * 收集当前启用的所有兼容模型：上游目录读按上游类型派生的固定落盘文件
 * （models --sync 的产物，动态路由按配置补 prefix），各适配器按网关同一入口拉取
 * （带本地缓存）。
 * 与网关 /models 的合并口径一致，但不做 excludedModels 过滤——排除配置的勾选与
 * 展示需要看到完整目录。`includeUpstream: false` 时只收集本地适配器模型：排除
 * 仅作用于本地兼容转发，上游模型的选择由 `models --sync`（selectedModels）管理。
 */
export async function collectCompatibleModels(
  config: GatewayConfig,
  dependencies: CompatibleModelsDependencies = {},
  { includeUpstream = true, paths = resolvePaths() }: { includeUpstream?: boolean; paths?: ResolvedPaths } = {},
): Promise<CompatibleModelsSnapshot> {
  const { entries, failures } = await collectAdapterModels(config, dependencies, {
    refresh: config.upstreamOnly !== true,
  });
  if (includeUpstream) {
    try {
      const proxy = JSON.parse(fs.readFileSync(configuredCatalogFile(paths, config), "utf8")) as ModelCatalog;
      if (!Array.isArray(proxy.models)) throw new Error("catalog file does not contain a models array");
      const prefix = config.upstreamOnly === true ? "" : configuredModelPrefix(config);
      entries.unshift(...proxy.models.map((model) => ({ ...model, slug: `${prefix}${model.slug}` })));
    } catch { failures.push(upstreamLabel(config)); }
  }
  return { entries, failures };
}

function printExcludedModels(config: GatewayConfig): void {
  const patterns = Array.isArray(config.excludedModels) ? config.excludedModels : [];
  console.log(`Excluded models (${patterns.length} rule${patterns.length === 1 ? "" : "s"}):`);
  if (patterns.length === 0) {
    console.log("  (none)");
    return;
  }
  for (const pattern of patterns) console.log(`  ${pattern}`);
}

/** models 无参视图：活跃兼容模型（完整 ID + 显示名称，显示名自带地域标签）与排除规则。 */
async function printCompatibleModels(config: GatewayConfig): Promise<void> {
  const { entries, failures } = await collectCompatibleModels(config);
  const sorted = [...entries].sort((left, right) => left.slug.localeCompare(right.slug));
  console.log(`Active compatible models (${sorted.length}):`);
  if (sorted.length === 0) console.log("  (none)");
  for (const model of sorted) {
    console.log(`  ${model.display_name || model.slug} (${model.slug})`);
  }
  for (const failure of failures) {
    console.log(`WARNING: ${failure} catalog unavailable; its models are not listed.`);
  }
  printExcludedModels(config);
}

/** models --exclude 的依赖注入：交互选择器的输入输出可替换（测试用）。 */
export interface ExcludeModelsDependencies extends CompatibleModelsDependencies {
  input?: typeof process.stdin;
  output?: typeof process.stdout;
}

/**
 * `models --exclude` 的统一落地：option 为 true 走交互勾选（当前精确 ID 规则预勾选，
 * 前缀族/通配规则保留），为字符串时按逗号/空白拆分追加（none 或空串清空）。结果经
 * parseExcludedModels 归一后走 writeConfigAndRestart：写盘、审计、失效 Codex 目录
 * 缓存并热重启网关；值未变化时不写盘。
 */
export async function excludeModels(
  paths: ResolvedPaths,
  config: GatewayConfig,
  option: true | string,
  restartCodex = false,
  dependencies: ExcludeModelsDependencies = {},
): Promise<void> {
  const auditBefore: Record<string, unknown> = { ...config } as unknown as Record<string, unknown>;
  // 存量规则宽松归一（早期版本的整族规则仍被引擎识别，不能把用户锁在配置外）；
  // 只有本次新输入走 parseExcludedModels 的严格校验（拒绝整族形态）。
  const current = normalizeExcludedModels(Array.isArray(config.excludedModels) ? config.excludedModels : []);
  let appliedLine: string;
  let next: string[];

  if (option === true) {
    const input = dependencies.input ?? process.stdin;
    const output = dependencies.output ?? process.stdout;
    if (!input.isTTY || !output.isTTY) {
      throw new Error(
        "models --exclude requires an interactive terminal; pass patterns directly, e.g. models --exclude codebuddy-intl/gpt-4o",
      );
    }
    // 排除仅作用于本地兼容端：勾选列表不含上游目录（其选择由 models --sync 管理）。
    const { entries, failures } = await collectCompatibleModels(config, dependencies, { includeUpstream: false });
    if (entries.length === 0) {
      throw new Error("No local compatibility models to list; enable an adapter (config --zcode on, …) first");
    }
    for (const failure of failures) {
      console.log(`WARNING: ${failure} catalog unavailable; its models are not listed.`);
    }
    // 交互勾选只能表达精确 ID：仍在目录里的旧精确规则进入预勾选；前缀族/通配/已下线
    // 的规则勾选表达不了，一律保留，由结果合并带回。
    const listedLower = new Set(entries.map((model) => model.slug.toLowerCase()));
    const preselected = current.filter((pattern) => listedLower.has(pattern.toLowerCase()));
    const preserved = current.filter((pattern) => !listedLower.has(pattern.toLowerCase()));
    const selected = await chooseModels({
      availableModels: entries,
      currentSelection: preselected,
      requireNonEmpty: false,
      input,
      output,
      title: "Local compatibility models - space marks exclusion",
    });
    next = normalizeExcludedModels([...preserved, ...selected]);
    appliedLine = `Exclusion rules saved from selection: ${next.length} rule${next.length === 1 ? "" : "s"} active.`;
  } else {
    const trimmed = option.trim();
    if (trimmed === "" || trimmed.toLowerCase() === "none") {
      next = [];
      appliedLine = "Excluded models cleared.";
    } else {
      const incoming = parseExcludedModels(trimmed.split(/[\s,]+/));
      next = normalizeExcludedModels([...current, ...incoming]);
      const added = next.length - current.length;
      appliedLine = `Exclusion rules updated: ${added} added, ${next.length} rule${next.length === 1 ? "" : "s"} active.`;
    }
  }

  if (JSON.stringify(current) === JSON.stringify(next)) {
    console.log("Excluded models unchanged; nothing to save.");
    printExcludedModels(config);
    return;
  }
  config.excludedModels = next;
  await writeConfigAndRestart(paths, config, auditBefore, "models --exclude", [appliedLine], {
    // 与 models --sync 同一策略：动态路由失效 Codex 目录缓存即可；upstream-only 由
    // Codex 静态加载目录文件，靠用户确认后的 --restart-codex 重读。
    invalidateModels: config.upstreamOnly !== true,
    reloadModels: true,
    modelDependencies: dependencies,
  });
  printExcludedModels(config);
  if (restartCodex) await refreshCodexAppServer();
}


/** 模型文件提交失败时恢复旧配置和目录；运行态通知在提交成功后执行。 */
async function withModelFileRollback<T>(paths: ResolvedPaths, catalogPath: string, action: () => Promise<T>): Promise<T> {
  const files = [...new Set([paths.gatewayConfig, paths.stateFile, catalogPath, codexCatalogFile(paths), paths.configToml])];
  const saved = files.map((file) => ({ file, contents: fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined }));
  try {
    return await action();
  } catch (error) {
    for (const { file, contents } of saved) {
      if (contents !== undefined) {
        if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== contents) atomicWrite(file, contents);
      } else if (fs.existsSync(file)) fs.rmSync(file, { force: true });
    }
    throw error;
  }
}

/** `models --push` 的交互选择依赖注入：勾选器的输入输出可替换（测试用）。 */
export interface PushModelsDependencies {
  input?: typeof process.stdin;
  output?: typeof process.stdout;
}

/**
 * `models --push` 的编排：只采集本地 agent 插件模型（`collectAdapterModels` 即
 * 插件目录收集本身；上游 cliproxy/newapi 与官方模型不推送——用户裁决：存在授权
 * 问题）。push 与 upstreamOnly 无关、零网络：恒走 reloadCatalog 消费本地已发现的
 * 插件目录缓存（~/.agent-proxy-gateway/<plugin>-catalog.json），目录内容的更新由
 * 网关运行时刷新与 models --sync 负责。zcode 插件模型的剔除由 zcode 目标自己做
 * （ZCode 直连自家上游），管道不做目标特判。
 *
 * 推送前经交互勾选确认（不提供 --select 跳过）：从全部本地插件模型中选择，仅用
 * latestPushExcludedModels 恢复未选项；字段缺失时首次以 excludedModels 为默认值，
 * 确认后独立保存（包括空数组），后续互不影响。新模型默认选中。
 * 目标名校验先于勾选，拼写错误不必进入选择器。
 */
export async function runModelsPush(
  targetOption: string | undefined,
  config: GatewayConfig,
  dependencies: PushModelsDependencies = {},
): Promise<void> {
  const targets: ModelPushTarget[] = [
    createZcodePushTarget({ config }),
    createDshPushTarget({ config }),
  ];
  if (targetOption !== undefined) {
    const known = targets.map((target) => target.id);
    for (const id of [...new Set(targetOption.split(",").map((value) => value.trim().toLowerCase()).filter(Boolean))]) {
      if (!known.includes(id)) throw new Error(`unknown --push target "${id}"; available targets: ${known.join(", ")}`);
    }
  }
  const paths = resolvePaths();
  const configStat = fs.statSync(paths.gatewayConfig, { bigint: true });
  const { entries, failures } = await collectAdapterModels(config, {}, { refresh: false });
  if (entries.length === 0) {
    throw new Error(
      "model push aborted; no local adapter models to push"
      + " (enable an adapter via config --zcode on / --codebuddy on / … and refresh its catalog first)",
    );
  }
  const input = dependencies.input ?? process.stdin;
  const output = dependencies.output ?? process.stdout;
  if (!input.isTTY || !output.isTTY) {
    throw new Error(
      "models --push requires an interactive terminal to confirm the model list"
      + " (push exclusions are restored; new models are selected; press Enter to push)",
    );
  }
  const savedExclusions: unknown = config.latestPushExcludedModels;
  const validExclusions = Array.isArray(savedExclusions)
    && savedExclusions.every((slug): slug is string => typeof slug === "string" && slug.trim().length > 0);
  if (savedExclusions !== undefined && !validExclusions) {
    console.warn("WARNING: Invalid latestPushExcludedModels in config.json; all available models are preselected.");
  }
  const pushExcludedSet = new Set<string>(validExclusions ? savedExclusions : []);
  if (savedExclusions === undefined) {
    const defaults = compileModelFilter(config.excludedModels);
    for (const model of entries) {
      if (defaults.isExcluded(model.slug)) pushExcludedSet.add(model.slug);
    }
  }
  const selectedSlugs = await chooseModels({
    availableModels: entries,
    currentSelection: entries.filter((model) => !pushExcludedSet.has(model.slug)).map((model) => model.slug),
    requireNonEmpty: true,
    input,
    output,
    title: "Local plugin models - space toggles, Enter pushes",
  });
  const selectedSet = new Set(selectedSlugs);
  const availableSet = new Set(entries.map((model) => model.slug));
  // 暂时不可用的模型不参与本次编辑，保留原推送排除偏好。
  const latestPushExcludedModels = [
    ...[...pushExcludedSet].filter((slug) => !availableSet.has(slug)),
    ...entries.filter((model) => !selectedSet.has(model.slug)).map((model) => model.slug),
  ];
  // 不重读配置；通过文件元数据拦截交互期间的修改，再备份并原子保存。
  const latestStat = fs.statSync(paths.gatewayConfig, { bigint: true });
  if (latestStat.ino !== configStat.ino || latestStat.size !== configStat.size
    || latestStat.mtimeNs !== configStat.mtimeNs || latestStat.ctimeNs !== configStat.ctimeNs) {
    throw new Error("Gateway config changed during model selection; rerun models --push to avoid overwriting changes");
  }
  if (savedExclusions === undefined || !validExclusions
    || JSON.stringify(config.latestPushExcludedModels ?? []) !== JSON.stringify(latestPushExcludedModels)) {
    const before = { ...config } as unknown as Record<string, unknown>;
    fs.copyFileSync(paths.gatewayConfig, `${paths.gatewayConfig}.bak-agent-proxy-${Date.now()}-${randomUUID()}`);
    writeGatewayConfig(paths.gatewayConfig, { ...config, latestPushExcludedModels });
    config.latestPushExcludedModels = latestPushExcludedModels;
    recordConfigAudit("models --push", config, before, paths);
  }
  await pushModelsToTargets({
    targetOption,
    entries: entries.filter((model) => selectedSet.has(model.slug)),
    failures,
    config,
    targets,
  });
}

async function models(options: CliOptions): Promise<void> {
  const restartCodex = options["restart-codex"] === true;
  // 模型更新只消费已保存的模式，模式切换由 config 负责。
  const selector = stringOption(options, "select");
  const modelMergeJson = stringOption(options, "model-merge-json");
  const paths = resolvePaths();
  if (!fs.existsSync(paths.gatewayConfig)) throw new Error("Gateway is not installed");
  // 模型目录通过插件注册层应用缺省开关；保留原始字段，保存勾选时不写回隐式默认值。
  const config = loadGatewayConfig(paths.gatewayConfig, false);
  const auditBefore: Record<string, unknown> = { ...config } as unknown as Record<string, unknown>;
  const upstreamOnly = config.upstreamOnly === true;
  if (modelMergeJson) config.modelMergeJson = modelMergeJson;
  const currentSelection = configuredSelectedModels(paths, config);
  // --push 不与任何现有 flag 互斥：一律在前置操作成功落盘后最后执行。
  const pushDeferred = async (): Promise<void> => {
    if (options.push !== undefined) {
      await runModelsPush(options.push === true ? undefined : String(options.push), config);
    }
  };

  if (options.exclude !== undefined) {
    if (options.sync === true) throw new Error("--exclude cannot be combined with --sync");
    // --upstream-only 与 --model-merge-json 已被 runCli 的前置守卫拒绝（要求 --sync）；
    // --select 语义属于上游模型选择，与排除规则无关，显式拒绝避免静默忽略。
    if (options.select !== undefined) throw new Error("--select cannot be combined with --exclude");
    await excludeModels(paths, config, options.exclude as true | string, restartCodex);
    await pushDeferred();
    return;
  }

  if (options.sync !== true) {
    // --push 单独使用时不再先打印只读清单（Selected/Active/Excluded 三段）：
    // 勾选列表本身就是当前可用目录过滤一次后的可选项，直接进入选择。
    if (options.push === undefined) {
      printCurrentModels(config, currentSelection);
      await printCompatibleModels(config);
    }
    await pushDeferred();
    return;
  }

  // 手动模式（install --manual-codex-config）下 config.toml 属于用户：目录统一经网关
  // /models 提供，不再写 model_catalog_json；若用户残留该键，收尾时给出移除指引。
  const manualCodexConfig = fs.existsSync(paths.stateFile)
    && !isCodexConfigManaged(loadJson<InstallState>(paths.stateFile));

  const source = fs.existsSync(paths.configToml) ? fs.readFileSync(paths.configToml, "utf8") : "";
  // 同步前先拒绝非受管 model_catalog_json，避免后续模型覆盖文件下载产生半更新；
  // 手动模式对 config.toml 只读，守卫与改写一并跳过。
  if (!manualCodexConfig) {
    applyModelCatalogToml(source, upstreamOnly && config.codexStaticCatalog === true, paths, managedRuntimeCatalogFiles(paths));
  }
  const { modelsConfigFile, rules } = await loadModelOverrideRules(paths, config, Boolean(modelMergeJson));
  const selectNone = isSelectNone(selector);
  const proxyCatalog: ModelCatalog = selectNone
    ? { models: [] }
    : await fetchUpstreamCatalog(
      config.upstreamBaseUrl,
      readApiKey(isLoopbackUrl(config.upstreamBaseUrl)),
      configuredUpstreamType(config),
      upstreamClientVersion(paths, configuredUpstreamType(config)),
      newapiCatalogOptions(configuredUpstreamType(config), rules),
    );
  let selectedModels: string[];
  if (selectNone) {
    selectedModels = [];
    console.log(`${upstreamLabel(config)} model catalog fetch skipped by --select none.`);
  } else {
    console.log(`${upstreamLabel(config)} authentication verified; ${proxyCatalog.models.length} models found.`);
    selectedModels = await chooseModels({
      availableModels: proxyCatalog.models,
      currentSelection,
      selector,
      requireNonEmpty: false,
    });
  }
  const selectedProxyModels = proxyCatalog.models.filter((model) => selectedModels.includes(model.slug));
  const { result, catalogUpdate } = await withModelFileRollback(paths, configuredCatalogFile(paths, config), async () => {
    const result = await rebuildCatalog(paths, config, selectedProxyModels, modelsConfigFile);
    config.selectedModels = selectedModels;
    writeGatewayConfig(paths.gatewayConfig, config);
    if (fs.existsSync(paths.stateFile)) {
      const state = loadJson<InstallState>(paths.stateFile);
      state.config = config;
      writeJson(paths.stateFile, state);
    }
    const catalogUpdate = await updateCodexModelCatalog(paths, config, {}, { refreshAdapters: true });
    return { result, catalogUpdate };
  });
  recordConfigAudit("models --sync", config, auditBefore, paths);
  if (!upstreamOnly) invalidateModelsCache(paths.modelsCacheFile);
  const reloaded = await reloadGatewayModels(paths, config);
  console.log(reloaded.loaded ? "Gateway model configuration reloaded." : "Models saved; the gateway will load them when started.");
  console.log(upstreamOnly
    ? `Static catalog synced: ${catalogUpdate.count} models.`
    : `CPA catalog synced for dynamic split routing: ${result.proxyCount} selected models.`);
  printCurrentModels(config, selectedModels);
  if (!restartCodex) {
    if (upstreamOnly) {
      console.log("Upstream-only catalog configured; restart Codex to load it, or rerun with --restart-codex.");

    } else {
      console.log("Dynamic catalog synced; Codex refreshes /models periodically, but the current model picker may require --restart-codex.");
    }
  } else {
    await refreshCodexAppServer();
  }
  await pushDeferred();
}

async function status(): Promise<void> {
  const paths = resolvePaths();
  const installed = fs.existsSync(paths.stateFile);
  const config = fs.existsSync(paths.gatewayConfig) ? loadGatewayConfig(paths.gatewayConfig) : undefined;
  // 探测兼顾 plist 内的真实 Label：收养后未重装的安装，任务仍加载在旧 label 下。
  const service = process.platform === "darwin"
    ? launchAgentStatus(gatewayServiceLabel(paths.instanceSuffix))
      ?? (fs.existsSync(paths.launchAgent)
        ? launchAgentStatus(plistServiceLabel(fs.readFileSync(paths.launchAgent, "utf8"), gatewayServiceLabel(paths.instanceSuffix)))
        : null)
    : null;
  const source = fs.existsSync(paths.configToml) ? fs.readFileSync(paths.configToml, "utf8") : "";
  const configuredBaseUrl = readRootTomlString(source, "openai_base_url");
  const configuredCatalog = readRootTomlString(source, "model_catalog_json");
  const configuredRealtimeWsBaseUrl = readRootTomlString(source, "experimental_realtime_ws_base_url");
  const configuredRealtimeWebrtcCallBaseUrl = readRootTomlString(
    source,
    "experimental_realtime_webrtc_call_base_url",
  );
  let health = "unreachable";
  // 未安装时无从谈及托管，输出 null 与 installed:false 对齐。
  let codexConfigManaged: boolean | null = null;
  if (installed) {
    const state = loadJson<InstallState>(paths.stateFile);
    codexConfigManaged = isCodexConfigManaged(state);
    const healthConfig = config ?? state.config;
    try {
      const response = await fetch(`http://${healthConfig.host}:${healthConfig.port}/healthz`);
      assertHealthyInstance(response, instanceMarker(paths.runtimeHome));
      health = "ok";
    } catch {}
  }
  console.log(JSON.stringify({
    installed,
    serviceLoaded: Boolean(service),
    health,
    codexConfigManaged,
    openaiBaseUrl: configuredBaseUrl,
    experimentalRealtimeWsBaseUrl: configuredRealtimeWsBaseUrl,
    experimentalRealtimeWebrtcCallBaseUrl: configuredRealtimeWebrtcCallBaseUrl,
    modelCatalogJson: configuredCatalog,
    authJsonModified: false,
    cachedCatalogPath: configuredCatalogFile(paths, config ?? {}),
    cachedCatalogPresent: fs.existsSync(configuredCatalogFile(paths, config ?? {})),
    upstreamOnly: config?.upstreamOnly === true,
    upstreamType: config?.upstreamType ?? "cliproxy",
    codexClientVersion: resolveCodexClientVersion(paths.upstreamModelsCacheFile),
  }, null, 2));
}

function serve(options: CliOptions): void {
  requireBun();
  // runCli 已在同步前建立调用上下文；服务的异步资源继承同一快照，不改变全局环境。
  const paths = resolvePaths();
  const configPath = realPathOrResolve(stringOption(options, "config") || paths.gatewayConfig);
  if (!fs.existsSync(configPath)) throw new Error(`Gateway config not found: ${configPath}`);
  const config = loadGatewayConfig(configPath);
  // 配置即本实例主目录的 config.json：它就是该主目录的生产实例（写 gateway.log、
  // 清自己的 pendingRestart）。--config 指到别处的文件（如主目录里的 test.json）
  // 仍是临时实例：不写进程日志、不动 state。
  const isProductionInstance = configPath === realPathOrResolve(path.join(paths.runtimeHome, "config.json"));
  // 生产实例写本主目录的 gateway.log；--config 指到主目录内其他文件（test.json）的
  // 临时实例输出留在终端，不写进程日志、不动 state。
  const processLog = isProductionInstance
    ? { file: paths.stdoutLog, maxBytes: config.maxGatewayLogBytes ?? 0 }
    : undefined;
  startGateway(
    config,
    loadRealtimeProviderMode(paths.configToml),
    paths.upstreamModelsCacheFile,
    { codexModelsCacheFile: paths.modelsCacheFile },
    processLog,
    { codexModelsCacheFile: paths.modelsCacheFile },
    { codexModelsCacheFile: paths.modelsCacheFile },
    { codexModelsCacheFile: paths.modelsCacheFile },
    { codexModelsCacheFile: paths.modelsCacheFile },
  );
  // 本进程已带着当前配置启动：此前置位的 pendingRestart 已完成使命，清掉它，
  // 避免下一次命令被误补一次重启；临时实例不动生产 state。
  if (isProductionInstance) clearPendingRestart(paths.stateFile);
  // 启动横幅、stderr、配置审计与请求摘要都追加进同一个 gateway.log，启动时检查一次大小，
  // 超限备份并原地清空（copy-truncate，launchd 持有的 fd 不受影响）；运行期每次写入
  // 请求摘要时还会再按同一上限判断一次。
  if (processLog) capGatewayLog(processLog.file, processLog.maxBytes);
}

/** 探测 UI 端口是否已有 Web UI 在服务（端口不通视为未运行；有响应且 ok 才算我们的 UI）。 */
async function fetchWebUi(port: number): Promise<Response | undefined> {
  try {
    return await fetch(`http://127.0.0.1:${port}/ui`, { signal: AbortSignal.timeout(1_000) });
  } catch {
    return undefined;
  }
}

async function isWebUiRunning(port: number): Promise<boolean> {
  const response = await fetchWebUi(port);
  if (!response || !response.ok) return false;
  assertHealthyInstance(response, instanceMarker(resolvePaths().runtimeHome));
  return true;
}

async function waitForWebUi(port: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isWebUiRunning(port)) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Web UI did not come up on port ${port} within ${timeoutMs / 1000}s`);
}

/** Web UI 进程日志：LaunchAgent 的 stdout/stderr 都指向它，体量极小。 */
function webUiLogPath(paths: ResolvedPaths): string {
  return path.join(paths.runtimeHome, "webui.log");
}

/**
 * 前台运行 Web UI 服务：`web` 的后台服务模式与用户面前台启动共用。
 * launchd 停止（bootout）与手动 Ctrl-C 都以 SIGTERM/SIGINT
 * 到达：关停监听后干净退出。openBrowser 为真时打印带令牌的地址并用系统浏览器打开
 * （LaunchAgent 场景为假，避免后台进程拉起浏览器）。
 */
function runWebUiForeground(paths: ResolvedPaths, config: GatewayConfig, openBrowser: boolean): void {
  const ctx = webUiContextForInstance(paths.gatewayConfig, paths);
  const server = startWebUiServer(config, ctx);
  if (!server) throw new Error("Web UI requires a loopback gateway host");
  const shutdown = (): void => {
    server.stop(true);
    process.exit(0);
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  console.log(`web ui listening on ${server.url}ui`);
  if (openBrowser) {
    const url = `http://127.0.0.1:${webUiPort(config)}/ui?token=${encodeURIComponent(ensureUiToken(paths.uiTokenFile))}`;
    console.log(url);
    execFileSync("/usr/bin/open", [url], { stdio: "ignore" });
  }
}

/** 检查网关（未运行则启动）并等待 healthz 就绪；web 命令默认路径的第一步。 */
async function ensureGatewayRunning(paths: ResolvedPaths, config: GatewayConfig): Promise<void> {
  const base = `http://${config.host}:${config.port}`;
  try {
    const response = await fetch(`${base}/healthz`);
    assertHealthyInstance(response, instanceMarker(paths.runtimeHome));
  } catch (error) {
    if (error instanceof InstanceHealthError) throw error;
    startLaunchAgent(paths.launchAgent, gatewayServiceLabel(paths.instanceSuffix));
    await waitForHealth(`${base}/healthz`);
    console.log("Gateway started.");
  }
}

/** 经 LaunchAgent 拉起（或重启后拉起）Web UI，并等待端口就绪。 */
async function startWebUiService(paths: ResolvedPaths, config: GatewayConfig): Promise<void> {
  const resolvedBun = resolveStableBunPath();
  startWebUiLaunchAgent(paths.webUiLaunchAgent, {
    bunPath: resolvedBun.path,
    cliPath: fs.realpathSync(process.argv[1]),
    codexHome: paths.codexHome,
    logPath: webUiLogPath(paths),
    label: webUiServiceLabel(paths.instanceSuffix),
    ...(paths.instanceSuffix ? { runtimeHome: paths.runtimeHome } : {}),
  });
  await waitForWebUi(webUiPort(config));
}

/**
 * web 命令：默认（及 `--start`）前台启动——检查网关（未运行则启动）后在前台运行
 * UI 服务并打开浏览器，Ctrl-C 停止；若 UI 服务已在运行（如 --daemon 拉起的后台
 * 实例），不再报错要求先停，直接打开浏览器。`--daemon` 后台启动——经 LaunchAgent
 * 拉起后打开浏览器，终端立即释放。dev:ui（CODEX_CLIPROXY_UI_DEV=1）复用本命令启动
 * UI API，但 Vite 还要接着占用终端，因此始终走后台路径。
 * 子选项只作用于 UI 服务本身，不动网关：`--status` 查看运行状态，`--stop` 停止，
 * `--restart` 先停再起。
 */
async function webCommand(options: CliOptions): Promise<void> {
  // 模式互斥校验先于平台/安装检查：参数拼错的反馈与运行环境无关。
  const modes = ["start", "daemon", "status", "stop", "restart"].filter((flag) => options[flag] === true);
  if (modes.length > 1) {
    throw new Error(`--${modes[0]} and --${modes[1]} cannot be combined; pick one`);
  }
  // LaunchAgent 复用 web 入口：只运行服务，避免递归后台启动、触碰网关或打开浏览器。
  if (process.env.CODEX_CLIPROXY_UI_SERVICE === "1") {
    requireBun();
    const paths = resolvePaths();
    if (!fs.existsSync(paths.gatewayConfig)) {
      throw new Error(`Gateway config not found: ${paths.gatewayConfig}`);
    }
    const config = loadGatewayConfig(paths.gatewayConfig);
    if (!isLoopbackHost(config.host)) {
      throw new Error(`Web UI requires a loopback gateway host, got ${config.host}`);
    }
    runWebUiForeground(paths, config, false);
    return;
  }
  requireMacOS();
  const paths = resolvePaths();
  if (!fs.existsSync(paths.stateFile)) throw new Error("Gateway is not installed");
  const config = loadGatewayConfig(paths.gatewayConfig);
  if (!isLoopbackHost(config.host)) {
    throw new Error(`Web UI requires a loopback gateway host, got ${config.host}`);
  }
  const uiPort = webUiPort(config);

  if (options.status === true) {
    if (await isWebUiRunning(uiPort)) {
      console.log(`Web UI is running at http://127.0.0.1:${uiPort}/ui`);
    } else {
      console.log("Web UI is not running");
      console.log("Start and open it with: agent-proxy web --daemon");
    }
    return;
  }
  if (options.stop === true) {
    stopLaunchAgent(paths.webUiLaunchAgent);
    console.log("Web UI stopped.");
    return;
  }
  if (options.restart === true) {
    // 纯重启：不重写 plist——启动定义只在 install / web --daemon 写入。已加载则按当前
    // 定义 kickstart，未加载则从磁盘 plist 拉起（缺失时报「未安装」）。
    restartLaunchAgent(paths.webUiLaunchAgent, webUiServiceLabel(paths.instanceSuffix));
    await waitForWebUi(uiPort);
    console.log(`Web UI restarted at http://127.0.0.1:${uiPort}/ui`);
    return;
  }

  await ensureGatewayRunning(paths, config);
  const devMode = process.env.CODEX_CLIPROXY_UI_DEV === "1";
  // dev:ui 需要命令返回让 Vite 接管终端，一律走 LaunchAgent 后台路径。
  if (options.daemon === true || devMode) {
    if (!(await isWebUiRunning(uiPort))) {
      await startWebUiService(paths, config);
      console.log("Web UI started.");
    }
    if (devMode) {
      console.log(`Web UI API is ready at http://127.0.0.1:${uiPort}/ui/api`);
      return;
    }
  } else if (await isWebUiRunning(uiPort)) {
    // 服务已在运行（多半是 --daemon 拉起的）：对用户而言目标就是打开面板，
    // 已可用即直接落到下方打开浏览器，不要求先 --stop 再重跑。
    console.log("Web UI is already running.");
  } else {
    runWebUiForeground(paths, config, true);
    return;
  }
  const url = `http://127.0.0.1:${uiPort}/ui?token=${encodeURIComponent(ensureUiToken(paths.uiTokenFile))}`;
  console.log(url);
  execFileSync("/usr/bin/open", [url], { stdio: "ignore" });
}

/** on/off 参数统一解析；大小写不敏感，缺值或非法值都在这里报错。 */
function onOffValue(options: CliOptions, key: string): boolean | undefined {
  const value = options[key];
  if (value === undefined) return undefined;
  if (value === true) throw new Error(`--${key} requires on or off`);
  const normalized = String(value).toLowerCase();
  if (normalized !== "on" && normalized !== "off") {
    throw new Error(`--${key} expects on or off, got "${value}"`);
  }
  return normalized === "on";
}

export interface CodebuddyAccountSwitchDependencies {
  /** 认证目录；缺省取平台默认目录。 */
  authDirectory?: string;
  /** 是否交互终端；缺省要求 stdin 与 stdout 都是 TTY（箭头菜单依赖 raw mode 与 ANSI 重绘）。 */
  interactive?: boolean;
  /** 按键源；缺省打开 raw mode 从 stdin 读取。 */
  keySource?: SelectKeySource;
  /** 当前配置的 codebuddyAccount（按地域对象或历史单值字符串）；菜单据此标出各地域的
   * 当前选择。缺省视为两地 auto。 */
  currentAccount?: CodebuddyAccountConfig;
}

const CODEBUDDY_REGION_NAMES: Record<CodebuddyAccountRegion, string> = { cn: "CN", intl: "Intl" };

/** `codebuddy --switch` 里对一个地域的确认选择：值即写入配置的选择值。 */
export interface CodebuddyAccountChoice {
  region: CodebuddyAccountRegion;
  /** 写入配置的选择值："auto" 或账号选择值（`profile:uid`，无 uid 登录为 .info 文件名）。 */
  account: string;
}

/** 某个地域的一页账号菜单。 */
interface AccountMenuPage {
  region: CodebuddyAccountRegion;
  items: AccountMenuItem[];
}

/** 账号菜单项：一页里的一条可选目标（auto 或具体登录）。 */
interface AccountMenuItem {
  /** 写入配置的选择值："auto" 或账号选择值。 */
  value: string;
  label: string;
  /** 是否为该地域当前的生效选择。 */
  current: boolean;
  /** 是否可用光标选中；损坏登录只展示不可选。 */
  selectable: boolean;
}

/**
 * 箭头菜单按地域选择 CodeBuddy/WorkBuddy 账号（顶层 `codebuddy --switch` 的交互部分；
 * config 只管开关）。一次会话依次为每个有登录的地域各出一页（国内 CN 在前、国际 Intl
 * 在后）：光标停在该地域当前的生效选择上，回车即保持不变，改选后回车进入下一页；最后
 * 一页确认后返回全部地域的选择，由调用方统一写盘、只重启一次。每页的 auto 项标出它此刻
 * 在该地域命中的登录；该登录不再单独列出（选它与选 auto 等价，而 auto 还能随客户端切换
 * 账号自动跟随），除非它是当前显式锁定的账号。当前锁定的账号已不在登录列表（登出）时
 * 补一条「保持现状」项并让光标停在那里，直接回车不会把这个地域改写成 auto。
 * 任一页 Esc/q/Ctrl-C/EOF 取消整次会话并返回 undefined（包括此前各页已确认的选择），
 * 绝不写配置。非交互终端抛错；不做选择时网关缺省即 auto。
 */
export async function promptCodebuddyAccountSelection(
  dependencies: CodebuddyAccountSwitchDependencies = {},
): Promise<CodebuddyAccountChoice[] | undefined> {
  const interactive = dependencies.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!interactive) {
    throw new Error(
      "account switch requires an interactive terminal (arrow-key menu); without a selection the gateway keeps auto (most recently refreshed login)",
    );
  }
  const authDirectory = dependencies.authDirectory ?? defaultAuthDirectory();
  const entries = listCodebuddyAccounts(authDirectory);
  if (entries.length === 0) {
    console.log("No CodeBuddy/WorkBuddy logins found (.info); sign in at the desktop app or CLI first.");
    return undefined;
  }
  // 各地域 auto 此刻命中的登录（按该地域 auto 规则，不看当前配置）折进该地域的 auto 项。
  const autoFiles = resolveCodebuddyAutoFiles(authDirectory);
  const current = codebuddyRegionAccounts(authDirectory, dependencies.currentAccount);
  const pages: AccountMenuPage[] = [];
  for (const region of ["cn", "intl"] as const) {
    const regionEntries = entries.filter((entry) => entry.region === region);
    if (regionEntries.length === 0) continue;
    const items: AccountMenuItem[] = [];
    const autoEntry = regionEntries.find((entry) => entry.file === autoFiles[region]);
    items.push({
      value: "auto",
      label: autoEntry ? `Auto(${autoEntry.label})` : "Auto",
      current: current[region] === "auto",
      selectable: true,
    });
    for (const entry of regionEntries) {
      // 锁定值 = 账号选择值（`cn-cli:<uid>`，无 uid 登录退回文件名）。auto 命中的登录
      // 不再单独可选；当前显式锁定它的地域仍保持可选（可重新选中它）。
      if (entry.file === autoFiles[region] && current[region] !== entry.value) continue;
      items.push({
        value: entry.value,
        label: entry.broken ? `${entry.label} (unusable)` : entry.label,
        current: current[region] === entry.value,
        selectable: !entry.broken,
      });
    }
    // 当前锁定的账号已不在登录列表（登出）：补一条「保持现状」项并让光标停在它上面，
    // 保证当前选择可见，直接回车也不会把这个地域改写成 auto（运行期仍回退 auto，账号
    // 重新登录后恢复锁定）。
    if (current[region] !== "auto" && !regionEntries.some((entry) => entry.value === current[region])) {
      items.push({
        value: current[region],
        label: `${current[region]} (login not found; falls back to auto)`,
        current: true,
        selectable: true,
      });
    }
    pages.push({ region, items });
  }
  // 无法判定地域的损坏登录进不了任何地域的菜单：单独列一行只读提示，保证损坏文件仍可见。
  const unreadable = entries.filter((entry) => entry.region === undefined);
  if (unreadable.length > 0) {
    console.log(`Unreadable logins (not selectable): ${unreadable.map((entry) => `${entry.label} (unusable)`).join(", ")}`);
  }
  const keySource = dependencies.keySource ?? openRawKeySource();
  process.stdout.write("\x1b[?25l");
  try {
    const choices: CodebuddyAccountChoice[] = [];
    for (const [index, page] of pages.entries()) {
      const following = pages.slice(index + 1).map((next) => CODEBUDDY_REGION_NAMES[next.region]);
      console.log(`Select the CodeBuddy/WorkBuddy account for ${CODEBUDDY_REGION_NAMES[page.region]}`
        + `${pages.length === 1 ? "" : ` (step ${index + 1} of ${pages.length})`} (* = current):`);
      // 光标停在该地域当前的生效选择上：直接回车即保持不变。
      let cursor = Math.max(0, page.items.findIndex((item) => item.current && item.selectable));
      // 整块重绘：上移 N 行后逐行擦除再写，列表不随按键滚屏；下一页接在上一页下方。
      const render = (redraw: boolean): void => {
        const lines = page.items.map((item, at) => `${at === cursor ? ">" : " "} ${item.current ? "*" : " "}${item.label}`);
        lines.push(following.length === 0
          ? "  ↑/↓ move · Enter confirm and save · Esc cancel (nothing saved)"
          : `  ↑/↓ move · Enter confirm (next: ${following.join(", ")}) · Esc cancel (nothing saved)`);
        process.stdout.write(`${redraw ? `\x1b[${lines.length}A` : ""}${lines.map((line) => `\x1b[2K${line}\n`).join("")}`);
      };
      render(false);
      for (;;) {
        const key = await keySource.read();
        if (key === "cancel") return undefined;
        if (key === "enter") {
          const item = page.items[cursor];
          if (item === undefined) continue;
          choices.push({ region: page.region, account: item.value });
          break;
        }
        if (key !== "up" && key !== "down") continue;
        // 到顶/到底停住不环绕。
        const next = cursor + (key === "up" ? -1 : 1);
        if (next < 0 || next >= page.items.length) continue;
        cursor = next;
        render(true);
      }
    }
    return choices;
  } finally {
    process.stdout.write("\x1b[?25h");
    keySource.close();
  }
}

function codebuddyAccountApplied(region: CodebuddyAccountRegion, account: string): string {
  return account === "auto"
    ? `CodeBuddy ${CODEBUDDY_REGION_NAMES[region]} account set to auto (follows the most recently refreshed ${region} login).`
    : `CodeBuddy ${CODEBUDDY_REGION_NAMES[region]} account locked to ${account}.`;
}

/**
 * config 选项写盘的共享收尾（`config` 命令与 `codebuddy --switch` 共用）：组合校验
 * 先于写盘（保留原配置与运行中的服务）、同步 state.config、落审计、按需失效模型目录
 * 缓存、打印变更摘要并重启网关。
 */
async function writeConfigAndRestart(
  paths: ResolvedPaths,
  config: GatewayConfig,
  auditBefore: Record<string, unknown>,
  command: string,
  applied: string[],
  options: { invalidateModels?: boolean; logDirLine?: string; reloadModels?: boolean; modelDependencies?: ModelCatalogDependencies } = {},
): Promise<void> {
  // 与 Web UI 同一规则：组合校验先于写盘与重启，失败时保留原配置和运行中的服务
  // （否则保存成功、新进程却被 validate*Config 拒绝启动，网关直接不可用）。
  validateConfiguredPlugins(config);
  const persist = async (): Promise<void> => {
    writeGatewayConfig(paths.gatewayConfig, config);
    if (fs.existsSync(paths.stateFile)) {
      const state = loadJson<InstallState>(paths.stateFile);
      state.config = config;
      writeJson(paths.stateFile, state);
    }
    if (options.reloadModels) await updateCodexModelCatalog(paths, config, options.modelDependencies);
  };
  if (options.reloadModels) await withModelFileRollback(paths, configuredCatalogFile(paths, config), persist);
  else await persist();
  recordConfigAudit(command, config, auditBefore, paths);
  if (options.invalidateModels) invalidateModelsCache(paths.modelsCacheFile);
  for (const line of applied) console.log(line);
  if (options.logDirLine) console.log(options.logDirLine);
  if (options.reloadModels) {
    const result = await reloadGatewayModels(paths, config);
    console.log(result.loaded ? "Gateway model configuration reloaded." : "Models saved; the gateway will load them when started.");
    return;
  }
  if (fs.existsSync(paths.launchAgent)) {
    await restartGatewayOnce(paths, config);
    console.log("Gateway restarted to apply the new configuration.");
  } else {
    console.log("Gateway LaunchAgent is not installed; configuration saved without restart.");
  }
}

/**
 * config 命令：无参数只打印当前设置；传入任何配置项时都写盘并重启网关，
 * 让运行中的进程重新加载完整配置，不对比目标值是否已匹配。config 只管开关与
 * 日志项；CodeBuddy 账号选择只在 `codebuddy --switch`（缺省即 auto）。
 */
async function configCommand(options: CliOptions): Promise<void> {
  const upstreamOnlyTarget = onOffValue(options, "upstream-only");
  const codexStaticCatalogTarget = onOffValue(options, "codex-static-catalog");
  const restartCodex = options["restart-codex"] === true;
  const zcodeTarget = onOffValue(options, "zcode");
  const codebuddyTarget = onOffValue(options, "codebuddy");
  const qoderTarget = onOffValue(options, "qoder");
  const agyTarget = onOffValue(options, "agy");
  const opencodeZenTarget = onOffValue(options, "opencode-zen");
  const logTarget = onOffValue(options, "log");
  const debugTarget = onOffValue(options, "debug");
  const maxLogsOption = stringOption(options, "max-request-logs");
  const maxLogSizeOption = stringOption(options, "max-log-size");
  const paths = resolvePaths();
  if (!fs.existsSync(paths.gatewayConfig)) throw new Error("Gateway is not installed");
  const config = loadGatewayConfig(paths.gatewayConfig);
  const auditBefore: Record<string, unknown> = { ...config } as unknown as Record<string, unknown>;

  if (upstreamOnlyTarget === undefined && codexStaticCatalogTarget === undefined && zcodeTarget === undefined && codebuddyTarget === undefined && qoderTarget === undefined && agyTarget === undefined && opencodeZenTarget === undefined && logTarget === undefined && debugTarget === undefined && maxLogsOption === undefined && maxLogSizeOption === undefined) {
    const zcodeActive = agentConfigEnabled(config, "zcode");
    const codebuddyActive = agentConfigEnabled(config, "codebuddy");
    const qoderActive = agentConfigEnabled(config, "qoder");
    const agyActive = agentConfigEnabled(config, "agy");
    const opencodeZenActive = agentConfigEnabled(config, "opencodeZen");
    console.log(JSON.stringify({
      upstreamOnly: config.upstreamOnly === true,
      codexStaticCatalog: config.codexStaticCatalog === true,
      zcode: zcodeActive,
      ...(config.zcode === true && !zcodeActive ? { zcodeConfigured: true } : {}),
      codebuddy: codebuddyActive,
      ...(config.codebuddy === true && !codebuddyActive ? { codebuddyConfigured: true } : {}),
      // 各地域的凭据选择（命令前置同步已把历史单值字符串升级为按地域对象；缺省即
      // 两地 auto）。
      codebuddyAccount: config.codebuddyAccount ?? { cn: "auto", intl: "auto" },
      qoder: qoderActive,
      ...(config.qoder === true && !qoderActive ? { qoderConfigured: true } : {}),
      agy: agyActive,
      ...(config.agy === true && !agyActive ? { agyConfigured: true } : {}),
      opencodeZen: opencodeZenActive,
      ...(config.opencodeZen === true && !opencodeZenActive ? { opencodeZenConfigured: true } : {}),
      requestLogging: config.requestLogging === true,
      debug: config.debug === true,
      logDir: requestLogDir(paths),
      maxRequestLogs: config.maxRequestLogs ?? 0,
      maxGatewayLogBytes: config.maxGatewayLogBytes ?? 0,
      catalogPath: configuredCatalogFile(paths, config),
      selectedModels: Array.isArray(config.selectedModels) ? config.selectedModels.length : 0,
      // 排除规则条数少且就是观测对象本身，直接回显规则（selectedModels 可能上百条才折成计数）。
      excludedModels: Array.isArray(config.excludedModels) ? config.excludedModels : [],
    }, null, 2));
    return;
  }

  requireMacOS();
  const applied: string[] = [];
  if (upstreamOnlyTarget !== undefined) {
    config.upstreamOnly = upstreamOnlyTarget;
    applied.push(`Default upstream-only routing ${upstreamOnlyTarget ? "enabled" : "disabled"}.`);
  }
  if (codexStaticCatalogTarget !== undefined) {
    config.codexStaticCatalog = codexStaticCatalogTarget;
    applied.push(`Codex static catalog loading ${codexStaticCatalogTarget ? "enabled" : "disabled"}.`);
  }
  const managesCodex = !fs.existsSync(paths.stateFile) || isCodexConfigManaged(loadJson<InstallState>(paths.stateFile));
  if (managesCodex) {
    const source = fs.existsSync(paths.configToml) ? fs.readFileSync(paths.configToml, "utf8") : "";
    applyModelCatalogToml(source, config.upstreamOnly === true && config.codexStaticCatalog === true, paths, managedRuntimeCatalogFiles(paths));
  }
  if (zcodeTarget !== undefined) {
    config.zcode = zcodeTarget;
    applied.push(`ZCode compatibility ${zcodeTarget ? "enabled" : "disabled"}.`);
  }
  if (codebuddyTarget !== undefined) {
    config.codebuddy = codebuddyTarget;
    applied.push(`CodeBuddy compatibility ${codebuddyTarget ? "enabled" : "disabled"}.`);
  }
  if (qoderTarget !== undefined) {
    config.qoder = qoderTarget;
    applied.push(`Qoder compatibility ${qoderTarget ? "enabled" : "disabled"}.`);
  }
  if (agyTarget !== undefined) {
    config.agy = agyTarget;
    applied.push(`Antigravity compatibility ${agyTarget ? "enabled" : "disabled"}.`);
  }
  if (opencodeZenTarget !== undefined) {
    config.opencodeZen = opencodeZenTarget;
    applied.push(`OpenCode Zen compatibility ${opencodeZenTarget ? "enabled" : "disabled"}.`);
  }
  if (maxLogsOption !== undefined) {
    config.maxRequestLogs = parseMaxRequestLogs(maxLogsOption);
    applied.push(`Max log files per group set to ${
      config.maxRequestLogs === 0 ? "unlimited" : config.maxRequestLogs
    }.`);
  }
  if (maxLogSizeOption !== undefined) {
    config.maxGatewayLogBytes = parseMaxLogSize(maxLogSizeOption);
    applied.push(`Gateway log size cap set to ${
      config.maxGatewayLogBytes === 0 ? "unlimited" : bytes.format(config.maxGatewayLogBytes)
    }.`);
  }
  if (logTarget !== undefined) {
    config.requestLogging = logTarget;
    applied.push(`Request logging ${logTarget ? "enabled" : "disabled"}.`);
  }
  if (debugTarget !== undefined) {
    config.debug = debugTarget;
    applied.push(`Debug dump ${debugTarget ? "enabled" : "disabled"} `
      + `(upstream error request bodies go to: ${requestLogDir(paths)}).`);
  }
  const previousConfig = fs.readFileSync(paths.gatewayConfig, "utf8");
  const previousState = fs.existsSync(paths.stateFile) ? fs.readFileSync(paths.stateFile, "utf8") : undefined;
  try {
    await withModelFileRollback(paths, configuredCatalogFile(paths, config), async () => {
      await writeConfigAndRestart(paths, config, auditBefore, "config", applied, {
        // 动态模式失效客户端缓存；静态模式等待启动刷新完成后发布合成文件。
        invalidateModels: config.upstreamOnly !== true && (upstreamOnlyTarget !== undefined || zcodeTarget !== undefined || codebuddyTarget !== undefined
          || qoderTarget !== undefined || agyTarget !== undefined || opencodeZenTarget !== undefined),
        logDirLine: logTarget ? `Request logs will be written to: ${requestLogDir(paths)}` : undefined,
      });
      const changesModels = upstreamOnlyTarget !== undefined || codexStaticCatalogTarget !== undefined || zcodeTarget !== undefined
        || codebuddyTarget !== undefined || qoderTarget !== undefined || agyTarget !== undefined || opencodeZenTarget !== undefined;
      if (changesModels) {
        await updateCodexModelCatalog(paths, config, {}, { refreshAdapters: !fs.existsSync(paths.launchAgent) });
      }
    });
  } catch (error) {
    // 新配置未能生成可用目录时恢复旧配置，并补偿已经进行的服务重启。
    atomicWrite(paths.gatewayConfig, previousConfig);
    if (previousState !== undefined) atomicWrite(paths.stateFile, previousState);
    if (fs.existsSync(paths.launchAgent)) {
      try { await restartGatewayOnce(paths, loadGatewayConfig(paths.gatewayConfig)); }
      catch { console.error("Previous configuration restored; gateway restart is pending. Run agent-proxy restart."); }
    }
    throw error;
  }
  if (restartCodex) await refreshCodexAppServer();
}

/**
 * 顶层 `codebuddy --switch`：CodeBuddy 账号选择的唯一入口（config 只管开关），按地域
 * 分别选择。一次会话依次确认每个有登录的地域，全部确认后复用 config 的写盘管线
 * （校验→写盘→state 同步→审计→失效目录缓存→重启）一次写盘、只重启一次。
 * 取消、各地域的选择都未变或非交互终端都不写配置；缺省即 auto。
 * dependencies 供测试注入按键源与认证目录。
 */
export async function codebuddyCommand(dependencies: CodebuddyAccountSwitchDependencies = {}): Promise<void> {
  requireMacOS();
  const paths = resolvePaths();
  if (!fs.existsSync(paths.gatewayConfig)) throw new Error("Gateway is not installed");
  const config = loadGatewayConfig(paths.gatewayConfig);
  const auditBefore: Record<string, unknown> = { ...config } as unknown as Record<string, unknown>;
  // 菜单与写盘共用同一认证目录与「各地域生效选择」：历史单值字符串在此按账号归属
  // 地域归位（锁定的账号归入它的地域，另一地域 auto），写盘时随之落成按地域对象。
  const authDirectory = dependencies.authDirectory ?? defaultAuthDirectory(paths.home);
  const current = codebuddyRegionAccounts(authDirectory, config.codebuddyAccount);
  const choices = await promptCodebuddyAccountSelection({
    ...dependencies, authDirectory, currentAccount: config.codebuddyAccount,
  });
  if (choices === undefined) {
    console.log("CodeBuddy account switch cancelled; no account change was saved.");
    return;
  }
  // 缺省值与显式 auto 等价；一次会话可以同时改多个地域，但只有实际选择值变化的地域才算变更。
  const changed = choices.filter(({ region, account }) => account !== current[region]);
  if (changed.length === 0) {
    console.log("CodeBuddy account unchanged; nothing to save.");
    return;
  }
  // 只改这次确认变化的地域，其余地域保持各自的生效选择；全部改动一次落盘。
  config.codebuddyAccount = {
    ...current,
    ...Object.fromEntries(changed.map(({ region, account }) => [region, account])),
  };
  await writeConfigAndRestart(paths, config, auditBefore, "codebuddy --switch",
    changed.map(({ region, account }) => codebuddyAccountApplied(region, account)), { invalidateModels: true });
}

async function controlGateway(
  action: "start" | "stop" | "restart",
  restartCodex = false,
): Promise<void> {
  requireMacOS();
  const paths = resolvePaths();
  if (!fs.existsSync(paths.stateFile)) throw new Error("Gateway is not installed");

  if (action === "stop") {
    stopLaunchAgent(paths.launchAgent);
    // Web UI 是独立服务：网关停止时一并回收（未安装时 bootout 静默忽略）。
    stopLaunchAgent(paths.webUiLaunchAgent);
    console.log("Gateway stopped.");
    return;
  }

  const config = loadGatewayConfig(paths.gatewayConfig);
  if (action === "start") {
    startLaunchAgent(paths.launchAgent, gatewayServiceLabel(paths.instanceSuffix));
  } else {
    const source = fs.existsSync(paths.configToml) ? fs.readFileSync(paths.configToml, "utf8") : "";
    const gatewayBaseUrl = `http://${config.host}:${config.port}${MOUNT_PATH}`;
    const state = loadJson<InstallState>(paths.stateFile);
    if (isCodexConfigManaged(state)) {
      const patchedToml = managedCodexServiceToml(source, gatewayBaseUrl);
      if (patchedToml !== source) atomicWrite(paths.configToml, patchedToml);
      if (hash(source) === state.installedConfigHash) state.installedConfigHash = hash(patchedToml);
    } else {
      // 手动模式不补写受管键；本应补写（服务键与网关地址不一致）时以 warning + 期望值告知。
      const drifted = MANAGED_CONFIG_KEYS
        .filter((key) => key !== "model_catalog_json")
        .filter((key) => readRootTomlString(source, key) !== gatewayBaseUrl);
      if (drifted.length > 0) {
        console.log("WARNING: manual codex config mode: these keys in ~/.codex/config.toml do not point at the gateway:");
        for (const key of drifted) console.log(`  ${key} = "${gatewayBaseUrl}"`);
      }
    }
    state.gatewayBaseUrl = gatewayBaseUrl;
    state.config = config;
    writeJson(paths.stateFile, state);
    await restartGatewayOnce(paths, config);
  }

  if (action === "start") await waitForHealth(`http://${config.host}:${config.port}/healthz`);
  console.log(`Gateway ${action === "start" ? "started" : "restarted"}.`);
  if (restartCodex) await refreshCodexAppServer();
}

/**
 * 校验共享的 ~/.codex/config.toml 仍归本实例管理：优先看所有权声明文件；
 * 声明缺失时退回内容比对——现值仍是本实例记录的 gatewayBaseUrl 或本次待替换的
 * 旧地址才算自有。认不出的值一律不覆盖，与 applyModelCatalogToml 的 unmanaged
 * 守卫同一原则，避免已交还客户端的实例改写接管实例的地址。
 */
function ownsManagedCodexConfig(paths: ResolvedPaths, state: InstallState, legacyBaseUrl: string): boolean {
  const owner = codexOwnerRuntimeHome(paths);
  if (owner !== undefined) return owner === realPathOrResolve(paths.runtimeHome);
  if (!fs.existsSync(paths.configToml)) return false;
  const currentUrl = readRootTomlString(fs.readFileSync(paths.configToml, "utf8"), "openai_base_url");
  return currentUrl === state.gatewayBaseUrl || currentUrl === legacyBaseUrl;
}

export function syncGatewayConfigFile(paths: ResolvedPaths, configFile = paths.gatewayConfig): void {
  if (!fs.existsSync(configFile)) return;
  // 临时替代配置与同目录的受管 config.json 不能共享安装状态。
  const managesState = realPathOrResolve(configFile) === realPathOrResolve(path.join(paths.runtimeHome, "config.json"));

  const raw = loadJson<unknown>(configFile);
  if (!isJsonObject(raw)) throw new Error(`Gateway config must be a JSON object: ${configFile}`);
  const before = structuredClone(raw);
  const current = migrateLegacyConfig(raw) as unknown as GatewayConfig;
  const explicitChanges: ConfigChange[] = [];
  let dirty = false;
  // websocket 开关已移除：CPA WebSocket 由上游按请求判断，老配置里的残留键一并清理。
  if ("websocket" in current) {
    explicitChanges.push({
      field: "websocket (removed)",
      before: (current as unknown as Record<string, unknown>).websocket ?? null,
      after: null,
    });
    delete (current as unknown as Record<string, unknown>).websocket;
    dirty = true;
  }
  // 历史字段更名（见 LEGACY_FIELD_MIGRATIONS）：读取时已补齐新键（loadGatewayConfig），
  // 这里移除旧键并记录审计，让配置文件只保留受管的新字段。
  for (const { old: oldKey, next: newKey } of LEGACY_FIELD_MIGRATIONS) {
    if (oldKey in current) {
      const record = current as unknown as Record<string, unknown>;
      explicitChanges.push({
        field: `${oldKey} -> ${newKey}`,
        before: record[oldKey] ?? null,
        after: record[newKey] ?? null,
      });
      delete record[oldKey];
      dirty = true;
    }
  }
  // codebuddyAccount 的历史单值字符串自动升级为按地域对象："auto" 与历史哨兵
  // "default" 归一为两地 auto；锁定的账号归入它所属的地域，未配置的另一地域为 auto
  // （读取归一 migrateLegacyConfig 已把 "default" 改成 "auto"）。裸 uid / 历史 .info
  // 文件名的归属地域取决于账号当前登录，账号不存在时无法判定，保留原字符串（运行期
  // 按历史单值语义处理：告警一次并回落 auto，账号重新登录后下一次同步再升级）。
  if (typeof before.codebuddyAccount === "string") {
    const legacy = before.codebuddyAccount;
    const upgraded = upgradeLegacyCodebuddyAccount(defaultAuthDirectory(paths.home), legacy);
    if (upgraded !== undefined) {
      explicitChanges.push({
        field: legacy === "default" ? "codebuddyAccount (default -> auto)" : "codebuddyAccount (single -> per region)",
        before: legacy,
        after: upgraded,
      });
      current.codebuddyAccount = upgraded;
      dirty = true;
    }
  }
  // 固定路由字段（mountPath/prefix/officialBaseUrl/catalogPath）与 logDir 已过时：
  // 代码使用常量、派生文件与运行主目录 logs/，残留键同步时移除并记录审计。
  for (const staleKey of ["mountPath", "prefix", "officialBaseUrl", "catalogPath", "logDir"] as const) {
    if (staleKey in current) {
      const record = current as unknown as Record<string, unknown>;
      if (staleKey === "mountPath") {
        // 旧挂载路径不是固定 /v1 时，托管 config.toml 的服务地址必须同步改写，
        // 否则客户端继续请求旧路径只会得到 404；手动模式给出明确指引。
        const legacyMount = typeof record.mountPath === "string" ? record.mountPath.replace(/\/+$/, "") : "";
        if (legacyMount && legacyMount !== MOUNT_PATH) {
          const gatewayBaseUrl = `http://${current.host}:${current.port}${MOUNT_PATH}`;
          const legacyBaseUrl = `http://${current.host}:${current.port}${legacyMount}`;
          const state = managesState && fs.existsSync(paths.stateFile)
            ? loadJson<InstallState>(paths.stateFile) : undefined;
          if (state?.uninstallClientRestored === true) {
            // 客户端已交还（卸载中断重试态）：本实例不再拥有 ~/.codex/config.toml，
            // 不改写也不提示，避免覆盖接管实例的服务地址。
          } else if (state && isCodexConfigManaged(state)) {
            if (ownsManagedCodexConfig(paths, state, legacyBaseUrl)) {
              if (fs.existsSync(paths.configToml)) {
                const source = fs.readFileSync(paths.configToml, "utf8");
                const patched = managedCodexServiceToml(source, gatewayBaseUrl);
                if (patched !== source) atomicWrite(paths.configToml, patched);
              }
              state.gatewayBaseUrl = gatewayBaseUrl;
              writeJson(paths.stateFile, state);
              explicitChanges.push({ field: "managed service urls (config.toml)", before: legacyBaseUrl, after: gatewayBaseUrl });
            } else {
              console.log(`WARNING: ~/.codex/config.toml is no longer managed by this gateway; leaving ${MANAGED_CONFIG_KEYS.filter((key) => key !== "model_catalog_json").join(", ")} unchanged`);
            }
          } else {
            console.log(`WARNING: manual codex config mode: mountPath is now fixed to ${MOUNT_PATH}; update these keys in ~/.codex/config.toml to "${gatewayBaseUrl}": ${MANAGED_CONFIG_KEYS.filter((key) => key !== "model_catalog_json").join(", ")}`);
          }
        }
      }
      explicitChanges.push({
        field: `${staleKey} (removed)`,
        before: record[staleKey] ?? null,
        after: null,
      });
      delete record[staleKey];
      dirty = true;
    }
  }

  // 同版本只处理已有迁移；agent 缺省值在读取时应用，不批量重写用户文件。
  if (current.configVersion === GATEWAY_CONFIG_VERSION) {
    if (dirty) {
      writeGatewayConfig(configFile, current);
      if (managesState && fs.existsSync(paths.stateFile)) {
        const state = loadJson<InstallState>(paths.stateFile);
        state.config = current;
        writeJson(paths.stateFile, state);
      }
      recordConfigAudit("config sync", current, before, paths, explicitChanges);
    }
    warnGatewayConfig(configFile, current);
    return;
  }

  const merged = mergedGatewayConfig(
    paths,
    current as unknown as Record<string, unknown>,
  );
  merged.config.configVersion = GATEWAY_CONFIG_VERSION;
  if (before.configVersion !== merged.config.configVersion) {
    explicitChanges.push({
      field: "configVersion",
      before: before.configVersion ?? null,
      after: merged.config.configVersion,
    });
  }
  writeGatewayConfig(configFile, merged.config);

  if (managesState && fs.existsSync(paths.stateFile)) {
    const state = loadJson<InstallState>(paths.stateFile);
    state.version = 4;
    state.config = merged.config;
    writeJson(paths.stateFile, state);
  }
  recordConfigAudit("config sync", merged.config as unknown as GatewayConfig, before, paths, explicitChanges);
  const additions = merged.added.filter((key) => key !== "configVersion");
  console.log(`Config synced to ${GATEWAY_CONFIG_VERSION}.${additions.length > 0
    ? ` Added: ${additions.join(", ")}.`
    : ""}`);
}

function syncGatewayConfig(command: string, options: CliOptions): void {
  const paths = resolvePaths();
  syncGatewayConfigFile(
    paths,
    command === "serve" ? stringOption(options, "config") || paths.gatewayConfig : paths.gatewayConfig,
  );
}

/** 各命令接受的选项；白名单外的 --key 一律报错，避免拼写错误被静默忽略后部分生效。 */
const COMMAND_OPTIONS: Record<string, string[]> = {
  install: ["upstream-url", "cliproxy-url", "upstream-type", "port", "key-env", "select", "upstream-only", "cpa-only", "manual-codex-config", "model-merge-json", "restart-codex", "yes"],
  uninstall: ["restart-codex"],
  restart: ["restart-codex"],
  serve: ["config"],
  models: ["sync", "select", "restart-codex", "model-merge-json", "exclude", "push"],
  config: ["upstream-only", "codex-static-catalog", "restart-codex", "zcode", "codebuddy", "qoder", "agy", "opencode-zen", "log", "debug", "max-request-logs", "max-log-size"],
  codebuddy: ["switch"],
  web: ["start", "daemon", "status", "stop", "restart"],
};

export async function runCli(args: string[]): Promise<void> {
  const { positional, options } = parseArgs(args);
  const command = positional[0];
  // --version/-v 与帮助同属全局入口：只在无命令时短路，带命令落入选项白名单按未知选项报错。
  if (options.version === true && !command) {
    console.log(GATEWAY_CONFIG_VERSION);
    return;
  }
  // 帮助只服务全局调用：带命令时 -h/--help 不短路，落入选项白名单按未知选项报错。
  if (!command || command === "help") {
    usage();
    return;
  }
  if (positional.length > 1) throw new Error(`Unexpected argument: ${positional[1]}`);
  // web 专属模式 flag 先于通用白名单报错： misplaced 时给出「只属于 web」的明确提示。
  for (const webFlag of ["start", "daemon", "status", "stop", "restart"]) {
    if (options[webFlag] === true && command !== "web") {
      throw new Error(`--${webFlag} is only supported by the web command`);
    }
  }
  const allowedOptions = COMMAND_OPTIONS[command] ?? [];
  if (command === "install" && (options.prefix !== undefined || options["official-url"] !== undefined)) {
    throw new Error("install no longer accepts --prefix or --official-url; the model prefix derives from the upstream type (cliproxy/ or newapi/) and the official upstream is fixed");
  }
  if (command === "models" && (options["upstream-only"] !== undefined || options["cpa-only"] !== undefined)) {
    throw new Error("models no longer accepts --upstream-only or --cpa-only; use config --upstream-only on|off, then models --sync");
  }
  for (const key of Object.keys(options)) {
    if (!allowedOptions.includes(key)) {
      throw new Error(`Unknown option --${key} for command "${command}"`);
    }
  }
  if (command === "models" && options["restart-codex"] === true && options.sync !== true && options.exclude === undefined) {
    throw new Error("--restart-codex requires models --sync or models --exclude");
  }
  if (command === "models" && stringOption(options, "model-merge-json") && options.sync !== true) {
    throw new Error("--model-merge-json requires models --sync");
  }
  const upstreamType = stringOption(options, "upstream-type");
  if (upstreamType !== undefined) parseUpstreamTypeOption(upstreamType);
  if (command === "config" && options["restart-codex"] === true && Object.keys(options).length === 1) {
    throw new Error("config --restart-codex requires a configuration change, such as --upstream-only on|off");
  }
  if (options.log !== undefined && command !== "config") {
    throw new Error("--log is only supported by the config command");
  }
  if (command === "codebuddy" && options.switch !== true) {
    throw new Error("The codebuddy command requires --switch");
  }
  const configOption = command === "serve" ? stringOption(options, "config") : undefined;
  const configPath = configOption ? realPathOrResolve(configOption) : undefined;
  let paths = configPath
    ? { ...resolvePaths(process.env, path.dirname(configPath)), gatewayConfig: configPath }
    : resolvePaths();
  const migration = command === "install" ? prepareDefaultInstallMigration(paths) : undefined;
  paths = migration?.paths ?? resolveInstalledCodexPaths(paths);

  // 路径快照先于迁移、审计与启动建立；异常退出和并行调用均不会残留进程绑定。
  return runWithInstancePaths(paths, async () => {
    if (fs.existsSync(paths.stateFile)) {
      const state = loadJson<InstallState>(paths.stateFile);
      if (state.uninstallClientRestored === true && !["install", "uninstall", "status"].includes(command)) {
        throw new Error("An uninstall is unfinished; rerun uninstall or install --yes before managing this instance");
      }
    }
    const writesClient = command === "restart" || command === "codebuddy"
      || (command === "models" && (options.sync === true || options.exclude !== undefined))
      || (command === "config" && Object.keys(options).length > 0);
    if (writesClient && fs.existsSync(paths.stateFile)) {
      const state = loadJson<InstallState>(paths.stateFile);
      if (isCodexConfigManaged(state)) assertCodexHomeAvailable(paths, false);
    }
    if (["start", "stop", "restart", "serve", "models", "config", "codebuddy", "status", "web"].includes(command)) {
      syncGatewayConfig(command, options);
    }

    switch (command) {
      case "install":
        await install(options);
        break;
      case "uninstall":
        await uninstall(options);
        break;
      case "start":
      case "stop":
      case "restart":
        await controlGateway(command, command === "restart" && options["restart-codex"] === true);
        break;
      case "serve":
        serve(options);
        break;
      case "models":
        await models(options);
        break;
      case "config":
        await configCommand(options);
        break;
      case "codebuddy":
        await codebuddyCommand();
        break;
      case "web":
        await webCommand(options);
        break;
      case "status":
        await status();
        break;
      default:
        throw new Error(`Unknown command: ${command}`);
    }
  });
}
