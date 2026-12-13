/** 面板查询输入。 */
export const PanelInputJson = {
  type: "object",
  properties: { sessionID: { type: "string" } },
  required: ["sessionID"],
  additionalProperties: false,
} as const

/** 工具计数列表；面板统计与子代理详情共用同一形状。 */
const ToolCountsJson = {
  type: "array",
  items: {
    type: "object",
    properties: { name: { type: "string" }, count: { type: "number" } },
    required: ["name", "count"],
    additionalProperties: false,
  },
} as const

/** 面板里的目标摘要。 */
const PanelGoalJson = {
  type: "object",
  properties: {
    objective: { type: "string" },
    status: { type: "string", enum: ["active", "paused", "blocked", "budget_limited", "complete"] },
    tokensUsed: { type: "number" },
    inputTokens: { type: "number" },
    outputTokens: { type: "number" },
    cachedTokens: { type: "number" },
    tokenBudget: { type: "number" },
    timeUsedSeconds: { type: "number" },
    updatedAt: { type: "number" },
  },
  required: ["objective", "status", "tokensUsed", "timeUsedSeconds", "updatedAt"],
  additionalProperties: false,
} as const

/** 面板里的循环摘要。 */
const PanelLoopJson = {
  type: "object",
  properties: {
    id: { type: "string" },
    mode: { type: "string", enum: ["fixed", "dynamic"] },
    prompt: { type: "string" },
    nextFireAt: { type: "number" },
  },
  required: ["id", "mode", "prompt"],
  additionalProperties: false,
} as const

/** 面板里的定时任务摘要。 */
const PanelJobJson = {
  type: "object",
  properties: {
    id: { type: "string" },
    cron: { type: "string" },
    prompt: { type: "string" },
    recurring: { type: "boolean" },
    requestedAt: { type: "number" },
    expiresAt: { type: "number" },
    nextRunAt: { type: "number" },
  },
  required: ["id", "cron", "prompt"],
  additionalProperties: false,
} as const

/** 面板里的统计。 */
const PanelStatsJson = {
  type: "object",
  properties: {
    steps: { type: "number" },
    input: { type: "number" },
    output: { type: "number" },
    cached: { type: "number" },
    lastInput: { type: "number" },
    lastCachedAt: { type: "number" },
    hitRate: { type: "number" },
    subagents: { type: "number" },
    /** 最近一次被调用的工具名；没有记录时为 null。 */
    lastTool: { anyOf: [{ type: "string" }, { type: "null" }] },
    tools: ToolCountsJson,
  },
  required: ["steps", "input", "output", "cached", "hitRate", "subagents", "lastTool", "tools"],
  additionalProperties: false,
} as const

/** 面板里的子代理摘要。 */
const PanelSubagentJson = {
  type: "object",
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    agent: { type: "string" },
    outcome: { type: "string", enum: ["succeeded", "failed", "interrupted"] },
    updatedAt: { type: "number" },
    input: { type: "number" },
    output: { type: "number" },
    cached: { type: "number" },
  },
  required: ["id", "title", "updatedAt", "input", "output", "cached"],
  additionalProperties: false,
} as const

/** 子代理展开后的详细统计。 */
export const PanelSubagentDetailJson = {
  type: "object",
  properties: {
    steps: { type: "number" },
    input: { type: "number" },
    output: { type: "number" },
    cached: { type: "number" },
    hitRate: { type: "number" },
    tools: ToolCountsJson,
  },
  required: ["steps", "input", "output", "cached", "hitRate", "tools"],
  additionalProperties: false,
} as const

export const PanelOutputJson = {
  type: "object",
  properties: {
    goal: { anyOf: [PanelGoalJson, { type: "null" }] },
    loops: { type: "array", items: PanelLoopJson },
    jobs: { type: "array", items: PanelJobJson },
    stats: PanelStatsJson,
    subagents: { type: "array", items: PanelSubagentJson },
  },
  required: ["goal", "loops", "jobs", "stats", "subagents"],
  additionalProperties: false,
} as const

/** 统计变化后通知 TUI 立刻刷新面板。 */
export const PanelUpdatedEventJson = {
  type: "object",
  properties: { sessionID: { type: "string" } },
  required: ["sessionID"],
  additionalProperties: false,
} as const

/** Plan 模式跳过 cron/loop 时发给 TUI 的 toast 事件。 */
export const ToastEventJson = {
  type: "object",
  properties: {
    reason: { type: "string", enum: ["planSkipped"] },
    kind: { type: "string", enum: ["cron", "loop"] },
    sessionID: { type: "string" },
  },
  required: ["reason", "kind", "sessionID"],
  additionalProperties: false,
} as const
