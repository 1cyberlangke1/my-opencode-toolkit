/** 展开后的 5 个 cron 字段。 */
export type CronFields = {
  minute: number[]
  hour: number[]
  dayOfMonth: number[]
  month: number[]
  dayOfWeek: number[]
}

type FieldRange = { min: number; max: number }

const FIELD_RANGES: readonly FieldRange[] = [
  { min: 0, max: 59 }, // minute
  { min: 0, max: 23 }, // hour
  { min: 1, max: 31 }, // dayOfMonth
  { min: 1, max: 12 }, // month
  { min: 0, max: 6 }, // dayOfWeek（7 也接受为周日）
]

/** cron 字段名（诊断用）；下标与 FIELD_RANGES 对齐。 */
const CRON_FIELD_NAMES = ["minute", "hour", "dayOfMonth", "month", "dayOfWeek"] as const

/** 一个字段解析失败的原因；带字段序号与出错的逗号分段，供编译器式诊断定位。 */
export type CronFieldError = {
  readonly fieldIndex: number
  readonly fieldName: string
  readonly partIndex: number
  readonly part: string
  readonly reason: string
  readonly min: number
  readonly max: number
}

/** 字段解析结果：成功给升序值，失败给精确定位。 */
type FieldResult =
  | { readonly ok: true; readonly values: number[] }
  | { readonly ok: false; readonly index: number; readonly part: string; readonly reason: string }

/**
 * 输入：单个 cron 字段 + 取值范围。
 * 输出：升序匹配值，或带分段下标的失败原因。
 * 预期：支持通配、步进（`*` 后跟斜杠与数字）、单值、范围、范围步进、逗号列表；dayOfWeek 的 7 归一成 0。
 */
function expandField(field: string, range: FieldRange): FieldResult {
  const { min, max } = range
  const out = new Set<number>()

  for (const [index, part] of field.split(",").entries()) {
    const stepMatch = /^\*(?:\/(\d+))?$/.exec(part)
    if (stepMatch !== null) {
      const step = stepMatch[1] === undefined ? 1 : Number.parseInt(stepMatch[1], 10)
      if (!Number.isSafeInteger(step) || step < 1 || step > max - min + 1)
        return { ok: false, index, part, reason: `step must be between 1 and ${String(max - min + 1)}` }
      for (let i = min; i <= max; i += step) out.add(i)
      continue
    }

    const rangeMatch = /^(\d+)-(\d+)(?:\/(\d+))?$/.exec(part)
    if (rangeMatch !== null) {
      const lo = Number.parseInt(rangeMatch[1] ?? "", 10)
      const hi = Number.parseInt(rangeMatch[2] ?? "", 10)
      const step = rangeMatch[3] === undefined ? 1 : Number.parseInt(rangeMatch[3], 10)
      // dayOfWeek: 范围里 7 作为周日别名（5-7 → [5,6,0]）
      const isDow = min === 0 && max === 6
      const effMax = isDow ? 7 : max
      if (!Number.isSafeInteger(step) || step < 1 || step > effMax - min + 1)
        return { ok: false, index, part, reason: `step must be between 1 and ${String(effMax - min + 1)}` }
      if (lo > hi) return { ok: false, index, part, reason: `range start ${String(lo)} > end ${String(hi)}` }
      if (lo < min || hi > effMax)
        return { ok: false, index, part, reason: `range ${String(lo)}-${String(hi)} exceeds ${String(min)}-${String(effMax)}` }
      for (let i = lo; i <= hi; i += step) out.add(isDow && i === 7 ? 0 : i)
      continue
    }

    if (/^\d+$/.test(part)) {
      let n = Number.parseInt(part, 10)
      if (min === 0 && max === 6 && n === 7) n = 0
      if (n < min || n > max)
        return { ok: false, index, part, reason: `${String(n)} is out of range ${String(min)}-${String(max)}` }
      out.add(n)
      continue
    }

    return { ok: false, index, part, reason: "not *, */n, a-b, a-b/n, or a comma list" }
  }

  if (out.size === 0) return { ok: false, index: 0, part: field, reason: "field expands to no values" }
  return { ok: true, values: Array.from(out).sort((a, b) => a - b) }
}

/** 输入：表达式；输出：字段数组（已 trim、按空白切分）。 */
function cronParts(expr: string): string[] {
  return expr.trim().split(/\s+/).filter((part) => part.length > 0)
}

/** 输入：表达式；输出：除「字段数不对」以外的首个字段级错误；无错误返回 undefined。 */
function firstFieldError(expr: string): CronFieldError | undefined {
  const parts = cronParts(expr)
  for (const [index, part] of parts.entries()) {
    const range = FIELD_RANGES[index]
    const name = CRON_FIELD_NAMES[index]
    if (range === undefined || name === undefined) continue
    const result = expandField(part, range)
    if (result.ok) continue
    return {
      fieldIndex: index,
      fieldName: name,
      partIndex: result.index,
      part: result.part,
      reason: result.reason,
      min: range.min,
      max: range.max,
    }
  }
  return undefined
}

/** 解析缓存上限；表达式来自用户配置，数量有限，超出按最旧淘汰防无界增长。 */
export const MAX_PARSED_CRON_CACHE = 256

const parsedCronCache = new Map<string, CronFields | null>()

/** 输入：表达式 + 解析结果；输出：无。预期：同 key 刷新顺序，超上限淘汰最旧一条。 */
function cacheParsedCron(expr: string, fields: CronFields | null): void {
  parsedCronCache.delete(expr)
  parsedCronCache.set(expr, fields)
  while (parsedCronCache.size > MAX_PARSED_CRON_CACHE) {
    const oldest = parsedCronCache.keys().next().value
    if (oldest === undefined) break
    parsedCronCache.delete(oldest)
  }
}

/**
 * 输入：5 字段 cron（本地时区，`minute hour dayOfMonth month dayOfWeek`）。
 * 输出：展开后的字段，非法返回 `null`。
 * 预期：结果按表达式缓存（含 null），`nextCronRunMs` 的两次调用只解析一次；
 *       返回的字段数组只读使用，调用方不得原地修改。
 */
export function parseCronExpression(expr: string): CronFields | null {
  const cached = parsedCronCache.get(expr)
  if (cached !== undefined || parsedCronCache.has(expr)) return cached ?? null

  const fields = parseCronExpressionUncached(expr)
  cacheParsedCron(expr, fields)
  return fields
}

/** 输入：5 字段 cron；输出：展开字段或 null。预期：无缓存的原始解析，供缓存层调用。 */
function parseCronExpressionUncached(expr: string): CronFields | null {
  const parts = cronParts(expr)
  if (parts.length !== 5) return null

  const expanded: number[][] = []
  for (const [index, part] of parts.entries()) {
    const range = FIELD_RANGES[index]
    if (range === undefined) return null
    const result = expandField(part, range)
    if (!result.ok) return null
    expanded.push(result.values)
  }

  const [minute, hour, dayOfMonth, month, dayOfWeek] = expanded
  if (
    minute === undefined ||
    hour === undefined ||
    dayOfMonth === undefined ||
    month === undefined ||
    dayOfWeek === undefined
  ) {
    return null
  }
  return { minute, hour, dayOfMonth, month, dayOfWeek }
}

/**
 * 输入：cron 表达式。
 * 输出：字段级错误（第几个字段、哪个逗号分段、越界多少）；合法或非字段级问题时返回 undefined。
 * 预期：字段数不对（不是 5 个）由调用方处理；这里只定位具体字段。
 */
export function explainCronError(expr: string): CronFieldError | undefined {
  if (cronParts(expr).length !== 5) return undefined
  return firstFieldError(expr)
}

type CompiledCron = {
  readonly monthMask: number
  readonly domMask: number
  readonly dowMask: number
  readonly hourMask: number
  readonly minuteLo: number
  readonly minuteHi: number
  readonly domWild: boolean
  readonly dowWild: boolean
  readonly nextHour: Int8Array
  readonly nextMinute: Int8Array
}

const compiledCronCache = new WeakMap<CronFields, CompiledCron>()

function compileCronFields(fields: CronFields): CompiledCron {
  const cached = compiledCronCache.get(fields)
  if (cached !== undefined) return cached

  let monthMask = 0
  for (const m of fields.month) monthMask |= 1 << m
  let domMask = 0
  for (const d of fields.dayOfMonth) domMask |= 1 << d
  let dowMask = 0
  for (const d of fields.dayOfWeek) dowMask |= 1 << d
  let hourMask = 0
  for (const h of fields.hour) hourMask |= 1 << h
  let minuteLo = 0
  let minuteHi = 0
  for (const m of fields.minute) {
    if (m < 32) minuteLo |= 1 << m
    else minuteHi |= 1 << (m - 32)
  }

  const nextHour = new Int8Array(24)
  nextHour.fill(-1)
  for (let h = 0; h < 24; h += 1) {
    for (const candidate of fields.hour) {
      if (candidate > h) {
        nextHour[h] = candidate
        break
      }
    }
  }

  const nextMinute = new Int8Array(60)
  nextMinute.fill(-1)
  for (let m = 0; m < 60; m += 1) {
    for (const candidate of fields.minute) {
      if (candidate > m) {
        nextMinute[m] = candidate
        break
      }
    }
  }

  const compiled: CompiledCron = {
    monthMask,
    domMask,
    dowMask,
    hourMask,
    minuteLo,
    minuteHi,
    domWild: fields.dayOfMonth.length === 31,
    dowWild: fields.dayOfWeek.length === 7,
    nextHour,
    nextMinute,
  }
  compiledCronCache.set(fields, compiled)
  return compiled
}

/**
 * 输入：展开后的字段 + 起点时间。
 * 输出：严格晚于起点、第一个匹配的本地时刻，四年内无匹配返回 `null`。
 * 预期：dayOfMonth 与 dayOfWeek 都受限时任一匹配即可（OR 语义）。
 *       窗口取四年而不是一年，保证 `0 0 29 2 *`（闰日）能算出下一次。
 */
export function computeNextCronRun(fields: CronFields, from: Date): Date | null {
  const { monthMask, domMask, dowMask, hourMask, minuteLo, minuteHi, domWild, dowWild, nextHour, nextMinute } =
    compileCronFields(fields)

  const t = new Date(from.getTime())
  t.setSeconds(0, 0)
  t.setMinutes(t.getMinutes() + 1)

  // 用真实日期上界而不是「分钟迭代次数」：月份/日期跳过会跨过大量分钟，
  // 用分钟数当上限会让不可达表达式空转到五万多年。
  const limit = new Date(from.getTime())
  limit.setFullYear(limit.getFullYear() + 4)
  const limitMs = limit.getTime()

  while (t.getTime() <= limitMs) {
    const month = t.getMonth()
    if ((monthMask & (1 << (month + 1))) === 0) {
      t.setMonth(month + 1, 1)
      t.setHours(0, 0, 0, 0)
      continue
    }

    const dayMatches =
      domWild && dowWild
        ? true
        : domWild
          ? (dowMask & (1 << t.getDay())) !== 0
          : dowWild
            ? (domMask & (1 << t.getDate())) !== 0
            : (domMask & (1 << t.getDate())) !== 0 || (dowMask & (1 << t.getDay())) !== 0

    if (!dayMatches) {
      t.setDate(t.getDate() + 1)
      t.setHours(0, 0, 0, 0)
      continue
    }

    const hour = t.getHours()
    if ((hourMask & (1 << hour)) === 0) {
      // 输入：当前时刻；输出：跳到下一个允许小时（同日无则次日零点）。预期：稀疏小时表不逐小时空转。
      const nh = nextHour[hour] ?? -1
      if (nh !== -1) {
        t.setHours(nh, 0, 0, 0)
      } else {
        t.setDate(t.getDate() + 1)
        t.setHours(0, 0, 0, 0)
      }
      continue
    }

    const minute = t.getMinutes()
    const hasMinute = minute < 32 ? (minuteLo & (1 << minute)) !== 0 : (minuteHi & (1 << (minute - 32))) !== 0
    if (!hasMinute) {
      // 输入：当前时刻；输出：跳到下一个允许分钟（同小时无则下一小时整点）。预期：稀疏分钟表不逐分钟空转。
      const nm = nextMinute[minute] ?? -1
      if (nm !== -1) {
        t.setMinutes(nm, 0)
      } else {
        t.setHours(hour + 1, 0, 0, 0)
      }
      continue
    }

    return t
  }

  return null
}

/**
 * 输入：cron 字符串 + 起点毫秒。
 * 输出：下一次触发毫秒，非法或无匹配返回 `null`。
 */
export function nextCronRunMs(cron: string, fromMs: number): number | null {
  const fields = parseCronExpression(cron)
  if (fields === null) return null
  return computeNextCronRun(fields, new Date(fromMs))?.getTime() ?? null
}

/** cron 的人类可读描述（英文）。 */
export type CronHuman =
  | { kind: "every_minute"; n: number }
  | { kind: "every_hour"; minute: number }
  | { kind: "every_n_hours"; n: number; minute: number }
  | { kind: "daily"; hour: number; minute: number }
  | { kind: "weekly"; day: number; hour: number; minute: number }
  | { kind: "weekdays"; hour: number; minute: number }
  | { kind: "raw"; text: string }

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]

/**
 * 输入：cron 字符串。
 * 输出：常见模式的结构化描述，无法识别时回退 `raw`。
 */
function parseCronHuman(cron: string): CronHuman {
  if (parseCronExpression(cron) === null) return { kind: "raw", text: cron }
  const parts = cron.trim().split(/\s+/)
  if (parts.length !== 5) return { kind: "raw", text: cron }
  const [minute = "", hour = "", dayOfMonth = "", month = "", dayOfWeek = ""] = parts

  const everyMin = /^\*\/(\d+)$/.exec(minute)
  if (minute === "*" && hour === "*" && dayOfMonth === "*" && month === "*" && dayOfWeek === "*") {
    return { kind: "every_minute", n: 1 }
  }
  if (everyMin !== null && hour === "*" && dayOfMonth === "*" && month === "*" && dayOfWeek === "*") {
    return { kind: "every_minute", n: Number.parseInt(everyMin[1] ?? "1", 10) }
  }

  if (/^\d+$/.test(minute) && hour === "*" && dayOfMonth === "*" && month === "*" && dayOfWeek === "*") {
    return { kind: "every_hour", minute: Number.parseInt(minute, 10) }
  }

  const everyHour = /^\*\/(\d+)$/.exec(hour)
  if (/^\d+$/.test(minute) && everyHour !== null && dayOfMonth === "*" && month === "*" && dayOfWeek === "*") {
    return {
      kind: "every_n_hours",
      n: Number.parseInt(everyHour[1] ?? "1", 10),
      minute: Number.parseInt(minute, 10),
    }
  }

  if (!/^\d+$/.test(minute) || !/^\d+$/.test(hour)) return { kind: "raw", text: cron }
  const m = Number.parseInt(minute, 10)
  const h = Number.parseInt(hour, 10)

  if (dayOfMonth === "*" && month === "*" && dayOfWeek === "*") return { kind: "daily", hour: h, minute: m }
  if (dayOfMonth === "*" && month === "*" && /^\d$/.test(dayOfWeek)) {
    return { kind: "weekly", day: Number.parseInt(dayOfWeek, 10) % 7, hour: h, minute: m }
  }
  if (dayOfMonth === "*" && month === "*" && dayOfWeek === "1-5") return { kind: "weekdays", hour: h, minute: m }

  return { kind: "raw", text: cron }
}

/** 输入：小时 + 分钟；输出：`HH:MM`。预期：固定两位，便于工具输出。 */
function formatTime(hour: number, minute: number): string {
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`
}

/**
 * 输入：cron 字符串。
 * 输出：英文人类可读描述（给模型看的工具输出）。
 */
export function cronToHuman(cron: string): string {
  const human = parseCronHuman(cron)
  switch (human.kind) {
    case "every_minute":
      return human.n === 1 ? "every minute" : `every ${String(human.n)} minutes`
    case "every_hour":
      return human.minute === 0 ? "every hour" : `every hour at :${String(human.minute).padStart(2, "0")}`
    case "every_n_hours":
      return `every ${String(human.n)} hours at :${String(human.minute).padStart(2, "0")}`
    case "daily":
      return `daily at ${formatTime(human.hour, human.minute)}`
    case "weekly":
      return `weekly on ${DAY_NAMES[human.day] ?? String(human.day)} at ${formatTime(human.hour, human.minute)}`
    case "weekdays":
      return `weekdays at ${formatTime(human.hour, human.minute)}`
    case "raw":
      return human.text
  }
}

/** 本地化 cron 描述所需文案；由 i18n 的 cron 组提供。 */
export type CronCopy = {
  readonly everyMinute: string
  readonly everyNMinutes: (n: string) => string
  readonly everyHour: string
  readonly everyHourAt: (minute: string) => string
  readonly everyNHoursAt: (n: string, minute: string) => string
  readonly daily: (time: string) => string
  readonly weekly: (day: string, time: string) => string
  readonly weekdays: (time: string) => string
}

/**
 * 输入：cron 字符串 + 本地化文案。
 * 输出：本地化的人类可读描述；认不出的表达式原样返回。
 * 预期：和 cronToHuman 同构，只是文案走 i18n。
 */
export function formatCronHuman(cron: string, copy: CronCopy, days: readonly string[]): string {
  const human = parseCronHuman(cron)
  switch (human.kind) {
    case "every_minute":
      return human.n === 1 ? copy.everyMinute : copy.everyNMinutes(String(human.n))
    case "every_hour":
      return human.minute === 0
        ? copy.everyHour
        : copy.everyHourAt(String(human.minute).padStart(2, "0"))
    case "every_n_hours":
      return copy.everyNHoursAt(String(human.n), String(human.minute).padStart(2, "0"))
    case "daily":
      return copy.daily(formatTime(human.hour, human.minute))
    case "weekly":
      return copy.weekly(days[human.day] ?? String(human.day), formatTime(human.hour, human.minute))
    case "weekdays":
      return copy.weekdays(formatTime(human.hour, human.minute))
    case "raw":
      return human.text
  }
}

/** jitter 参数。 */
export type CronJitterConfig = {
  readonly recurringFrac: number
  readonly recurringCapMs: number
  readonly oneShotMaxMs: number
  readonly oneShotFloorMs: number
  readonly oneShotMinuteMod: number
  readonly recurringMaxAgeMs: number
}

export const DEFAULT_CRON_JITTER_CONFIG: CronJitterConfig = {
  recurringFrac: 0.1,
  recurringCapMs: 15 * 60 * 1000,
  oneShotMaxMs: 90 * 1000,
  oneShotFloorMs: 0,
  oneShotMinuteMod: 30,
  recurringMaxAgeMs: 7 * 24 * 60 * 60 * 1000,
}

/**
 * 输入：任务 id。
 * 输出：`[0,1)` 的稳定分数。
 * 预期：非 hex id 回退 0（无抖动）。
 */
function jitterFrac(taskId: string): number {
  const match = /^[0-9a-fA-F]{1,8}/.exec(taskId)
  if (match === null) return 0
  const frac = Number.parseInt(match[0], 16) / 0x1_0000_0000
  return Number.isFinite(frac) && frac >= 0 && frac < 1 ? frac : 0
}

/**
 * 输入：cron + 起点 + 任务 id。
 * 输出：带确定性正向延迟的下一次触发时刻（recurring 用）。
 * 预期：延迟不超过间隔的 10%，且不超过 15 分钟；没有第二跳时不抖。
 */
export function jitteredNextCronRunMs(
  cron: string,
  fromMs: number,
  taskId: string,
  cfg: CronJitterConfig = DEFAULT_CRON_JITTER_CONFIG,
): number | null {
  const first = nextCronRunMs(cron, fromMs)
  if (first === null) return null
  const second = nextCronRunMs(cron, first)
  if (second === null) return first
  const jitter = Math.min(jitterFrac(taskId) * cfg.recurringFrac * (second - first), cfg.recurringCapMs)
  return first + jitter
}

/**
 * 输入：cron + 起点 + 任务 id。
 * 输出：带确定性提前量的下一次触发时刻（one-shot 用）。
 * 预期：只在分钟命中 `oneShotMinuteMod` 时提前，且不早于起点。
 */
export function oneShotJitteredNextCronRunMs(
  cron: string,
  fromMs: number,
  taskId: string,
  cfg: CronJitterConfig = DEFAULT_CRON_JITTER_CONFIG,
): number | null {
  const first = nextCronRunMs(cron, fromMs)
  if (first === null) return null
  if (new Date(first).getMinutes() % cfg.oneShotMinuteMod !== 0) return first
  const lead = cfg.oneShotFloorMs + jitterFrac(taskId) * (cfg.oneShotMaxMs - cfg.oneShotFloorMs)
  const jittered = first - lead
  // 剩余时间不够时宁可准点触发：把触发时刻压到「现在」会让任务一创建就该触发，
  // 重启载入时还会被当成已过期直接丢掉。
  return jittered > fromMs ? jittered : first
}
