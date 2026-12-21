/**
 * 模型名称模糊匹配引擎（纯函数、零 IO）。
 *
 * 输入：模型标识 / 展示名与标准模型名（canonical）。
 * 输出：归一化相似度 [0, 1] 或结构化模糊命中结果。
 * 预期：统一供 provider 能力匹配器与计费守护规则共用；
 *       兼容渠道前缀（org/model）、分隔符变体（- / _ / . / 空格）、渠道后缀（:free / -free / 日期号）
 *       与轻微拼写差异，同时通过版本护栏阻止跨代误匹配（如 deepseek-v3 / r1 不误命 deepseek-v4）。
 */

import { setBounded } from "./bounded.ts"

/** Levenshtein 双行缓冲（模块级复用，热路径零逐次分配）。 */
let levPrev: Uint16Array = new Uint16Array(0)
let levCurr: Uint16Array = new Uint16Array(0)

/** 输入：所需行宽；输出：无。预期：容量不足时按需扩容后复用。 */
function ensureLevCapacity(width: number): void {
  if (levPrev.length >= width && levCurr.length >= width) return
  const size = Math.max(width, levPrev.length * 2, 16)
  levPrev = new Uint16Array(size)
  levCurr = new Uint16Array(size)
}

/**
 * 计算两个字符串的 Levenshtein 编辑距离。
 *
 * 输入：两个字符串。
 * 输出：非负整数编辑距离。
 * 预期：相同返回 0，空串返回另一字符串长度；超长串回落普通数组避免 Uint16 溢出。
 */
function levenshteinDistance(s1: string, s2: string, maxDist?: number): number {
  if (s1 === s2) return 0
  if (s1.length === 0) return s2.length
  if (s2.length === 0) return s1.length
  if (maxDist !== undefined && Math.abs(s1.length - s2.length) > maxDist) return maxDist + 1

  const width = s1.length + 1
  const useWide = s1.length > 65_535 || s2.length > 65_535
  let prev: Uint16Array | Int32Array
  let curr: Uint16Array | Int32Array
  if (useWide) {
    prev = new Int32Array(width)
    curr = new Int32Array(width)
  } else {
    ensureLevCapacity(width)
    prev = levPrev
    curr = levCurr
  }
  for (let i = 0; i < width; i += 1) prev[i] = i
  for (let j = 1; j <= s2.length; j += 1) {
    curr[0] = j
    let rowMin = j
    const c2 = s2.charCodeAt(j - 1)
    for (let i = 1; i <= s1.length; i += 1) {
      const cost = s1.charCodeAt(i - 1) === c2 ? 0 : 1
      const deletion = (prev[i] ?? 0) + 1
      const insertion = (curr[i - 1] ?? 0) + 1
      const substitution = (prev[i - 1] ?? 0) + cost
      const cell = deletion < insertion ? (deletion < substitution ? deletion : substitution) : insertion < substitution ? insertion : substitution
      curr[i] = cell
      if (cell < rowMin) rowMin = cell
    }
    if (maxDist !== undefined && rowMin > maxDist) {
      if (!useWide) {
        levPrev = prev as Uint16Array
        levCurr = curr as Uint16Array
      }
      return maxDist + 1
    }
    const swap = prev
    prev = curr
    curr = swap
  }
  if (!useWide) {
    levPrev = prev as Uint16Array
    levCurr = curr as Uint16Array
  }
  return prev[s1.length] ?? s1.length
}

/**
 * 计算两个模型名称的模糊相似度 [0, 1]。
 *
 * 输入：模型标识 A 与 B。
 * 输出：相似度得分，1 为完全相同。
 * 预期：支持包含、无符号归一、编辑距离多维打分。
 */
export function similarityScore(a: string, b: string, minScore?: number): number {
  const s1 = a.toLowerCase().trim()
  const s2 = b.toLowerCase().trim()
  return similarityScoreLower(s1, s2, minScore)
}

/** 输入：已 lower+trim 的两串 + 可选下界阈值；输出：相似度 [0, 1]（低于阈值时可提前返回 0）。 */
export function similarityScoreLower(s1: string, s2: string, minScore?: number, preStrip1?: string, preStrip2?: string): number {
  if (s1 === s2) return 1.0
  if (s1.length === 0 || s2.length === 0) return 0.0

  // 包含关系优先：例如 "deepseek-ai/DeepSeek-V3" 包含 "deepseek-v3"
  if (s1.includes(s2) || s2.includes(s1)) {
    const minLen = Math.min(s1.length, s2.length)
    const maxLen = Math.max(s1.length, s2.length)
    return Math.min(1, Math.max(0.7, minLen / maxLen + 0.25))
  }

  // 去除非字母数字比较：如 "deepseek-v3" 与 "deepseekv3"
  const strip1 = preStrip1 ?? s1.replace(/[^a-z0-9]/g, "")
  const strip2 = preStrip2 ?? s2.replace(/[^a-z0-9]/g, "")
  if (strip1 === strip2 && strip1.length > 0) return 0.95
  if (strip1.length > 0 && strip2.length > 0 && (strip1.includes(strip2) || strip2.includes(strip1))) {
    return 0.8
  }

  const maxLen = Math.max(s1.length, s2.length)
  if (minScore !== undefined && minScore > 0) {
    const upperBound = 1 - Math.abs(s1.length - s2.length) / maxLen
    if (upperBound < minScore) return 0
    const maxDist = Math.floor(maxLen * (1 - minScore) + 1e-9)
    const dist = levenshteinDistance(s1, s2, maxDist)
    if (dist > maxDist) return 0
    return Math.max(0, 1 - dist / maxLen)
  }
  const dist = levenshteinDistance(s1, s2)
  return Math.max(0, 1 - dist / maxLen)
}

/** 渠道/发布后缀词：只在编辑距离兜底阶段剥离，避免把 `:free` / `-1017` 当作模型本体差异。 */
const CHANNEL_SUFFIX_TOKENS = new Set(["free", "preview", "latest", "exp", "beta", "alpha"])

/** 版本代际标记：例如 v3、v4、r1。 */
const SERIES_VERSION_RE = /^[vr]\d+$/

/** 纯数字或日期号后缀（如 1017、20261017）。 */
const DATE_SUFFIX_RE = /^\d{4,8}$/

/** 含数字的标识 token（用于防止编辑距离把不同版本号混为一谈）。 */
const HAS_DIGIT_RE = /\d/

function tokenizeLowerTrimmed(value: string): readonly string[] {
  const parts = value.split(/[^a-z0-9]+/)
  let write = 0
  for (const token of parts) {
    if (token.length > 0) {
      parts[write] = token
      write += 1
    }
  }
  parts.length = write
  return parts
}

type CanonicalMeta = {
  readonly tokens: readonly string[]
  readonly compact: string
  readonly core: string
  readonly versions: readonly string[]
  readonly numeric: readonly string[]
}

const CANONICAL_META_CACHE_MAX = 256
const canonicalMetaCache = new Map<string, CanonicalMeta>()

function getCanonicalMeta(canonRaw: string): CanonicalMeta {
  const cached = canonicalMetaCache.get(canonRaw)
  if (cached !== undefined) return cached
  const tokens = tokenizeLowerTrimmed(canonRaw)
  const meta: CanonicalMeta = {
    tokens,
    compact: tokens.join(""),
    core: tokens.join("-"),
    versions: tokens.filter((token) => SERIES_VERSION_RE.test(token)),
    numeric: tokens.filter((token) => HAS_DIGIT_RE.test(token)),
  }
  setBounded(canonicalMetaCache, canonRaw, meta, CANONICAL_META_CACHE_MAX)
  return meta
}

/** 输入：已分词 token；输出：剥离末尾渠道/日期后缀后的有效长度。 */
function stripTrailingChannelEnd(tokens: readonly string[]): number {
  let end = tokens.length
  while (end > 1) {
    const last = tokens[end - 1]
    if (last === undefined) break
    if (CHANNEL_SUFFIX_TOKENS.has(last) || DATE_SUFFIX_RE.test(last)) {
      end -= 1
      continue
    }
    break
  }
  return end
}

type VariantMeta = {
  readonly tokens: readonly string[]
  readonly compact: string
  versions: readonly string[] | undefined
  core: string | undefined
}

function buildVariantMeta(variant: string): VariantMeta | null {
  const tokens = tokenizeLowerTrimmed(variant)
  if (tokens.length === 0) return null
  return {
    tokens,
    compact: tokens.join(""),
    versions: undefined,
    core: undefined,
  }
}

function getVariantVersions(variant: VariantMeta): readonly string[] {
  let versions = variant.versions
  if (versions !== undefined) return versions
  const out: string[] = []
  for (const token of variant.tokens) {
    if (SERIES_VERSION_RE.test(token)) out.push(token)
  }
  versions = out
  variant.versions = versions
  return versions
}

function getVariantCore(variant: VariantMeta): string {
  let core = variant.core
  if (core !== undefined) return core
  const end = stripTrailingChannelEnd(variant.tokens)
  core = end === variant.tokens.length ? variant.tokens.join("-") : variant.tokens.slice(0, end).join("-")
  variant.core = core
  return core
}

function matchVariantWithCanonical(variant: VariantMeta, meta: CanonicalMeta): boolean {
  const cTokens = meta.tokens
  const cCompact = meta.compact
  const cVersions = meta.versions
  const cNumeric = meta.numeric
  const vTokens = variant.tokens

  // 1. 紧凑无符号精确匹配（优先兼容 deepseek-v41-flash ↔ deepseek-v4.1-flash）
  if (variant.compact === cCompact) return true

  // 2. 多段标准名的紧凑子串匹配（要求无冲突代际且数字结尾后继非数字，防止 gpt-4 误命中 gpt-40 或 v4-flash-v3）
  if (cTokens.length >= 2) {
    const idx = variant.compact.indexOf(cCompact)
    if (idx !== -1) {
      const nextChar = variant.compact[idx + cCompact.length]
      const endsDigit = /[0-9]$/.test(cCompact)
      const conflictingVersion =
        cVersions.length > 0
          ? getVariantVersions(variant).some((vv) => !cVersions.includes(vv) && !cCompact.includes(vv))
          : getVariantVersions(variant).length > 0
      if (!conflictingVersion && (!endsDigit || nextChar === undefined || !/[0-9]/.test(nextChar))) return true
    }
  }

  // 版本护栏：双方都带显式代际版本（v3 / v4 / r1）时必须一致；无版本多段标准名不得匹配带显式代际版本的候选
  if (cVersions.length > 0) {
    const vVersions = getVariantVersions(variant)
    if (vVersions.length > 0) {
      for (const cv of cVersions) {
        if (!vVersions.includes(cv)) return false
      }
      for (const vv of vVersions) {
        if (!cVersions.includes(vv)) return false
      }
    }
  } else if (cTokens.length >= 2 && getVariantVersions(variant).length > 0) {
    return false
  }

  // 2. 有序分词匹配：兼容分隔符、空格、Free/日期后缀与中间小版本号（如 deepseek-v4.2-flash 命中 deepseek-v4-flash）
  let cursor = 0
  let allMatched = true
  for (const token of cTokens) {
    const idx = vTokens.indexOf(token, cursor)
    if (idx === -1) {
      allMatched = false
      break
    }
    cursor = idx + 1
  }
  if (allMatched) {
    // 无版本多段标准名（如 deepseek-flash）不得匹配带显式代际版本词的候选（如 deepseek-v3-flash / deepseek-flash-v3）
    if (cTokens.length >= 2 && cVersions.length === 0) {
      if (getVariantVersions(variant).length === 0) return true
    } else {
      return true
    }
  }

  // 3. 拼写容错兜底：仅用于多段标准名，且要求所有含数字分词完全一致，避免跨代/跨版本误判
  if (cTokens.length >= 2) {
    for (const num of cNumeric) {
      if (!vTokens.includes(num)) return false
    }
    const vCore = getVariantCore(variant)
    const maxLen = Math.max(vCore.length, meta.core.length)
    if (maxLen > 0) {
      const maxDist = Math.floor(maxLen * 0.15)
      if (Math.abs(vCore.length - meta.core.length) <= maxDist) {
        const dist = levenshteinDistance(vCore, meta.core, maxDist)
        if (1 - dist / maxLen >= 0.85) return true
      }
    }
  }

  return false
}

function buildCandidateVariants(candRaw: string): readonly VariantMeta[] {
  const slashIdx = candRaw.lastIndexOf("/")
  if (slashIdx >= 0 && slashIdx < candRaw.length - 1) {
    const tail = buildVariantMeta(candRaw.slice(slashIdx + 1))
    const full = buildVariantMeta(candRaw)
    if (tail !== null && full !== null) return [tail, full]
    if (tail !== null) return [tail]
    if (full !== null) return [full]
    return []
  }
  const single = buildVariantMeta(candRaw)
  return single !== null ? [single] : []
}

/**
 * 输入：候选字符串列表（如 `[model.id, model.name]`）与标准模型名列表。
 * 输出：是否存在任意候选命中任意标准模型名。
 */
export function matchesAnyCanonicalModel(
  candidates: readonly (string | undefined)[],
  canonicals: readonly string[],
): boolean {
  if (canonicals.length === 0) return true
  let metas: CanonicalMeta[] | undefined
  for (const candidate of candidates) {
    if (candidate === undefined) continue
    const candRaw = candidate.toLowerCase().trim()
    if (candRaw.length === 0) continue
    const variants = buildCandidateVariants(candRaw)
    if (variants.length === 0) continue

    if (metas === undefined) {
      metas = []
      for (const canon of canonicals) {
        const canonRaw = canon.toLowerCase().trim()
        if (canonRaw.length === 0) continue
        const meta = getCanonicalMeta(canonRaw)
        if (meta.tokens.length > 0) metas.push(meta)
      }
      if (metas.length === 0) return false
    }

    for (const meta of metas) {
      for (const variant of variants) {
        if (matchVariantWithCanonical(variant, meta)) return true
      }
    }
  }
  return false
}
