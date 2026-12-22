/** 配置层路径：全局在前，项目由远到近。 */
const LayersJson = {
  type: "array",
  items: { type: "string" },
} as const

/** 设置读取的输入。 */
export const SettingsGetInputJson = {
  type: "object",
  properties: { layers: LayersJson },
  additionalProperties: false,
} as const

/** 设置对象的字段表；写入与读取共用同一份，避免两处漂移。 */
const SettingsFields = {
  lang: { type: "string", enum: ["auto", "zh", "en"] },
  enabled: { type: "boolean" },
  notification: {
    type: "object",
    properties: {
      enabled: { type: "boolean" },
      onComplete: { type: "boolean" },
      onQuestion: { type: "boolean" },
      onPermission: { type: "boolean" },
      onlyMainSession: { type: "boolean" },
    },
    required: ["enabled", "onComplete", "onQuestion", "onPermission", "onlyMainSession"],
    additionalProperties: false,
  },
  scheduling: {
    type: "object",
    properties: { enabled: { type: "boolean" }, showInSidebar: { type: "boolean" } },
    required: ["enabled", "showInSidebar"],
    additionalProperties: false,
  },
  sidebar: {
    type: "object",
    properties: { showTools: { type: "boolean" }, showSubagents: { type: "boolean" } },
    required: ["showTools", "showSubagents"],
    additionalProperties: false,
  },
  contextStats: {
    type: "object",
    properties: {
      enabled: { type: "boolean" },
      showInput: { type: "boolean" },
      showOutput: { type: "boolean" },
      showCache: { type: "boolean" },
      showHitRate: { type: "boolean" },
    },
    required: ["enabled", "showInput", "showOutput", "showCache", "showHitRate"],
    additionalProperties: false,
  },
  time: {
    type: "object",
    properties: {
      enabled: { type: "boolean" },
      mode: { type: "string", enum: ["interval", "steps"] },
      intervalSeconds: { type: "number" },
      intervalSteps: { type: "number" },
      format: { type: "string" },
      timezone: { type: "string" },
    },
    required: ["enabled", "mode", "intervalSeconds", "intervalSteps", "format", "timezone"],
    additionalProperties: false,
  },
  editor: {
    type: "object",
    properties: {
      enabled: { type: "boolean" },
      command: { type: "string" },
      showHint: { type: "boolean" },
    },
    required: ["enabled", "command", "showHint"],
    additionalProperties: false,
  },
  billingGuard: {
    type: "object",
    properties: {
      enabled: { type: "boolean" },
    },
    required: ["enabled"],
    additionalProperties: false,
  },
  commitAttribution: {
    type: "object",
    properties: {
      enabled: { type: "boolean" },
      mainEnabled: { type: "boolean" },
      subagentEnabled: { type: "boolean" },
      includeSwitchedModels: { type: "boolean" },
      mainTemplate: { type: "string" },
      subagentTemplate: { type: "string" },
      showTokenUsage: { type: "boolean" },
      showCost: { type: "boolean" },
      costCurrency: { type: "string" },
      usageTemplate: { type: "string" },
      defaultEmail: { type: "string" },
      rules: {
        type: "array",
        items: {
          type: "object",
          properties: {
            keywords: { type: "array", items: { type: "string" } },
            email: { type: "string" },
          },
          required: ["keywords", "email"],
          additionalProperties: false,
        },
      },
    },
    required: [
      "enabled",
      "mainEnabled",
      "subagentEnabled",
      "includeSwitchedModels",
      "mainTemplate",
      "subagentTemplate",
      "showTokenUsage",
      "showCost",
      "costCurrency",
      "usageTemplate",
      "defaultEmail",
      "rules",
    ],
    additionalProperties: false,
  },
  sessionCleanup: {
    type: "object",
    properties: {
      enabled: { type: "boolean" },
      retentionDays: { type: "number" },
      showInSidebar: { type: "boolean" },
    },
    required: ["enabled", "retentionDays", "showInSidebar"],
    additionalProperties: false,
  },
  subagentModelGuard: {
    type: "object",
    properties: {
      enabled: { type: "boolean" },
      allowedModels: { type: "array", items: { type: "string" } },
      pruneUnavailableModels: { type: "boolean" },
    },
    required: ["enabled", "allowedModels", "pruneUnavailableModels"],
    additionalProperties: false,
  },
  quota: {
    type: "object",
    properties: {
      displayMode: { type: "string", enum: ["plan-only", "always", "off"] },
      disabledPlans: { type: "array", items: { type: "string" } },
    },
    required: ["displayMode", "disabledPlans"],
    additionalProperties: false,
  },
} as const

const SettingsRequired = [
  "lang",
  "enabled",
  "notification",
  "scheduling",
  "sidebar",
  "contextStats",
  "time",
  "editor",
  "billingGuard",
  "commitAttribution",
  "sessionCleanup",
  "subagentModelGuard",
  "quota",
] as const

/** 设置写入的输入：完整设置 + 层路径。 */
export const SettingsSetInputJson = {
  type: "object",
  properties: { ...SettingsFields, layers: LayersJson },
  required: SettingsRequired,
  additionalProperties: false,
} as const

/** 设置对象的 JSON Schema，服务端与 TUI 共用。 */
export const SettingsJson = {
  type: "object",
  properties: SettingsFields,
  required: SettingsRequired,
  additionalProperties: false,
} as const
