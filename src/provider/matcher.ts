/**
 * 模型能力模糊匹配与兜底生成器。
 */

import { formatTokens } from "../shared/format.ts"
import { similarityScore } from "../shared/model-fuzzy.ts"
import type {
  CustomModelCapabilities,
  CustomModelLimit,
  KnownModelRef,
  MatchedModelResult,
} from "./types.ts"

export { similarityScore }

/** 兜底上下文上限：128,000 (128k)。 */
export const FALLBACK_LIMIT: CustomModelLimit = {
  context: 128000,
  output: 4096,
}

/** 兜底能力：开启工具调用，纯文本输入输出。 */
export const FALLBACK_CAPABILITIES: CustomModelCapabilities = {
  tools: true,
  input: ["text"],
  output: ["text"],
}

/**
 * 将远端模型 ID 与已知模型库做模糊匹配；若未匹配上则回落到 128k 兜底配置。
 *
 * 输入：远端模型 ID、已知模型参考列表。
 * 输出：匹配或回落后的能力规格。
 * 预期：相似度 >= 0.5 视为命中已知模型。
 */
export function matchModelCapabilities(
  modelID: string,
  knownModels: readonly KnownModelRef[],
): MatchedModelResult {
  let bestScore = 0
  let bestKnown: KnownModelRef | undefined

  for (const known of knownModels) {
    const scoreId = similarityScore(modelID, known.id)
    const scoreName = similarityScore(modelID, known.name)
    const score = Math.max(scoreId, scoreName)
    if (score > bestScore) {
      bestScore = score
      bestKnown = known
    }
  }

  if (bestScore >= 0.5 && bestKnown !== undefined) {
    return {
      id: modelID,
      name: bestKnown.name,
      limit: {
        context: bestKnown.limit?.context ?? FALLBACK_LIMIT.context,
        output: bestKnown.limit?.output ?? FALLBACK_LIMIT.output,
      },
      capabilities: {
        tools: bestKnown.capabilities?.tools ?? FALLBACK_CAPABILITIES.tools,
        input: bestKnown.capabilities?.input ?? FALLBACK_CAPABILITIES.input,
        output: bestKnown.capabilities?.output ?? FALLBACK_CAPABILITIES.output,
      },
      matched: true,
      matchedName: bestKnown.name,
    }
  }

  return {
    id: modelID,
    name: modelID,
    limit: FALLBACK_LIMIT,
    capabilities: FALLBACK_CAPABILITIES,
    matched: false,
  }
}

/**
 * 切换模型的一种输入模态。
 *
 * 输入：当前能力描述（可为空）+ 模态名（如 "image" / "audio" / "video"）。
 * 输出：新的输入模态数组。
 * 预期：已存在则移除，不存在则追加；能力缺失时按纯文本兜底后再追加。
 */
export function toggleInputModality(
  capabilities: CustomModelCapabilities | undefined,
  modality: string,
): readonly string[] {
  const current = capabilities?.input ?? ["text"]
  return current.includes(modality)
    ? current.filter((item) => item !== modality)
    : [...current, modality]
}

/**
 * 将模型的能力特征格式化为紧凑美观的 Emoji 符号组合。
 *
 * 输入：模型规格。
 * 输出：Emoji 字符串，如 "🪟 64k 🛠️ 💬" 或 "🪟 200k 🛠️ 👁️ 💬"。
 * 预期：直观展示上下文窗口与多模态能力。
 */
export function formatCapabilitiesEmoji(model: {
  readonly limit?: { readonly context?: number; readonly output?: number } | undefined
  readonly capabilities?: {
    readonly tools?: boolean
    readonly input?: readonly string[]
    readonly output?: readonly string[]
  } | undefined
}): string {
  const parts: string[] = []

  const context = model.limit?.context
  if (typeof context === "number" && context > 0) {
    parts.push(`🪟 ${formatTokens(context)}`)
  }

  if (model.capabilities?.tools !== false) {
    parts.push("🛠️")
  }

  const input = model.capabilities?.input
  if (input !== undefined) {
    if (input.includes("image")) parts.push("👁️")
    if (input.includes("audio")) parts.push("🎙️")
    if (input.includes("video")) parts.push("🎬")
  }

  parts.push("💬")

  return parts.join(" ")
}

/**
 * 输入：Base URL 字符串。
 * 输出：提炼出的默认提供商名称。
 * 预期：如 "https://api.zhizengzheng.com/v1" -> "zhizengzheng"。
 */
export function defaultProviderNameFromUrl(urlStr: string): string {
  try {
    const raw = urlStr.trim()
    const withProto = raw.startsWith("http://") || raw.startsWith("https://") ? raw : `https://${raw}`
    const url = new URL(withProto)
    const host = url.hostname

    // IP 地址：保留 host 与端口
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host === "localhost") {
      return url.port.length > 0 ? `${host}:${url.port}` : host
    }

    // 域名：去除 api. 前缀，提取主域名段
    const cleanHost = host.replace(/^api\./i, "")
    const parts = cleanHost.split(".")
    if (parts.length >= 2) {
      const first = parts[0]
      if (first !== undefined && first.length > 1) {
        return first
      }
    }
    return cleanHost.length > 0 ? cleanHost : "custom"
  } catch {
    return "custom"
  }
}

/**
 * 输入：提供商显示名称。
 * 输出：合法的 ID 标识（仅保留小写字母、数字、短横线）。
 * 预期：中文或特殊符号被转成短横线或安全标识。
 */
export function defaultProviderIdFromName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")

  if (slug.length > 0) return slug
  return `provider-${Date.now().toString(36)}`
}
