/**
 * Web UI API 客户端。
 *
 * 令牌流转：`agent-proxy web` 打开的地址带 `?token=…`；首次加载时把它转存
 * sessionStorage 并从地址栏清除（history.replaceState），此后所有请求通过
 * `x-ccp-ui-token` 头携带；401 时展示粘贴令牌的输入框。
 */

const TOKEN_STORAGE_KEY = "ccp-ui-token";

export interface UiStatus {
  ok: boolean;
  version: string;
  host: string;
  port: number;
  upstreamType: "cliproxy" | "newapi";
  upstreamOnly: boolean;
  routing: string[];
}

/** 手动模式下待配置键的展示条目：expected 为应写入的值，current 为用户 config.toml 当前值。 */
export interface ManualCodexKeyRow {
  key: string;
  expected: string;
  current: string | null;
  matches: boolean;
}

/** 手动模式（--manual-codex-config）的 config.toml 配置指引；仅 codexConfigManaged=false 时返回。 */
export interface ManualCodexConfig {
  gatewayBaseUrl: string;
  removeModelCatalogJson: boolean;
  keys: ManualCodexKeyRow[];
}

/** 排除模型分组定义：条目由用户填写模型名（不带前缀），保存时网关自动补全 prefixes
 * （CodeBuddy 框同时补双产品前缀）。分组即本地适配器前缀的权威清单（含 zcode 各套餐
 * 前缀）；排除不涉及上游与官方模型。 */
export interface ExcludedModelGroup {
  key: string;
  endpoint: "zcode" | "codebuddy" | "qoder" | "agy" | "opencodeZen";
  prefixes: string[];
}

/** CodeBuddy 账号选择的地域：国内（cn）与国际（intl），与模型 slug 的地域前缀一致。 */
export type CodebuddyAccountRegion = "cn" | "intl";

/** CodeBuddy 认证目录内的一条登录（下拉选项）：只含账号标识与展示标签，无凭据。 */
export interface CodebuddyAccountOption {
  /** 选择控件的值：`profile:uid`（可钉住地域/产品，同账号跨地域多行时唯一）；
   * 无 uid 的旧客户端登录为文件名。 */
  value: string;
  /** 账号 uid（无 uid 的旧客户端登录为空串）。 */
  uid: string;
  /** 该登录所属的地域；损坏/未知域名的登录无法判定，缺省（不进地域下拉）。 */
  region?: CodebuddyAccountRegion;
  file: string;
  label: string;
  /** 损坏/未知域名的登录不可被选中。 */
  broken: boolean;
  /** auto 规则当前在该地域命中的登录（该地域最近刷新）：折叠进该地域的 auto 选项，
   * 不单独列出（与 CLI --switch 菜单一致）。 */
  autoResolved: boolean;
}

export interface UiConfig {
  editable: {
    zcode: boolean;
    codebuddy: boolean;
    /** CodeBuddy 各地域的凭据选择（规范值："auto" 或账号选择值）：国内 / 国际两个下拉
     * 的绑定值，互相独立。 */
    codebuddyAccount: Record<CodebuddyAccountRegion, string>;
    qoder: boolean;
    agy: boolean;
    /** OpenCode Zen 免费模型入口（公共鉴权，无本机凭据依赖）。 */
    opencodeZen: boolean;
    requestLogging: boolean;
    logDir: string;
    maxRequestLogs: number;
    maxGatewayLogBytes: number;
    selectedModels: string[];
    /** 排除模型分组定义（固定顺序，按兼容端排列）。 */
    excludedGroups: ExcludedModelGroup[];
    /** 分组 key → 去掉前缀的规则条目（每条一个模型名，允许前缀后的字面量通配）。 */
    excludedEntries: Record<string, string[]>;
  };
  /** 本机 provider 配置的存在性探测结果：决定对应开关是否显示。 */
  detected: {
    zcode: boolean;
    codebuddy: boolean;
    /**
     * 当前实际命中的 CodeBuddy 账号标签（`昵称 <邮箱> / 地域`，只含非敏感的账号标识），
     * 由后端按网关同一选取规则实时解析；null 表示无可用登录。
     */
    codebuddyAccountLabel: string | null;
    /** 认证目录内全部登录，供账号下拉切换；旧后端缺省该字段时按空列表处理。 */
    codebuddyAccounts?: CodebuddyAccountOption[];
    qoder: boolean;
    /** Qoder 当前生效登录来源；每地域按 CLI 优先、桌面回退计算，只含标签不含凭据。 */
    qoderSources: Array<"CLI-INTL" | "CLI-CN" | "DESKTOP-INTL" | "DESKTOP-CN">;
    /** Antigravity CLI 凭据文件存在性探测结果。 */
    agy: boolean;
  };
  readonly: {
    upstreamBaseUrl: string;
    upstreamType: string;
    upstreamOnly: boolean;
    /** 路由模式：由 upstreamOnly 取反导出（false -> dynamic），直接展示模式名而非布尔值。 */
    routerMode: "dynamic" | "upstream-only";
    host: string;
    port: number;
    mountPath: string;
    officialBaseUrl: string;
    /** config.toml 管理模式：true = 托管受管键，false = 手动（--manual-codex-config）。 */
    codexConfigManaged: boolean;
    /** 手动模式的配置指引；托管模式无此字段。 */
    manualCodexConfig?: ManualCodexConfig;
  };
  configVersion: string;
}

/** UI 表单提交子集：日志上限用数字 0 或带单位字符串，其余数值字段保持字符串。 */
export interface UiConfigChanges {
  /** 组合保存时由服务端先拉取、校验并重建所选目录，不只写配置字段。 */
  selectedModels?: string[];
  zcode?: boolean;
  codebuddy?: boolean;
  /** CodeBuddy 各地域的凭据选择（与 CLI codebuddy --switch 同一语义）：每个地域 "auto"
   * 或账号选择值；未提交的地域按 auto 落值。 */
  codebuddyAccount?: Partial<Record<CodebuddyAccountRegion, string>>;
  qoder?: boolean;
  agy?: boolean;
  opencodeZen?: boolean;
  requestLogging?: boolean;
  maxRequestLogs?: string;
  maxGatewayLogBytes?: 0 | string;
  /** 排除模型：按分组提交（key → 模型名数组，前缀由服务端补全），整组替换。 */
  excludedModelGroups?: Record<string, string[]>;
}

export interface RequestLogFile {
  name: string;
  size: number;
  mtimeMs: number;
  type: "http" | "ws";
}

/** 请求日志目录分页结果：total 为目录全部条数，供前端计算页数；
 * logging 标记请求日志是否开启（未开启时前端提示去配置页打开）。 */
export interface RequestLogPage {
  files: RequestLogFile[];
  total: number;
  offset: number;
  limit: number;
  logging: boolean;
}

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function captureTokenFromUrl(): void {
  const token = new URLSearchParams(window.location.search).get("token");
  if (token) {
    window.sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
    const clean = new URL(window.location.href);
    clean.searchParams.delete("token");
    window.history.replaceState(null, "", clean);
  }
}

export function uiToken(): string | null {
  return window.sessionStorage.getItem(TOKEN_STORAGE_KEY);
}

export function setUiToken(token: string): void {
  window.sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
}

async function api<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const headers = new Headers(init?.headers);
  const token = uiToken();
  if (token) headers.set("x-ccp-ui-token", token);
  let body: BodyInit | undefined;
  if (init?.json !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(init.json);
  }
  const response = await fetch(path, { ...init, headers, body });
  if (!response.ok) {
    let message = `HTTP ${response.status}`;
    try {
      const payload = await response.json() as { error?: { message?: string } };
      if (payload?.error?.message) message = payload.error.message;
    } catch {
      // 非 JSON 错误体按状态码展示。
    }
    throw new ApiError(response.status, message);
  }
  return response.json() as Promise<T>;
}

export const getUiStatus = (): Promise<UiStatus> => api<UiStatus>("/ui/api/status");
export const getUiConfig = (): Promise<UiConfig> => api<UiConfig>("/ui/api/config");
export const postUiConfig = (changes: UiConfigChanges): Promise<{ restarting: boolean }> =>
  api<{ restarting: boolean }>("/ui/api/config", { method: "POST", json: changes });

/** 上游模型条目：slug 是模型 ID，displayName 供列表展示。 */
export interface UpstreamModel {
  slug: string;
  displayName: string;
}

/** 拉取模型：从上游 /models 取完整目录，供勾选（不改变当前选择）。 */
export const fetchUpstreamModels = (): Promise<{ upstreamType: string; models: UpstreamModel[] }> =>
  api<{ upstreamType: string; models: UpstreamModel[] }>("/ui/api/upstream/models");

/** 保存模型选择：服务端重建目录文件并写入 selectedModels。 */
export const applyUpstreamModels = (selectedModels: string[]): Promise<{
  applied: string[];
  selected: string[];
  count: number;
  upstreamOnly: boolean;
}> => api("/ui/api/upstream/models", { method: "POST", json: { selectedModels } });

export interface CodexStopResult {
  pid: number;
  status: "stopped" | "surviving" | "failed";
}

/** 停止当前用户的 Codex app-server；Codex 重新拉起后加载新目录。 */
export const restartCodexAppServers = (): Promise<{ results: CodexStopResult[] }> =>
  api<{ results: CodexStopResult[] }>("/ui/api/codex/restart", { method: "POST" });
export const getGatewayLogTail = (): Promise<{ text: string; truncated: boolean }> =>
  api<{ text: string; truncated: boolean }>("/ui/api/logs/gateway");
export const listRequestLogs = (offset: number, limit: number): Promise<RequestLogPage> =>
  api<RequestLogPage>(`/ui/api/logs/requests?offset=${offset}&limit=${limit}`);
export const getRequestLog = (name: string): Promise<{ name: string; text: string; truncated: boolean }> =>
  api<{ name: string; text: string; truncated: boolean }>(
    `/ui/api/logs/requests/${encodeURIComponent(name)}`);
