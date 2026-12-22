import { clearTimerFrom, unrefTimer } from "../shared/timer.ts"
import type { ScannableStore } from "../shared/json.ts"
import { scheduleKey } from "../shared/keys.ts"
import { runSerial } from "../shared/serial.ts"
import { readStored, writeChains, writeStored } from "./store-persist.ts"
import { POSTPONE_FLUSH_DELAY_MS } from "./store-types.ts"

/** postpone 防抖队列的对外接口。 */
export type PostponeQueue = {
  /** 输入：会话 ID + 任务 id + 顺延时刻；输出：无。预期：登记挂起项并重置防抖窗口。 */
  enqueue(sessionID: string, id: string, at: number): void
  /** 输入：会话 ID；输出：无。预期：立即落盘该会话挂起顺延，失败时恢复挂起项并抛出原错误。 */
  flushSession(sessionID: string): Promise<void>
  /** 输入：无；输出：无。预期：并行 flush 所有挂起会话，单个失败不影响其它会话。 */
  flushAll(): Promise<void>
  /** 输入：会话 ID + 待删任务 id 集合；输出：无。预期：丢弃这些任务的挂起顺延，空了就取消防抖 timer。 */
  discard(sessionID: string, targets: ReadonlySet<string>): void
  /** 输入：无；输出：无。预期：先标记 disposed 并 flush，再清掉所有 timer。 */
  dispose(): Promise<void>
}

/**
 * 输入：可扫描存储。
 * 输出：postpone 防抖队列。
 * 预期：窗口内多次顺延只留最后一次；已 dispose 时直接落盘，不再排防抖 timer。
 */
export function createPostponeQueue(store: ScannableStore): PostponeQueue {
  /** 待落盘的 postpone：sessionID → jobID → retryAt；窗口内多次顺延只留最后一次。 */
  const pendingPostpones = new Map<string, Map<string, number>>()
  /** 各会话的防抖 timer；unref 保证不阻止进程退出。 */
  const flushTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** 进行中的 flushSession Promise，确保 flushAll/dispose 等待在途写盘完成。 */
  const inFlight = new Set<Promise<void>>()
  /** 连续写失败计数，用于退避重试并避免存储永久故障时 50ms 无限忙等。 */
  const retryCounts = new Map<string, number>()
  /** 在途 flush 期间被 discard 的任务 ID，防止写失败回滚时复活已取消任务。 */
  const inFlightDiscards = new Map<string, Set<string>>()
  const MAX_RETRY_ATTEMPTS = 5
  const MAX_RETRY_DELAY_MS = 30_000
  let disposed = false

  /**
   * 输入：会话 ID。
   * 输出：无；写盘失败时恢复挂起项并向上抛出原错误。
   * 预期：读最新存档并合并挂起的 retryAt；任务已被删除则丢弃，不复活。
   *       写失败时把本次挂起项补回（等待期间已有更新顺延的任务不覆盖新值），等下一次 flush/dispose 重试，不静默丢失 retryAt。
   */
  const flushSession = (sessionID: string): Promise<void> => {
    const task = (async () => {
      clearTimerFrom(flushTimers, sessionID)
      const pending = pendingPostpones.get(sessionID)
      if (pending === undefined || pending.size === 0) return
      pendingPostpones.delete(sessionID)
      const discarded = new Set<string>()
      const prevDiscarded = inFlightDiscards.get(sessionID)
      const activeDiscarded = prevDiscarded ?? discarded
      if (prevDiscarded === undefined) inFlightDiscards.set(sessionID, activeDiscarded)
      try {
      await runSerial(writeChains, scheduleKey(sessionID), async () => {
        const stored = await readStored(store, sessionID)
        const next = stored.map((item) => {
          if (activeDiscarded.has(item.id)) return item
          const at = pending.get(item.id)
          if (at === undefined || item.retryAt === at) return item
          return { ...item, retryAt: at }
        })
        const changed = next.some((item, index) => item !== stored[index])
        if (changed) await writeStored(store, sessionID, next)
      })
      retryCounts.delete(sessionID)
    } catch (error) {
      // 写失败不能丢 retryAt：恢复未取消的挂起项；等待期间已排队的新顺延保留，只补回其中缺失的任务。
      let restored = 0
      const current = pendingPostpones.get(sessionID)
      const target = current ?? new Map<string, number>()
      for (const [id, at] of pending) {
        if (activeDiscarded.has(id)) continue
        if (!target.has(id)) {
          target.set(id, at)
          restored += 1
        }
      }
      if (current === undefined && target.size > 0) {
        pendingPostpones.set(sessionID, target)
      }
      if (restored > 0) {
        const attempt = (retryCounts.get(sessionID) ?? 0) + 1
        retryCounts.set(sessionID, attempt)
        if (!disposed && !flushTimers.has(sessionID) && attempt <= MAX_RETRY_ATTEMPTS) {
          const delayMs = Math.min(MAX_RETRY_DELAY_MS, POSTPONE_FLUSH_DELAY_MS * 2 ** (attempt - 1))
          scheduleFlush(sessionID, delayMs)
        }
      }
      throw error
      } finally {
        if (prevDiscarded === undefined) inFlightDiscards.delete(sessionID)
      }
    })()
    const tracked = task.catch(() => undefined)
    inFlight.add(tracked)
    void tracked.finally(() => inFlight.delete(tracked))
    return task
  }

  /** 输入：会话 ID 与可选延迟；输出：无。预期：重置防抖窗口；已 dispose 时直接落盘。 */
  const scheduleFlush = (sessionID: string, delayMs = POSTPONE_FLUSH_DELAY_MS): void => {
    if (disposed) {
      void flushSession(sessionID).catch(() => undefined)
      return
    }
    clearTimerFrom(flushTimers, sessionID)
    const timer = setTimeout(() => {
      flushTimers.delete(sessionID)
      void flushSession(sessionID).catch(() => undefined)
    }, delayMs)
    unrefTimer(timer)
    flushTimers.set(sessionID, timer)
  }

  /** 输入：无；输出：无。预期：并行 flush 所有挂起会话，单个失败不影响其它会话。 */
  const flushAll = async (): Promise<void> => {
    const sessions = new Set([...pendingPostpones.keys(), ...flushTimers.keys()])
    await Promise.all([...sessions].map((sessionID) => flushSession(sessionID).catch(() => undefined)))
    while (inFlight.size > 0) await Promise.all([...inFlight])
  }

  return {
    enqueue(sessionID, id, at) {
      const pending = pendingPostpones.get(sessionID) ?? new Map<string, number>()
      pending.set(id, at)
      pendingPostpones.set(sessionID, pending)
      scheduleFlush(sessionID)
    },
    flushSession,
    flushAll,
    discard(sessionID, targets) {
      const activeDiscarded = inFlightDiscards.get(sessionID)
      if (activeDiscarded !== undefined) {
        for (const id of targets) activeDiscarded.add(id)
      }
      const pending = pendingPostpones.get(sessionID)
      if (pending === undefined) return
      for (const id of targets) pending.delete(id)
      if (pending.size === 0) {
        pendingPostpones.delete(sessionID)
        clearTimerFrom(flushTimers, sessionID)
        retryCounts.delete(sessionID)
      }
    },
    async dispose() {
      disposed = true
      await flushAll()
      for (const timer of flushTimers.values()) clearTimeout(timer)
      flushTimers.clear()
      retryCounts.clear()
    },
  }
}
