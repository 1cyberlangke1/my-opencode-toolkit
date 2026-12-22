import type { Plugin } from "@opencode/plugin"

import type { SessionRoles } from "../shared/session-role.ts"
import { addBounded, setBounded } from "../shared/bounded.ts"
import { readEventSessionID, type PluginEvent } from "../shared/events.ts"
import { globalRegistry } from "../shared/serial.ts"
import { ownsSession } from "../shared/session.ts"
import type { TimeSettings } from "../shared/settings.ts"
import { sendSyntheticPrompt } from "../shared/synthetic.ts"

/** 时区格式化器缓存上限。时区是有限枚举，几十个足够覆盖所有真实配置。 */
const FORMATTER_CACHE_MAX = 32

/** 每个会话状态集合的上限；超限时按插入顺序淘汰最旧会话。 */
const SESSION_STATE_MAX = 1024

const formatterCache = new Map<string, Intl.DateTimeFormat>()

/**
 * 输入：无。
 * 输出：无。
 * 预期：清空时区格式化器缓存；测试与外部显式刷新时使用。
 */
export function clearTimeFormatterCache(): void {
  formatterCache.clear()
}

/**
 * 输入：IANA 时区。
 * 输出：该时区对应的 `Intl.DateTimeFormat`。
 * 预期：同一步骤只构造一次并被缓存；非法时区仍抛 RangeError，且不缓存失败结果。
 */
function formatterFor(timezone: string): Intl.DateTimeFormat {
  // 宿主时区的键包含 `TZ` 环境变量，运行期改 `TZ` 时不会误用旧格式化器。
  const key = timezone.length > 0 ? timezone : `\u0000host:${process.env["TZ"] ?? ""}`
  const cached = formatterCache.get(key)
  if (cached !== undefined) return cached
  const options: Intl.DateTimeFormatOptions = timezone.length > 0 ? { timeZone: timezone } : {}
  const formatter = new Intl.DateTimeFormat("en-US", {
    ...options,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  })
  setBounded(formatterCache, key, formatter, FORMATTER_CACHE_MAX)
  return formatter
}

/**
 * 输入：时间点 + 格式模板 + IANA 时区。
 * 输出：按模板渲染的时间串；时区非法时回落宿主时区。
 * 预期：token 映射 YYYY→年 MM→月 DD→日 HH→时 mm→分 ss→秒，其余字符原样保留；
 *       无效时区直接抛 RangeError，由调用方决定是否回落（本函数不吞）。
 */
const FORMAT_TOKEN_RE = /YYYY|MM|DD|HH|mm|ss/g

export function formatTime(at: Date, format: string, timezone: string): string {
  const parts = formatterFor(timezone).formatToParts(at)
  const map: Record<string, string> = {}
  for (const part of parts) {
    if (part.type === "hour") {
      // 12 小时制下 hour 可能是 "24"（某些 ICU 的午夜），统一映射成 "00"。
      map["HH"] = part.value === "24" ? "00" : part.value
    } else if (part.type === "year") map["YYYY"] = part.value
    else if (part.type === "month") map["MM"] = part.value
    else if (part.type === "day") map["DD"] = part.value
    else if (part.type === "minute") map["mm"] = part.value
    else if (part.type === "second") map["ss"] = part.value
  }
  return format.replace(FORMAT_TOKEN_RE, (token) => map[token] ?? token)
}

/**
 * 输入：时间点 + 格式模板 + IANA 时区。
 * 输出：格式化结果；非法时区回落宿主时区重试一次。
 * 预期：只有时区错误才回落；模板本身没有可失败的部分。
 */
export function formatTimeSafe(at: Date, format: string, timezone: string): string {
  if (!Number.isFinite(at.getTime())) return ""
  if (timezone.length === 0) return formatTime(at, format, "")
  try {
    return formatTime(at, format, timezone)
  } catch {
    return formatTime(at, format, "")
  }
}

/** 校验 IANA 时区是否可用；空串视为宿主时区，返回 true。 */
export function isValidTimezone(timezone: string): boolean {
  if (timezone.length === 0) return true
  try {
    formatterFor(timezone)
    return true
  } catch {
    return false
  }
}

/** 时间注入的进程级状态：挂 globalThis，热重载后仍共享上次注入时间。 */
type TimeState = {
  readonly counts: Map<string, number>
  readonly lastInjectedAt: Map<string, number>
  readonly skipNextStep: Set<string>
}

/** 进程级状态键；Symbol.for 保证同进程内所有实例拿到同一个。 */
const TIME_STATE_KEY = Symbol.for("my-opencode-toolkit.time-state")

/** 时间注入句柄。 */
export type TimeHandle = {
  /** 输入：插件事件；输出：无。预期：只在 step.ended 累加步数，绝不在步骤结束时注入。 */
  handle(event: PluginEvent): Promise<void>
  /** 输入：会话 ID；输出：无。预期：在轮次或步骤被触发启动时检查步数，达标则注入并清零。 */
  trigger(sessionID: string): Promise<void>
  /** 输入：会话 ID；输出：无。预期：会话删除后清掉计数。 */
  forget(sessionID: string): void
  /** 输入：无；输出：无。预期：卸载时清空全部计数。 */
  dispose(): void
}

/**
 * 输入：插件上下文 + 会话角色 + 设置快照读取器。
 * 输出：时间注入句柄。
 * 预期：每会话在 step.ended 累加步数；当有新交互触发（prompt 新提问或 tool.after 续跑）时，
 *       若累计满 intervalSteps 则注入一条合成时间消息并清零。
 *       不在步骤结束时硬塞时间，从物理机制上彻底杜绝幽灵空轮。
 */
export function createTimePulse(
  ctx: Plugin.Context,
  roles: SessionRoles,
  readSettings: () => Promise<
    Pick<TimeSettings, "enabled" | "mode" | "intervalSeconds" | "intervalSteps" | "format" | "timezone">
  >,
  nowProvider: () => number = () => Date.now(),
): TimeHandle {
  // 热重载会重建插件实例并调用 dispose；挂到 globalThis 后间隔状态跨重载保留。
  const { counts, lastInjectedAt, skipNextStep } = globalRegistry<TimeState>(TIME_STATE_KEY, () => ({
    counts: new Map<string, number>(),
    lastInjectedAt: new Map<string, number>(),
    skipNextStep: new Set<string>(),
  }))

  const touchedSessions = new Set<string>()
  const handle = async (event: PluginEvent): Promise<void> => {
    if (event.type !== "session.step.ended") return
    const sessionID = readEventSessionID(event)
    if (sessionID === undefined) return

    // 别的实例的会话不计数，避免多实例对同一事件重复累加。
    if (!(await ownsSession(ctx, sessionID))) return
    if (await roles.isSubagent(sessionID)) return

    // 注入的那一轮/步本身不算步数
    if (skipNextStep.has(sessionID)) {
      skipNextStep.delete(sessionID)
      return
    }

    addBounded(touchedSessions, sessionID, SESSION_STATE_MAX)
    setBounded(counts, sessionID, (counts.get(sessionID) ?? 0) + 1, SESSION_STATE_MAX)
  }

  const trigger = async (sessionID: string): Promise<void> => {
    const settings = await readSettings()
    if (!settings.enabled) return
    if (!(await ownsSession(ctx, sessionID))) return
    if (await roles.isSubagent(sessionID)) return

    const now = nowProvider()
    let prevCount: number | undefined
    let hadPrevLast = false
    let prevLast: number | undefined
    if (settings.mode === "steps") {
      const currentCount = counts.get(sessionID) ?? 0
      if (currentCount < settings.intervalSteps) return
      prevCount = currentCount
      counts.delete(sessionID)
    } else {
      const last = lastInjectedAt.get(sessionID)
      // 若已有记录且流逝时间不足设定秒数，则静默跳过；首次记录或达标时注入
      if (last !== undefined && now >= last && now - last < settings.intervalSeconds * 1000) return
      hadPrevLast = lastInjectedAt.has(sessionID)
      prevLast = last
      setBounded(lastInjectedAt, sessionID, now, SESSION_STATE_MAX)
    }

    // 标记：本次注入所触发的那一轮执行本身不算下次步数
    addBounded(touchedSessions, sessionID, SESSION_STATE_MAX)
    addBounded(skipNextStep, sessionID, SESSION_STATE_MAX)
    const timeStr = formatTimeSafe(new Date(now), settings.format, settings.timezone)
    // 用方括号包裹时间串，形成不可误读的元数据锚点（与 [context-reminder] 同风格）。
    // 注入给模型的文本末尾带换行符，避免与随后进入的用户提问粘连成无间隔字符串；
    // TUI 的 description 同样带外壳，保持单行显示。
    const text = `[${timeStr}]\n`
    try {
      await sendSyntheticPrompt(ctx, {
        sessionID,
        text,
        metadata: { timePulse: true },
      })
    } catch (error) {
      skipNextStep.delete(sessionID)
      if (settings.mode === "steps") {
        if (prevCount !== undefined) setBounded(counts, sessionID, prevCount, SESSION_STATE_MAX)
      } else if (hadPrevLast && prevLast !== undefined) {
        setBounded(lastInjectedAt, sessionID, prevLast, SESSION_STATE_MAX)
      } else {
        lastInjectedAt.delete(sessionID)
      }
      throw error
    }
  }

  return {
    handle,
    trigger,
    forget(sessionID) {
      touchedSessions.delete(sessionID)
      counts.delete(sessionID)
      lastInjectedAt.delete(sessionID)
      skipNextStep.delete(sessionID)
    },
    dispose() {
      // 只清本实例触碰过的步数游标；保留 lastInjectedAt 与其他实例的计数。
      // 本地插件的热重载也会调用 dispose，清空 lastInjectedAt 会让每次保存后立刻重复注入时间。
      // 进程退出时 globalThis 上的状态自然回收。
      for (const sessionID of touchedSessions) {
        counts.delete(sessionID)
        skipNextStep.delete(sessionID)
      }
      touchedSessions.clear()
    },
  }
}
