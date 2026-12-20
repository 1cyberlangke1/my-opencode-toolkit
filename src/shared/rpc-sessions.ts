/** 会话列表查询输入。 */
export const SessionsListInputJson = {
  type: "object",
  properties: {
    search: { type: "string" },
    includeArchived: { type: "boolean" },
  },
  additionalProperties: false,
} as const

/** 单条会话摘要。 */
const SessionSummaryJson = {
  type: "object",
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    directory: { type: "string" },
    createdAt: { type: "number" },
    updatedAt: { type: "number" },
    archived: { type: "boolean" },
    running: { type: "boolean" },
    totalTokens: { type: "number" },
  },
  required: ["id", "title", "directory", "createdAt", "updatedAt", "archived", "running", "totalTokens"],
  additionalProperties: false,
} as const

/** 会话列表查询输出。 */
export const SessionsListOutputJson = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    sessions: {
      type: "array",
      items: SessionSummaryJson,
    },
    error: { type: "string" },
  },
  required: ["ok", "sessions"],
  additionalProperties: false,
} as const

/** 删除单个会话输入。 */
export const SessionDeleteInputJson = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
  },
  required: ["sessionID"],
  additionalProperties: false,
} as const

/** 批量清理过期会话输入。 */
export const SessionsPruneInputJson = {
  type: "object",
  properties: {
    retentionDays: { type: "number" },
    dryRun: { type: "boolean" },
    excludeSessionIDs: {
      type: "array",
      items: { type: "string" },
    },
  },
  additionalProperties: false,
} as const

/** 批量清理过期会话输出。 */
export const SessionsPruneOutputJson = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    retentionDays: { type: "number" },
    matchedCount: { type: "number" },
    deletedIDs: {
      type: "array",
      items: { type: "string" },
    },
    skippedRunning: { type: "number" },
    failedCount: { type: "number" },
    error: { type: "string" },
  },
  required: ["ok", "retentionDays", "matchedCount", "deletedIDs", "skippedRunning", "failedCount"],
  additionalProperties: false,
} as const

/** 批量清理过期会话的实时进度事件。 */
export const SessionsPruneProgressEventJson = {
  type: "object",
  properties: {
    done: { type: "number" },
    total: { type: "number" },
    deleted: { type: "number" },
    failed: { type: "number" },
  },
  required: ["done", "total", "deleted", "failed"],
  additionalProperties: false,
} as const
