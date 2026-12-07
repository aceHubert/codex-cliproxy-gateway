import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ApiError,
  getUiConfig,
  getUiStatus,
  postUiConfig,
  restartCodexAppServers,
  type CodebuddyAccountRegion,
  type UiConfig,
  type UiConfigChanges,
  type UiStatus, type ExcludedModelGroup
} from "./api.ts";
import { joinExcludedLines, splitExcludedLines } from "./excluded-models-field.ts";
import { Header } from "./Header.tsx";
import { useI18n } from "./i18n/index.ts";
import { isValidRequestLogCount, LOG_SIZE_UNITS, parseLogSizeField,splitLogSize, type LogSizeUnit } from "./log-size-field.ts";
import { ModelPicker } from "./ModelPicker.tsx";


/** 分组 key → placeholder 里的示例模型（模型名不参与翻译，直接写死）。 */
const EXCLUDED_GROUP_EXAMPLES: Record<string, string> = {
  zcode: "glm-5.2-*",
  codebuddy: "gemini-2.5-flash",
  qoder: "qwen-3.7-*",
  agy: "gpt-*",
  "opencode-zen": "mimo-*",
};

/** 账号选择的两个地域：国内在前、国际在后（与 CLI --switch 菜单一致）。 */
const CODEBUDDY_ACCOUNT_REGIONS: readonly CodebuddyAccountRegion[] = ["cn", "intl"];

/** 表单态：数值/大小字段保持字符串，与服务端 CLI 解析规则一致。
 * codebuddyAccount 为各地域的凭据选择值（"auto" 或账号选择值），随表单保存写盘。 */
interface FormState {
  zcode: boolean;
  codebuddy: boolean;
  codebuddyAccount: Record<CodebuddyAccountRegion, string>;
  qoder: boolean;
  agy: boolean;
  opencodeZen: boolean;
  requestLogging: boolean;
  maxRequestLogs: string;
  maxGatewayLogBytes: string;
  maxGatewayLogUnit: LogSizeUnit;
  /** 当前勾选的上游模型；与 config.editable.selectedModels 按集合比较。 */
  selectedModels: string[];
  /** 排除模型分组 key → 多行文本（每行一个模型名，不带前缀；保存时服务端补全）。 */
  excludedEntries: Record<string, string>;
}

type SavePhase = "idle" | "confirm" | "saving" | "restarting" | "failed";

interface CodexNotice {
  kind: "ok" | "warn" | "error";
  text: string;
}

function sameSelection(left: string[], right: string[]): boolean {
  return [...left].sort().join("\u0000") === [...right].sort().join("\u0000");
}

/** 排除分组条目 ↔ 多行文本的统一比较：两侧都归一为「行数组」后再拼接。 */
function excludedEntriesChanged(
  formEntries: Record<string, string>,
  groups: ExcludedModelGroup[],
  savedEntries: Record<string, string[]>,
): boolean {
  return groups.some((group) =>
    splitExcludedLines(formEntries[group.key] ?? "").join("\n") !== (savedEntries[group.key] ?? []).join("\n"));
}

function CopyButton({ text, title }: { text: string; title: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <button
      className="copy-icon-btn"
      title={title}
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? <span style={{ fontSize: 11 }}>{t("config:copied")}</span> : (
        <svg style={{ width: 13, height: 13 }} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
        </svg>
      )}
    </button>
  );
}

function ReadonlyRow({
  label, keyname, children,
}: { label: string; keyname: string; children: React.ReactNode }) {
  return (
    <div className="field-row">
      <div className="field-label-group">
        <span className="field-label">{label}</span>
        <span className="field-keyname">{keyname}</span>
      </div>
      <div className="field-control-area">{children}</div>
    </div>
  );
}

/** 排除模型的单分组输入框：只填模型名，前缀由网关在保存时补全。 */
function ExcludedGroupInput({
  label, placeholder, value, disabled, onChange,
}: {
  label: string; placeholder: string; value: string; disabled: boolean; onChange: (value: string) => void;
}) {
  return (
    <label className="excluded-group">
      <span className="excluded-group-label">{label}</span>
      <textarea
        className="input-textarea"
        rows={2}
        spellCheck={false}
        placeholder={placeholder}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

export function ConfigPage({
  status, onStatusChange, onAuthExpired,
}: {
  status: UiStatus;
  onStatusChange: (status: UiStatus) => void;
  onAuthExpired: () => void;
}) {
  const { t } = useI18n();
  const [config, setConfig] = useState<UiConfig | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const [phase, setPhase] = useState<SavePhase>("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [codexNotice, setCodexNotice] = useState<CodexNotice | null>(null);

  const loadConfig = useCallback((): void => {
    setLoadError(null);
    void getUiConfig().then((next) => {
      const logSize = splitLogSize(next.editable.maxGatewayLogBytes ?? 0);
      const excludedEntries: Record<string, string> = {};
      for (const group of next.editable.excludedGroups) {
        excludedEntries[group.key] = joinExcludedLines(next.editable.excludedEntries[group.key]);
      }
      setConfig(next);
      setForm({
        zcode: next.editable.zcode,
        codebuddy: next.editable.codebuddy,
        // 兼容未带该字段的后端（升级窗口期）：缺省视为两地 auto。
        codebuddyAccount: {
          cn: next.editable.codebuddyAccount?.cn ?? "auto",
          intl: next.editable.codebuddyAccount?.intl ?? "auto",
        },
        qoder: next.editable.qoder,
        agy: next.editable.agy,
        // 兼容未带该字段的后端（升级窗口期）：缺省视为关闭。
        opencodeZen: next.editable.opencodeZen === true,
        requestLogging: next.editable.requestLogging,
        maxRequestLogs: String(next.editable.maxRequestLogs ?? 0),
        maxGatewayLogBytes: logSize.value,
        maxGatewayLogUnit: logSize.unit,
        selectedModels: next.editable.selectedModels,
        excludedEntries,
      });
    }).catch((cause: unknown) => {
      if (cause instanceof ApiError && cause.status === 401) {
        onAuthExpired();
        return;
      }
      setLoadError(cause instanceof Error ? cause.message : String(cause));
    });
  }, [onAuthExpired]);
  useEffect(loadConfig, [loadConfig]);

  const modelsDirty = Boolean(config && form
    && !sameSelection(form.selectedModels, config.editable.selectedModels));
  const logSize = form ? parseLogSizeField(form.maxGatewayLogBytes, form.maxGatewayLogUnit) : null;
  const invalidLogSize = form !== null && logSize === null;
  const invalidRequestLogCount = form !== null && !isValidRequestLogCount(form.maxRequestLogs);
  const genericDirty = useMemo(() => {
    if (!config || !form) return false;
    return form.zcode !== config.editable.zcode
      || form.codebuddy !== config.editable.codebuddy
      || CODEBUDDY_ACCOUNT_REGIONS.some((region) =>
        form.codebuddyAccount[region] !== (config.editable.codebuddyAccount?.[region] ?? "auto"))
      || form.qoder !== config.editable.qoder
      || form.agy !== config.editable.agy
      || form.opencodeZen !== (config.editable.opencodeZen === true)
      || form.requestLogging !== config.editable.requestLogging
      || form.maxRequestLogs !== String(config.editable.maxRequestLogs ?? 0)
      || parseLogSizeField(form.maxGatewayLogBytes, form.maxGatewayLogUnit)?.bytes !== (config.editable.maxGatewayLogBytes ?? 0)
      || excludedEntriesChanged(form.excludedEntries, config.editable.excludedGroups, config.editable.excludedEntries);
  }, [config, form]);
  const dirty = modelsDirty || genericDirty;
  const upstreamOnly = config?.readonly.upstreamOnly === true;
  const adapterModelsDirty = Boolean(config && form && (
    form.zcode !== config.editable.zcode || form.codebuddy !== config.editable.codebuddy
    || form.qoder !== config.editable.qoder || form.agy !== config.editable.agy
    || form.opencodeZen !== config.editable.opencodeZen
    || excludedEntriesChanged(form.excludedEntries, config.editable.excludedGroups, config.editable.excludedEntries)
  ));
  const codexReloadNeeded = Boolean(config && form && (modelsDirty
    || (upstreamOnly && adapterModelsDirty)));
  // 开关按本机配置探测结果显示：未检测到本地配置时隐藏，避免展示永远无法生效的入口；
  // 开关已开启时（例如用户删掉了本机配置）仍显示，便于在 UI 里关回。
  const showZcode = Boolean(config && (config.detected.zcode || config.editable.zcode));
  const showCodebuddy = Boolean(config && (config.detected.codebuddy || config.editable.codebuddy));
  const showQoder = Boolean(config && (config.detected.qoder || config.editable.qoder));
  const showAgy = Boolean(config && (config.detected.agy || config.editable.agy));
  // 兼容旧后端返回结构：仅接受数组形式的生效来源，避免升级窗口期内渲染报错。
  const qoderSources = Array.isArray(config?.detected.qoderSources) ? config.detected.qoderSources : [];
  // 兼容旧后端返回结构：账号列表缺省按空列表处理（升级窗口期）。
  const codebuddyAccounts = Array.isArray(config?.detected.codebuddyAccounts)
    ? config.detected.codebuddyAccounts
    : [];
  /** 各地域的账号下拉选项：该地域 auto 当前命中的登录折叠进 auto 项（与 CLI --switch
   * 菜单一致），但该地域当前显式选中的账号始终保持可选；损坏登录与无法判定地域的
   * 登录不进下拉。选项值 = `profile:uid`（同账号跨地域多行时唯一，可钉住地域），
   * 无 uid 登录为文件名。 */
  const codebuddyRegionOptions = (region: CodebuddyAccountRegion) =>
    codebuddyAccounts.filter((account) => account.region === region
      && (!account.autoResolved || (form !== null && account.value === form.codebuddyAccount[region])));
  /** 悬空值兜底：该地域所选的账号不在它的下拉选项里（如该账号已登出，或指向损坏的
   * 登录文件）时补占位项，保证 select 值不悬空；运行期该地域已回退 auto，用户可改选。 */
  const codebuddyAccountMissing = (region: CodebuddyAccountRegion) => form !== null
    && form.codebuddyAccount[region] !== "auto"
    && !codebuddyRegionOptions(region).some((account) => account.value === form.codebuddyAccount[region]);
  /** 是否显示该地域的下拉：该地域有登录，或当前为它显式选了账号。 */
  const showCodebuddyRegion = (region: CodebuddyAccountRegion) =>
    codebuddyAccounts.some((account) => account.region === region)
    || (form !== null && form.codebuddyAccount[region] !== "auto");
  /** 各地域 auto 项展示「auto 规则此刻在该地域命中的登录」（该地域最近刷新），与
   * 当前是否锁定无关——不能用 codebuddyAccountLabel：那是单值的当前命中账号，按地域
   * 选择后无法代表各地域。无有效登录时只显示模式文案。 */
  const codebuddyAutoAccountLabel = (region: CodebuddyAccountRegion) =>
    codebuddyAccounts.find((account) => account.region === region && account.autoResolved)?.label;
  /** 无法读取、判定不出地域的登录文件：进不了任何地域的下拉，单独列出一行提示（对应
   * CLI --switch 菜单末尾的只读项），保证损坏文件仍可见。 */
  const codebuddyUnreadableLogins = codebuddyAccounts.filter((account) => account.region === undefined && account.broken);
  /** 是否显示按地域的账号选择区（下拉、说明与不可读登录提示）。新后端的有效登录条目一律
   * 带地域；旧后端下发的条目没有地域（前后端版本错位的短暂窗口），此时整块不显示，
   * 也因此不会提交账号选择。 */
  const showCodebuddyAccountSelects = !codebuddyAccounts.some((account) => !account.broken && account.region === undefined);
  const codebuddyRegionLabels: Record<CodebuddyAccountRegion, string> = {
    cn: t("config:codebuddyAccountRegionCn"),
    intl: t("config:codebuddyAccountRegionIntl"),
  };
  /** 各兼容端下按前缀分组的排除模型输入框；条目只填模型名，前缀由网关保存时补全。 */
  const excludedDisabled = phase === "saving" || phase === "restarting" || phase === "confirm";
  const renderExcludedGroups = (endpoint: ExcludedModelGroup["endpoint"]): React.ReactNode => {
    if (!config || !form) return null;
    const groups = config.editable.excludedGroups.filter((group) => group.endpoint === endpoint);
    if (groups.length === 0) return null;
    return (
      <div className="excluded-groups">
        {groups.map((group) => (
          <ExcludedGroupInput
            key={group.key}
            label={t("config:excludedGroupLabel")}
            placeholder={t("config:excludedGroupPlaceholder", {
              example: EXCLUDED_GROUP_EXAMPLES[group.key] ?? "gemini-2.5-flash",
            })}
            value={form.excludedEntries[group.key] ?? ""}
            disabled={excludedDisabled}
            onChange={(value) => setForm((current) => current
              ? { ...current, excludedEntries: { ...current.excludedEntries, [group.key]: value } }
              : current)}
          />
        ))}
        <p className="field-desc">{t("config:descExcludedGroup")}</p>
      </div>
    );
  };

  /** 网关重启完成后恢复：刷新配置与状态并提示已生效。 */
  useEffect(() => {
    if (phase !== "restarting") return;
    const timer = window.setInterval(() => {
      void getUiStatus()
        .then((next) => {
          onStatusChange(next);
          setPhase("idle");
          loadConfig();
        })
        .catch((cause: unknown) => {
          // 重启窗口期内 healthz 失败是预期行为，继续轮询；令牌失效例外，须回到输入框。
          if (cause instanceof ApiError && cause.status === 401) onAuthExpired();
        });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [phase, loadConfig, onStatusChange, onAuthExpired]);

  /**
   * 一次提交最终配置与选择，服务端完成目录、网关加载和受管 TOML；
   * 所有更新就绪后再按用户选择停止 Codex app-server。
   */
  const save = (restartCodex = false): void => {
    if (!config || !form || !logSize || invalidRequestLogCount) return;
    const formSnapshot = form;
    setPhase("saving");
    setSaveError(null);
    setCodexNotice(null);
    const run = async (): Promise<"restarting" | "done"> => {
      const changes: UiConfigChanges = {};
      if (!sameSelection(formSnapshot.selectedModels, config.editable.selectedModels)) {
        changes.selectedModels = formSnapshot.selectedModels;
      }
      if (formSnapshot.zcode !== config.editable.zcode) changes.zcode = formSnapshot.zcode;
      if (formSnapshot.codebuddy !== config.editable.codebuddy) changes.codebuddy = formSnapshot.codebuddy;
      if (CODEBUDDY_ACCOUNT_REGIONS.some((region) =>
        formSnapshot.codebuddyAccount[region] !== (config.editable.codebuddyAccount?.[region] ?? "auto"))) {
        // 整体提交两地选择（未改动的地域原样回传），服务端按地域落值并校验。
        changes.codebuddyAccount = { ...formSnapshot.codebuddyAccount };
      }
      if (formSnapshot.qoder !== config.editable.qoder) changes.qoder = formSnapshot.qoder;
      if (formSnapshot.agy !== config.editable.agy) changes.agy = formSnapshot.agy;
      if (formSnapshot.opencodeZen !== (config.editable.opencodeZen === true)) {
        changes.opencodeZen = formSnapshot.opencodeZen;
      }
      if (formSnapshot.requestLogging !== config.editable.requestLogging) {
        changes.requestLogging = formSnapshot.requestLogging;
      }
      if (formSnapshot.maxRequestLogs !== String(config.editable.maxRequestLogs ?? 0)) {
        changes.maxRequestLogs = formSnapshot.maxRequestLogs.trim();
      }
      if (logSize.bytes !== (config.editable.maxGatewayLogBytes ?? 0)) {
        changes.maxGatewayLogBytes = logSize.payload;
      }
      if (excludedEntriesChanged(formSnapshot.excludedEntries, config.editable.excludedGroups, config.editable.excludedEntries)) {
        // 整体提交所有分组（含当前未渲染的端，保证隐藏组的存量条目不丢）；前缀由服务端补全。
        const groups: Record<string, string[]> = {};
        for (const group of config.editable.excludedGroups) {
          groups[group.key] = splitExcludedLines(formSnapshot.excludedEntries[group.key] ?? "");
        }
        changes.excludedModelGroups = groups;
      }
      if (Object.keys(changes).length === 0) return "done";
      const result = await postUiConfig(changes);
      if (codexReloadNeeded) {
        setCodexNotice({ kind: upstreamOnly ? "warn" : "ok", text: upstreamOnly
          ? t("config:modelsSavedUpstreamOnly") : t("config:modelsSavedDynamic") });
      }
      if (restartCodex) {
        setCodexNotice({ kind: "warn", text: t("config:codexRestarting") });
        const stop = await restartCodexAppServers();
        setCodexNotice({
          kind: stop.results.some(({ status }) => status !== "stopped") ? "error" : "ok",
          text: stop.results.length === 0 ? t("config:codexRestartNone")
            : stop.results.every(({ status }) => status === "stopped") ? t("config:codexRestartDone")
            : t("config:codexRestartFailed"),
        });
      }
      return result.restarting ? "restarting" : "done";
    };
    void run().then((outcome) => {
      if (outcome === "restarting") setPhase("restarting");
      else {
        setPhase("idle");
        loadConfig();
      }
    }).catch((cause: unknown) => {
      if (cause instanceof ApiError && cause.status === 401) {
        onAuthExpired();
        return;
      }
      setSaveError(cause instanceof Error ? cause.message : String(cause));
      setPhase("failed");
    });
  };

  const restartBanner = phase === "restarting" || phase === "saving";

  return (
    <div className="page">
      <Header status={status}>
        <button
          className={`btn btn-save${dirty && phase === "idle" ? " dirty" : ""}`}
          disabled={!dirty || invalidLogSize || invalidRequestLogCount || (phase !== "idle" && phase !== "failed")}
          onClick={() => setPhase("confirm")}
        >
          <span>{phase === "saving" ? t("config:saving") : t("config:saveBtn")}</span>
        </button>
      </Header>
      {restartBanner && (
        <div className="restart-banner">
          <span className="status-dot" />
          {phase === "saving" ? t("config:saving") : t("config:savedRestarting")}
        </div>
      )}
      {codexNotice && (
        <div className={`restart-banner${codexNotice.kind === "error" ? " error" : ""}`}>
          <span className="status-dot" />
          {codexNotice.text}
        </div>
      )}
      {phase === "failed" && saveError && (
        <div className="restart-banner error">
          {t("config:saveFailed")}: {saveError}
        </div>
      )}
      {loadError && (
        <div className="restart-banner error">
          <span>{t("common:loadFailed")}: {loadError}</span>
          <button
            className="btn btn-secondary"
            style={{ padding: "4px 10px", fontSize: 11 }}
            onClick={loadConfig}
          >
            {t("common:retry")}
          </button>
        </div>
      )}
      <main className="content-container">
        <section className="card">
          <div className="card-header">
            <div className="card-title-group">
              <h2 className="card-title">{t("config:card1Title")}</h2>
              <span className="card-badge badge-editable">{t("config:badgeEditable")}</span>
            </div>
          </div>
          <div className="card-body">
            {config && form && (
              <>
                <div className="field-row">
                  <div className="field-label-group">
                    <span className="field-label">{t("config:labelReqLogging")}</span>
                    <span className="field-keyname">requestLogging</span>
                  </div>
                  <div className="field-control-area">
                    <label className="switch">
                      <input
                        type="checkbox"
                        checked={form.requestLogging}
                        onChange={(event) =>
                          setForm({ ...form, requestLogging: event.target.checked })}
                      />
                      <span className="slider" />
                    </label>
                    <p className="field-desc">{t("config:descReqLogging")}</p>
                    {form.requestLogging && (
                      <div className="log-dir-line">
                        <code>{config.editable.logDir}</code>
                        <span className="field-desc">{t("config:pathNote")}</span>
                      </div>
                    )}
                  </div>
                </div>
                <div className="field-row">
                  <div className="field-label-group">
                    <span className="field-label">{t("config:labelMaxReqLogs")}</span>
                    <span className="field-keyname">maxRequestLogs</span>
                  </div>
                  <div className="field-control-area">
                    <input
                      type="number"
                      className="input-number"
                      min={0}
                      max={1000}
                      step={10}
                      required
                      aria-label={t("config:labelMaxReqLogs")}
                      aria-invalid={invalidRequestLogCount}
                      aria-describedby={invalidRequestLogCount ? "request-log-count-error" : undefined}
                      value={form.maxRequestLogs}
                      onChange={(event) => setForm({ ...form, maxRequestLogs: event.target.value })}
                    />
                    <p className="field-desc">{t("config:descMaxReqLogs")}</p>
                    {invalidRequestLogCount && <p id="request-log-count-error" className="field-desc error-text" role="alert">{t("config:requestLogCountInvalid")}</p>}
                  </div>
                </div>
                <div className="field-row">
                  <div className="field-label-group">
                    <span className="field-label">{t("config:labelMaxGwBytes")}</span>
                    <span className="field-keyname">maxGatewayLogBytes</span>
                  </div>
                  <div className="field-control-area">
                    <div className="log-size-control">
                      <input
                        type="number"
                        className="input-number"
                        min={0}
                        max={1024}
                        step="any"
                        required
                        aria-label={t("config:labelMaxGwBytes")}
                        aria-invalid={invalidLogSize}
                        aria-describedby={invalidLogSize ? "log-size-error" : undefined}
                        value={form.maxGatewayLogBytes}
                        onChange={(event) => setForm({ ...form, maxGatewayLogBytes: event.target.value })}
                      />
                      <select
                        className="input-text"
                        aria-label={t("config:logSizeUnit")}
                        value={form.maxGatewayLogUnit}
                        onChange={(event) => setForm({ ...form, maxGatewayLogUnit: event.target.value as LogSizeUnit })}
                      >
                        {LOG_SIZE_UNITS.map((unit) => <option key={unit} value={unit}>{unit}</option>)}
                      </select>
                    </div>
                    <p className="field-desc">{t("config:descMaxGwBytes")}</p>
                    {invalidLogSize && <p id="log-size-error" className="field-desc error-text" role="alert">{t("config:logSizeInvalid")}</p>}
                  </div>
                </div>
                <div className="field-row">
                  <div className="field-label-group">
                    <span className="field-label">{t("config:labelModelSelect")}</span>
                    <span className="field-keyname">selectedModels</span>
                  </div>
                  <div className="field-control-area">
                    <ModelPicker
                      selectedModels={form.selectedModels}
                      onChange={(selectedModels) => setForm((current) =>
                        current ? { ...current, selectedModels } : current)}
                      onAuthExpired={onAuthExpired}
                      disabled={phase === "saving" || phase === "restarting" || phase === "confirm"}
                    />
                  </div>
                </div>
                {showZcode && (
                  <div className="field-row">
                    <div className="field-label-group">
                      <span className="field-label">{t("config:labelZcode")}</span>
                      <span className="field-keyname">zcode</span>
                    </div>
                    <div className="field-control-area">
                      <label className="switch">
                        <input
                          type="checkbox"
                          checked={form.zcode}
                          onChange={(event) => setForm({ ...form, zcode: event.target.checked })}
                        />
                        <span className="slider" />
                      </label>
                      <p className="field-desc">{t("config:descZcode")}</p>
                      {!config.detected.zcode && (
                        <p className="field-desc zcode-disabled-hint">{t("config:zcodeMissingHint")}</p>
                      )}
                      {renderExcludedGroups("zcode")}
                    </div>
                  </div>
                )}
                {showCodebuddy && (
                  <div className="field-row">
                    <div className="field-label-group">
                      <span className="field-label">{t("config:labelCodebuddy")}</span>
                      <span className="field-keyname">codebuddy</span>
                    </div>
                    <div className="field-control-area">
                      <div className="field-switch-row">
                        <label className="switch">
                          <input
                            type="checkbox"
                            checked={form.codebuddy}
                            onChange={(event) => setForm({ ...form, codebuddy: event.target.checked })}
                          />
                          <span className="slider" />
                        </label>
                        {/* 账号切换下拉：与 CLI codebuddy --switch 写同一 codebuddyAccount 字段，
                            国内 / 国际两个地域分别选择、互不影响。每个地域的 auto 项折叠该地域
                            当前命中的登录（后端按地域标 autoResolved），损坏登录不进下拉，所选
                            账号已不存在时补占位项，保证当前值始终可见可切。 */}
                        {showCodebuddyAccountSelects && (
                          <div className="codebuddy-account-selects">
                            {CODEBUDDY_ACCOUNT_REGIONS.filter(showCodebuddyRegion).map((region) => (
                              <label key={region} className="codebuddy-account-field">
                                <span className="codebuddy-account-region">{codebuddyRegionLabels[region]}</span>
                                <select
                                  className="input-text codebuddy-account-select"
                                  aria-label={`${t("config:labelCodebuddyAccount")} (${codebuddyRegionLabels[region]})`}
                                  value={form.codebuddyAccount[region]}
                                  disabled={excludedDisabled}
                                  onChange={(event) => setForm({
                                    ...form,
                                    codebuddyAccount: { ...form.codebuddyAccount, [region]: event.target.value },
                                  })}
                                >
                                  {/* auto 置顶，显示时先标明自动模式，再附上该地域当前命中的账号。 */}
                                  <option value="auto">
                                    {codebuddyAutoAccountLabel(region)
                                      ? `${t("config:codebuddyAccountAuto")}(${codebuddyAutoAccountLabel(region)})`
                                      : t("config:codebuddyAccountAuto")}
                                  </option>
                                  {codebuddyRegionOptions(region).map((account) => (
                                    <option key={account.value} value={account.value} disabled={account.broken}>
                                      {account.broken
                                        ? `${account.label}${t("config:codebuddyAccountBroken")}`
                                        : account.label}
                                    </option>
                                  ))}
                                  {codebuddyAccountMissing(region) && (
                                    <option value={form.codebuddyAccount[region]}>
                                      {t("config:codebuddyAccountMissingFile", { value: form.codebuddyAccount[region] })}
                                    </option>
                                  )}
                                </select>
                              </label>
                            ))}
                          </div>
                        )}
                      </div>
                      <p className="field-desc">{t("config:descCodebuddy")}</p>
                      {showCodebuddyAccountSelects && (
                        <>
                          <p className="field-desc">{t("config:descCodebuddyAccount")}</p>
                          {codebuddyUnreadableLogins.length > 0 && (
                            <p className="field-desc">
                              {t("config:codebuddyUnreadableLogins", {
                                files: codebuddyUnreadableLogins.map((account) => account.label).join(", "),
                              })}
                            </p>
                          )}
                        </>
                      )}
                      {!config.detected.codebuddy && (
                        <p className="field-desc zcode-disabled-hint">{t("config:codebuddyMissingHint")}</p>
                      )}
                      {renderExcludedGroups("codebuddy")}
                    </div>
                  </div>
                )}
                {showQoder && (
                  <div className="field-row">
                    <div className="field-label-group">
                      <span className="field-label">{t("config:labelQoder")}</span>
                      <span className="field-keyname">qoder</span>
                    </div>
                    <div className="field-control-area">
                      <div className="field-switch-row">
                        <label className="switch">
                          <input
                            type="checkbox"
                            checked={form.qoder}
                            onChange={(event) => setForm({ ...form, qoder: event.target.checked })}
                          />
                          <span className="slider" />
                        </label>
                        {/* 只展示当前实际生效的来源（CLI 优先、桌面回退），不允许修改。 */}
                        <div className="qoder-source-options" role="group" aria-label={t("config:labelQoderSources")}>
                          {qoderSources.map((label) => (
                            <label key={label} className="qoder-source-option">
                              <input
                                type="checkbox"
                                checked
                                readOnly
                                onClick={(event) => event.preventDefault()}
                              />
                              <span>{label}</span>
                            </label>
                          ))}
                        </div>
                      </div>
                      <p className="field-desc">{t("config:descQoder")}</p>
                      <p className="field-desc">{t("config:descQoderSources")}</p>
                      {!config.detected.qoder && (
                        <p className="field-desc zcode-disabled-hint">{t("config:qoderMissingHint")}</p>
                      )}
                      {renderExcludedGroups("qoder")}
                    </div>
                  </div>
                )}
                {showAgy && (
                  <div className="field-row">
                    <div className="field-label-group">
                      <span className="field-label">{t("config:labelAgy")}</span>
                      <span className="field-keyname">agy</span>
                    </div>
                    <div className="field-control-area">
                      <label className="switch">
                        <input
                          type="checkbox"
                          checked={form.agy}
                          onChange={(event) => setForm({ ...form, agy: event.target.checked })}
                        />
                        <span className="slider" />
                      </label>
                      <p className="field-desc">{t("config:descAgy")}</p>
                      {!config.detected.agy && (
                        <p className="field-desc zcode-disabled-hint">{t("config:agyMissingHint")}</p>
                      )}
                      {renderExcludedGroups("agy")}
                    </div>
                  </div>
                )}
                {/* OpenCode Zen 无本机凭据依赖（公共鉴权 Bearer public），开关无条件显示；
                    官方门禁策略调整导致 403 时靠错误信息指引，不在此做可用性探测。 */}
                <div className="field-row">
                  <div className="field-label-group">
                    <span className="field-label">{t("config:labelOpencodeZen")}</span>
                    <span className="field-keyname">opencodeZen</span>
                  </div>
                  <div className="field-control-area">
                    <label className="switch">
                      <input
                        type="checkbox"
                        checked={form.opencodeZen}
                        onChange={(event) => setForm({ ...form, opencodeZen: event.target.checked })}
                      />
                      <span className="slider" />
                    </label>
                    <p className="field-desc">{t("config:descOpencodeZen")}</p>
                    <p className="field-desc">{t("config:descOpencodeZenAuth")}</p>
                    {renderExcludedGroups("opencodeZen")}
                  </div>
                </div>
                {/* 排除输入框常驻：端行因「未检测且未启用」隐藏时，该端的分组输入框
                    仍要保留——规则可以预先添加，端启用后即生效；不与任何目录/内容状态联动。 */}
                {(["zcode", "codebuddy", "qoder", "agy"] as const)
                  .filter((endpoint) => !(endpoint === "zcode" ? showZcode
                    : endpoint === "codebuddy" ? showCodebuddy
                    : endpoint === "qoder" ? showQoder
                    : showAgy))
                  .map((endpoint) => (
                    <div className="field-row" key={endpoint}>
                      <div className="field-label-group">
                        <span className="field-label">{t("config:labelExcludedModels")}</span>
                        <span className="field-keyname">{endpoint}</span>
                      </div>
                      <div className="field-control-area">
                        {renderExcludedGroups(endpoint)}
                      </div>
                    </div>
                  ))}
              </>
            )}
          </div>
        </section>

        {config && (
          <section className="card">
            <div className="card-header">
              <div className="card-title-group">
                <h2 className="card-title">{t("config:card2Title")}</h2>
              </div>
            </div>
            <div className="card-note-bar">
              <svg style={{ width: 14, height: 14, color: "#f59e0b", flexShrink: 0 }} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                <path d="M7 11V7a5 5 0 0 1 10 0v4" />
              </svg>
              <span>{t("config:card2Note")}</span>
            </div>
            <div className="card-body">
              <ReadonlyRow label={t("config:labelCodexConfig")} keyname={t("config:keynameCodexConfig")}>
                <div className="readonly-box">
                  <span className={`pill-badge ${config.readonly.codexConfigManaged ? "pill-green" : "pill-amber"}`}>
                    {config.readonly.codexConfigManaged ? t("config:badgeCodexManaged") : t("config:badgeCodexManual")}
                  </span>
                  <span className="codex-config-desc">
                    {config.readonly.codexConfigManaged ? t("config:descCodexManaged") : t("config:descCodexManual")}
                  </span>
                </div>
              </ReadonlyRow>

              {config.readonly.manualCodexConfig && (
                <div className="manual-codex-block">
                  <div className="manual-codex-title">{t("config:manualConfigTitle")}</div>
                  <div className="manual-codex-keys">
                    {config.readonly.manualCodexConfig.keys.map((row) => (
                      <div key={row.key} className="manual-codex-key">
                        <code className="manual-codex-keyname">{row.key}</code>
                        <div className="manual-codex-expected">
                          <span>= {row.expected}</span>
                          <CopyButton text={`${row.key} = "${row.expected}"`} title={t("config:copyPath")} />
                        </div>
                        <span className={`pill-badge ${
                          row.matches ? "pill-green" : row.current === null ? "pill-red" : "pill-amber"
                        }`}>
                          {row.matches
                            ? `✓ ${t("config:manualKeyOk")}`
                            : row.current === null
                              ? `✗ ${t("config:manualKeyMissing")}`
                              : `⚠ ${t("config:manualKeyMismatch")}`}
                        </span>
                        {row.current !== null && !row.matches && (
                          <span className="manual-codex-current">
                            {t("config:manualKeyCurrent")}: <code>{row.current}</code>
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                  {config.readonly.manualCodexConfig.removeModelCatalogJson && (
                    <p className="field-desc zcode-disabled-hint">{t("config:manualRemoveCatalogKey")}</p>
                  )}
                  <p className="field-desc manual-codex-footnote">{t("config:manualConfigFootnote")}</p>
                </div>
              )}
              <ReadonlyRow label={t("config:labelRouterMode")} keyname="upstreamOnly">
                <div className="readonly-box">
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span className={`pill-badge ${upstreamOnly ? "pill-purple" : "pill-green"}`}>
                      {upstreamOnly ? t("config:badgePureUpstream") : t("config:badgeDynamicRouting")}
                    </span>
                  </div>
                  <span style={{ fontSize: 11, color: "var(--fg-muted)" }}>
                    {upstreamOnly
                    ? t("config:descPureUpstream")
                    : t("config:descUpstreamOnly", { prefix: config.readonly.upstreamType === "newapi" ? "newapi/" : "cliproxy/" })}
                  </span>
                </div>
              </ReadonlyRow>
              <ReadonlyRow label={t("config:labelUpstreamUrl")} keyname="upstreamBaseUrl">
                <div className="readonly-box">
                  <span>{config.readonly.upstreamBaseUrl}</span>
                  <CopyButton text={config.readonly.upstreamBaseUrl} title={t("config:copyUrl")} />
                </div>
              </ReadonlyRow>
              <ReadonlyRow label={t("config:labelUpstreamType")} keyname="upstreamType">
                <div className="readonly-box">
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span style={{ color: "var(--fg-primary)", fontWeight: 600 }}>{config.readonly.upstreamType}</span>
                    <span className="pill-badge pill-cyan">active</span>
                  </div>
                  <span style={{ fontSize: 11, color: "var(--fg-muted)" }}>{t("config:hintOtherType")}</span>
                </div>
              </ReadonlyRow>
              <ReadonlyRow label={t("config:labelHostPort")} keyname="host / port">
                <div className="readonly-box">
                  <span>{config.readonly.host} : {config.readonly.port}</span>
                  <span className="pill-badge pill-purple">{t("config:badgeLoopback")}</span>
                </div>
              </ReadonlyRow>
            </div>
          </section>
        )}
      </main>

      {phase === "confirm" && config && form && (
        <div className="modal-overlay active" onClick={() => setPhase("idle")}>
          <div className="modal-card" onClick={(event) => event.stopPropagation()}>
            <div className="modal-title">
              <svg style={{ width: 18, height: 18, color: "#f59e0b" }} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                <line x1="12" y1="9" x2="12" y2="13" />
                <line x1="12" y1="17" x2="12.01" y2="17" />
              </svg>
              <span>{modelsDirty ? t("config:modalTitleModels") : t("config:modalTitle")}</span>
            </div>
            <p className="modal-body">
              {[
                modelsDirty
                  ? upstreamOnly ? t("config:modalBodyModelsUpstreamOnly") : t("config:modalBodyModelsDynamic")
                  : null,
                genericDirty ? t("config:modalBody") : null,
              ].filter(Boolean).join(" ") || t("config:modalBody")}
            </p>
            <div className="modal-actions">
              <button className="btn btn-secondary" onClick={() => setPhase("idle")}>{t("config:cancel")}</button>
              {codexReloadNeeded && upstreamOnly && (
                <button className="btn btn-secondary" onClick={() => save(false)}>{t("config:modalSkipRestart")}</button>
              )}
              <button
                className="btn btn-save dirty"
                onClick={() => save(codexReloadNeeded && upstreamOnly)}
              >
                {codexReloadNeeded && upstreamOnly ? t("config:modalRestartCodex") : t("config:confirm")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
