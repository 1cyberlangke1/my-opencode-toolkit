/**
 * OpenCode 全局配置文件 opencode.json(c) 的 AST 级安全读写引擎。
 *
 * 铁律：
 * 1. 采用 jsonc-parser 进行 AST 精确编辑，绝不破坏用户现有的其他配置、缩进与全部注释。
 * 2. 前置语法校验：若原有文件存在语法错误，绝对放弃写入并拦截报错。
 * 3. 后置内存自检：写入磁盘前在内存中二次解析，出现哪怕一个语法错误立刻终止。
 * 4. 原子落盘：写入 .tmp 临时文件再 rename 覆盖，防止断电或进程崩溃留下截断的半截文件。
 */

import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { applyEdits, modify, parse, printParseErrorCode, type ParseError } from "jsonc-parser"

import { stripTrailingNulls } from "../shared/atomic-write.ts"
import { globalConfigDirectory } from "../shared/config-paths.ts"
import { errorMessage, isNotFound, isRecord } from "../shared/json.ts"
import { editJsoncAtomic } from "../shared/settings-file.ts"
import { FALLBACK_CAPABILITIES, FALLBACK_LIMIT } from "./matcher.ts"
import type {
  CustomModelConfig,
  CustomProviderConfig,
} from "./types.ts"

const JSONC_FORMAT = { formattingOptions: { insertSpaces: true, tabSize: 2 } } as const

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback
}

function stringArray(value: unknown, fallback: readonly string[]): readonly string[] {
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : fallback
}

/**
 * 输入：可选配置目录（默认全局配置目录）。
 * 输出：实际存在的 opencode.jsonc / opencode.json 路径（都不存在则返回 opencode.json）。
 */
export function resolveOpenCodeConfigFile(configDir: string = globalConfigDirectory()): string {
  const jsonc = join(configDir, "opencode.jsonc")
  if (existsSync(jsonc)) return jsonc
  return join(configDir, "opencode.json")
}

/**
 * 从 opencode.json(c) 读取所有带 options.baseURL 的自定义提供商列表。
 *
 * 输入：配置文件绝对路径。
 * 输出：读取结果，包含自定义提供商数组。
 * 预期：原文件不存在返回空数组；原文件有语法错误返回 ok: false。
 */
export async function loadCustomProviders(
  filePath: string,
): Promise<{ readonly ok: true; readonly providers: CustomProviderConfig[] } | { readonly ok: false; readonly error: string }> {
  let text: string
  try {
    text = stripTrailingNulls(await readFile(filePath, "utf8"))
  } catch (error) {
    if (isNotFound(error)) return { ok: true, providers: [] }
    return { ok: false, error: errorMessage(error) }
  }

  const errors: ParseError[] = []
  const parsed: unknown = parse(text, errors, { allowTrailingComma: true })
  const first = errors[0]
  if (first !== undefined) {
    return {
      ok: false,
      error: `JSONC parse error: ${printParseErrorCode(first.error)} at offset ${first.offset.toString()}`,
    }
  }

  const rawProviders = isRecord(parsed) ? parsed["provider"] : undefined
  if (!isRecord(rawProviders)) return { ok: true, providers: [] }

  const providers: CustomProviderConfig[] = []
  for (const [id, rawEntry] of Object.entries(rawProviders)) {
    if (id === "__proto__" || id === "constructor" || id === "prototype") continue
    if (!isRecord(rawEntry)) continue
    const options = rawEntry["options"]
    if (!isRecord(options)) continue
    const baseURL = options["baseURL"]
    if (typeof baseURL !== "string" || baseURL.trim().length === 0) continue

    const name = typeof rawEntry["name"] === "string" ? rawEntry["name"] : id
    const npm = typeof rawEntry["npm"] === "string" ? rawEntry["npm"] : "@ai-sdk/openai-compatible"
    const apiKey = typeof options["apiKey"] === "string" ? options["apiKey"] : undefined

    const models: Record<string, CustomModelConfig> = {}
    const rawModels = rawEntry["models"]
    if (isRecord(rawModels)) {
      for (const [modelID, rawModel] of Object.entries(rawModels)) {
        if (modelID === "__proto__" || modelID === "constructor" || modelID === "prototype") continue
        if (!isRecord(rawModel)) continue
        const rawLimit = rawModel["limit"]
        const rawCaps = rawModel["capabilities"]
        models[modelID] = {
          ...rawModel,
          id: modelID,
          name: typeof rawModel["name"] === "string" ? rawModel["name"] : modelID,
          enabled: rawModel["enabled"] !== false,
          limit: isRecord(rawLimit)
            ? {
                context: positiveNumber(rawLimit["context"], FALLBACK_LIMIT.context),
                output: positiveNumber(rawLimit["output"], FALLBACK_LIMIT.output),
              }
            : FALLBACK_LIMIT,
          capabilities: isRecord(rawCaps)
            ? {
                tools: rawCaps["tools"] !== false,
                input: stringArray(rawCaps["input"], FALLBACK_CAPABILITIES.input),
                output: stringArray(rawCaps["output"], FALLBACK_CAPABILITIES.output),
              }
            : FALLBACK_CAPABILITIES,
        }
      }
    }

    providers.push({
      ...rawEntry,
      id,
      name,
      npm,
      options: {
        ...options,
        baseURL,
        ...(apiKey !== undefined ? { apiKey } : {}),
      },
      models,
    })
  }

  return { ok: true, providers }
}

/**
 * 安全保存一个自定义提供商到 opencode.json(c)。
 *
 * 输入：配置文件绝对路径、自定义提供商配置。
 * 输出：操作结果。
 * 预期：
 *   1. 前置校验：原文件存在语法错误立刻终止，绝不破坏原文件。
 *   2. AST 局部修改：保留所有原文件注释与缩进。
 *   3. 内存自检：修改后语法错误立刻终止。
 *   4. 原子替换：通过临时文件原子 rename。
 */
export async function saveCustomProvider(
  filePath: string,
  provider: CustomProviderConfig,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
  if (
    provider.id.length === 0 ||
    provider.id === "__proto__" ||
    provider.id === "constructor" ||
    provider.id === "prototype"
  ) {
    return { ok: false, error: `Invalid provider id: ${provider.id}` }
  }
  return editJsoncAtomic(filePath, (text, preParsed) => {
    const rawProviderMap = isRecord(preParsed["provider"]) ? preParsed["provider"] : undefined
    const rawTarget =
      rawProviderMap !== undefined && Object.hasOwn(rawProviderMap, provider.id)
        ? rawProviderMap[provider.id]
        : undefined
    const existingProvider: Record<string, unknown> = isRecord(rawTarget) ? rawTarget : {}
    const existingOptions = isRecord(existingProvider["options"]) ? existingProvider["options"] : {}
    const existingModels = isRecord(existingProvider["models"]) ? existingProvider["models"] : {}

    const basePath = ["provider", provider.id]
    let next = text
    if (preParsed["provider"] !== undefined && !isRecord(preParsed["provider"])) {
      next = applyEdits(next, modify(next, ["provider"], {}, JSONC_FORMAT))
    }
    if (rawTarget !== undefined && !isRecord(rawTarget)) {
      next = applyEdits(next, modify(next, basePath, {}, JSONC_FORMAT))
    }
    if (existingProvider["options"] !== undefined && !isRecord(existingProvider["options"])) {
      next = applyEdits(next, modify(next, [...basePath, "options"], {}, JSONC_FORMAT))
    }
    if (existingProvider["models"] !== undefined && !isRecord(existingProvider["models"])) {
      next = applyEdits(next, modify(next, [...basePath, "models"], {}, JSONC_FORMAT))
    }
    next = applyEdits(
      next,
      modify(next, [...basePath, "npm"], provider.npm.length > 0 ? provider.npm : "@ai-sdk/openai-compatible", JSONC_FORMAT),
    )
    next = applyEdits(
      next,
      modify(next, [...basePath, "name"], provider.name && provider.name.length > 0 ? provider.name : provider.id, JSONC_FORMAT),
    )
    next = applyEdits(next, modify(next, [...basePath, "options", "baseURL"], provider.options.baseURL, JSONC_FORMAT))
    const rawApiKey = provider.options.apiKey
    if (typeof rawApiKey === "string") {
      const nextApiKey = rawApiKey.length > 0 ? rawApiKey : undefined
      if (nextApiKey !== undefined || "apiKey" in existingOptions) {
        next = applyEdits(next, modify(next, [...basePath, "options", "apiKey"], nextApiKey, JSONC_FORMAT))
      }
    }

    for (const [modelID, m] of Object.entries(provider.models)) {
      if (modelID === "__proto__" || modelID === "constructor" || modelID === "prototype") continue
      const existingModel =
        Object.hasOwn(existingModels, modelID) && isRecord(existingModels[modelID])
          ? existingModels[modelID]
          : undefined
      const existingLimit = existingModel !== undefined && isRecord(existingModel["limit"]) ? existingModel["limit"] : {}
      const existingCaps =
        existingModel !== undefined && isRecord(existingModel["capabilities"]) ? existingModel["capabilities"] : {}
      const nextLimit = {
        ...existingLimit,
        context: positiveNumber(m.limit?.context, FALLBACK_LIMIT.context),
        output: positiveNumber(m.limit?.output, FALLBACK_LIMIT.output),
      }
      const nextCaps = {
        ...existingCaps,
        tools: m.capabilities?.tools ?? FALLBACK_CAPABILITIES.tools,
        input: m.capabilities?.input ?? FALLBACK_CAPABILITIES.input,
        output: m.capabilities?.output ?? FALLBACK_CAPABILITIES.output,
      }
      if (existingModel !== undefined) {
        const modelPath = [...basePath, "models", modelID]
        next = applyEdits(next, modify(next, [...modelPath, "name"], m.name ?? modelID, JSONC_FORMAT))
        next = applyEdits(next, modify(next, [...modelPath, "enabled"], m.enabled === false ? false : undefined, JSONC_FORMAT))
        if (isRecord(existingModel["limit"])) {
          next = applyEdits(next, modify(next, [...modelPath, "limit", "context"], nextLimit.context, JSONC_FORMAT))
          next = applyEdits(next, modify(next, [...modelPath, "limit", "output"], nextLimit.output, JSONC_FORMAT))
        } else {
          next = applyEdits(next, modify(next, [...modelPath, "limit"], nextLimit, JSONC_FORMAT))
        }
        if (isRecord(existingModel["capabilities"])) {
          next = applyEdits(next, modify(next, [...modelPath, "capabilities", "tools"], nextCaps.tools, JSONC_FORMAT))
          next = applyEdits(next, modify(next, [...modelPath, "capabilities", "input"], nextCaps.input, JSONC_FORMAT))
          next = applyEdits(next, modify(next, [...modelPath, "capabilities", "output"], nextCaps.output, JSONC_FORMAT))
        } else {
          next = applyEdits(next, modify(next, [...modelPath, "capabilities"], nextCaps, JSONC_FORMAT))
        }
      } else {
        const modelValue: Record<string, unknown> = {
          name: m.name ?? modelID,
          ...(m.enabled === false ? { enabled: false } : {}),
          limit: nextLimit,
          capabilities: nextCaps,
        }
        next = applyEdits(next, modify(next, [...basePath, "models", modelID], modelValue, JSONC_FORMAT))
      }
    }

    for (const existingID of Object.keys(existingModels)) {
      if (existingID === "__proto__" || existingID === "constructor" || existingID === "prototype") continue
      if (!Object.hasOwn(provider.models, existingID)) {
        next = applyEdits(next, modify(next, [...basePath, "models", existingID], undefined, JSONC_FORMAT))
      }
    }

    return next
  })
}

/**
 * 从 opencode.json(c) 中安全移除一个提供商。
 *
 * 输入：配置文件路径、提供商 ID。
 * 输出：操作结果。
 * 预期：仅删除该提供商节点，保留其余全部内容和注释。
 */
export async function deleteCustomProvider(
  filePath: string,
  providerID: string,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
  if (
    providerID.length === 0 ||
    providerID === "__proto__" ||
    providerID === "constructor" ||
    providerID === "prototype"
  ) {
    return { ok: false, error: `Invalid provider id: ${providerID}` }
  }
  return editJsoncAtomic(
    filePath,
    (text) => applyEdits(text, modify(text, ["provider", providerID], undefined, JSONC_FORMAT)),
    { createIfMissing: false },
  )
}
