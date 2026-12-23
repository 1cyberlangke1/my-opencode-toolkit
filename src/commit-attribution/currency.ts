/**
 * 多币种汇率换算与金额格式化。
 *
 * 输入：美元金额（OpenCode 原生 `Money.USD`）与目标 ISO 4217 币种代码。
 * 输出：换算后的金额与格式化文本（如 `$0.18`、`¥1.31`、`€0.16`）。
 * 预期：优先通过 `live-currency-rates` 获取免费免 key 汇率并缓存 12 小时；
 *       断网或超时时回落过期缓存或 USD 原值，绝不阻塞或中断 git commit。
 */

import { Rate } from "live-currency-rates"

import { DEFAULT_COST_CURRENCY } from "../shared/coauthor.ts"

const CURRENCY_CODE_RE = /^[A-Za-z]{3}$/
const RATE_CACHE_TTL_MS = 12 * 60 * 60 * 1000
const RATE_FETCH_TIMEOUT_MS = 1_500

type CachedRate = {
  readonly rate: number
  readonly fetchedAt: number
}

/** 汇率解析结果：若目标币种拉取失败，currency 会回落为 USD、rate=1。 */
export type ExchangeRateResolution = {
  readonly currency: string
  readonly rate: number
  readonly fallbackToUsd: boolean
}

/** 自定义汇率拉取函数签名（供测试注入离线桩函数）。 */
export type ExchangeRateFetcher = (targetCurrency: string) => Promise<number | undefined>

const rateCache = new Map<string, CachedRate>()
const inFlightFetches = new Map<string, Promise<number | undefined>>()
const zeroDecimalCache = new Map<string, boolean>()

function isZeroDecimalCurrency(code: string): boolean {
  const cached = zeroDecimalCache.get(code)
  if (cached !== undefined) return cached
  let result: boolean
  try {
    result = new Intl.NumberFormat("en-US", { style: "currency", currency: code }).resolvedOptions().maximumFractionDigits === 0
  } catch {
    result = false
  }
  zeroDecimalCache.set(code, result)
  return result
}

/**
 * 输入：原始币种字符串 + 可选默认值。
 * 输出：大写 3 字母 ISO 4217 币种代码；非法值回退默认值。
 */
export function normalizeCurrencyCode(value: unknown, fallback: string = DEFAULT_COST_CURRENCY): string {
  if (typeof value !== "string") return fallback
  const trimmed = value.trim().toUpperCase()
  return CURRENCY_CODE_RE.test(trimmed) ? trimmed : fallback
}

/** 清空内存汇率缓存（供单元测试隔离使用）。 */
export function clearExchangeRateCache(): void {
  rateCache.clear()
  inFlightFetches.clear()
}

/**
 * 输入：目标币种代码（已规范化的大写 ISO 码）。
 * 输出：USD -> target 的汇率；拉取失败返回 undefined。
 * 预期：先尝试 fawaz（200+ 币种、免 key），失败再回落 frankfurter（ECB 官方、免 key）。
 */
async function fetchLiveUsdRate(targetCurrency: string): Promise<number | undefined> {
  for (const provider of ["fawaz", "frankfurter"] as const) {
    try {
      const result = await Rate("USD", { provider, timeout: RATE_FETCH_TIMEOUT_MS }).to(targetCurrency)
      if (typeof result.rate === "number" && Number.isFinite(result.rate) && result.rate > 0) {
        return result.rate
      }
    } catch {
      // 单个免费源失败或超时时静默尝试下一个源
    }
  }
  return undefined
}

/**
 * 输入：目标币种 + 可选时钟/拉取器。
 * 输出：USD -> 目标币种的汇率解析结果。
 * 预期：USD 零网络请求直接返回 1；其余币种走 12h 内存缓存；离线且无缓存时安全回落 USD。
 */
export async function resolveExchangeRate(
  targetCurrency: string,
  options?: {
    readonly now?: () => number
    readonly fetchRate?: ExchangeRateFetcher
  },
): Promise<ExchangeRateResolution> {
  const code = normalizeCurrencyCode(targetCurrency)
  if (code === "USD") {
    return { currency: "USD", rate: 1, fallbackToUsd: false }
  }

  const now = options?.now ?? (() => Date.now())
  const currentTime = now()
  const cached = rateCache.get(code)
  const age = cached === undefined ? Number.POSITIVE_INFINITY : currentTime - cached.fetchedAt
  if (cached !== undefined && age >= 0 && age < RATE_CACHE_TTL_MS) {
    return { currency: code, rate: cached.rate, fallbackToUsd: false }
  }

  const fetcher = options?.fetchRate ?? fetchLiveUsdRate
  let pending = inFlightFetches.get(code)
  if (pending === undefined) {
    pending = (async () => {
      try {
        return await fetcher(code)
      } catch {
        return undefined
      } finally {
        inFlightFetches.delete(code)
      }
    })()
    inFlightFetches.set(code, pending)
  }
  const liveRate = await pending

  if (typeof liveRate === "number" && Number.isFinite(liveRate) && liveRate > 0) {
    rateCache.set(code, { rate: liveRate, fetchedAt: now() })
    return { currency: code, rate: liveRate, fallbackToUsd: false }
  }

  // 断网/超时时优先复用过期缓存，避免已选币种突然跳回 USD
  if (cached !== undefined) {
    return { currency: code, rate: cached.rate, fallbackToUsd: false }
  }

  return { currency: "USD", rate: 1, fallbackToUsd: true }
}

/**
 * 输入：金额 + 币种代码 + 可选 locale。
 * 输出：带货币符号的紧凑金额文本（小额保留 4 位小数避免显示为 0.00）。
 */
export function formatCurrencyAmount(amount: number, currency: string, locale?: string): string {
  const safeAmount = Number.isFinite(amount) && amount > 0 ? amount : 0
  const code = normalizeCurrencyCode(currency)
  const abs = Math.abs(safeAmount)
  const zeroDecimal = isZeroDecimalCurrency(code)

  if (abs > 0 && abs < 0.00005) {
    return `<${formatCurrencyAmount(0.0001, code, locale)}`
  }

  let minimumFractionDigits = zeroDecimal ? 0 : 2
  let maximumFractionDigits = zeroDecimal ? 0 : 2
  if (abs > 0 && abs < 0.01) {
    minimumFractionDigits = 4
    maximumFractionDigits = 4
  } else if (abs >= 0.01 && abs < 1) {
    minimumFractionDigits = 2
    maximumFractionDigits = 4
  }

  try {
    return new Intl.NumberFormat(locale ?? "en-US", {
      style: "currency",
      currency: code,
      currencyDisplay: "narrowSymbol",
      minimumFractionDigits,
      maximumFractionDigits,
    }).format(safeAmount)
  } catch {
    // 某些运行环境对小众币种或 narrowSymbol 不支持时，退回到标准 code 前缀
    return `${code} ${safeAmount.toFixed(maximumFractionDigits)}`
  }
}
