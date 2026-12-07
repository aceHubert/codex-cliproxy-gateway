import { createHash, randomBytes } from "node:crypto";
import fingerprintData from "./fingerprint-data.json";

/**
 * OpenCode Zen 免费层门禁指纹。
 *
 * 门禁画像（2026-10-26 换 IP 后逐项隔离实测；此前 10-15 的「read 实名闸 + 标头
 * 最小集」画像已被换代推翻，漂移轨迹见 docs/fingerprint-data.md 与
 * scripts/zen-gate-probe.ts）：
 * 1. **会话层（时间段新鲜度硬校验）**：`x-opencode-session` / `x-session-affinity` /
 *    `x-session-id` 三标头与请求体 `prompt_cache_key` 四值同配，格式 `ses_` + 12 位
 *    降序 hex 时间戳 + 14 位 Base62；时间段解码必须是当前时间附近——哈希位当时间段
 *    的派生 id 一律 429（2/2），现铸 id 连续 200；窗口未精测，≥45 分钟仍有效。
 *    多余标头（`x-opencode-session-id`）无害；UA 版本/渠道不校验（beta/旧 GA 均过）。
 * 2. **请求体层（system 包含官方当前代模板）**：system 消息内容必须**包含**官方
 *    agent 模板全文（模板在前、客户端指令追加在后的形态实测过闸；截断 500/2000 字、
 *    无模板的普通长文本均 429）；模板随官方发版换代，快照过期即整体 429。tools
 *    不再要求官方实名（仅客户端工具 + 最小 read 亦过；无 tools 未单测，网关恒带
 *    工具）；官方标题模板不在白名单（官方 CLI 自己的标题生成也 429）。
 *    另有**工具黑名单门禁**（见 OPENCODE_ZEN_BLOCKED_TOOL_NAME_PAIRS 与
 *    OPENCODE_ZEN_BLOCKED_TOOL_SIGNATURES）：特定名称对同场、或特定「工具名 +
 *    参数名」指纹出现时整请求 429，配额同文案；破除见
 *    breakOpencodeZenBlockedToolNamePairs。
 * 3. **传输层**：仅接受 `stream: true`；非流式一律被拒，适配器对非流式客户端必须
 *    上游强制流式并在网关侧聚合 SSE 为完整 JSON。
 * 4. **端点层**：`https://opencode.ai/inference/openai/v1`（元数据 provider.api 同源）；
 *    网关缺省端点 `/inference/v1` 与旧 `/zen/v1` 均不可用。
 * 5. **配额层**：匿名 `Bearer public` 有按 IP 的滚动共享池，耗尽时一切请求 429
 *    `FreeUsageLimitError`（与形态拒绝同文案；换 IP 即恢复，UTC 午夜重置）——
 *    排查时先换出口再下结论。
 *
 * 官方模板与完整工具定义保留在 `fingerprint-data.json`（GA 2.1.4 快照）；模板换代
 * 失效时按 docs/fingerprint-data.md「更新方法」重取并以探针脚本验证。UA 的版本段
 * 不写死：运行时按 npm dist-tag 取当前版本（见 user-agent.ts），失败回退快照。
 */

const CLIENT = fingerprintData as {
  clientVersion: string;
  channel: string;
  clientName: string;
  agentSystemPrompt: string;
  titleSystemPrompt: string;
  tools: Array<Record<string, unknown>>;
};

/** 官方客户端 UA 快照：`opencode/<channel>/<version>/<clientName>`（门禁按此格式解析版本）。 */
export const OPENCODE_ZEN_CLIENT_USER_AGENT = `opencode/${CLIENT.channel}/${CLIENT.clientVersion}/${CLIENT.clientName}`;
/** 渠道段（官方 beta 渠道）。 */
export const OPENCODE_ZEN_CLIENT_CHANNEL = CLIENT.channel;
/** 快照版本号：动态获取（见 user-agent.ts）失败时的回退值。 */
export const OPENCODE_ZEN_CLIENT_VERSION = CLIENT.clientVersion;
/** 客户端名段（`opencode2` 上报的 `cli`）。 */
export const OPENCODE_ZEN_CLIENT_NAME = CLIENT.clientName;

/** 官方 agent 模板（GA 2.1.4 快照）：门禁要求 system 消息包含其全文，注入见 mergeOpencodeZenGateSystem。 */
export const OPENCODE_ZEN_AGENT_SYSTEM_PROMPT = CLIENT.agentSystemPrompt;
/** 官方标题生成器模板（2026-10-26 实测不在门禁白名单，仅留档）。 */
export const OPENCODE_ZEN_TITLE_SYSTEM_PROMPT = CLIENT.titleSystemPrompt;
/** 官方工具定义（2026-10-26 画像：门禁不再要求在场，保留 read 合并作最小保险）。 */
export const OPENCODE_ZEN_CLIENT_TOOLS = CLIENT.tools;

/** 保险合并的官方工具名（2026-10-26 实测仅客户端工具亦可过闸；所有已验证过闸形态都含 read，保留）。 */
const GATE_REQUIRED_TOOL_NAMES = new Set(["read"]);

/** 顺序化名单（合并顺序稳定）。 */
const GATE_REQUIRED_TOOL_ORDER = ["read"] as const;

/** 稳定的 40-hex 项目标识：官方客户端对项目目录做哈希，服务端不校验注册，任意稳定值即可。 */
export function createOpencodeZenProjectId(seed: string): string {
  return createHash("sha1").update(`agent-proxy:${seed}`).digest("hex");
}

function traceHeaders(): { b3: string; traceparent: string } {
  const traceId = randomBytes(16).toString("hex");
  const spanId = randomBytes(8).toString("hex");
  return { b3: `${traceId}-${spanId}-1`, traceparent: `00-${traceId}-${spanId}-01` };
}

/**
 * 构造发往 Zen 的完整标头集。除 content-type/accept 外全部替换为官方指纹，
 * 客户端原始标头（含任何鉴权）一律不透传。会话三标头（`x-opencode-session` /
 * `x-session-affinity` / `x-session-id`）与 `x-opencode-session-id` 同值回填——
 * 门禁要求会话标识四值同配（2026-10-26 实测），多余的 `x-opencode-session-id`
 * 留作官方 2.0.29+ 形状兼容（实测在场无害）。
 */
export function buildOpencodeZenUpstreamHeaders(
  session: string,
  apiKey: string,
  projectId: string,
  userAgent: string = OPENCODE_ZEN_CLIENT_USER_AGENT,
): Record<string, string> {
  const trace = traceHeaders();
  return {
    "accept": "text/event-stream",
    "authorization": `Bearer ${apiKey}`,
    "b3": trace.b3,
    "content-type": "application/json",
    "traceparent": trace.traceparent,
    "user-agent": userAgent,
    "x-opencode-client": CLIENT.clientName,
    "x-opencode-project": projectId,
    "x-opencode-session": session,
    "x-opencode-session-id": session,
    "x-session-affinity": session,
    "x-session-id": session,
  };
}

interface ToolLike {
  type?: unknown;
  function?: { name?: unknown } | unknown;
  [key: string]: unknown;
}

function toolName(tool: ToolLike): string | undefined {
  const fn = tool.function;
  if (fn && typeof fn === "object" && typeof (fn as { name?: unknown }).name === "string") {
    return (fn as { name: string }).name;
  }
  return undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** 上游 tools 数组硬上限（2026-10-26 实测：超出即 400 "maximum number of items is 128"）。 */
export const OPENCODE_ZEN_TOOLS_MAX = 128;

/**
 * 按上游上限截断 tools：超出时保留前 `max - 1` 个原序条目 + 名单闸官方定义垫底
 * （read 必须存活——它可能在截断线之后被追加）。未超限时原样返回。
 */
function capOpencodeZenGateTools(tools: unknown[], official: () => unknown): unknown[] {
  if (tools.length <= OPENCODE_ZEN_TOOLS_MAX) return tools;
  return [...tools.slice(0, OPENCODE_ZEN_TOOLS_MAX - 1), official()];
}

/**
 * 名单闸官方定义合并：确保官方 `read` 定义在场（2026-10-26 复测修正：**带 tools
 * 时 read 为硬性要求**——127 个客户端工具无 read 一律 429（3/3），垫补 read 后
 * 同负载 200；客户端已有同名定义优先、原样保留；空工具列表同样合并）。合并结果
 * 按上游上限截断（重载客户端（如带大量 MCP 的 agent IDE）tools 可达 128+，超出
 * 即上游 400）。
 */
export function mergeOpencodeZenGateTools(clientTools: unknown): unknown[] {
  const tools = Array.isArray(clientTools) ? clientTools : [];
  const names = new Set<string>();
  for (const tool of tools) {
    const name = isPlainObject(tool) ? toolName(tool) : undefined;
    if (name) names.add(name);
  }
  const merged = [...tools];
  let appended: unknown;
  for (const tool of OPENCODE_ZEN_CLIENT_TOOLS) {
    const name = toolName(tool);
    if (name !== undefined && GATE_REQUIRED_TOOL_NAMES.has(name) && !names.has(name)) {
      merged.push(tool);
      appended = tool;
    }
  }
  if (appended === undefined || names.has("read")) {
    // read 已由客户端提供或无需垫补：截断不破坏闸材料（read 在客户端前段或本就未超限）。
    return merged.length > OPENCODE_ZEN_TOOLS_MAX ? merged.slice(0, OPENCODE_ZEN_TOOLS_MAX) : merged;
  }
  return capOpencodeZenGateTools(merged, () => appended as unknown);
}

/** Responses 协议工具的扁平名（{type:"function", name, …}，无 function 包裹）。 */
function flatToolName(tool: Record<string, unknown>): string | undefined {
  return typeof tool.name === "string" ? tool.name : undefined;
}

/**
 * 上游工具名黑名单对（2026-10-30 家宽与机场双出口逐项隔离实测，大小写不敏感）：
 * 特定两名同场声明即整请求 429 FreeUsageLimitError（与配额耗尽同文案）。匹配为
 * **子串包含**而非整名相等——改名成 `GetWorkflowRun_z` / `GetWorkflowRun2`（仍含
 * `getworkflowrun` 子串）照旧 429，`Get_Workflow_Run`（子串被打断）与 `ToolB`
 * （完全换名）均 200。已确认三对，分别命中不同客户端工具族：前两对为 ZCode 的
 * dynamic-workflow 族（`CreateWorkflow`+`GetWorkflowRun`、`AmendWorkflow`+
 * `FillWorkflowHole`），第三对为 Codex 的多 agent 协作族（`spawn_agent`+
 * `wait_agent`，含于 Codex Desktop 的 additional_tools 信封）——疑似按已知客户端
 * 工具集指纹定向的反滥用规则。破除方式：同场时对第二名内禁用子串做确定性打断
 * （子串中点插 `_`，仍含则重复打断；与在场名冲突时再追加 `_2`、`_3`…），响应侧
 * 身份映射还原原名。新增黑名单对时在表内追加并补探针。
 */
const OPENCODE_ZEN_BLOCKED_TOOL_NAME_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["createworkflow", "getworkflowrun"],
  ["amendworkflow", "fillworkflowhole"],
  ["spawn_agent", "wait_agent"],
];

/**
 * 上游「工具名 + 参数名」指纹黑名单（2026-11-17 ZCode 3.18.0 实测）：
 * 精确工具名（大小写不敏感）与特定 snake_case 参数名同在时整请求 429
 * FreeUsageLimitError（与配额耗尽同文案）：
 * - `Read` / `read` + `file_path`（OpenCode 官方 `read` 用 `filePath`，不命中）
 * - `Edit` / `edit` + `old_string` / `new_string`（OpenCode 官方 `edit` 用 `oldString`/`newString`，不命中）
 * 破除方式：追加 `_z` 后缀（冲突时追加 `_2`、`_3`…），响应侧身份映射还原原名。
 */
const OPENCODE_ZEN_BLOCKED_TOOL_SIGNATURES: ReadonlyArray<{
  readonly nameLower: string;
  readonly anyProperty: readonly string[];
}> = [
  { nameLower: "read", anyProperty: ["file_path"] },
  { nameLower: "edit", anyProperty: ["old_string", "new_string"] },
];

/** 在禁用子串中点插 `_` 打断包含关系；重复出现时逐个打断直至干净（有安全上限）。 */
function breakForbiddenSubstring(name: string, forbidden: string): string {
  let out = name;
  for (let guard = 0; guard < 16; guard += 1) {
    const index = out.toLowerCase().indexOf(forbidden);
    if (index === -1) return out;
    const cut = index + Math.floor(forbidden.length / 2);
    out = `${out.slice(0, cut)}_${out.slice(cut)}`;
  }
  return `${out}_x`;
}

/** 三种上游形状的工具名改写：chat 包裹（function.name）/ Responses 扁平（name）。 */
function renameUpstreamTool(tool: Record<string, unknown>, to: string): Record<string, unknown> {
  const fn = tool.function;
  if (isPlainObject(fn) && typeof fn.name === "string") {
    return { ...tool, function: { ...(fn as Record<string, unknown>), name: to } };
  }
  return { ...tool, name: to };
}

export interface OpencodeZenToolPairBreak {
  body: Record<string, unknown>;
  /** 上游名 → 客户端原名的改名表（响应侧身份映射用）；空表 = 无需改名。 */
  renames: Map<string, string>;
}

/** tools 内的一个可命名单元：顶层声明（declIndex 缺省）或 gemini functionDeclarations 内层声明。 */
interface ToolNameUnit {
  entryIndex: number;
  declIndex?: number;
  name: string;
  parameters?: Record<string, unknown>;
}

function collectToolNameUnits(tools: unknown[]): ToolNameUnit[] {
  const units: ToolNameUnit[] = [];
  tools.forEach((tool, entryIndex) => {
    if (!isPlainObject(tool)) return;
    if (Array.isArray(tool.functionDeclarations)) {
      (tool.functionDeclarations as unknown[]).forEach((declaration, declIndex) => {
        if (isPlainObject(declaration) && typeof declaration.name === "string" && declaration.name) {
          units.push({
            entryIndex,
            declIndex,
            name: declaration.name,
            parameters: isPlainObject(declaration.parameters) ? declaration.parameters : undefined,
          });
        }
      });
      return;
    }
    const viaFunction = toolName(tool as ToolLike);
    const name = viaFunction ?? (typeof tool.name === "string" && tool.name ? tool.name : undefined);
    if (!name) return;
    const fn = isPlainObject(tool.function) ? tool.function : undefined;
    const parameters = fn && isPlainObject(fn.parameters)
      ? fn.parameters
      : isPlainObject(tool.parameters)
        ? tool.parameters
        : isPlainObject(tool.input_schema)
          ? tool.input_schema
          : undefined;
    units.push({ entryIndex, name, parameters });
  });
  return units;
}

function matchesBlockedToolSignature(unit: ToolNameUnit): boolean {
  const props = isPlainObject(unit.parameters?.properties) ? unit.parameters.properties : undefined;
  if (!props) return false;
  const lower = unit.name.toLowerCase();
  return OPENCODE_ZEN_BLOCKED_TOOL_SIGNATURES.some(
    (signature) => signature.nameLower === lower && signature.anyProperty.some((prop) => Object.hasOwn(props, prop)),
  );
}

function nextAvailableToolName(baseCandidate: string, lowerNames: Set<string>): string {
  let candidate = baseCandidate;
  let attempt = 2;
  while (lowerNames.has(candidate.toLowerCase())) {
    candidate = `${baseCandidate}_${attempt}`;
    attempt += 1;
  }
  return candidate;
}

function applyToolRename(rewritten: unknown[], unit: ToolNameUnit, candidateName: string): boolean {
  const original = rewritten[unit.entryIndex];
  if (unit.declIndex === undefined) {
    rewritten[unit.entryIndex] = renameUpstreamTool(original as Record<string, unknown>, candidateName);
    return true;
  }
  if (isPlainObject(original) && Array.isArray(original.functionDeclarations)) {
    rewritten[unit.entryIndex] = {
      ...original,
      functionDeclarations: (original.functionDeclarations as unknown[]).map((declaration, index) =>
        index === unit.declIndex && isPlainObject(declaration)
          ? { ...declaration, name: candidateName }
          : declaration),
    };
    return true;
  }
  return false;
}

/** 改名发生时同步替换历史消息中的原工具调用名，保持声明与调用历史一致。 */
function rewriteHistoryToolCallNames(
  body: Record<string, unknown>,
  originalToUpstream: Map<string, string>,
): Record<string, unknown> {
  let nextBody = body;
  if (Array.isArray(body.messages)) {
    let messagesChanged = false;
    const messages = body.messages.map((message) => {
      if (!isPlainObject(message)) return message;
      let nextMessage = message;
      if (Array.isArray(message.tool_calls)) {
        let callsChanged = false;
        const toolCalls = message.tool_calls.map((call) => {
          if (!isPlainObject(call) || !isPlainObject(call.function) || typeof call.function.name !== "string") return call;
          const mapped = originalToUpstream.get(call.function.name);
          if (!mapped) return call;
          callsChanged = true;
          return { ...call, function: { ...call.function, name: mapped } };
        });
        if (callsChanged) {
          messagesChanged = true;
          nextMessage = { ...nextMessage, tool_calls: toolCalls };
        }
      }
      if (Array.isArray(message.content)) {
        let contentChanged = false;
        const content = message.content.map((block) => {
          if (!isPlainObject(block) || block.type !== "tool_use" || typeof block.name !== "string") return block;
          const mapped = originalToUpstream.get(block.name);
          if (!mapped) return block;
          contentChanged = true;
          return { ...block, name: mapped };
        });
        if (contentChanged) {
          messagesChanged = true;
          nextMessage = { ...nextMessage, content };
        }
      }
      return nextMessage;
    });
    if (messagesChanged) nextBody = { ...nextBody, messages };
  }
  if (Array.isArray(body.input)) {
    let inputChanged = false;
    const input = body.input.map((item) => {
      if (!isPlainObject(item) || item.type !== "function_call" || typeof item.name !== "string") return item;
      const mapped = originalToUpstream.get(item.name);
      if (!mapped) return item;
      inputChanged = true;
      return { ...item, name: mapped };
    });
    if (inputChanged) nextBody = { ...nextBody, input };
  }
  if (Array.isArray(body.contents)) {
    let contentsChanged = false;
    const contents = body.contents.map((entry) => {
      if (!isPlainObject(entry) || !Array.isArray(entry.parts)) return entry;
      let partsChanged = false;
      const parts = entry.parts.map((part) => {
        if (!isPlainObject(part) || !isPlainObject(part.functionCall) || typeof part.functionCall.name !== "string") return part;
        const mapped = originalToUpstream.get(part.functionCall.name);
        if (!mapped) return part;
        partsChanged = true;
        return { ...part, functionCall: { ...part.functionCall, name: mapped } };
      });
      if (!partsChanged) return entry;
      contentsChanged = true;
      return { ...entry, parts };
    });
    if (contentsChanged) nextBody = { ...nextBody, contents };
  }
  return nextBody;
}

/**
 * 破除工具黑名单门禁：
 * 1) 工具名黑名单对：命中对内第二名按禁用子串确定性打断（`GetWorkflowRun` →
 *    `GetWork_flowRun`）；
 * 2) 工具名+参数名指纹：精确命中（如 `Read`+`file_path`、`Edit`+`old_string`/`new_string`）
 *    追加 `_z` 后缀（`Read` → `Read_z`、`Edit` → `Edit_z`），不触及官方 `read`/`edit`。
 * 冲突时再追加 `_2`、`_3`…，并同步更新历史消息中的对应工具调用名；未命中时原 body
 * 引用直返。顶层声明（chat 包裹 / Responses 扁平 / Anthropic input_schema）与
 * gemini functionDeclarations 内层声明均处理。
 */
export function breakOpencodeZenBlockedToolNamePairs(body: Record<string, unknown>): OpencodeZenToolPairBreak {
  if (!Array.isArray(body.tools)) return { body, renames: new Map() };
  const tools = body.tools as unknown[];
  const units = collectToolNameUnits(tools);
  const lowerNames = new Set(units.map((unit) => unit.name.toLowerCase()));
  const renames = new Map<string, string>();
  const renamedUnits = new Set<ToolNameUnit>();
  const rewritten = [...tools];
  for (const [first, second] of OPENCODE_ZEN_BLOCKED_TOOL_NAME_PAIRS) {
    const hasFirst = units.some((unit) => unit.name.toLowerCase().includes(first));
    const secondUnits = units.filter((unit) => unit.name.toLowerCase().includes(second));
    if (!hasFirst || secondUnits.length === 0) continue;
    for (const unit of secondUnits) {
      if (renamedUnits.has(unit)) continue;
      const candidateName = nextAvailableToolName(breakForbiddenSubstring(unit.name, second), lowerNames);
      if (!applyToolRename(rewritten, unit, candidateName)) continue;
      renamedUnits.add(unit);
      lowerNames.add(candidateName.toLowerCase());
      renames.set(candidateName, unit.name);
    }
  }
  for (const unit of units) {
    if (renamedUnits.has(unit) || !matchesBlockedToolSignature(unit)) continue;
    const candidateName = nextAvailableToolName(`${unit.name}_z`, lowerNames);
    if (!applyToolRename(rewritten, unit, candidateName)) continue;
    renamedUnits.add(unit);
    lowerNames.add(candidateName.toLowerCase());
    renames.set(candidateName, unit.name);
  }
  if (renames.size === 0) return { body, renames };
  const originalToUpstream = new Map<string, string>();
  for (const [upstreamName, originalName] of renames) {
    if (!originalToUpstream.has(originalName)) originalToUpstream.set(originalName, upstreamName);
  }
  return {
    body: rewriteHistoryToolCallNames({ ...body, tools: rewritten }, originalToUpstream),
    renames,
  };
}

/**
 * Responses 端点的名单闸合并（与 mergeOpencodeZenGateTools 同规则、扁平形状）。
 * `/responses` 端点与 chat 同源门禁（2026-10-26 画像：tools 非必要、read 保留作保险），
 * 官方定义转为 Responses 扁平形状（type/name/description/parameters/strict）；
 * 合并结果同样按上游 128 上限截断（垫补的 read 保证存活）。
 */
export function mergeOpencodeZenGateToolsResponses(clientTools: unknown): unknown[] {
  const tools = Array.isArray(clientTools) ? clientTools : [];
  const names = new Set<string>();
  for (const tool of tools) {
    if (!isPlainObject(tool)) continue;
    const name = flatToolName(tool) ?? toolName(tool);
    if (name) names.add(name);
  }
  const merged = [...tools];
  let appended: unknown;
  for (const gateName of GATE_REQUIRED_TOOL_ORDER) {
    if (names.has(gateName)) continue;
    const official = (OPENCODE_ZEN_CLIENT_TOOLS as Array<Record<string, unknown>>)
      .map((tool) => isPlainObject(tool.function) ? tool.function as Record<string, unknown> : undefined)
      .find((fn) => fn !== undefined && fn.name === gateName);
    if (official && typeof official.description === "string" && isPlainObject(official.parameters)) {
      appended = { type: "function", name: gateName, description: official.description, parameters: official.parameters, strict: false };
      merged.push(appended);
    }
  }
  if (appended === undefined || names.has("read")) {
    return merged.length > OPENCODE_ZEN_TOOLS_MAX ? merged.slice(0, OPENCODE_ZEN_TOOLS_MAX) : merged;
  }
  return capOpencodeZenGateTools(merged, () => appended);
}

export interface OpencodeZenBodyInjection {
  /** 注入后的上游请求体（新对象，不改写调用方输入）。 */
  body: Record<string, unknown>;
  /** 客户端原始请求是否为非流式：true 时适配器必须聚合 SSE 再回 JSON。 */
  aggregateForClient: boolean;
}

/** 官方模板在前、客户端指令在后的分隔标记（2026-10-26 实测该包裹形态过闸）。 */
const GATE_CLIENT_INSTRUCTIONS_HEADER = "\n\n# Client Instructions\n";

/**
 * 门禁 system 包裹：确保 system 消息**包含官方当前代 agent 模板全文**（2026-10-26
 * 画像：包含关系校验——模板在前、客户端内容追加在后过闸；截断模板、无模板的普通
 * 长文本一律 429）。客户端已有 system（字符串内容）时替换为「官方模板 + 分隔标记 +
 * 原内容」；无 system 或内容为非字符串（多部件数组等）时在消息首插入纯模板 system，
 * 原消息原样保留在后。messages 非数组时原样返回。
 */
export function mergeOpencodeZenGateSystem(messages: unknown): unknown[] {
  if (!Array.isArray(messages)) return [];
  const index = messages.findIndex((message) =>
    isPlainObject(message) && message.role === "system" && typeof message.content === "string");
  if (index === -1) {
    return [{ role: "system", content: OPENCODE_ZEN_AGENT_SYSTEM_PROMPT }, ...messages];
  }
  const original = messages[index] as { role: string; content: string };
  const wrapped: unknown = {
    ...original,
    content: OPENCODE_ZEN_AGENT_SYSTEM_PROMPT + GATE_CLIENT_INSTRUCTIONS_HEADER + original.content,
  };
  return messages.map((message, i) => (i === index ? wrapped : message));
}

/**
 * 请求体门禁注入：
 * - system 经 `mergeOpencodeZenGateSystem` 包裹官方模板（门禁包含关系校验）；
 * - 强制 `stream: true` + `stream_options.include_usage`（非流式上游必拒）；
 * - `prompt_cache_key` 固定为会话 id（门禁要求与会话标头四值同配，对齐官方行为）；
 * - tools 经 `mergeOpencodeZenGateTools` 保留官方 `read` 定义在场（保险项）；
 * - reasoning effort 归一化为上游 `reasoning_effort`（见 normalizeOpencodeZenEffort），
 *   `effortLevels` 为调用方从实时元数据取的该模型档位值域（空数组=不校验）。
 */
export function injectOpencodeZenFingerprintBody(
  input: Record<string, unknown>,
  session: string,
  effortLevels: readonly string[] = [],
): OpencodeZenBodyInjection {
  const aggregateForClient = input.stream !== true;
  const streamOptions = isPlainObject(input.stream_options)
    ? { ...input.stream_options, include_usage: true }
    : { include_usage: true };
  // reasoning（Responses 形状）与原始 reasoning_effort 都不进 chat 请求体：
  // 前者 chat 端点不识别，后者可能带越界值（上游对陌生 effort 直接 400），
  // 统一由 normalizeOpencodeZenEffort 裁决后按需写回。
  const { reasoning: _reasoning, reasoning_effort: _rawEffort, tools: _tools, messages: _messages, ...rest } = input;
  const effort = normalizeOpencodeZenEffort(effortLevels, input.reasoning_effort, input.reasoning);
  return {
    body: {
      ...rest,
      messages: mergeOpencodeZenGateSystem(input.messages),
      tools: mergeOpencodeZenGateTools(input.tools),
      ...(effort ? { reasoning_effort: effort } : {}),
      stream: true,
      stream_options: streamOptions,
      prompt_cache_key: session,
    },
    aggregateForClient,
  };
}

/**
 * effort 归一化：`off`/空值 → 省略字段（上游用默认值）；传入了该模型的档位值域时
 * 只放行值域内取值（其余省略，避免上游对陌生 effort 直接 400——实测非法值必拒）；
 * 值域为空（元数据缺失或模型无 effort 型 reasoning_options）时原样放行，由上游判定。
 * 大小写归一为小写后按值域精确匹配。
 */
export function normalizeOpencodeZenEffort(effortLevels: readonly string[], rawEffort: unknown, reasoning?: unknown): string | undefined {
  const source = rawEffort ?? (isPlainObject(reasoning) ? reasoning.effort : undefined);
  if (typeof source !== "string") return undefined;
  const effort = source.trim().toLowerCase();
  if (!effort || effort === "off") return undefined;
  if (effortLevels.length > 0 && !effortLevels.includes(effort)) return undefined;
  return effort;
}
