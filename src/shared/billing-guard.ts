/**
 * 计费守护纯评估器：时间窗倒计时 / 长上下文悬崖 / 缓存 TTL / 缓存丢失警告。
 *
 * 输入：当前时刻、模型身份、当前请求上下文 token、缓存锚点、上一模型与前缀是否变化、规则列表（缺省内置规则）。
 * 输出：结构化评估状态（时间窗状态、最近悬崖、最近缓存 TTL、统一警告列表）与
 *       响应式布局决议（侧栏/页脚 + 降级档位）。
 * 预期：纯函数、无 IO、无语言文案；非法数字一律夹紧为安全值；
 *       缓存 TTL 按锚点创建时间逐条算到期时刻，仅在锚点自带 TTL 或命中官方/用户规则时启用；
 *       本文件零运行时依赖，可被服务端与 TUI 共同引用。
 */

import { setBounded } from "./bounded.ts"
import { MS_PER_DAY, MS_PER_MINUTE } from "./timer.ts"
import {
  BUILTIN_BILLING_RULES,
  billingRuleMatches,
  type BillingCacheTtlRule,
  type BillingContextCliffRule,
  type BillingModelIdentity,
  type BillingRule,
  type BillingTimeWindow,
  type BillingTimeWindowRule,
  type BillingWindowLabel,
} from "./billing-rules.ts"

/** 悬崖状态：未接近 / 临近阈值 / 已跨过阈值。 */
type BillingCliffStatus = "ok" | "approaching" | "crossed"

/** 缓存 TTL 状态：充裕 / 临期 / 已过期。 */
type BillingCacheStatus = "ok" | "expiring" | "expired"

/** 缓存丢失的成因：切换了模型，或前缀被改写（二选一，模型切换优先）。 */
type BillingCacheLossCause = "model-switch" | "prefix-change"

/** 统一警告种类；按严重度排序后供紧凑状态条只展示最糟的一条。 */
type BillingWarningKind =
  | "cache-expired"
  | "cliff-crossed"
  | "model-switch"
  | "prefix-change"
  | "cache-expiring"
  | "cliff-approaching"

/** 一条统一警告：种类 + 关联规则 + 关键数字（其余字段按种类取舍）。 */
type BillingWarning = {
  readonly kind: BillingWarningKind
  readonly ruleId?: string
  readonly label?: string
  readonly thresholdTokens?: number
  readonly estimatedTokens?: number
  readonly remainingSeconds?: number
}

/**
 * 一次提示缓存写入的锚点。
 * 输入：`at` 为写入时刻（ms epoch）；`ttlSeconds` 为该次写入实际的 TTL（秒），
 *       缺省时由命中的 cache-ttl 规则给出。
 * 预期：评估器按 `at + ttlSeconds` 算到期时刻，不猜测写入时刻。
 */
type BillingCacheAnchor = {
  readonly at: number
  readonly ttlSeconds?: number
}

/** 时间窗评估结果：当前是否在窗内、哪个标签、下一次切换的时刻与倒计时秒数。 */
type BillingTimeState = {
  readonly ruleId: string
  readonly label: string
  readonly inWindow: boolean
  readonly windowLabel: BillingWindowLabel | undefined
  readonly nextTransitionAt: number | undefined
  readonly secondsToNextTransition: number | undefined
}

/** 长上下文悬崖评估结果：阈值、估算、剩余（可为负 = 已超）与比例。 */
type BillingCliffState = {
  readonly ruleId: string
  readonly label: string
  readonly thresholdTokens: number
  readonly estimatedTokens: number
  readonly remainingTokens: number
  readonly ratio: number
  readonly status: BillingCliffStatus
}

/** 缓存 TTL 评估结果：锚点、到期时刻、剩余秒数（可为负 = 已过期）与状态。 */
type BillingCacheState = {
  readonly ruleId: string | undefined
  readonly anchorAt: number
  readonly expiresAt: number
  readonly ttlSeconds: number
  readonly remainingSeconds: number
  readonly status: BillingCacheStatus
}

/** 一次完整评估：各维度明细 + 最近的一项 + 统一警告列表（按严重度排序）。 */
export type BillingGuardState = {
  readonly timeWindows: readonly BillingTimeState[]
  readonly cliffs: readonly BillingCliffState[]
  readonly nearestCliff: BillingCliffState | undefined
  readonly caches: readonly BillingCacheState[]
  readonly nearestCache: BillingCacheState | undefined
  readonly cacheLoss: BillingCacheLossCause | undefined
  readonly warnings: readonly BillingWarning[]
}

/** 评估入参。 */
type BillingGuardInput = {
  readonly now: number
  readonly model?: BillingModelIdentity | undefined
  readonly estimatedTokens?: number | undefined
  readonly cacheAnchors?: readonly BillingCacheAnchor[] | undefined
  readonly previousModel?: BillingModelIdentity | undefined
  readonly prefixChanged?: boolean | undefined
  readonly rules?: readonly BillingRule[] | undefined
}

/** 缺省的临近比例与临期秒数（规则未声明时的口径）。 */
const DEFAULT_APPROACHING_RATIO = 0.9
const DEFAULT_EXPIRING_SOON_SECONDS = 60
const MINUTES_PER_DAY = 1440

/** 输入：任意数字；输出：非负有限数（非法时 0）。 */
function nonNegative(value: number | undefined): number {
  return value === undefined || !Number.isFinite(value) || value < 0 ? 0 : value
}

/**
 * 输入：时刻 ms + 一个时间窗。
 * 输出：该窗是否包含此刻。
 * 预期：左闭右开；`end <= start` 的跨午夜窗口在午夜两侧都算窗内；
 *       若声明 `daysOfWeek`，同日窗检查当天 UTC 星期，跨午夜窗凌晨段检查前一天 UTC 星期。
 */
export function isInBillingWindow(now: number, window: BillingTimeWindow): boolean {
  const epochMin = Math.floor(now / MS_PER_MINUTE)
  const epochDay = Math.floor(epochMin / MINUTES_PER_DAY)
  const minute = epochMin - epochDay * MINUTES_PER_DAY
  const day = ((epochDay + 4) % 7 + 7) % 7
  const { startMinuteUtc, endMinuteUtc, daysOfWeek } = window
  if (startMinuteUtc < endMinuteUtc) {
    if (daysOfWeek !== undefined && !daysOfWeek.includes(day)) return false
    return minute >= startMinuteUtc && minute < endMinuteUtc
  }
  if (minute >= startMinuteUtc) {
    return daysOfWeek === undefined || daysOfWeek.includes(day)
  }
  if (minute < endMinuteUtc) {
    const yesterday = (day + 6) % 7
    return daysOfWeek === undefined || daysOfWeek.includes(yesterday)
  }
  return false
}

/**
 * 输入：时刻 ms + 时间窗列表。
 * 输出：下一次窗界切换的 epoch ms（严格大于 `now`）；列表为空时 undefined。
 * 预期：枚举前 1 天到未来 8 天的生效日窗界，覆盖跨午夜与周五晚跨周末至周一的倒计时。
 */
function nextTransitionAt(
  now: number,
  windows: readonly BillingTimeWindow[],
  outsideLabel?: BillingWindowLabel,
): number | undefined {
  if (windows.length === 0) return undefined
  const candidates = new Set<number>()
  const epochDay = Math.floor(now / MS_PER_DAY)
  const todayUtc0 = epochDay * MS_PER_DAY
  const baseUtcDay = ((epochDay + 4) % 7 + 7) % 7
  for (const window of windows) {
    const days = window.daysOfWeek
    for (let dayOffset = -1; dayOffset <= 8; dayOffset += 1) {
      if (days !== undefined) {
        const startDay = (baseUtcDay + dayOffset + 7) % 7
        if (!days.includes(startDay)) continue
      }
      const baseDay = todayUtc0 + dayOffset * MS_PER_DAY
      const startEpoch = baseDay + window.startMinuteUtc * MS_PER_MINUTE
      const endEpoch =
        window.startMinuteUtc < window.endMinuteUtc
          ? baseDay + window.endMinuteUtc * MS_PER_MINUTE
          : baseDay + (MINUTES_PER_DAY + window.endMinuteUtc) * MS_PER_MINUTE
      if (startEpoch > now) candidates.add(startEpoch)
      if (endEpoch > now) candidates.add(endEpoch)
    }
  }
  const cur = windows.find((w) => isInBillingWindow(now, w))
  const curIn = cur !== undefined
  const curLabel = cur?.label ?? outsideLabel
  for (const t of [...candidates].sort((a, b) => a - b)) {
    const next = windows.find((w) => isInBillingWindow(t, w))
    if ((next !== undefined) !== curIn || (next?.label ?? outsideLabel) !== curLabel) return t
  }
  return undefined
}

/** 输入：秒数；输出：`45s` / `12m` / `2h05m` 紧凑时长文本。预期：负数与非法按 0 秒显示 `0s`。 */
export function formatBillingDuration(totalSeconds: number): string {
  const seconds = Math.floor(nonNegative(totalSeconds))
  if (seconds < 60) return `${seconds.toString()}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60).toString()}m`
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  return `${hours.toString()}h${minutes.toString().padStart(2, "0")}m`
}

/** 输入：秒数；输出：`mm:ss` 时钟文本（小时并入分钟位）。预期：负数与非法按 `00:00` 显示。 */
export function formatBillingClock(totalSeconds: number): string {
  const seconds = Math.floor(nonNegative(totalSeconds))
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return `${minutes.toString().padStart(2, "0")}:${rest.toString().padStart(2, "0")}`
}

/** 统一警告的严重度序：缓存过期 > 悬崖已跨 > 缓存丢失 > 缓存临期 > 悬崖临近。 */
const WARNING_PRIORITY: Readonly<Record<BillingWarningKind, number>> = {
  "cache-expired": 0,
  "cliff-crossed": 1,
  "model-switch": 2,
  "prefix-change": 2,
  "cache-expiring": 3,
  "cliff-approaching": 4,
}

type MatchedRules = {
  readonly timeWindowRules: readonly BillingTimeWindowRule[]
  readonly cliffRules: readonly BillingContextCliffRule[]
  readonly ttlRules: readonly BillingCacheTtlRule[]
}

const BUILTIN_MATCH_CACHE_LIMIT = 128
const builtinMatchCache = new Map<string, MatchedRules>()

function partitionMatchedRules(rules: readonly BillingRule[], model: BillingModelIdentity | undefined): MatchedRules {
  const timeWindowRules: BillingTimeWindowRule[] = []
  const cliffRules: BillingContextCliffRule[] = []
  const ttlRules: BillingCacheTtlRule[] = []
  for (const rule of rules) {
    if (!billingRuleMatches(rule, model)) continue
    if (rule.kind === "cache-ttl") ttlRules.push(rule)
    else if (rule.kind === "time-window") timeWindowRules.push(rule)
    else cliffRules.push(rule)
  }
  return { timeWindowRules, cliffRules, ttlRules }
}

function getMatchedRules(rules: readonly BillingRule[], model: BillingModelIdentity | undefined): MatchedRules {
  if (rules !== BUILTIN_BILLING_RULES) return partitionMatchedRules(rules, model)
  const key = model === undefined ? "\0\0" : `${model.providerID ?? ""}\0${model.id ?? ""}\0${model.name ?? ""}`
  const cached = builtinMatchCache.get(key)
  if (cached !== undefined) return cached
  const matched = partitionMatchedRules(rules, model)
  setBounded(builtinMatchCache, key, matched, BUILTIN_MATCH_CACHE_LIMIT)
  return matched
}

/**
 * 输入：评估入参。
 * 输出：完整评估状态（见 `BillingGuardState`）。
 * 预期：只评估命中当前模型且未被关停的规则；时间窗逐条报当前标签与下一次切换；
 *       悬崖按调用方传入的估算判 approaching/crossed，`nearestCliff` 取已跨过的最大阈值优先、其次剩余最小者；
 *       缓存逐锚点算到期（仅锚点自带 TTL 或命中官方/用户规则时启用）并按到期升序，`nearestCache` 取最先到期者；
 *       模型切换（与上一模型不一致）优先于前缀变化报 cacheLoss；
 *       `warnings` 按严重度排序，同级保持评估顺序。
 */
export function evaluateBillingGuard(input: BillingGuardInput): BillingGuardState {
  const now = Number.isFinite(input.now) ? input.now : 0
  const model = input.model
  const rules = input.rules ?? BUILTIN_BILLING_RULES
  const estimated = Math.floor(nonNegative(input.estimatedTokens))

  const { timeWindowRules, cliffRules, ttlRules } = getMatchedRules(rules, model)
  const timeWindows: BillingTimeState[] = []
  const cliffs: BillingCliffState[] = []

  for (const rule of timeWindowRules) {
    const activeWindow = rule.windows.find((window) => isInBillingWindow(now, window))
    const transition = nextTransitionAt(now, rule.windows, rule.outsideLabel)
    timeWindows.push({
      ruleId: rule.id,
      label: rule.label,
      inWindow: activeWindow !== undefined,
      windowLabel: activeWindow?.label ?? rule.outsideLabel,
      nextTransitionAt: transition,
      secondsToNextTransition:
        transition === undefined ? undefined : Math.max(0, Math.floor((transition - now) / 1000)),
    })
  }

  for (const rule of cliffRules) {
    const ratio = rule.thresholdTokens > 0 ? estimated / rule.thresholdTokens : 0
    const approachingRatio = rule.approachingRatio ?? DEFAULT_APPROACHING_RATIO
    cliffs.push({
      ruleId: rule.id,
      label: rule.label,
      thresholdTokens: rule.thresholdTokens,
      estimatedTokens: estimated,
      remainingTokens: rule.thresholdTokens - estimated,
      ratio,
      status: ratio >= 1 ? "crossed" : ratio >= approachingRatio ? "approaching" : "ok",
    })
  }

  const caches: BillingCacheState[] = []
  const anchors = input.cacheAnchors
  if (anchors !== undefined && anchors.length > 0) {
    const rule = ttlRules.at(-1)
    const soonSeconds = rule?.expiringSoonSeconds ?? DEFAULT_EXPIRING_SOON_SECONDS
    for (const anchor of anchors) {
      if (!Number.isFinite(anchor.at)) continue
      const anchorTtl =
        anchor.ttlSeconds !== undefined && Number.isFinite(anchor.ttlSeconds) && anchor.ttlSeconds > 0
          ? anchor.ttlSeconds
          : undefined
      // 只有锚点自带 TTL 或命中官方/用户声明的 cache-ttl 规则时才算倒计时，绝不给未知模型硬套 5 分钟。
      const ttlSeconds = anchorTtl ?? rule?.ttlSeconds
      if (ttlSeconds === undefined) continue
      const expiresAt = anchor.at + ttlSeconds * 1000
      const remainingSeconds = Math.floor((expiresAt - now) / 1000)
      caches.push({
        ruleId: rule?.id,
        anchorAt: anchor.at,
        expiresAt,
        ttlSeconds,
        remainingSeconds,
        status: remainingSeconds <= 0 ? "expired" : remainingSeconds <= soonSeconds ? "expiring" : "ok",
      })
    }
    if (caches.length > 1) caches.sort((left, right) => left.expiresAt - right.expiresAt)
  }

  const previous = input.previousModel
  const modelSwitched =
    previous !== undefined &&
    model !== undefined &&
    (previous.id !== model.id || previous.providerID !== model.providerID)
  const cacheLoss: BillingCacheLossCause | undefined = modelSwitched
    ? "model-switch"
    : input.prefixChanged === true
      ? "prefix-change"
      : undefined

  let nearestCliff: BillingCliffState | undefined
  const warnings: BillingWarning[] = []
  for (const cliff of cliffs) {
    if (cliff.status === "crossed") {
      if (nearestCliff?.status !== "crossed" || cliff.thresholdTokens > nearestCliff.thresholdTokens) {
        nearestCliff = cliff
      }
    } else if (
      nearestCliff === undefined ||
      (nearestCliff.status !== "crossed" && cliff.remainingTokens < nearestCliff.remainingTokens)
    ) {
      nearestCliff = cliff
    }
    if (cliff.status !== "ok") {
      warnings.push({
        kind: cliff.status === "crossed" ? "cliff-crossed" : "cliff-approaching",
        ruleId: cliff.ruleId,
        label: cliff.label,
        thresholdTokens: cliff.thresholdTokens,
        estimatedTokens: cliff.estimatedTokens,
      })
    }
  }
  if (cacheLoss !== undefined) warnings.push({ kind: cacheLoss })
  for (const cache of caches) {
    if (cache.status !== "ok") {
      warnings.push({
        kind: cache.status === "expired" ? "cache-expired" : "cache-expiring",
        ...(cache.ruleId === undefined ? {} : { ruleId: cache.ruleId }),
        remainingSeconds: cache.remainingSeconds,
      })
    }
  }
  warnings.sort((left, right) => WARNING_PRIORITY[left.kind] - WARNING_PRIORITY[right.kind])

  return {
    timeWindows,
    cliffs,
    nearestCliff,
    caches,
    nearestCache: caches[0],
    cacheLoss,
    warnings,
  }
}

/** 响应式档位：宽屏全卡、常规紧凑、窄屏极简、极窄单 token。 */
type BillingLayoutTier = "full" | "compact" | "minimal" | "micro"

/**
 * 输入：终端列宽。
 * 输出：底栏计费符号使用的响应式档位。
 * 预期：≥100 full、≥60 compact、≥40 minimal、其余 micro；
 *       列宽非法/缺失按 100 列（full）处理。
 */
export function billingLayoutTier(terminalWidth: number | undefined): BillingLayoutTier {
  const width =
    terminalWidth !== undefined && Number.isFinite(terminalWidth) && terminalWidth > 0 ? terminalWidth : 100
  return width >= 100 ? "full" : width >= 60 ? "compact" : width >= 40 ? "minimal" : "micro"
}
