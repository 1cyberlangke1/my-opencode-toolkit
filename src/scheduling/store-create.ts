import { randomUUID } from "node:crypto"

import type { ScannableStore } from "../shared/json.ts"
import { scheduleKey } from "../shared/keys.ts"
import { runSerial } from "../shared/serial.ts"
import type { SessionIdentity } from "../shared/session.ts"
import { MS_PER_DAY } from "../shared/timer.ts"
import { DEFAULT_MAX_AGE_DAYS, JOB_ID_LENGTH, MAX_JOBS, type ScheduledJob } from "./types.ts"
import { nextCronRunMs, parseCronExpression } from "./cron.ts"
import { computeNext, toStored } from "./store-convert.ts"
import { createStoreLoader } from "./store-load.ts"
import { readStored, writeChains, writeStored } from "./store-persist.ts"
import { createPostponeQueue } from "./store-postpone.ts"
import type { SchedulingStore, SchedulingStoreOptions, StoredJob } from "./store-types.ts"

/**
 * 输入：可扫描存储 + 可选 location 归属。
 * 输出：定时任务存储。
 * 预期：durable 任务写 `schedule:<sessionID>`；非 durable 只留内存。
 *       记账一律「读最新存档 → 改 → 写回」，不再用实例内存里的陈旧快照整体覆盖共享存储。
 */
export function createSchedulingStore(
  store: ScannableStore,
  options: SchedulingStoreOptions = {},
): SchedulingStore {
  const jobs = new Map<string, ScheduledJob>()
  const pendingAdds = new Map<string, number>()
  const directory = options.directory
  const sessionLocation = options.sessionLocation
  const instanceLocation: SessionIdentity | undefined =
    directory === undefined
      ? undefined
      : { directory, ...(options.workspaceID === undefined ? {} : { workspaceID: options.workspaceID }) }

  const loader = createStoreLoader({ store, jobs, instanceLocation, sessionLocation })
  const postponeQueue = createPostponeQueue(store)
  const listJobs = (sessionID?: string): ScheduledJob[] => {
    const all = [...jobs.values()]
    return sessionID === undefined ? all : all.filter((job) => job.sessionID === sessionID)
  }
  const updateStored = (sessionID: string, mutate: (stored: StoredJob[]) => StoredJob[] | undefined): Promise<void> =>
    runSerial(writeChains, scheduleKey(sessionID), async () => {
      const next = mutate(await readStored(store, sessionID))
      if (next !== undefined) await writeStored(store, sessionID, next)
    })

  return {
    load: () => loader.load(),
    relocate: (sessionID, location) => loader.relocate(sessionID, location),

    async addJob(input) {
      const { sessionID, cron, prompt, recurring = false, durable = false, permanent = false } = input
      if (parseCronExpression(cron) === null) {
        return { ok: false, error: `Invalid cron expression '${cron}'. Expected 5 fields: M H DoM Mon DoW.` }
      }
      const inFlight = pendingAdds.get(sessionID) ?? 0
      if (listJobs(sessionID).length + inFlight >= MAX_JOBS) {
        return { ok: false, error: `Too many scheduled jobs (max ${String(MAX_JOBS)} per session). Cancel one first.` }
      }
      pendingAdds.set(sessionID, inFlight + 1)
      try {
        const now = Date.now()
        // 8 位 hex 理论上会碰撞；撞了就换一个，避免静默覆盖已有任务。
        let id = randomUUID().slice(0, JOB_ID_LENGTH)
        while (jobs.has(id)) id = randomUUID().slice(0, JOB_ID_LENGTH)
        const job: ScheduledJob = {
          id,
          sessionID,
          cron,
          prompt,
          createdAt: now,
          ...(recurring ? { recurring: true } : {}),
          ...(permanent ? { permanent: true } : {}),
          durable,
        }
        const next = computeNext(job, now)
        if (next === null) {
          return { ok: false, error: `Cron expression '${cron}' does not match any calendar date in the next 4 years.` }
        }
        if (!recurring) {
          // 跨年本身不是「已过期」的证据：12-29 建 1 月 1 日的任务完全合法。
          if (next - now > DEFAULT_MAX_AGE_DAYS * MS_PER_DAY) {
            const days = Math.round((next - now) / MS_PER_DAY)
            return {
              ok: false,
              error: `One-shot task cannot be scheduled more than ${String(DEFAULT_MAX_AGE_DAYS)} days in advance (calculated ${String(days)} days away).`,
            }
          }
          job.fireAt = next
          // 展示用：用户请求的准点时刻，提前量只影响实际 fireAt。
          job.requestedAt = nextCronRunMs(cron, now) ?? next
        }
        job.nextRunAt = next
        if (durable) {
          // 读最新存档再追加：别的实例可能刚给同一会话加了任务；进程级串行队列避免并发写丢任务。
          await updateStored(sessionID, (stored) => [
            ...stored.filter((item) => item.id !== job.id),
            toStored(job, directory, options.workspaceID),
          ])
        }
        jobs.set(job.id, job)
        return { ok: true, job }
      } finally {
        const remaining = (pendingAdds.get(sessionID) ?? 1) - 1
        if (remaining <= 0) pendingAdds.delete(sessionID)
        else pendingAdds.set(sessionID, remaining)
      }
    },

    listJobs,
    getJob: (id) => jobs.get(id),

    async removeJobs(ids) {
      const targets = new Set(ids)
      const touched = new Set<string>()
      for (const id of ids) {
        const job = jobs.get(id)
        if (job === undefined) continue
        touched.add(job.sessionID)
        jobs.delete(id)
      }
      for (const sessionID of touched) {
        // 取消的任务不再需要顺延；其余任务的挂起顺延保留，由 timer 或 flush/dispose 落盘。
        postponeQueue.discard(sessionID, targets)
        await updateStored(sessionID, (stored) => {
          const remaining = stored.filter((item) => !targets.has(item.id))
          // writeStored 在空列表时已经删 key，这里不能再单独 remove 一次。
          return remaining.length === stored.length ? undefined : remaining
        })
      }
    },

    /** 顺延并落盘 retryAt/nextRunAt，避免 one-shot 重启后被 load() 当成已过点丢弃。 */
    postpone(id, at) {
      if (!Number.isFinite(at)) return Promise.resolve()
      const job = jobs.get(id)
      if (job === undefined) return Promise.resolve()
      job.retryAt = at
      job.nextRunAt = at
      if (job.durable === true) postponeQueue.enqueue(job.sessionID, id, at)
      return Promise.resolve()
    },

    /** 投递前先落盘 lastAttemptAt；崩溃重启后据此跳过同一次触发，避免重复注入。 */
    async markAttempted(id, at) {
      if (!Number.isFinite(at)) return
      const job = jobs.get(id)
      if (job === undefined) return
      job.lastAttemptAt = at
      if (job.durable !== true) return
      // 投递前落盘是安全边界：先把挂起的 retryAt 写掉，再做一次读改写。
      await postponeQueue.flushSession(job.sessionID)
      await updateStored(job.sessionID, (stored) =>
        stored.some((item) => item.id === id)
          ? stored.map((item) => (item.id === id ? { ...item, lastAttemptAt: at } : item))
          : undefined,
      )
    },

    async markFired(ids, firedAt) {
      if (!Number.isFinite(firedAt)) return
      const fired = new Set<string>()
      const removed = new Set<string>()
      const touched = new Set<string>()
      for (const id of ids) {
        const job = jobs.get(id)
        if (job?.recurring !== true) continue
        touched.add(job.sessionID)
        job.lastFiredAt = firedAt
        delete job.retryAt
        const next = computeNext(job, firedAt)
        if (next === null) {
          // 再也没有下一次：删掉任务，避免 nextRunAt 永远停在过去、每次 idle 都重复触发。
          removed.add(id)
          jobs.delete(id)
          continue
        }
        job.nextRunAt = next
        fired.add(id)
      }
      for (const sessionID of touched) {
        // 触发是状态分界：先落盘挂起的 retryAt，避免与 lastFiredAt 的读改写交错。
        await postponeQueue.flushSession(sessionID)
        await updateStored(sessionID, (stored) => {
          const next: StoredJob[] = []
          let changed = false
          for (const item of stored) {
            if (removed.has(item.id)) {
              changed = true
              continue
            }
            if (!fired.has(item.id)) {
              next.push(item)
              continue
            }
            changed = true
            const nextItem: StoredJob = { ...item, lastFiredAt: firedAt }
            delete (nextItem as { retryAt?: number }).retryAt
            next.push(nextItem)
          }
          return changed ? next : undefined
        })
      }
    },

    // 只丢内存副本：存储里的任务属于别的 location 实例。
    forget: (ids) => {
      const bySession = new Map<string, Set<string>>()
      for (const id of ids) {
        const existing = jobs.get(id)
        if (existing !== undefined) {
          let set = bySession.get(existing.sessionID)
          if (set === undefined) {
            set = new Set<string>()
            bySession.set(existing.sessionID, set)
          }
          set.add(id)
          jobs.delete(id)
        }
      }
      for (const [sessionID, targets] of bySession) {
        postponeQueue.discard(sessionID, targets)
      }
    },

    flush: () => postponeQueue.flushAll(),
    dispose: () => postponeQueue.dispose(),
    count: () => jobs.size,
  }
}
