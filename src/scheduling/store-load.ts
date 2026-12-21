import { asRecord, type ScannableStore } from "../shared/json.ts"
import { SCHEDULE_PREFIX, scheduleKey } from "../shared/keys.ts"
import { forEachScannedEntry } from "../shared/scan.ts"
import { runSerial } from "../shared/serial.ts"
import { sameLocation, type SessionIdentity } from "../shared/session.ts"
import { parseStored, relocateStored, toRuntime } from "./store-convert.ts"
import { readStored, writeChains, writeStored } from "./store-persist.ts"
import { LOAD_CONCURRENCY, type StoredJob } from "./store-types.ts"
import type { ScheduledJob } from "./types.ts"

/** 冷启动恢复 + 会话 move 恢复的依赖。 */
export type StoreLoadDeps = {
  readonly store: ScannableStore
  readonly jobs: Map<string, ScheduledJob>
  readonly instanceLocation?: SessionIdentity | undefined
  readonly sessionLocation?: ((sessionID: string) => Promise<SessionIdentity | null | undefined>) | undefined
}

/** 冷启动恢复的对外接口。 */
export type StoreLoader = {
  /** 输入：无；输出：无。预期：从存储恢复任务并重建 nextRunAt，幂等。 */
  load(): Promise<void>
  /** 输入：会话 ID + 新 location；输出：无。预期：改写位置字段并载入本实例内存。 */
  relocate(sessionID: string, location: SessionIdentity): Promise<void>
}

/**
 * 输入：存储 + 内存任务表 + 本实例 location 归属查询。
 * 输出：冷启动恢复器。
 * 预期：只加载属于本 location 的 durable 任务；位置变化/过期/损坏条目写回清理。
 */
export function createStoreLoader(deps: StoreLoadDeps): StoreLoader {
  const { store, jobs, instanceLocation, sessionLocation } = deps
  return {
    async load() {
      await forEachScannedEntry(store, SCHEDULE_PREFIX, async (entry) => {
        const sessionID = entry.key.slice(SCHEDULE_PREFIX.length)
        if (sessionID.length === 0) return

        // 会话当前位置是权威来源：别的 location 的会话不加载、不改写；
        // 本实例的会话则允许存档里的旧位置（session.moved 前写入）被就地更新。
        let authoritative: SessionIdentity | undefined
        if (sessionLocation !== undefined) {
          const located = await sessionLocation(sessionID).catch(() => undefined)
          // null = 结构化确认会话已不存在：清掉孤儿 key，否则每个实例都会永远重试。
          if (located === null) {
            await store.remove(entry.key)
            return
          }
          if (located !== undefined) {
            if (instanceLocation === undefined || !sameLocation(located, instanceLocation)) return
            authoritative = located
          }
          // undefined = 查询失败：保留数据，按存档位置继续过滤，下个 tick 再说。
        }

        const record = asRecord(entry.value)
        if (record === undefined) return
        const rawJobs = record["jobs"]
        if (!Array.isArray(rawJobs)) return

        const kept: StoredJob[] = []
        let changed = false
        for (const raw of rawJobs) {
          let stored = parseStored(raw)
          if (stored === null) continue
          if (authoritative !== undefined) {
            // 位置字段与会话当前位置不一致 = move 后残留的旧值；直接改写，旧存档也能读。
            if (
              stored.directory !== authoritative.directory ||
              stored.workspaceID !== authoritative.workspaceID
            ) {
              stored = relocateStored(stored, authoritative)
              changed = true
            }
          } else if (instanceLocation !== undefined) {
            // 没有权威位置时按存档过滤；旧数据缺字段时放行，保证旧存档可读。
            // 别的 location 的条目只跳过内存加载，必须留在 kept 中以免写回误删。
            if (
              (stored.directory !== undefined && stored.directory !== instanceLocation.directory) ||
              (stored.workspaceID !== undefined && stored.workspaceID !== instanceLocation.workspaceID)
            ) {
              kept.push(stored)
              continue
            }
          }
          // 算不出下一次的任务不会再触发；one-shot 过点也不补跑，避免重启后把同一次触发算成下一次。
          const job = toRuntime(stored, false)
          if (job === null) continue
          jobs.set(job.id, job)
          kept.push(stored)
        }
        // 过期/损坏/位置变化的条目必须写回：在串行锁内重读最新列表再重算，避免复活已删任务或覆盖并发更新。
        if (changed || kept.length !== rawJobs.length) {
          await runSerial(writeChains, scheduleKey(sessionID), async () => {
            const latest = await readStored(store, sessionID)
            const next: StoredJob[] = []
            for (const item of latest) {
              let current = item
              if (authoritative !== undefined) {
                if (
                  current.directory !== authoritative.directory ||
                  current.workspaceID !== authoritative.workspaceID
                ) {
                  current = relocateStored(current, authoritative)
                }
              } else if (instanceLocation !== undefined) {
                if (
                  (current.directory !== undefined && current.directory !== instanceLocation.directory) ||
                  (current.workspaceID !== undefined && current.workspaceID !== instanceLocation.workspaceID)
                ) {
                  next.push(current)
                  continue
                }
              }
              if (toRuntime(current, false) !== null) next.push(current)
            }
            await writeStored(store, sessionID, next)
          })
        }
      }, 100, LOAD_CONCURRENCY)
    },

    async relocate(sessionID, location) {
      await runSerial(writeChains, scheduleKey(sessionID), async () => {
        const stored = await readStored(store, sessionID)
        if (stored.length === 0) return
        const state = { changed: false }
        const next = stored.map((item) => {
          if (item.directory === location.directory && item.workspaceID === location.workspaceID) return item
          state.changed = true
          return relocateStored(item, location)
        })
        if (state.changed) await writeStored(store, sessionID, next)
        // 本实例是新归属者：把恢复的任务放进内存，armTimers 才能重新武装。
        for (const item of next) {
          const job = toRuntime(item, true)
          if (job !== null) jobs.set(job.id, job)
        }
      })
    },
  }
}
