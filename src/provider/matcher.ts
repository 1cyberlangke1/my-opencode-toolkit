/**
 * 模型能力模糊匹配与兜底生成器。
 */

import { formatTokens } from "../shared/format.ts"
import { similarityScoreLower } from "../shared/model-fuzzy.ts"
import type {
  CustomModelCapabilities,
  CustomModelLimit,
  KnownModelRef,
  MatchedModelResult,
} from "./types.ts"

/** 兜底上下文上限：128,000 (128k)。 */
export const FALLBACK_LIMIT: CustomModelLimit = Object.freeze({
  context: 128000,
  output: 4096,
})

/** 兜底能力：开启工具调用，纯文本输入输出。 */
export const FALLBACK_CAPABILITIES: CustomModelCapabilities = Object.freeze({
  tools: true,
  input: Object.freeze(["text"]),
  output: Object.freeze(["text"]),
})

type NormalizedKnownModel = {
  readonly ref: KnownModelRef
  readonly idLower: string
  readonly idStrip: string
  readonly nameLower: string
  readonly nameStrip: string
}

type KnownModelIndex = {
  readonly length: number
  readonly exact: Map<string, KnownModelRef>
  readonly entries: readonly NormalizedKnownModel[]
}

const knownModelIndexCache = new WeakMap<readonly KnownModelRef[], KnownModelIndex>()

function getKnownModelIndex(knownModels: readonly KnownModelRef[]): KnownModelIndex {
  const cached = knownModelIndexCache.get(knownModels)
  if (cached?.length === knownModels.length && cached.entries.every((e, i) => e.ref === knownModels[i])) return cached
  const exact = new Map<string, KnownModelRef>()
  const entries: NormalizedKnownModel[] = []
  for (const ref of knownModels) {
    const idLower = ref.id.toLowerCase().trim()
    const nameLower = ref.name.toLowerCase().trim()
    if (!exact.has(idLower)) exact.set(idLower, ref)
    if (!exact.has(nameLower)) exact.set(nameLower, ref)
    entries.push({
      ref,
      idLower,
      idStrip: idLower.replace(/[^a-z0-9]/g, ""),
      nameLower,
      nameStrip: nameLower.replace(/[^a-z0-9]/g, ""),
    })
  }
  const index: KnownModelIndex = { length: knownModels.length, exact, entries }
  knownModelIndexCache.set(knownModels, index)
  return index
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
  const queryLower = modelID.toLowerCase().trim()
  const index = getKnownModelIndex(knownModels)
  let bestScore = 0
  let bestKnown = index.exact.get(queryLower)

  if (bestKnown !== undefined) {
    bestScore = 1.0
  } else {
    const extractGenTokens = (lower: string): string => {
      const noDate = lower.replace(/(?:^|[-_])20\d{6}(?=$|[^a-z0-9])/g, "")
      const tokens: string[] = []
      const re = /(?:^|[^a-z0-9])((?:v|r)\d+(?:\.\d+)*|\d+(?:[.-]\d+)*[a-z]?)(?=$|[^a-z0-9])|[a-z](\d+(?:\.\d+)*[a-z]?)(?=$|[^0-9])/g
      for (const m of noDate.matchAll(re)) {
        const tok = m[1] ?? m[2]
        if (tok !== undefined) tokens.push(tok.replaceAll("-", "."))
      }
      return tokens.join("|")
    }
    const queryGen = extractGenTokens(queryLower)
    const queryStrip = queryLower.replace(/[^a-z0-9]/g, "")
    for (const entry of index.entries) {
      const idGen = extractGenTokens(entry.idLower)
      const idGenOk = queryGen.length === 0 || idGen.length === 0 || queryGen === idGen
      const nameGen = extractGenTokens(entry.nameLower)
      const nameGenOk = queryGen.length === 0 || nameGen.length === 0 || queryGen === nameGen
      if (idGenOk) {
        const minScore = Math.max(0.5, bestScore)
        const scoreId = similarityScoreLower(queryLower, entry.idLower, minScore, queryStrip, entry.idStrip)
        if (scoreId > bestScore) {
          bestScore = scoreId
          bestKnown = entry.ref
          if (bestScore === 1.0) break
        }
      }
      if (nameGenOk) {
        const minScoreName = Math.max(0.5, bestScore)
        const scoreName = similarityScoreLower(queryLower, entry.nameLower, minScoreName, queryStrip, entry.nameStrip)
        if (scoreName > bestScore) {
          bestScore = scoreName
          bestKnown = entry.ref
          if (bestScore === 1.0) break
        }
      }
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
  if (typeof context === "number" && Number.isFinite(context) && context > 0) {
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
    const withProto = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`
    const url = new URL(withProto)
    const host = url.hostname

    // IP 地址（含 IPv6）：保留 host 与端口
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.startsWith("[") || host.includes(":") || host === "localhost") {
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

  if (slug.length > 0 && slug !== "__proto__" && slug !== "constructor" && slug !== "prototype") return slug
  return `provider-${Date.now().toString(36)}`
}
