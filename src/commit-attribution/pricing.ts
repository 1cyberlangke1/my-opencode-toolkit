/**
 * 提交花费的模型价格解析与模糊匹配器。
 *
 * 输入：会话模型标识（providerID / modelID）与 OpenCode 模型目录（`ctx.model.list()`）。
 * 输出：精确或模糊匹配到的单价档位（USD / 1M tokens），未知价格返回 undefined。
 * 预期：
 *   1. 区分「已知免费（单价全 0 或显式 :free 标签）」与「未知价格（模型未配置单价且模糊未命中）」；
 *   2. 未知价格返回 undefined，调用方不展示花费；已知免费返回全 0 档位，调用方展示 0 元；
 *   3. 模糊匹配复用 `model-fuzzy.ts` 并带代际护栏：支持 `gemini 4 neon` ↔ `gemini neon`、
 *      渠道前缀/日期后缀/分隔符变体，同时阻止 `gemini-3-pro` 误命 `gemini-4-pro` 或 `deepseek-v3` 误命 `deepseek-v4`。
 */

import { asRecord } from "../shared/json.ts"
import { matchesAnyCanonicalModel, similarityScoreLower } from "../shared/model-fuzzy.ts"
import type { TokenUsageCounts } from "./usage-trailer.ts"

/** 单个计费档位（单位：USD / 1,000,000 tokens）。 */
export type ModelPricingTier = {
  readonly contextSize?: number
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
}

/** 从模型目录归一化出的已定价模型条目。 */
export type PricedModelEntry = {
  readonly providerID: string
  readonly id: string
  readonly name: string
  readonly tiers: readonly ModelPricingTier[]
}

/** 价格匹配结果。 */
export type MatchedModelPricing = {
  readonly tiers: readonly ModelPricingTier[]
  readonly matchedBy: "exact" | "free-tag" | "fuzzy"
  readonly matchedModelID: string
}

/** 已知免费模型的全零单价档位。 */
export const FREE_PRICING_TIER: ModelPricingTier = Object.freeze({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
})

const EXPLICIT_FREE_SUFFIX_RE = /(?:^|[:/._-])free$/i
const DATE_TOKEN_RE = /^(?:20\d{6}|\d{4})$/
const IGNORED_DESCRIPTOR_TOKENS = new Set(["preview", "latest", "exp", "experimental", "beta", "alpha", "free"])
const TIER_QUALIFIER_WORDS = new Set([
  "pro",
  "mini",
  "lite",
  "nano",
  "turbo",
  "plus",
  "max",
  "ultra",
  "flash",
  "air",
  "haiku",
  "sonnet",
  "opus",
  "coder",
  "reasoner",
  "thinking",
])
const VERSION_TOKEN_RE = /^(?:v|r)?(\d+(?:\.\d+)*)$/
const PARAM_SIZE_TOKEN_RE = /^\d+(?:\.\d+)?b$/

function nonNegativeFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

type ParsedTier = ModelPricingTier & {
  readonly hasCacheRead: boolean
  readonly hasCacheWrite: boolean
}

function parseSingleTier(raw: unknown): ParsedTier | undefined {
  const rec = asRecord(raw)
  if (rec === undefined) return undefined
  const input = nonNegativeFinite(rec["input"])
  const output = nonNegativeFinite(rec["output"])
  if (input === undefined || output === undefined) return undefined
  const cache = asRecord(rec["cache"])
  const rawCacheRead = nonNegativeFinite(cache?.["read"]) ?? nonNegativeFinite(rec["cache_read"])
  const rawCacheWrite = nonNegativeFinite(cache?.["write"]) ?? nonNegativeFinite(rec["cache_write"])
  const tierRec = asRecord(rec["tier"])
  const hasExplicitContextSize =
    tierRec?.["type"] === "context" || Object.hasOwn(rec, "contextSize")
  const contextSize =
    tierRec?.["type"] === "context" ? nonNegativeFinite(tierRec["size"]) : nonNegativeFinite(rec["contextSize"])
  if (hasExplicitContextSize && (contextSize === undefined || contextSize <= 0)) {
    return undefined
  }
  return {
    ...(contextSize !== undefined && contextSize > 0 ? { contextSize } : {}),
    input,
    output,
    cacheRead: rawCacheRead ?? 0,
    cacheWrite: rawCacheWrite ?? 0,
    hasCacheRead: rawCacheRead !== undefined,
    hasCacheWrite: rawCacheWrite !== undefined,
  }
}

/**
 * 输入：OpenCode 模型记录中的 `cost` 字段（数组或对象）。
 * 输出：归一化后的非空价格档位数组；未配置或非法时返回空数组（代表价格未知）。
 */
export function parseModelPricingTiers(rawCost: unknown): readonly ModelPricingTier[] {
  if (Array.isArray(rawCost)) {
    const parsed: ParsedTier[] = []
    for (const item of rawCost) {
      const tier = parseSingleTier(item)
      if (tier !== undefined) parsed.push(tier)
    }
    const base = parsed.find((t) => t.contextSize === undefined)
    return parsed.map((t) => ({
      ...(t.contextSize === undefined ? {} : { contextSize: t.contextSize }),
      input: t.input,
      output: t.output,
      cacheRead: !t.hasCacheRead && t.contextSize !== undefined && base !== undefined ? base.cacheRead : t.cacheRead,
      cacheWrite:
        !t.hasCacheWrite && t.contextSize !== undefined && base !== undefined ? base.cacheWrite : t.cacheWrite,
    }))
  }
  const single = parseSingleTier(rawCost)
  if (single === undefined) return []
  return [
    {
      ...(single.contextSize === undefined ? {} : { contextSize: single.contextSize }),
      input: single.input,
      output: single.output,
      cacheRead: single.cacheRead,
      cacheWrite: single.cacheWrite,
    },
  ]
}

/**
 * 输入：OpenCode `ctx.model.list()` 返回的原始模型记录列表。
 * 输出：带有有效价格档位的模型目录（包含未启用但目录内置的官方模型，供自定义中转站模糊匹配单价）。
 */
export function extractPricedModelCatalog(rawModels: readonly Record<string, unknown>[]): readonly PricedModelEntry[] {
  const catalog: PricedModelEntry[] = []
  for (const m of rawModels) {
    const tiers = parseModelPricingTiers(m["cost"])
    if (tiers.length === 0) continue
    const rawId = typeof m["id"] === "string" ? m["id"].trim() : ""
    const id = rawId.length > 0 ? rawId : typeof m["modelID"] === "string" ? m["modelID"].trim() : ""
    if (id.length === 0) continue
    const providerID = typeof m["providerID"] === "string" ? m["providerID"].trim() : ""
    const name = typeof m["name"] === "string" && m["name"].trim().length > 0 ? m["name"].trim() : id
    catalog.push({ providerID, id, name, tiers })
  }
  return catalog
}

/** 判断模型 ID 是否显式带有免费后缀（如 `:free` / `-free`）。 */
export function isExplicitlyFreeModel(modelID: string): boolean {
  const trimmed = modelID.trim()
  return trimmed.length > 0 && EXPLICIT_FREE_SUFFIX_RE.test(trimmed)
}

/** 去掉 `org/` 前缀，取最后一段模型名。 */
function stripOrgPrefix(value: string): string {
  const trimmed = value.trim()
  const slash = trimmed.lastIndexOf("/")
  return slash >= 0 && slash < trimmed.length - 1 ? trimmed.slice(slash + 1).trim() : trimmed
}

type NormalizedModelParts = {
  readonly core: string
  readonly words: readonly string[]
  readonly versions: readonly string[]
  readonly sizes: readonly string[]
}

/** 将模型名拆分为语义词（words）、参数规模词（sizes）与归一化代际版本号（versions），自动过滤日期号与预览后缀。 */
function normalizeModelParts(raw: string): NormalizedModelParts {
  const tail = stripOrgPrefix(raw).toLowerCase()
  const rawTokens = tail
    .split(/[^a-z0-9.]+/)
    .map((t) => t.replace(/^\.+|\.+$/g, ""))
    .filter((t) => t.length > 0)

  const words: string[] = []
  const versions: string[] = []
  const sizes: string[] = []
  for (const token of rawTokens) {
    if (DATE_TOKEN_RE.test(token) || IGNORED_DESCRIPTOR_TOKENS.has(token)) continue
    if (PARAM_SIZE_TOKEN_RE.test(token)) {
      sizes.push(token)
      words.push(token)
      continue
    }
    const versionMatch = VERSION_TOKEN_RE.exec(token)
    if (versionMatch !== null) {
      const num = versionMatch[1]
      if (num !== undefined) versions.push(num)
      continue
    }
    // 处理紧贴数字的词，如 "o3" / "qwen2.5" / "llama3.1" / "gpt4"：拆出语义前缀与代际版本号
    const embeddedMatch = /^([a-z]+)(\d+(?:\.\d+)*)$/.exec(token)
    if (embeddedMatch !== null) {
      const wordPart = embeddedMatch[1]
      const numPart = embeddedMatch[2]
      if (wordPart !== undefined && numPart !== undefined) {
        words.push(wordPart)
        versions.push(numPart)
        continue
      }
    }
    words.push(token)
  }

  const core = [...words, ...versions].join("-")
  return { core, words, versions, sizes }
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * 计算两个模型名的价格模糊匹配得分 [0, 1]（0 表示被版本护栏拒绝或不匹配）。
 * 预期：
 *   - 双方都带显式代际版本号但不同（如 `3` vs `4`、`v3` vs `v4`、`2.5` vs `2.0`）时严格返回 0；
 *   - 仅一侧省略代际号且语义词完全一致（如 `gemini 4 neon` ↔ `gemini neon`）时高分命中（0.92）；
 *   - 否则结合 `matchesAnyCanonicalModel` 与 `similarityScoreLower` 打分。
 */
export function scoreModelPricingMatch(queryRaw: string, candidateRaw: string): number {
  const qTail = stripOrgPrefix(queryRaw).toLowerCase()
  const cTail = stripOrgPrefix(candidateRaw).toLowerCase()
  if (qTail.length === 0 || cTail.length === 0) return 0
  if (qTail === cTail) return 1.0

  const q = normalizeModelParts(qTail)
  const c = normalizeModelParts(cTail)
  if (q.words.length === 0 || c.words.length === 0) return 0

  // 0. 参数规模词护栏（如 7b vs 72b, 8b vs 70b）：任一侧含参数规模时必须完全一致
  if ((q.sizes.length > 0 || c.sizes.length > 0) && !stringArraysEqual(q.sizes, c.sizes)) {
    return 0
  }

  // 1. 双方都有版本号：必须完全一致，防止跨代误匹配价格
  if (q.versions.length > 0 && c.versions.length > 0) {
    if (!stringArraysEqual(q.versions, c.versions)) return 0
    if (stringArraysEqual(q.words, c.words)) return 0.98
  }

  // 2. 仅一侧有版本号（如 `gemini 4 neon` ↔ `gemini neon`）：要求语义词至少 2 段且完全一致
  if ((q.versions.length > 0) !== (c.versions.length > 0)) {
    if (q.words.length >= 2 && stringArraysEqual(q.words, c.words)) {
      return 0.92
    }
    return 0
  }

  // 3. 双方都无版本号或版本号一致：语义词完全一致直接高分
  if (stringArraysEqual(q.words, c.words)) return 0.96

  // 若一侧包含另一侧缺失的档位/型号限定词（如 pro/mini/lite/flash/max），禁止跨档位误套价格
  const qWordSet = new Set(q.words)
  const cWordSet = new Set(c.words)
  const hasTierMismatch =
    q.words.some((w) => !cWordSet.has(w) && TIER_QUALIFIER_WORDS.has(w)) ||
    c.words.some((w) => !qWordSet.has(w) && TIER_QUALIFIER_WORDS.has(w))
  if (hasTierMismatch) return 0

  // 4. 复用共用模糊引擎 + 相似度打分兜底（高阈值 0.8 避免错误套价）
  if (matchesAnyCanonicalModel([qTail], [cTail]) || matchesAnyCanonicalModel([cTail], [qTail])) {
    return Math.max(0.86, similarityScoreLower(q.core, c.core))
  }
  const sim = similarityScoreLower(q.core, c.core, 0.8)
  return sim >= 0.8 ? sim : 0
}

/** 判断某条目录价格是否全零（免费档位）。 */
function isZeroPricingTiers(tiers: readonly ModelPricingTier[]): boolean {
  return tiers.every((t) => t.input === 0 && t.output === 0 && t.cacheRead === 0 && t.cacheWrite === 0)
}

/**
 * 在已知模型价格目录中为指定模型查找最匹配的价格档位。
 * 优先级：
 *   1. providerID + id 精确匹配；
 *   2. 模型 ID 显式带 `:free` / `-free` 后缀 → 返回已知免费档位；
 *   3. 跨 provider 精确 id / tail 匹配（非免费查询优先付费目录条目，避免误套 :free 变体）；
 *   4. 模糊匹配（支持 `gemini 4 neon` ↔ `gemini neon` 等变体，跳过 :free 条目）；
 *   5. 未命中返回 undefined（价格未知）。
 */
export function matchModelPricing(
  query: { readonly providerID?: string; readonly modelID: string },
  catalog: readonly PricedModelEntry[],
): MatchedModelPricing | undefined {
  const modelID = query.modelID.trim()
  if (modelID.length === 0) return undefined
  const queryLower = modelID.toLowerCase()
  const queryTailLower = stripOrgPrefix(modelID).toLowerCase()
  const providerLower = (query.providerID ?? "").trim().toLowerCase()

  // 1. 同 provider + id 精确命中（最高优先级：尊重用户/官方对该 provider 模型的显式定价或 0 元免费定价）
  if (providerLower.length > 0) {
    for (const entry of catalog) {
      if (entry.providerID.toLowerCase() === providerLower && entry.id.toLowerCase() === queryLower) {
        return { tiers: entry.tiers, matchedBy: "exact", matchedModelID: entry.id }
      }
    }
  }

  // 2. 显式 :free / -free 免费标签：直接判定已知免费（避免被模糊匹配到付费版本）
  if (isExplicitlyFreeModel(modelID)) {
    return { tiers: [FREE_PRICING_TIER], matchedBy: "free-tag", matchedModelID: modelID }
  }

  // 3. 跨 provider 精确匹配：先完整 id 命中，再回落 tail 命中（均优先非 :free 付费条目）
  const pickExact = (matcher: (entry: PricedModelEntry) => boolean): PricedModelEntry | undefined => {
    let exactPaid: PricedModelEntry | undefined
    let exactFree: PricedModelEntry | undefined
    for (const entry of catalog) {
      if (!matcher(entry)) continue
      if (isExplicitlyFreeModel(entry.id)) {
        exactFree ??= entry
      } else if (!isZeroPricingTiers(entry.tiers)) {
        exactPaid = entry
        break
      } else {
        exactFree ??= entry
      }
    }
    if (exactPaid !== undefined) return exactPaid
    if (exactFree !== undefined && !isExplicitlyFreeModel(exactFree.id)) return exactFree
    return undefined
  }

  const fullExact = pickExact((entry) => entry.id.toLowerCase() === queryLower)
  if (fullExact !== undefined) {
    return { tiers: fullExact.tiers, matchedBy: "exact", matchedModelID: fullExact.id }
  }
  const tailExact = pickExact((entry) => stripOrgPrefix(entry.id).toLowerCase() === queryTailLower)
  if (tailExact !== undefined) {
    return { tiers: tailExact.tiers, matchedBy: "exact", matchedModelID: tailExact.id }
  }

  // 4. 模糊匹配（跳过显式 :free 目录条目，优先匹配非免费价格条目）
  let bestScore = 0
  let bestEntry: PricedModelEntry | undefined
  for (const entry of catalog) {
    if (isExplicitlyFreeModel(entry.id)) continue
    const score = Math.max(
      scoreModelPricingMatch(modelID, entry.id),
      scoreModelPricingMatch(modelID, entry.name),
    )
    if (score < 0.8) continue
    const isPaid = !isZeroPricingTiers(entry.tiers)
    const bestIsPaid = bestEntry !== undefined && !isZeroPricingTiers(bestEntry.tiers)
    if (score > bestScore || (score === bestScore && isPaid && !bestIsPaid)) {
      bestScore = score
      bestEntry = entry
    }
  }

  if (bestEntry !== undefined) {
    return { tiers: bestEntry.tiers, matchedBy: "fuzzy", matchedModelID: bestEntry.id }
  }
  return undefined
}

/**
 * 输入：token 消耗明细 + 单价档位（USD / 1M tokens）。
 * 输出：估算的美元花费（非负有限数）。
 * 预期：按总输入上下文长度匹配分级档位（若有），reasoning token 按 output 单价计费（与 OpenCode 一致）。
 */
export function calculateCostFromPricing(
  usage: TokenUsageCounts & { readonly steps?: number },
  tiers: readonly ModelPricingTier[],
): number {
  if (tiers.length === 0) return 0
  const input = nonNegativeFinite(usage.input) ?? 0
  const output = nonNegativeFinite(usage.output) ?? 0
  const reasoning = nonNegativeFinite(usage.reasoning) ?? 0
  const cacheRead = nonNegativeFinite(usage.cacheRead) ?? 0
  const cacheWrite = nonNegativeFinite(usage.cacheWrite) ?? 0
  const steps = typeof usage.steps === "number" && Number.isFinite(usage.steps) && usage.steps > 1 ? usage.steps : 1
  const contextTokens = (input + cacheRead + cacheWrite) / steps

  // 对重复 contextSize 档位按首次出现去重，保证纯阶梯与基础+阶梯两分支规则一致
  const seenContextSizes = new Set<number>()
  const tiered: ModelPricingTier[] = []
  for (const tier of tiers) {
    if (tier.contextSize === undefined) continue
    if (seenContextSizes.has(tier.contextSize)) continue
    seenContextSizes.add(tier.contextSize)
    tiered.push(tier)
  }
  tiered.sort((a, b) => (a.contextSize ?? 0) - (b.contextSize ?? 0))

  const untiered = tiers.find((t) => t.contextSize === undefined)
  let selected: ModelPricingTier | undefined
  if (untiered !== undefined && tiered.length > 0) {
    // 存在无 contextSize 基础档 + 超长上下文加价档时：contextSize 作为加价阈值，<= 阈值走基础档。
    selected = untiered
    for (const tier of tiered) {
      if (contextTokens > (tier.contextSize ?? 0)) selected = tier
    }
  } else if (tiered.length > 0) {
    selected = tiered.find((t) => contextTokens <= (t.contextSize ?? 0)) ?? tiered[tiered.length - 1]
  }
  selected ??= untiered ?? tiers[0]
  if (selected === undefined) return 0

  const usd =
    (input * selected.input +
      (output + reasoning) * selected.output +
      cacheRead * selected.cacheRead +
      cacheWrite * selected.cacheWrite) /
    1_000_000
  return Number.isFinite(usd) && usd > 0 ? usd : 0
}
