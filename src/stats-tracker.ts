import type { Plugin } from "@opencode/plugin"

import { BoundedSet } from "./shared/bounded.ts"
import { globalSerialRegistry, runSerial } from "./shared/serial.ts"
import { ownsSession } from "./shared/session.ts"
import { buildStats, copyStats, emptyStats, type SessionStats } from "./stats.ts"
import { loadStats, removeStats, saveStats } from "./stats-store.ts"

/** 每个实例同时保留工作副本的会话上限；超限时先刷盘再淘汰。 */
const MAX_BUFFERED_SESSIONS = 256

/** 删除墓碑上限；墓碑只需覆盖「删除后迟到事件」的窗口，超出后按最旧淘汰。 */
const MAX_STATS_TOMBSTONES = 2_048

/** 已完成首次历史重建的会话上限；被淘汰只会让下一次 panelGet 重建一次。 */
const MAX_STATS_REBUILT = 1_024

/** 工作副本合并刷盘延迟：把一串 tool.after / step.ended 合并成一次读改写。 */
export const STATS_FLUSH_DELAY_MS = 3_000

/**
 * 统计读改写必须按会话串行，否则并发 step 事件会互相覆盖。
 * 与 `src/index.ts` 旧实现共用同一个全局键，保证重建、增量、删除、刷盘排在同一条链上。
 */
const STATS_CHAINS = globalSerialRegistry(Symbol.for("my-opencode-toolkit.stats-chains"))

/** 一步的 token 增量。 */
export type StatsStepDelta = {
  readonly input: number
  readonly output: number
  readonly cached: number
}

/** 会话统计工作副本跟踪器。 */
export type StatsTracker = {
  /** 输入：会话 + 工具名；输出：无。预期：只改内存工作副本，由合并刷盘写入 storage。 */
  recordTool(sessionID: string, tool: string): Promise<void>
  /** 输入：会话 + token 增量；输出：无。预期：步数 +1，token 累加，只改内存工作副本。 */
  recordStep(sessionID: string, delta: StatsStepDelta): Promise<void>
  /** 输入：会话；输出：无。预期：压缩完成后清除过期的 lastInput 并调度合并刷盘，保留累计统计不变。 */
  recordCompaction(sessionID: string): Promise<void>
  /** 输入：会话；输出：面板用的统计快照。预期：已完成重建且在内存时直接返回副本；首次读取从完整历史重建并落盘。 */
  statsForPanel(sessionID: string): Promise<SessionStats>
  /** 输入：会话；输出：无。预期：把该会话的脏工作副本合并写入 storage。 */
  flush(sessionID: string): Promise<void>
  /** 输入：无；输出：无。预期：把所有脏工作副本写入 storage。 */
  flushAll(): Promise<void>
  /** 输入：会话；输出：无。预期：落墓碑、丢弃工作副本、删除存档；迟到写入不得复活。 */
  deleteSession(sessionID: string): Promise<void>
  /** 输入：无；输出：无。预期：清定时器并最后一次刷盘。 */
  dispose(): Promise<void>
}

type BufferEntry = {
  stats: SessionStats
  dirty: boolean
}

/**
 * 输入：插件上下文。
 * 输出：统计工作副本跟踪器。
 * 预期：内存 Map 是本实例的工作副本；storage 仍是唯一共享账本。
 *       每次累加先确认归属（`ownsSession`，按实例缓存），只让会话所属 location 记账。
 */
export function createStatsTracker(ctx: Plugin.Context): StatsTracker {
  const buffers = new Map<string, BufferEntry>()
  const dirty = new Set<string>()
  const deleted = new BoundedSet<string>(MAX_STATS_TOMBSTONES)
  const rebuilt = new BoundedSet<string>(MAX_STATS_REBUILT)
  const compacted = new BoundedSet<string>(MAX_STATS_REBUILT)
  let flushTimer: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  const setDirty = (sessionID: string, entry: BufferEntry, isDirty: boolean): void => {
    entry.dirty = isDirty
    if (isDirty) dirty.add(sessionID)
    else dirty.delete(sessionID)
  }

  const dropBuffer = (sessionID: string): void => {
    buffers.delete(sessionID)
    dirty.delete(sessionID)
  }

  /** 输入：会话 + 工作副本；输出：无。预期：写入 storage 成功后清脏标记；失败保留以便重试。 */
  const persist = async (sessionID: string, entry: BufferEntry): Promise<void> => {
    try {
      await saveStats(ctx.storage, sessionID, entry.stats)
      setDirty(sessionID, entry, false)
    } catch {
      // 保存失败时保留脏标记，下一次合并刷盘重试；不能把内存标记当成已落盘。
      setDirty(sessionID, entry, true)
    }
  }

  /** 输入：无；输出：无。预期：安排一次延迟合并刷盘，`unref` 不阻止进程退出。 */
  const scheduleFlush = (): void => {
    if (disposed || flushTimer !== undefined) return
    flushTimer = setTimeout(() => {
      flushTimer = undefined
      void flushAll().catch(() => undefined)
    }, STATS_FLUSH_DELAY_MS)
    flushTimer.unref()
  }

  /** 输入：无；输出：无。预期：超过上限时优先淘汰干净副本；若全是脏副本，先把最旧空闲一条落盘再淘汰（跳过在途链防止 AB-BA 死锁）。 */
  const evictForCapacity = async (current: string): Promise<void> => {
    if (buffers.size < MAX_BUFFERED_SESSIONS) return
    for (const [sessionID, entry] of buffers) {
      if (sessionID === current || entry.dirty || STATS_CHAINS.has(sessionID)) continue
      dropBuffer(sessionID)
      return
    }
    for (const sessionID of buffers.keys()) {
      if (sessionID === current || STATS_CHAINS.has(sessionID)) continue
      await runSerial(STATS_CHAINS, sessionID, async () => {
        const entry = buffers.get(sessionID)
        if (entry === undefined) return
        if (entry.dirty) await persist(sessionID, entry)
        if (!entry.dirty) dropBuffer(sessionID)
      })
      if (buffers.size < MAX_BUFFERED_SESSIONS) return
    }
  }

  /** 输入：会话；输出：工作副本。预期：首次访问从 storage 读一次；之后只读内存。 */
  const ensureBuffer = async (sessionID: string): Promise<BufferEntry> => {
    const existing = buffers.get(sessionID)
    if (existing !== undefined) return existing
    await evictForCapacity(sessionID)
    const stored = await loadStats(ctx.storage, sessionID).catch(() => null)
    const entry: BufferEntry = { stats: stored ?? emptyStats(), dirty: false }
    buffers.set(sessionID, entry)
    return entry
  }

  /** 输入：会话 + 修改函数；输出：无。预期：归属、墓碑、串行链都在内存副本上复核后才修改；返回 false 时跳过脏标记与刷盘。 */
  const mutate = (sessionID: string, apply: (stats: SessionStats) => unknown): Promise<void> =>
    runSerial(STATS_CHAINS, sessionID, async () => {
      if (disposed || deleted.has(sessionID)) return
      if (!(await ownsSession(ctx, sessionID))) return
      const entry = await ensureBuffer(sessionID)
      if (apply(entry.stats) === false) return
      setDirty(sessionID, entry, true)
      scheduleFlush()
    })

  const clearFlushTimer = (): void => {
    if (flushTimer === undefined) return
    clearTimeout(flushTimer)
    flushTimer = undefined
  }

  const flush = (sessionID: string): Promise<void> =>
    runSerial(STATS_CHAINS, sessionID, async () => {
      const entry = buffers.get(sessionID)
      if (!entry?.dirty) return
      await persist(sessionID, entry)
    })

  const flushAll = async (): Promise<void> => {
    const pending = [...dirty]
    await Promise.all(pending.map((sessionID) => flush(sessionID).catch(() => undefined)))
    if (dirty.size === 0) clearFlushTimer()
    else if (!disposed) scheduleFlush()
  }

  const statsForPanel = (sessionID: string): Promise<SessionStats> =>
    runSerial(STATS_CHAINS, sessionID, async () => {
      if (deleted.has(sessionID)) return emptyStats()
      if (!(await ownsSession(ctx, sessionID))) return emptyStats()

      // 已完成首次重建且工作副本仍在：内存副本就是权威值（重建成功才落标记），
      // 直接从内存返回副本，既保持 TUI/RPC 实时可见，又不打断合并刷盘防抖。
      const buffered = buffers.get(sessionID)
      if (rebuilt.has(sessionID) && buffered !== undefined) {
        return copyStats(buffered.stats)
      }

      const stored = await loadStats(ctx.storage, sessionID).catch(() => null)
      if (rebuilt.has(sessionID)) {
        if (stored !== null) {
          // 工作副本被容量淘汰但存档还在：用存档恢复干净副本。
          await evictForCapacity(sessionID)
          buffers.set(sessionID, { stats: stored, dirty: false })
          return copyStats(stored)
        }
        // 完成标记在，但存档被外部清掉了：清标记后重新从完整历史重建。
        rebuilt.delete(sessionID)
      }

      const rebuiltStats = await buildStats(ctx, sessionID)
      if (rebuiltStats === undefined) {
        const entry = buffers.get(sessionID)
        return copyStats(entry?.stats ?? stored ?? emptyStats())
      }
      const existing = buffers.get(sessionID)
      if (existing !== undefined && existing.stats.steps > rebuiltStats.steps) {
        rebuilt.add(sessionID)
        return copyStats(existing.stats)
      }
      const fallbackLastCachedAt = existing?.stats.lastCachedAt ?? stored?.lastCachedAt
      const fallbackLastTool = existing?.stats.lastTool ?? stored?.lastTool
      const mergedTools = Object.create(null) as Record<string, number>
      for (const [k, v] of Object.entries(rebuiltStats.tools)) {
        mergedTools[k] = v
      }
      if (existing !== undefined) {
        for (const [k, v] of Object.entries(existing.stats.tools)) {
          const prev = Object.hasOwn(mergedTools, k) ? (mergedTools[k] ?? 0) : 0
          mergedTools[k] = Math.max(prev, v)
        }
      }
      const merged: SessionStats = {
        ...rebuiltStats,
        tools: mergedTools,
        ...(fallbackLastCachedAt !== undefined ? { lastCachedAt: fallbackLastCachedAt } : {}),
        ...(rebuiltStats.lastTool === undefined && fallbackLastTool !== undefined
          ? { lastTool: fallbackLastTool }
          : {}),
      }
      if (
        compacted.has(sessionID) &&
        existing?.stats.steps === rebuiltStats.steps &&
        existing.stats.lastInput === undefined
      ) {
        delete merged.lastInput
      }
      let entry = existing
      if (entry === undefined) {
        await evictForCapacity(sessionID)
        entry = { stats: merged, dirty: false }
        buffers.set(sessionID, entry)
      } else {
        entry.stats = merged
      }
      try {
        await saveStats(ctx.storage, sessionID, merged)
        setDirty(sessionID, entry, false)
        rebuilt.add(sessionID)
      } catch {
        // 保存失败时保留脏副本并允许下次重试，不能把内存标记当成已落盘。
        setDirty(sessionID, entry, true)
        scheduleFlush()
      }
      return copyStats(merged)
    })

  const deleteSession = (sessionID: string): Promise<void> =>
    runSerial(STATS_CHAINS, sessionID, async () => {
      // 先落墓碑：任何排在本任务之后的迟到写入都会被 here 挡住。
      deleted.add(sessionID)
      rebuilt.delete(sessionID)
      compacted.delete(sessionID)
      dropBuffer(sessionID)
      await removeStats(ctx.storage, sessionID).catch(() => undefined)
    })

  return {
    recordTool(sessionID, tool) {
      return mutate(sessionID, (stats) => {
        if (Object.getPrototypeOf(stats.tools) !== null) {
          const safe = Object.create(null) as Record<string, number>
          for (const k of Object.keys(stats.tools)) safe[k] = stats.tools[k] ?? 0
          stats.tools = safe
        }
        stats.tools[tool] = (Object.hasOwn(stats.tools, tool) ? (stats.tools[tool] ?? 0) : 0) + 1
        stats.lastTool = tool
      })
    },
    recordStep(sessionID, delta) {
      const input = Number.isFinite(delta.input) && delta.input > 0 ? delta.input : 0
      const output = Number.isFinite(delta.output) && delta.output > 0 ? delta.output : 0
      const cached = Number.isFinite(delta.cached) && delta.cached > 0 ? delta.cached : 0
      return mutate(sessionID, (stats) => {
        stats.steps += 1
        stats.input += input
        stats.output += output
        stats.cached += cached
        if (input > 0) {
          stats.lastInput = input
          compacted.delete(sessionID)
        }
        if (cached > 0) stats.lastCachedAt = Date.now()
      })
    },
    recordCompaction(sessionID) {
      return mutate(sessionID, (stats) => {
        compacted.add(sessionID)
        if (stats.lastInput === undefined) return false
        delete stats.lastInput
        return true
      })
    },
    statsForPanel,
    flush,
    flushAll,
    deleteSession,
    async dispose() {
      disposed = true
      clearFlushTimer()
      await flushAll()
    },
  }
}
