import { capTimerDelay, unrefTimer } from "./timer.ts"

/** 面板刷新合并窗口：连续 step/tool 事件只向 TUI 发一次 `panelUpdated`。 */
const PANEL_EMIT_DELAY_MS = 50

/** 同时合并的会话上限；超出时立即发出最旧会话，避免定时器无限增长。 */
const PANEL_EMIT_MAX_SESSIONS = 64

/** 合并后的面板刷新发射器。 */
type CoalescedPanelEmitter = {
  /** 输入：会话 ID；输出：无。预期：同一窗口内多次调用只发一次。 */
  emit(sessionID: string): void
  /** 输入：会话 ID；输出：无。预期：取消该会话尚未发出的刷新（会话已删除）。 */
  forget(sessionID: string): void
  /** 输入：无；输出：无。预期：清掉全部待发定时器。 */
  dispose(): void
}

/**
 * 输入：实际发送函数 + 可选窗口/上限。
 * 输出：按会话合并的发射器。
 * 预期：TUI 侧 `panelGet` 有 150ms 合并窗口；服务端再把 step.ended / tool.after
 *       的刷新合并成一个 50ms 窗口，避免一次工具爆发打出几十条事件。
 */
export function createCoalescedPanelEmitter(
  send: (sessionID: string) => void,
  options?: { readonly delayMs?: number; readonly maxSessions?: number },
): CoalescedPanelEmitter {
  const rawDelay = options?.delayMs
  const delayMs =
    rawDelay !== undefined && Number.isFinite(rawDelay) && rawDelay >= 0
      ? capTimerDelay(rawDelay)
      : PANEL_EMIT_DELAY_MS
  const rawMax = options?.maxSessions
  const maxSessions =
    rawMax !== undefined && Number.isFinite(rawMax) && rawMax >= 1 ? Math.floor(rawMax) : PANEL_EMIT_MAX_SESSIONS
  const timers = new Map<string, ReturnType<typeof setTimeout>>()

  /** 输入：会话 + 定时器；输出：无。预期：清理并立即发送，用于容量淘汰。 */
  const flushEntry = (sessionID: string, timer: ReturnType<typeof setTimeout>): void => {
    clearTimeout(timer)
    timers.delete(sessionID)
    send(sessionID)
  }

  return {
    emit(sessionID) {
      if (timers.has(sessionID)) return
      if (timers.size >= maxSessions) {
        const oldest = timers.keys().next().value
        if (oldest !== undefined) {
          const timer = timers.get(oldest)
          if (timer !== undefined) flushEntry(oldest, timer)
        }
      }
      const timer = setTimeout(() => {
        timers.delete(sessionID)
        send(sessionID)
      }, delayMs)
      unrefTimer(timer)
      timers.set(sessionID, timer)
    },
    forget(sessionID) {
      const timer = timers.get(sessionID)
      if (timer === undefined) return
      clearTimeout(timer)
      timers.delete(sessionID)
    },
    dispose() {
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
    },
  }
}
