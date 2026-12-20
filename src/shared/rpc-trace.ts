/**
 * 上下文轨迹（/trace）RPC 类型与 JSON Schema 定义。
 *
 * 预期：保持纯 TS 零外部运行时依赖，供服务端与 TUI 打包共用。
 */

/** 轨迹条目类型（对齐 DeepSeek Harness 轨迹泳道与角色徽标）。 */
export type TraceEntryKind =
  | "system"
  | "user"
  | "context"
  | "assistant"
  | "tool"
  | "subtool"
  | "compaction"

/** 轨迹条目状态。 */
export type TraceEntryStatus = "completed" | "running" | "error" | "streaming"

/** 单条轨迹 Token 明细。 */
export type TraceTokens = {
  readonly input?: number
  readonly output?: number
  readonly reasoning?: number
  readonly cacheRead?: number
  readonly cacheWrite?: number
  readonly total?: number
}

/** 轨迹时间轴与列表中的单条记录。 */
export type TraceEntry = {
  readonly id: string
  /** 0-based 顺序索引。 */
  readonly index: number
  /** 轮次号（0 = 初始系统提示词，1..N = 对话轮次）。 */
  readonly turn: number
  /** 当前轮次内的步骤序号（助手/工具为 1..M，用户输入为 0）。 */
  readonly step: number
  readonly kind: TraceEntryKind
  /** 所属泳道：0 = 输入，1 = 模型，2 = 工具。 */
  readonly lane: 0 | 1 | 2
  readonly title: string
  readonly preview: string
  /** 未折叠的完整原始正文 / JSON。 */
  readonly rawContent: string
  /** 助手思考内容（可选）。 */
  readonly reasoning?: string
  /** 工具原始入参 JSON（可选）。 */
  readonly inputRaw?: string
  /** 工具原始输出或错误详情（可选）。 */
  readonly outputRaw?: string
  readonly model?: string
  readonly agent?: string
  readonly status?: TraceEntryStatus
  readonly finish?: string
  readonly isError?: boolean
  readonly startedAt?: number
  readonly completedAt?: number
  readonly durationMs?: number
  readonly reasoningMs?: number
  readonly tokens?: TraceTokens
  readonly cost?: number
  /** 会话级模型请求序号（如 请求 #2）。 */
  readonly requestNumber?: number
  /** 工具条目的父助手索引，供一键折叠调用/子调用。 */
  readonly parentIndex?: number
}

/** 当前会话注册的工具目录摘要（供点击系统提示词时展示）。 */
export type TraceToolCatalogItem = {
  readonly name: string
  readonly description: string
}

/** 上下文轨迹完整载荷。 */
export type ContextTraceData = {
  readonly sessionID: string
  readonly title: string
  readonly agent?: string
  readonly model?: string
  readonly entries: readonly TraceEntry[]
  readonly tools: readonly TraceToolCatalogItem[]
  readonly totalTurns: number
  readonly capturedAt: number
}

/** 上下文轨迹查询输入 Schema。 */
export const ContextTraceInputJson = {
  type: "object",
  properties: { sessionID: { type: "string" } },
  required: ["sessionID"],
  additionalProperties: false,
} as const

const TraceTokensJson = {
  type: "object",
  properties: {
    input: { type: "number" },
    output: { type: "number" },
    reasoning: { type: "number" },
    cacheRead: { type: "number" },
    cacheWrite: { type: "number" },
    total: { type: "number" },
  },
  additionalProperties: false,
} as const

const TraceEntryJson = {
  type: "object",
  properties: {
    id: { type: "string" },
    index: { type: "number" },
    turn: { type: "number" },
    step: { type: "number" },
    kind: {
      type: "string",
      enum: ["system", "user", "context", "assistant", "tool", "subtool", "compaction"],
    },
    lane: { type: "number", enum: [0, 1, 2] },
    title: { type: "string" },
    preview: { type: "string" },
    rawContent: { type: "string" },
    reasoning: { type: "string" },
    inputRaw: { type: "string" },
    outputRaw: { type: "string" },
    model: { type: "string" },
    agent: { type: "string" },
    status: { type: "string", enum: ["completed", "running", "error", "streaming"] },
    finish: { type: "string" },
    isError: { type: "boolean" },
    startedAt: { type: "number" },
    completedAt: { type: "number" },
    durationMs: { type: "number" },
    reasoningMs: { type: "number" },
    tokens: TraceTokensJson,
    cost: { type: "number" },
    requestNumber: { type: "number" },
    parentIndex: { type: "number" },
  },
  required: ["id", "index", "turn", "step", "kind", "lane", "title", "preview", "rawContent"],
  additionalProperties: false,
} as const

const TraceToolCatalogItemJson = {
  type: "object",
  properties: {
    name: { type: "string" },
    description: { type: "string" },
  },
  required: ["name", "description"],
  additionalProperties: false,
} as const

/** 上下文轨迹输出 Schema。 */
export const ContextTraceOutputJson = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    title: { type: "string" },
    agent: { type: "string" },
    model: { type: "string" },
    entries: { type: "array", items: TraceEntryJson },
    tools: { type: "array", items: TraceToolCatalogItemJson },
    totalTurns: { type: "number" },
    capturedAt: { type: "number" },
  },
  required: ["sessionID", "title", "entries", "tools", "totalTurns", "capturedAt"],
  additionalProperties: false,
} as const
