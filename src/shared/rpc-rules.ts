/**
 * 规则文件管理（/rules，管理 AGENTS.md / CLAUDE.md / instructions）RPC 类型与 JSON Schema 定义。
 *
 * 预期：纯 TS 零外部运行时依赖，供服务端与 TUI 打包共用。
 */

/** 规则文件所属层级。 */
export type RuleScope = "global" | "project" | "nested" | "instruction"

/** 规则文件当前生效状态。 */
export type RuleStatus = "active" | "fallback" | "lazy" | "missing" | "url"

/** 单条规则文件摘要与内容。 */
export type RuleEntry = {
  readonly id: string
  readonly path: string
  readonly displayPath: string
  readonly scope: RuleScope
  readonly status: RuleStatus
  readonly exists: boolean
  readonly lines: number
  readonly bytes: number
  readonly estimatedTokens: number
  readonly updatedAt: number
  readonly content: string
  readonly truncated: boolean
}

/** 当前工作区全部规则文件快照。 */
export type RulesListData = {
  readonly workspaceDir: string
  readonly projectRoot: string
  readonly globalDir: string
  readonly entries: readonly RuleEntry[]
  readonly totalLines: number
  readonly totalTokens: number
}

/** 保存规则文件结果。 */
export type RuleSaveResult = {
  readonly ok: boolean
  readonly entry?: RuleEntry
  readonly error?: string
}

/** 使用外部编辑器打开规则文件结果。 */
export type RuleOpenExternalResult = {
  readonly ok: boolean
  readonly editor?: string
  readonly error?: string
}

const RuleEntryJson = {
  type: "object",
  properties: {
    id: { type: "string" },
    path: { type: "string" },
    displayPath: { type: "string" },
    scope: { type: "string", enum: ["global", "project", "nested", "instruction"] },
    status: { type: "string", enum: ["active", "fallback", "lazy", "missing", "url"] },
    exists: { type: "boolean" },
    lines: { type: "number" },
    bytes: { type: "number" },
    estimatedTokens: { type: "number" },
    updatedAt: { type: "number" },
    content: { type: "string" },
    truncated: { type: "boolean" },
  },
  required: [
    "id",
    "path",
    "displayPath",
    "scope",
    "status",
    "exists",
    "lines",
    "bytes",
    "estimatedTokens",
    "updatedAt",
    "content",
    "truncated",
  ],
  additionalProperties: false,
} as const

export const RulesListOutputJson = {
  type: "object",
  properties: {
    workspaceDir: { type: "string" },
    projectRoot: { type: "string" },
    globalDir: { type: "string" },
    entries: { type: "array", items: RuleEntryJson },
    totalLines: { type: "number" },
    totalTokens: { type: "number" },
  },
  required: ["workspaceDir", "projectRoot", "globalDir", "entries", "totalLines", "totalTokens"],
  additionalProperties: false,
} as const

export const RuleSaveInputJson = {
  type: "object",
  properties: {
    path: { type: "string" },
    content: { type: "string" },
  },
  required: ["path", "content"],
  additionalProperties: false,
} as const

export const RuleSaveOutputJson = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    entry: RuleEntryJson,
    error: { type: "string" },
  },
  required: ["ok"],
  additionalProperties: false,
} as const

export const RuleOpenExternalInputJson = {
  type: "object",
  properties: {
    path: { type: "string" },
    editorCommand: { type: "string" },
  },
  required: ["path"],
  additionalProperties: false,
} as const

export const RuleOpenExternalOutputJson = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    editor: { type: "string" },
    error: { type: "string" },
  },
  required: ["ok"],
  additionalProperties: false,
} as const
