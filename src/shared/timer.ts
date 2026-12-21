/** 一分钟的毫秒数（60,000）。 */
export const MS_PER_MINUTE = 60_000

/** 一小时的毫秒数（3,600,000）。 */
export const MS_PER_HOUR = 60 * MS_PER_MINUTE

/** 一天的毫秒数（86,400,000）。 */
export const MS_PER_DAY = 24 * MS_PER_HOUR

/**
 * `setTimeout` 的安全上限。
 *
 * 预期：超过 24 小时的等待拆成多段，避免 Node/Bun 把大于 2^31-1 毫秒的延迟
 *       当成 1 毫秒立即触发（年抛、闰日等长周期 cron 会踩到）。
 */
export const MAX_TIMER_DELAY_MS = MS_PER_DAY

/**
 * 输入：期望延迟毫秒。
 * 输出：夹到 `[0, MAX_TIMER_DELAY_MS]` 的延迟；非有限值按上限处理，避免 0 延迟忙循环。
 */
export function capTimerDelay(delayMs: number): number {
  if (!Number.isFinite(delayMs)) return MAX_TIMER_DELAY_MS
  return Math.min(Math.max(0, delayMs), MAX_TIMER_DELAY_MS)
}

/**
 * 输入：定时器句柄；输出：无。
 * 预期：定时器不阻止进程退出；运行环境不支持 unref 时静默跳过。
 */
export function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  const maybe: { readonly unref?: () => void } = timer
  maybe.unref?.()
}

/**
 * 输入：定时器映射表 + 键。
 * 输出：无。预期：取消并移除对应定时器。
 */
export function clearTimerFrom<K>(timers: Map<K, ReturnType<typeof setTimeout>>, key: K): void {
  const timer = timers.get(key)
  if (timer === undefined) return
  clearTimeout(timer)
  timers.delete(key)
}
