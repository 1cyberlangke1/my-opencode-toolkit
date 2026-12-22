/**
 * 提交前模型 Token 消耗与花费 Trailer 构造器。
 *
 * 输入：聚合后的主代理+子代理用量统计、设置开关、语言与汇率信息。
 * 输出：合法的 Git trailer 行（ASCII key + UTF-8 value），或不需要注入时返回 undefined。
 * 预期：
 *   1. `showTokenUsage` 与 `showCost` 两个开关完全独立；
 *   2. 保留 `Co-authored-by` 不被修改，用量信息作为独立 trailer 追加；
 *   3. `usageTemplate` 为空时走内置 i18n（跟随 `lang`），非空时走用户自定义占位符模板；
 *   4. 所有输出都净化换行符与空字符，并保证合法 ASCII trailer key。
 */

import { localeOf, resolveMessages } from "../i18n/index.ts"
import type { CommitAttributionSettings } from "../shared/coauthor.ts"
import { formatTokens } from "../shared/format.ts"
import { asRecord } from "../shared/json.ts"
import type { Lang } from "../shared/settings.ts"
import { formatCurrencyAmount, type ExchangeRateResolution } from "./currency.ts"

/** 原始 Token 分项计数（均非负）。 */
export type TokenUsageCounts = {
  /** 非缓存输入 token（未命中缓存的新提示词）。 */
  readonly input: number
  /** 输出 token（不含推理）。 */
  readonly output: number
  /** 推理/思考 token。 */
  readonly reasoning: number
  /** 缓存读取 token（cache.read）。 */
  readonly cacheRead: number
  /** 缓存写入 token（cache.write）。 */
  readonly cacheWrite: number
}

/** 单个会话的用量增量账本（token + USD 花费 + 步数）。 */
export type UsageLedger = TokenUsageCounts & {
  /** 美元花费（OpenCode 原生 `Money.USD`）。 */
  readonly costUsd: number
  /** 模型步数。 */
  readonly steps: number
}

/** 全零用量常量。 */
export const EMPTY_USAGE_LEDGER: UsageLedger = {
  input: 0,
  output: 0,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
  costUsd: 0,
  steps: 0,
}

/** 单个 AI（主代理某模型或某子代理）在本次提交前的用量摘要。 */
export type ActorUsageSummary = UsageLedger & {
  /** 展示名（沿用共同提交模板，如 opencode-claude-opus-4-6 / opencode-subagent-gemini-2.5-pro）。 */
  readonly actor: string
  /** 模型短名（不含渠道前缀）。 */
  readonly model: string
  /** 角色：main（主代理）或 subagent（子代理）。 */
  readonly role: "main" | "subagent"
  /**
   * 本次花费价格是否已知（true 包含已知免费 0 元；false 表示未知价格，不展示花费）。
   * 未显式传入时，默认仅 `costUsd > 0` 视为已知价格。
   */
  readonly costKnown?: boolean
}

const VALID_TRAILER_KEY_RE = /^([A-Za-z0-9-]+):\s+(.+)$/
const USAGE_TEMPLATE_RE = /\{\{|\}\}|\{([A-Za-z_][A-Za-z0-9_]*)\}/g

/** 输入：任意值；输出：非负有限数，非法值返回 0。 */
function nonNegativeNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

/** 计算一份用量的真实总 token 数（input + output + reasoning + cacheRead + cacheWrite）。 */
export function totalTokenCount(usage: TokenUsageCounts): number {
  return usage.input + usage.output + usage.reasoning + usage.cacheRead + usage.cacheWrite
}

/** 判断账本是否全空（无任何 token、花费或步数）。 */
export function isEmptyUsage(usage: UsageLedger): boolean {
  return totalTokenCount(usage) === 0 && usage.costUsd === 0 && usage.steps === 0
}

/** 合并两份用量账本（纯加法）。 */
export function addUsageLedgers(left: UsageLedger, right: Partial<UsageLedger>): UsageLedger {
  return {
    input: left.input + nonNegativeNumber(right.input),
    output: left.output + nonNegativeNumber(right.output),
    reasoning: left.reasoning + nonNegativeNumber(right.reasoning),
    cacheRead: left.cacheRead + nonNegativeNumber(right.cacheRead),
    cacheWrite: left.cacheWrite + nonNegativeNumber(right.cacheWrite),
    costUsd: left.costUsd + nonNegativeNumber(right.costUsd),
    steps: left.steps + nonNegativeNumber(right.steps),
  }
}

/** 从当前账本扣除已提交快照（防下溢，不丢失提交期间并发新增的用量）。 */
export function subtractUsageLedgers(current: UsageLedger, consumed: UsageLedger): UsageLedger {
  const costDiff = current.costUsd - consumed.costUsd
  return {
    input: Math.max(0, current.input - consumed.input),
    output: Math.max(0, current.output - consumed.output),
    reasoning: Math.max(0, current.reasoning - consumed.reasoning),
    cacheRead: Math.max(0, current.cacheRead - consumed.cacheRead),
    cacheWrite: Math.max(0, current.cacheWrite - consumed.cacheWrite),
    // 消除浮点极小残差（如 1e-16）
    costUsd: costDiff > 1e-12 ? costDiff : 0,
    steps: Math.max(0, current.steps - consumed.steps),
  }
}

/**
 * 输入：`session.step.ended` / `session.step.failed` 的 `data` 记录。
 * 输出：该步的用量增量；无有效数据时返回 undefined。
 */
export function extractUsageDeltaFromStepData(data: Record<string, unknown> | undefined): UsageLedger | undefined {
  if (data === undefined) return undefined
  const tokens = asRecord(data["tokens"])
  const cache = asRecord(tokens?.["cache"])
  const input = nonNegativeNumber(tokens?.["input"])
  const output = nonNegativeNumber(tokens?.["output"])
  const reasoning = nonNegativeNumber(tokens?.["reasoning"])
  const cacheRead = nonNegativeNumber(cache?.["read"])
  const cacheWrite = nonNegativeNumber(cache?.["write"])
  const costUsd = nonNegativeNumber(data["cost"])
  if (input === 0 && output === 0 && reasoning === 0 && cacheRead === 0 && cacheWrite === 0 && costUsd === 0) {
    return undefined
  }
  return { input, output, reasoning, cacheRead, cacheWrite, costUsd, steps: 1 }
}

/**
 * 输入：`ctx.session.get` 返回的会话原始对象。
 * 输出：该会话的累计用量快照；无数据时返回 undefined。
 */
export function extractUsageFromSessionRecord(record: Record<string, unknown> | undefined): UsageLedger | undefined {
  if (record === undefined) return undefined
  const tokens = asRecord(record["tokens"])
  const cache = asRecord(tokens?.["cache"])
  const input = nonNegativeNumber(tokens?.["input"])
  const output = nonNegativeNumber(tokens?.["output"])
  const reasoning = nonNegativeNumber(tokens?.["reasoning"])
  const cacheRead = nonNegativeNumber(cache?.["read"])
  const cacheWrite = nonNegativeNumber(cache?.["write"])
  const costUsd = nonNegativeNumber(record["cost"])
  if (input === 0 && output === 0 && reasoning === 0 && cacheRead === 0 && cacheWrite === 0 && costUsd === 0) {
    return undefined
  }
  return { input, output, reasoning, cacheRead, cacheWrite, costUsd, steps: 1 }
}

/** 根据单 AI 用量与汇率构造自定义模板占位符字典。 */
function buildTemplateVariables(
  entry: ActorUsageSummary,
  exchange: ExchangeRateResolution,
  locale: string | undefined,
): Readonly<Record<string, string>> {
  const total = totalTokenCount(entry)
  const totalOutput = entry.output + entry.reasoning
  const totalCache = entry.cacheRead + entry.cacheWrite
  const convertedCost = entry.costUsd * exchange.rate
  const costKnown = entry.costKnown ?? entry.costUsd > 0
  const numberLocale = locale?.toLowerCase().startsWith("zh") ? "zh-CN" : "en-US"

  return {
    actor: entry.actor,
    model: entry.model,
    role: entry.role,
    total_tokens: formatTokens(total),
    total_tokens_raw: String(Math.trunc(total)),
    input_tokens: formatTokens(entry.input),
    output_tokens: formatTokens(totalOutput),
    reasoning_tokens: formatTokens(entry.reasoning),
    cache_read_tokens: formatTokens(entry.cacheRead),
    cache_write_tokens: formatTokens(entry.cacheWrite),
    cache_tokens: formatTokens(totalCache),
    cost: costKnown ? formatCurrencyAmount(convertedCost, exchange.currency, numberLocale) : "",
    cost_usd: costKnown ? formatCurrencyAmount(entry.costUsd, "USD", "en-US") : "",
    currency: exchange.currency,
    steps: String(entry.steps),
  }
}

/**
 * 输入：用户自定义模板 + 单 AI 用量摘要 + 汇率 + locale。
 * 输出：替换占位符后的单行文本。
 * 预期：`{{` / `}}` 输出字面量花括号；未知占位符原样保留。
 */
export function renderUsageTemplate(
  template: string,
  entry: ActorUsageSummary,
  exchange: ExchangeRateResolution,
  locale?: string,
): string {
  if (!template.includes("{") && !template.includes("}")) return template
  const vars = buildTemplateVariables(entry, exchange, locale)
  return template.replace(USAGE_TEMPLATE_RE, (match, token: string | undefined) => {
    if (match === "{{") return "{"
    if (match === "}}") return "}"
    if (token === undefined) return match
    return Object.hasOwn(vars, token) ? (vars[token] ?? "") : match
  })
}

/**
 * 输入：原始文本 + 默认 ASCII trailer key。
 * 输出：净化后的合法 Git trailer 行（`Key: Value`）；空值返回 undefined。
 * 预期：若文本本身已以合法 ASCII key (`[A-Za-z0-9-]+: `) 开头则保留用户 key，否则补默认 key。
 */
export function formatUsageTrailerLine(raw: string, defaultKey: string): string | undefined {
  const sanitized = raw.replace(/[\r\n\0]+/g, " ").trim()
  if (sanitized.length === 0) return undefined
  const match = VALID_TRAILER_KEY_RE.exec(sanitized)
  if (match !== null) {
    const key = match[1]?.trim() ?? ""
    const val = match[2]?.trim() ?? ""
    if (key.length > 0 && val.length > 0) return `${key}: ${val}`
  }
  return `${defaultKey}: ${sanitized}`
}

/**
 * 输入：提交署名设置 + 单 AI 用量摘要 + 语言 + 汇率解析结果。
 * 输出：该 AI 对应的 Git trailer 行；若两开关全关或既无 token 也无已知价格则返回 undefined。
 */
export function buildUsageTrailer(args: {
  readonly settings: Pick<CommitAttributionSettings, "showTokenUsage" | "showCost" | "usageTemplate">
  readonly entry: ActorUsageSummary
  readonly lang: Lang
  readonly exchange: ExchangeRateResolution
}): string | undefined {
  const { settings, entry, lang, exchange } = args
  if (!settings.showTokenUsage && !settings.showCost) return undefined
  if (isEmptyUsage(entry)) return undefined

  const total = totalTokenCount(entry)
  const hasTokens = total > 0
  const costKnown = entry.costKnown ?? entry.costUsd > 0
  const showTokensPart = settings.showTokenUsage && hasTokens
  const showCostPart = settings.showCost && costKnown
  // 既没有可展示的 token 也没有已知价格时跳过，避免输出无意义的空行或未知 0 元
  if (!showTokensPart && !showCostPart) return undefined

  const locale = localeOf(lang)
  const defaultKey =
    showTokensPart && showCostPart
      ? "AI-Usage"
      : showTokensPart
        ? "AI-Tokens"
        : "AI-Cost"

  const customTemplate = settings.usageTemplate.trim()
  if (customTemplate.length > 0) {
    const rawKeyMatch = VALID_TRAILER_KEY_RE.exec(customTemplate)
    if (rawKeyMatch !== null) {
      const explicitKey = rawKeyMatch[1]?.trim() ?? ""
      const valueTemplate = rawKeyMatch[2]?.trim() ?? ""
      if (explicitKey.length > 0 && valueTemplate.length > 0) {
        const renderedVal = renderUsageTemplate(valueTemplate, entry, exchange, locale)
          .replace(/[\r\n\0]+/g, " ")
          .trim()
        return renderedVal.length === 0 ? undefined : `${explicitKey}: ${renderedVal}`
      }
    }
    const rendered = renderUsageTemplate(customTemplate, entry, exchange, locale)
      .replace(/[\r\n\0]+/g, " ")
      .trim()
    return rendered.length === 0 ? undefined : `${defaultKey}: ${rendered}`
  }

  const messages = resolveMessages(locale)
  const numberLocale = (locale ?? "").toLowerCase().startsWith("zh") ? "zh-CN" : "en-US"
  const convertedCost = entry.costUsd * exchange.rate
  const formattedCost = formatCurrencyAmount(convertedCost, exchange.currency, numberLocale)

  const body = messages.commitUsage.format({
    actor: entry.actor,
    showTokens: showTokensPart,
    showCost: showCostPart,
    totalTokens: formatTokens(total),
    inputTokens: formatTokens(entry.input),
    outputTokens: formatTokens(entry.output + entry.reasoning),
    ...(entry.reasoning > 0 ? { reasoningTokens: formatTokens(entry.reasoning) } : {}),
    cacheReadTokens: formatTokens(entry.cacheRead),
    cacheWriteTokens: formatTokens(entry.cacheWrite),
    hasCache: entry.cacheRead > 0 || entry.cacheWrite > 0,
    cost: formattedCost,
  })

  const sanitizedBody = body.replace(/[\r\n\0]+/g, " ").trim()
  return sanitizedBody.length === 0 ? undefined : `${defaultKey}: ${sanitizedBody}`
}

/**
 * 输入：提交署名设置 + 按顺序排列的多 AI 用量摘要列表 + 语言 + 汇率解析结果。
 * 输出：每个 AI 各自一条 Git trailer 行（主代理各切换模型在前，子代理在后）。
 */
export function buildUsageTrailers(args: {
  readonly settings: Pick<CommitAttributionSettings, "showTokenUsage" | "showCost" | "usageTemplate">
  readonly entries: readonly ActorUsageSummary[]
  readonly lang: Lang
  readonly exchange: ExchangeRateResolution
}): readonly string[] {
  const trailers: string[] = []
  for (const entry of args.entries) {
    const line = buildUsageTrailer({
      settings: args.settings,
      entry,
      lang: args.lang,
      exchange: args.exchange,
    })
    if (line !== undefined) trailers.push(line)
  }
  return trailers
}
