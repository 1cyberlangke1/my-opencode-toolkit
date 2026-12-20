/**
 * 结构化自定义模型 JSON Schema。
 */
const CustomModelJson = {
  type: "object",
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    enabled: { type: "boolean" },
    limit: {
      type: "object",
      properties: {
        context: { type: "number" },
        output: { type: "number" },
      },
      additionalProperties: true,
    },
    capabilities: {
      type: "object",
      properties: {
        tools: { type: "boolean" },
        input: { type: "array", items: { type: "string" } },
        output: { type: "array", items: { type: "string" } },
      },
      additionalProperties: true,
    },
  },
  required: ["id"],
  additionalProperties: true,
} as const

/**
 * 结构化自定义提供商 JSON Schema。
 */
const CustomProviderJson = {
  type: "object",
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    npm: { type: "string" },
    options: {
      type: "object",
      properties: {
        baseURL: { type: "string" },
        apiKey: { anyOf: [{ type: "string" }, { type: "null" }] },
      },
      required: ["baseURL"],
      additionalProperties: true,
    },
    models: {
      type: "object",
      additionalProperties: CustomModelJson,
    },
  },
  required: ["id", "npm", "options", "models"],
  additionalProperties: true,
} as const

export const ProvidersGetOutputJson = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    providers: { type: "array", items: CustomProviderJson },
    error: { type: "string" },
  },
  required: ["ok", "providers"],
  additionalProperties: true,
} as const

export const ProviderSaveInputJson = {
  type: "object",
  properties: {
    provider: CustomProviderJson,
  },
  required: ["provider"],
  additionalProperties: false,
} as const

export const ProviderDeleteInputJson = {
  type: "object",
  properties: {
    providerID: { type: "string" },
  },
  required: ["providerID"],
  additionalProperties: false,
} as const

export const ProviderModelsFetchInputJson = {
  type: "object",
  properties: {
    baseURL: { type: "string" },
    apiKey: { type: "string" },
  },
  required: ["baseURL"],
  additionalProperties: false,
} as const

export const ProviderModelsFetchOutputJson = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    models: { type: "array", items: CustomModelJson },
    error: { type: "string" },
  },
  required: ["ok"],
  additionalProperties: true,
} as const

export const ProviderModelMatchInputJson = {
  type: "object",
  properties: {
    modelID: { type: "string" },
  },
  required: ["modelID"],
  additionalProperties: false,
} as const

export const ProviderModelMatchOutputJson = {
  type: "object",
  properties: {
    model: CustomModelJson,
  },
  required: ["model"],
  additionalProperties: true,
} as const

export const OkResultJson = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    error: { type: "string" },
  },
  required: ["ok"],
  additionalProperties: true,
} as const

export const AvailableModelsGetOutputJson = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    models: {
      type: "array",
      items: {
        type: "object",
        properties: {
          providerID: { type: "string" },
          id: { type: "string" },
          name: { type: "string" },
        },
        required: ["providerID", "id", "name"],
        additionalProperties: true,
      },
    },
    error: { type: "string" },
  },
  required: ["ok", "models"],
  additionalProperties: true,
} as const

export const EmptyInputJson = {
  type: "object",
  properties: {},
  additionalProperties: true,
} as const
