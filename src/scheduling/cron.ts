import { setBounded } from "../shared/bounded.ts"
import { MS_PER_DAY } from "../shared/timer.ts"
/** 展开后的 5 个 cron 字段。 */
export type CronFields = {
  minute: number[]
  hour: number[]
  dayOfMonth: number[]
  month: number[]
  dayOfWeek: number[]
  domWild?: boolean
  dowWild?: boolean
}

type FieldRange = { readonly name: string; readonly min: number; readonly max: number }

const FIELD_SPECS: readonly FieldRange[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "dayOfMonth", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "dayOfWeek", min: 0, max: 6 }, // 7 也接受为周日
]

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

  const isDow = min === 0 && max === 6
  const validStep = (step: number, span: number): boolean => Number.isSafeInteger(step) && step >= 1 && step <= span

  for (const [index, part] of field.split(",").entries()) {
    const stepMatch = /^\*(?:\/(\d+))?$/.exec(part)
    if (stepMatch !== null) {
      const step = stepMatch[1] === undefined ? 1 : Number.parseInt(stepMatch[1], 10)
      if (!validStep(step, max - min + 1))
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
      const effMax = isDow ? 7 : max
      if (!validStep(step, effMax - min + 1))
        return { ok: false, index, part, reason: `step must be between 1 and ${String(effMax - min + 1)}` }
      if (lo > hi) return { ok: false, index, part, reason: `range start ${String(lo)} > end ${String(hi)}` }
      if (lo < min || hi > effMax)
        return { ok: false, index, part, reason: `range ${String(lo)}-${String(hi)} exceeds ${String(min)}-${String(effMax)}` }
      for (let i = lo; i <= hi; i += step) out.add(isDow && i === 7 ? 0 : i)
      continue
    }

    if (/^\d+$/.test(part)) {
      let n = Number.parseInt(part, 10)
      if (isDow && n === 7) n = 0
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
export function cronParts(expr: string): string[] {
  return expr.trim().split(/\s+/).filter((part) => part.length > 0)
}

/** 解析缓存上限；表达式来自用户配置，数量有限，超出按最旧淘汰防无界增长。 */
const MAX_PARSED_CRON_CACHE = 256

const parsedCronCache = new Map<string, CronFields | null>()

function parseCronFields(
  expr: string,
): { readonly ok: true; readonly fields: CronFields } | { readonly ok: false; readonly error?: CronFieldError } {
  const parts = cronParts(expr)
  if (parts.length !== 5) return { ok: false }
  const expanded: number[][] = []
  for (const [index, part] of parts.entries()) {
    const spec = FIELD_SPECS[index]
    if (spec === undefined) return { ok: false }
    const result = expandField(part, spec)
    if (!result.ok) {
      return { ok: false, error: { fieldIndex: index, fieldName: spec.name, partIndex: result.index, part: result.part, reason: result.reason, min: spec.min, max: spec.max } }
    }
    expanded.push(result.values)
  }
  const [minute, hour, dayOfMonth, month, dayOfWeek] = expanded
  if (
    minute === undefined || hour === undefined || dayOfMonth === undefined || month === undefined || dayOfWeek === undefined
  ) {
    return { ok: false }
  }
  return {
    ok: true,
    fields: {
      minute,
      hour,
      dayOfMonth,
      month,
      dayOfWeek,
      domWild: parts[2] === "*",
      dowWild: parts[4] === "*",
    },
  }
}

/**
 * 输入：5 字段 cron（本地时区，`minute hour dayOfMonth month dayOfWeek`）。
 * 输出：展开后的字段，非法返回 `null`。
 * 预期：结果按表达式缓存（含 null），`nextCronRunMs` 的两次调用只解析一次；
 *       返回的字段数组只读使用，调用方不得原地修改。
 */
export function parseCronExpression(expr: string): CronFields | null {
  if (parsedCronCache.has(expr)) return parsedCronCache.get(expr) ?? null
  const parsed = parseCronFields(expr)
  const fields = parsed.ok ? parsed.fields : null
  setBounded(parsedCronCache, expr, fields, MAX_PARSED_CRON_CACHE)
  return fields
}

/**
 * 输入：cron 表达式。
 * 输出：字段级错误（第几个字段、哪个逗号分段、越界多少）；合法或非字段级问题时返回 undefined。
 * 预期：字段数不对（不是 5 个）由调用方处理；这里只定位具体字段。
 */
export function explainCronError(expr: string): CronFieldError | undefined {
  const parsed = parseCronFields(expr)
  return parsed.ok ? undefined : parsed.error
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

function toBitmask(values: readonly number[]): number {
  let mask = 0
  for (const v of values) mask |= 1 << v
  return mask
}

function buildNextTable(size: number, values: readonly number[]): Int8Array {
  const table = new Int8Array(size).fill(-1)
  for (let i = 0; i < size; i += 1) {
    for (const candidate of values) {
      if (candidate > i) {
        table[i] = candidate
        break
      }
    }
  }
  return table
}

function compileCronFields(fields: CronFields): CompiledCron {
  const cached = compiledCronCache.get(fields)
  if (cached !== undefined) return cached

  let minuteLo = 0
  let minuteHi = 0
  for (const m of fields.minute) {
    if (m < 32) minuteLo |= 1 << m
    else minuteHi |= 1 << (m - 32)
  }

  const compiled: CompiledCron = {
    monthMask: toBitmask(fields.month),
    domMask: toBitmask(fields.dayOfMonth),
    dowMask: toBitmask(fields.dayOfWeek),
    hourMask: toBitmask(fields.hour),
    minuteLo,
    minuteHi,
    domWild: fields.domWild ?? fields.dayOfMonth.length === 31,
    dowWild: fields.dowWild ?? fields.dayOfWeek.length === 7,
    nextHour: buildNextTable(24, fields.hour),
    nextMinute: buildNextTable(60, fields.minute),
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

  const t = new Date(Math.floor(from.getTime() / 60_000) * 60_000 + 60_000)
  // DST 回拨跨过重复小时边界（如 01:59 EDT -> 01:00 EST）时跳过重复小时，与整点推进保持一致。
  const dstBack = t.getTimezoneOffset() - from.getTimezoneOffset()
  if (dstBack > 0) t.setTime(t.getTime() + dstBack * 60_000)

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
      (domWild && dowWild) ||
      (domWild && (dowMask & (1 << t.getDay())) !== 0) ||
      (dowWild && (domMask & (1 << t.getDate())) !== 0) ||
      (!domWild && !dowWild && ((domMask & (1 << t.getDate())) !== 0 || (dowMask & (1 << t.getDay())) !== 0))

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
        t.setTime(t.getTime() + (nm - minute) * 60_000)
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

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]

/** 输入：小时 + 分钟；输出：`HH:MM`。预期：固定两位，便于工具输出。 */
function formatTime(hour: number, minute: number): string {
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`
}

const ENGLISH_CRON_COPY: CronCopy = {
  everyMinute: "every minute",
  everyNMinutes: (n) => `every ${n} minutes`,
  everyHour: "every hour",
  everyHourAt: (minute) => `every hour at :${minute}`,
  everyNHoursAt: (n, minute) => `every ${n} hours at :${minute}`,
  daily: (time) => `daily at ${time}`,
  weekly: (day, time) => `weekly on ${day} at ${time}`,
  weekdays: (time) => `weekdays at ${time}`,
}

/**
 * 输入：cron 字符串。
 * 输出：英文人类可读描述（给模型看的工具输出）。
 */
export function cronToHuman(cron: string): string {
  return formatCronHuman(cron, ENGLISH_CRON_COPY, DAY_NAMES)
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
  if (parseCronExpression(cron) === null) return cron
  const [minute = "", hour = "", dayOfMonth = "", month = "", dayOfWeek = ""] = cronParts(cron)
  const isWildDate = dayOfMonth === "*" && month === "*" && dayOfWeek === "*"

  if (minute === "*" && hour === "*" && isWildDate) return copy.everyMinute
  const everyMin = /^\*\/(\d+)$/.exec(minute)
  if (everyMin !== null && hour === "*" && isWildDate) {
    const n = Number.parseInt(everyMin[1] ?? "1", 10)
    return n === 1 ? copy.everyMinute : copy.everyNMinutes(String(n))
  }

  if (/^\d+$/.test(minute) && hour === "*" && isWildDate) {
    const m = Number.parseInt(minute, 10)
    return m === 0 ? copy.everyHour : copy.everyHourAt(String(m).padStart(2, "0"))
  }

  const everyHour = /^\*\/(\d+)$/.exec(hour)
  if (/^\d+$/.test(minute) && everyHour !== null && isWildDate) {
    const n = Number.parseInt(everyHour[1] ?? "1", 10)
    const m = Number.parseInt(minute, 10)
    return copy.everyNHoursAt(String(n), String(m).padStart(2, "0"))
  }

  if (!/^\d+$/.test(minute) || !/^\d+$/.test(hour)) return cron
  const time = formatTime(Number.parseInt(hour, 10), Number.parseInt(minute, 10))
  if (isWildDate) return copy.daily(time)
  if (dayOfMonth === "*" && month === "*" && /^\d$/.test(dayOfWeek)) {
    const day = Number.parseInt(dayOfWeek, 10) % 7
    return copy.weekly(days[day] ?? String(day), time)
  }
  if (dayOfMonth === "*" && month === "*" && dayOfWeek === "1-5") return copy.weekdays(time)
  return cron
}

/** jitter 参数。 */
type CronJitterConfig = {
  readonly recurringFrac: number
  readonly recurringCapMs: number
  readonly oneShotMaxMs: number
  readonly oneShotMinuteMod: number
  readonly recurringMaxAgeMs: number
}

export const DEFAULT_CRON_JITTER_CONFIG: CronJitterConfig = {
  recurringFrac: 0.1,
  recurringCapMs: 15 * 60 * 1000,
  oneShotMaxMs: 90 * 1000,
  oneShotMinuteMod: 30,
  recurringMaxAgeMs: 7 * MS_PER_DAY,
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
  const lead = jitterFrac(taskId) * cfg.oneShotMaxMs
  const jittered = first - lead
  // 剩余时间不够时宁可准点触发：把触发时刻压到「现在」会让任务一创建就该触发，
  // 重启载入时还会被当成已过期直接丢掉。
  return jittered > fromMs ? jittered : first
}
