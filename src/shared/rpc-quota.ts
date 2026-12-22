/** 单个配额窗口 JSON Schema。 */
const QuotaWindowJson = {
  type: "object",
  properties: {
    id: { type: "string" },
    label: { type: "string" },
    percent: { type: "number" },
    limited: { type: "boolean" },
    resetsAt: { type: "number" },
    detail: { type: "string" },
  },
  required: ["id", "label", "percent", "limited"],
  additionalProperties: false,
} as const

/** 单个已登录套餐配额快照 JSON Schema。 */
const QuotaPlanSnapshotJson = {
  type: "object",
  properties: {
    id: { type: "string" },
    providerIDs: { type: "array", items: { type: "string" } },
    modelIDs: { type: "array", items: { type: "string" } },
    label: { type: "string" },
    source: { type: "string", enum: ["native", "oauth", "api"] },
    windows: { type: "array", items: QuotaWindowJson },
    fetchedAt: { type: "number" },
  },
  required: ["id", "providerIDs", "label", "source", "windows", "fetchedAt"],
  additionalProperties: false,
} as const

/** `quotaGet` RPC 返回 Schema。 */
export const QuotaGetOutputJson = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    plans: { type: "array", items: QuotaPlanSnapshotJson },
    fetchedAt: { type: "number" },
  },
  required: ["ok", "plans", "fetchedAt"],
  additionalProperties: false,
} as const
