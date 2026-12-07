import fs from "node:fs";
import path from "node:path";

type JsonObject = Record<string, unknown>;

/** 缺失的 agent 开关使用安装默认值，显式 false 与未知字段保持原样。 */
export const AGENT_DEFAULTS = {
  zcode: true,
  codebuddy: true,
  qoder: true,
  agy: true,
  opencodeZen: true,
} as const;

export function agentConfigEnabled(config: object, key: keyof typeof AGENT_DEFAULTS): boolean {
  const value = (config as JsonObject)[key];
  return value === undefined || value === true;
}

export function effectiveAgentConfig<T extends object>(config: T): T & Record<keyof typeof AGENT_DEFAULTS, boolean> {
  return { ...AGENT_DEFAULTS, ...config };
}

interface JsonSchema {
  type?: "object" | "array" | "string" | "number" | "integer" | "boolean";
  required?: string[];
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  pattern?: string;
  format?: "uri";
  uniqueItems?: boolean;
  enum?: (string | number)[];
  /** 联合类型：值满足任一分支即合法（如 codebuddyAccount 的字符串 | 按地域对象）。 */
  anyOf?: JsonSchema[];
  /** 为 false 时拒绝 properties 之外的键。 */
  additionalProperties?: boolean;
}

const CONFIG_SCHEMA = JSON.parse(fs.readFileSync(
  path.resolve(import.meta.dir, "../config.schema.json"),
  "utf8",
)) as JsonSchema;
const PACKAGE_JSON = JSON.parse(fs.readFileSync(
  path.resolve(import.meta.dir, "../package.json"),
  "utf8",
)) as { version?: unknown };

const packageVersion = PACKAGE_JSON.version;
// 版本缺失或非法时回落 "latest"：与 Release 资产口径一致，引用方至少解析到最新版而不是失联。
export const GATEWAY_CONFIG_VERSION =
  typeof packageVersion === "string" && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(packageVersion)
    ? packageVersion
    : "latest";
// 固定指向最新 Release 的 schema 资产：地址稳定可解析，install 时覆盖进用户配置。
export const GATEWAY_CONFIG_SCHEMA_URL =
  "https://github.com/aceHubert/codex-cliproxy-gateway/releases/latest/download/config.schema.json";

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface LegacyFieldMigration {
  /** 旧字段名（config.json 历史键）。 */
  old: string;
  /** 新字段名。 */
  next: string;
  /** 旧值类型判定：不合法（如被手改成其他类型）时不迁移，交由 schema 软告警。 */
  valid: (value: unknown) => boolean;
  /** 结构迁移时提取新字段值；普通更名直接保留原值。 */
  convert?: (value: unknown) => unknown;
}

/**
 * 配置兼容迁移表：历史字段更名只需在此登记一条，读取归一化（loadGatewayConfig）
 * 与命令前置的文件级迁移（syncGatewayConfigFile 删除旧键 + 审计）都会自动生效。
 */
export const LEGACY_FIELD_MIGRATIONS: readonly LegacyFieldMigration[] = [
  { old: "cliproxyBaseUrl", next: "upstreamBaseUrl", valid: (value) => typeof value === "string" },
  { old: "cpaOnly", next: "upstreamOnly", valid: (value) => typeof value === "boolean" },
  { old: "upstream_type", next: "upstreamType", valid: (value) => typeof value === "string" },
  {
    old: "zai",
    next: "zcode",
    valid: (value) => isJsonObject(value) && typeof value.enabled === "boolean",
    convert: (value) => (value as JsonObject).enabled,
  },
  {
    old: "codebuddyRegion",
    next: "codebuddyAccount",
    valid: (value) => value === "auto" || value === "cn" || value === "intl",
    // 旧地域偏好无法映射到具体账号：一律归一为 auto（最近刷新的登录），
    // 需要锁定账号的用户在 codebuddy --switch 里重新显式选择。
    convert: () => "auto",
  },
];

/**
 * 读取配置时把旧字段值补齐为新键（就地修改，保留旧键供文件级迁移判断）；
 * 迁移只发生在新键缺失且旧值类型合法时，绝不覆盖用户已写的新值。
 * codebuddyAccount 的历史哨兵 "default" 同样在此归一为 "auto"，CLI、网关与 Web UI
 * 三条读取路径都立即理解旧文件；文件级改写与审计见 syncGatewayConfigFile。
 */
export function migrateLegacyConfig(config: JsonObject): JsonObject {
  for (const { old, next, valid, convert } of LEGACY_FIELD_MIGRATIONS) {
    if (config[next] === undefined && valid(config[old])) {
      config[next] = convert ? convert(config[old]) : config[old];
    }
  }
  if (config.codebuddyAccount === "default") config.codebuddyAccount = "auto";
  return config;
}

export function mergeMissingConfig(
  current: JsonObject,
  additions: JsonObject,
  prefix = "",
): { config: JsonObject; added: string[] } {
  const config = { ...current };
  const added: string[] = [];
  for (const [key, value] of Object.entries(additions)) {
    const keyPath = prefix ? `${prefix}.${key}` : key;
    if (!Object.hasOwn(config, key)) {
      config[key] = structuredClone(value);
      added.push(keyPath);
    } else if (isJsonObject(config[key]) && isJsonObject(value)) {
      const nested = mergeMissingConfig(config[key], value, keyPath);
      config[key] = nested.config;
      added.push(...nested.added);
    }
  }
  return { config, added };
}

function matchesType(value: unknown, type: NonNullable<JsonSchema["type"]>): boolean {
  if (type === "object") return isJsonObject(value);
  if (type === "array") return Array.isArray(value);
  if (type === "integer") return typeof value === "number" && Number.isInteger(value);
  return typeof value === type;
}

function validate(value: unknown, schema: JsonSchema, location: string, warnings: string[]): void {
  if (schema.anyOf) {
    // 只在与值的类型相符的分支里找具体原因：字符串写错格式时报该分支的格式告警，
    // 类型整体不符（如数字）时直接说明可接受的类型。
    const typed = schema.anyOf.filter((candidate) => candidate.type === undefined || matchesType(value, candidate.type));
    const failures = typed.map((candidate) => {
      const branch: string[] = [];
      validate(value, candidate, location, branch);
      return branch;
    });
    if (typed.length === 0) {
      const names = [...new Set(schema.anyOf.map((candidate) => candidate.type ?? "any"))];
      warnings.push(`${location} should be ${names.join(" or ")}`);
      return;
    }
    if (!failures.some((branch) => branch.length === 0)) {
      warnings.push(...failures[0]!);
      return;
    }
    return;
  }
  if (schema.type && !matchesType(value, schema.type)) {
    warnings.push(`${location} should be ${schema.type}`);
    return;
  }
  if (schema.enum && !schema.enum.includes(value as string | number)) {
    warnings.push(`${location} should be one of ${schema.enum.join(", ")}`);
    return;
  }
  if (isJsonObject(value)) {
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) warnings.push(`${location}.${key} is required`);
    }
    for (const [key, childSchema] of Object.entries(schema.properties ?? {})) {
      if (Object.hasOwn(value, key)) validate(value[key], childSchema, `${location}.${key}`, warnings);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(schema.properties ?? {}, key)) warnings.push(`${location}.${key} is not a supported field`);
      }
    }
  }
  if (Array.isArray(value)) {
    if (schema.items) {
      value.forEach((item, index) => validate(item, schema.items!, `${location}[${index}]`, warnings));
    }
    if (schema.uniqueItems && new Set(value.map((item) => JSON.stringify(item))).size !== value.length) {
      warnings.push(`${location} should not contain duplicates`);
    }
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) warnings.push(`${location} should be >= ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) warnings.push(`${location} should be <= ${schema.maximum}`);
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) warnings.push(`${location} should not be empty`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) warnings.push(`${location} has an invalid format`);
    if (schema.format === "uri") {
      try {
        new URL(value);
      } catch {
        warnings.push(`${location} should be a valid URI`);
      }
    }
  }
}

export function gatewayConfigWarnings(value: unknown): string[] {
  const warnings: string[] = [];
  validate(value, CONFIG_SCHEMA, "$", warnings);
  return warnings;
}
