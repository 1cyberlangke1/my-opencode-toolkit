/**
 * 会话查询、删除与定时自动清理服务。
 *
 * 输入：OpenCode Plugin.Context["session"]（通过官方 `list / get / remove` API 操作，不直写数据库）。
 * 输出：会话摘要列表、单会话删除结果、按保留天数清理结果与后台定时清理句柄。
 * 预期：按 `time.updated`（缺失时回落 `time.created`）判断过期，永远跳过运行中（`time.busy > time.idle`）或显式排除的会话。
 */

import type { Plugin } from "@opencode/plugin"

import { capTimerDelay, MS_PER_DAY, unrefTimer } from "../shared/timer.ts"

import { errorMessage, parseEpochMs } from "../shared/json.ts"
import type { ManagedSessionSummary, SessionsPruneProgressEvent, SessionsPruneResult } from "../shared/rpc-types.ts"
import {
  DEFAULT_SESSION_RETENTION_DAYS,
  MAX_SESSION_RETENTION_DAYS,
  MIN_SESSION_RETENTION_DAYS,
  type Settings,
} from "../shared/settings.ts"

const PAGE_LIMIT = 100
const MAX_PAGES = 20
const DEFAULT_PRUNE_CONCURRENCY = 8
const PROGRESS_EMIT_MIN_INTERVAL_MS = 50

/** 默认首次延迟清理时间：启动后 60 秒，避免阻塞插件初始化。 */
const DEFAULT_PRUNE_INITIAL_DELAY_MS = 60_000
/** 默认定期巡检间隔：每 6 小时检查一次过期会话。 */
const DEFAULT_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000

/** 本模块依赖的最小会话 API 视图（直接兼容 `Plugin.Context["session"]` 与测试桩）。 */
export type SessionApiLike = Pick<Plugin.Context["session"], "list" | "get" | "remove">

type ListedSession = Awaited<ReturnType<SessionApiLike["list"]>>["data"][number]

export type ListSessionsOptions = {
  readonly search?: string
  readonly includeArchived?: boolean
}

export type PruneSessionsOptions = {
  readonly retentionDays?: number
  readonly dryRun?: boolean
  readonly excludeSessionIDs?: readonly string[]
  readonly nowMs?: number
  readonly concurrency?: number
  readonly onProgress?: (progress: SessionsPruneProgressEvent) => void
}

export type SessionPruneSchedulerHandle = {
  readonly runNow: () => Promise<SessionsPruneResult | undefined>
  readonly nextRunAt: () => number | undefined
  readonly dispose: () => void
}

/**
 * 输入：OpenCode SDK 返回的时间字段（可能是 epoch ms、ISO 字符串、Date 或 Effect DateTimeUtc）。
 * 输出：毫秒时间戳；无法解析时返回 0。
 */
export function toEpochMs(value: unknown): number {
  const ms = parseEpochMs(value)
  return ms !== undefined && ms > 0 ? ms : 0
}

/**
 * 输入：原始保留天数。
 * 输出：合法整数天数（落在 `[MIN_SESSION_RETENTION_DAYS, MAX_SESSION_RETENTION_DAYS]`）；非法回退默认 30 天。
 */
export function clampRetentionDays(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_SESSION_RETENTION_DAYS
  const rounded = Math.floor(value)
  if (rounded < MIN_SESSION_RETENTION_DAYS) return MIN_SESSION_RETENTION_DAYS
  if (rounded > MAX_SESSION_RETENTION_DAYS) return MAX_SESSION_RETENTION_DAYS
  return rounded
}

/**
 * 输入：会话最近更新时间、创建时间、当前时间戳与保留天数。
 * 输出：是否已过期。
 * 预期：优先看 `updatedAt`，缺失或 <= 0 时回落 `createdAt`；两者都未知时不误删。
 */
export function isSessionExpired(
  updatedAt: number,
  createdAt: number,
  nowMs: number,
  retentionDays: number,
): boolean {
  const reference = updatedAt > 0 ? updatedAt : createdAt
  if (reference <= 0) return false
  const cutoff = nowMs - clampRetentionDays(retentionDays) * MS_PER_DAY
  return reference < cutoff
}

/** 根据 OpenCode 会话时间字段判断是否正在执行中（`busy` 晚于 `idle`）。 */
export function isSessionRunning(time: ListedSession["time"]): boolean {
  const busyAt = toEpochMs(time.busy)
  if (busyAt <= 0) return false
  const idleAt = toEpochMs(time.idle)
  return busyAt > idleAt
}

function finiteNonNeg(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

function toSummary(info: ListedSession): ManagedSessionSummary {
  const createdAt = toEpochMs(info.time.created)
  const updatedAt = toEpochMs(info.time.updated) || createdAt
  const archivedAt = toEpochMs(info.time.archived)
  const trimmedTitle = info.title !== undefined ? info.title.trim() : ""
  const title = trimmedTitle.length > 0 ? trimmedTitle : info.id
  const tokens = info.tokens
  return {
    id: info.id,
    title,
    directory: info.location.directory,
    createdAt,
    updatedAt,
    archived: archivedAt > 0,
    running: isSessionRunning(info.time),
    totalTokens:
      finiteNonNeg(tokens.input) +
      finiteNonNeg(tokens.output) +
      finiteNonNeg(tokens.reasoning) +
      finiteNonNeg(tokens.cache.read) +
      finiteNonNeg(tokens.cache.write),
  }
}

async function collectPages(
  sessionApi: SessionApiLike,
  options: { readonly search?: string; readonly archived?: boolean },
): Promise<ListedSession[]> {
  const collected: ListedSession[] = []
  let cursor: string | undefined

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await sessionApi.list({
      parentID: null,
      limit: PAGE_LIMIT,
      order: "desc",
      ...(options.search !== undefined && options.search.length > 0 ? { search: options.search } : {}),
      ...(options.archived !== undefined ? { archived: options.archived } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
    })
    const batch = result.data
    for (const item of batch) {
      collected.push(item)
    }
    const next = result.cursor.next
    if (next === null || next === undefined || batch.length === 0) break
    cursor = next
  }
  return collected
}

/**
 * 输入：会话 API 与可选搜索/归档筛选。
 * 输出：去重并按 `updatedAt` 降序排列的顶层会话摘要列表。
 */
export async function listManagedSessions(
  sessionApi: SessionApiLike,
  options: ListSessionsOptions = {},
): Promise<
  | { readonly ok: true; readonly sessions: ManagedSessionSummary[] }
  | { readonly ok: false; readonly sessions: ManagedSessionSummary[]; readonly error: string }
> {
  try {
    const search = options.search?.trim()
    const base = search !== undefined && search.length > 0 ? { search } : {}
    const includeArchived = options.includeArchived !== false
    const [activeSessions, archivedSessions] = await Promise.all([
      collectPages(sessionApi, { ...base, archived: false }),
      includeArchived ? collectPages(sessionApi, { ...base, archived: true }) : Promise.resolve([]),
    ])

    const byID = new Map<string, ManagedSessionSummary>()
    for (const info of [...activeSessions, ...archivedSessions]) {
      if (!byID.has(info.id)) byID.set(info.id, toSummary(info))
    }

    const sessions = Array.from(byID.values()).sort((left, right) => right.updatedAt - left.updatedAt)
    return { ok: true, sessions }
  } catch (error) {
    return {
      ok: false,
      sessions: [],
      error: errorMessage(error),
    }
  }
}

/**
 * 输入：会话 API 与目标会话 ID。
 * 输出：删除结果；若会话正在运行则拒绝删除。
 */
export async function deleteManagedSession(
  sessionApi: SessionApiLike,
  sessionID: string,
): Promise<{ readonly ok: boolean; readonly error?: string }> {
  const trimmed = sessionID.trim()
  if (trimmed.length === 0) return { ok: false, error: "Missing sessionID" }

  try {
    const info = await sessionApi.get({ sessionID: trimmed })
    if (isSessionRunning(info.time)) {
      return { ok: false, error: "Cannot delete a running session" }
    }
    await sessionApi.remove({ sessionID: trimmed })
    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      error: errorMessage(error),
    }
  }
}

/**
 * 输入：会话 API 与清理参数（保留天数、是否仅预演、排除列表、当前时间）。
 * 输出：清理统计（匹配数、已删 ID 列表、跳过运行中数、失败数）。
 * 预期：仅清理顶层过期会话（子会话由 `ctx.session.remove` 级联清理）；永远不删运行中或被排除的会话。
 */
export async function pruneExpiredSessions(
  sessionApi: SessionApiLike,
  options: PruneSessionsOptions = {},
): Promise<SessionsPruneResult> {
  const retentionDays = clampRetentionDays(options.retentionDays)
  const dryRun = options.dryRun === true
  const nowMs = options.nowMs ?? Date.now()
  const excluded = new Set(options.excludeSessionIDs ?? [])

  const listed = await listManagedSessions(sessionApi, { includeArchived: true })
  if (!listed.ok) {
    return {
      ok: false,
      retentionDays,
      matchedCount: 0,
      deletedIDs: [],
      skippedRunning: 0,
      failedCount: 0,
      error: listed.error,
    }
  }

  const candidates: ManagedSessionSummary[] = []
  let skippedRunning = 0

  for (const session of listed.sessions) {
    if (!isSessionExpired(session.updatedAt, session.createdAt, nowMs, retentionDays)) continue
    if (session.running || excluded.has(session.id)) {
      skippedRunning += 1
      continue
    }
    candidates.push(session)
  }

  if (dryRun) {
    return {
      ok: true,
      retentionDays,
      matchedCount: candidates.length,
      deletedIDs: [],
      skippedRunning,
      failedCount: 0,
    }
  }

  const deletedIDs: string[] = []
  let failedCount = 0
  let doneCount = 0
  const total = candidates.length
  const onProgress = options.onProgress
  let lastEmitAt = 0

  const emitProgress = (force: boolean): void => {
    if (onProgress === undefined) return
    const now = Date.now()
    const elapsed = now - lastEmitAt
    if (!force && elapsed >= 0 && elapsed < PROGRESS_EMIT_MIN_INTERVAL_MS) return
    lastEmitAt = now
    onProgress({
      done: doneCount,
      total,
      deleted: deletedIDs.length,
      failed: failedCount,
    })
  }

  emitProgress(true)

  const rawConcurrency = options.concurrency
  const concurrency =
    typeof rawConcurrency === "number" && Number.isFinite(rawConcurrency) && rawConcurrency >= 1
      ? Math.floor(rawConcurrency)
      : DEFAULT_PRUNE_CONCURRENCY
  const workerCount = Math.max(1, Math.min(total, concurrency))
  let nextIndex = 0
  const runWorker = async (): Promise<void> => {
    for (;;) {
      const idx = nextIndex
      if (idx >= total) return
      nextIndex += 1
      const candidate = candidates[idx]
      if (candidate === undefined) return
      try {
        // 二次复核运行态与过期时间，防止列表快照与删除之间的 TOCTOU 竞态误删刚恢复运行或刚更新的会话；
        // get() 失败时走 catch fail-closed，绝不盲删。
        const fresh = await sessionApi.get({ sessionID: candidate.id })
        const freshUpdated = toEpochMs(fresh.time.updated)
        const freshCreated = toEpochMs(fresh.time.created)
        if (isSessionRunning(fresh.time) || !isSessionExpired(freshUpdated, freshCreated, nowMs, retentionDays)) {
          skippedRunning += 1
          doneCount += 1
          emitProgress(doneCount >= total)
          continue
        }
        await sessionApi.remove({ sessionID: candidate.id })
        deletedIDs.push(candidate.id)
      } catch {
        failedCount += 1
      }
      doneCount += 1
      emitProgress(doneCount >= total)
    }
  }
  if (total > 0) {
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
  }

  return {
    ok: failedCount === 0,
    retentionDays,
    matchedCount: candidates.length,
    deletedIDs,
    skippedRunning,
    failedCount,
  }
}

/**
 * 输入：会话 API、设置读取函数与可选定时参数。
 * 输出：后台定时清理句柄（支持手动触发与安全销毁）。
 * 预期：仅在 `settings.enabled && settings.sessionCleanup.enabled` 时真正执行清理；
 *       使用 `unref()` 避免阻止进程退出；同一时刻最多运行一轮巡检。
 */
export function createSessionPruneScheduler(args: {
  readonly sessionApi: SessionApiLike
  readonly readSettings: () => Promise<Settings>
  readonly initialDelayMs?: number
  readonly intervalMs?: number
  readonly now?: () => number
}): SessionPruneSchedulerHandle {
  const initialDelayMs = args.initialDelayMs ?? DEFAULT_PRUNE_INITIAL_DELAY_MS
  const intervalMs = args.intervalMs ?? DEFAULT_PRUNE_INTERVAL_MS
  const now = args.now ?? (() => Date.now())

  let disposed = false
  let running = false
  let nextAt: number | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  const scheduleNext = (delayMs: number): void => {
    if (timer !== undefined) clearTimeout(timer)
    if (disposed) {
      nextAt = undefined
      timer = undefined
      return
    }
    const safeDelay = Math.max(0, delayMs)
    const targetAt = now() + safeDelay
    nextAt = targetAt
    const arm = (remainingMs: number): void => {
      timer = setTimeout(() => {
        timer = undefined
        if (disposed) return
        const left = targetAt - now()
        if (left > 0) {
          arm(left)
          return
        }
        void runNow()
      }, capTimerDelay(remainingMs))
      unrefTimer(timer)
    }
    arm(safeDelay)
  }

  const runNow = async (): Promise<SessionsPruneResult | undefined> => {
    if (disposed || running) return undefined
    running = true
    try {
      const settings = await args.readSettings()
      if (!settings.enabled || !settings.sessionCleanup.enabled) return undefined
      return await pruneExpiredSessions(args.sessionApi, {
        retentionDays: settings.sessionCleanup.retentionDays,
        nowMs: now(),
      })
    } catch {
      return undefined
    } finally {
      running = false
      scheduleNext(intervalMs)
    }
  }

  scheduleNext(initialDelayMs)

  return {
    runNow,
    nextRunAt: () => (disposed ? undefined : nextAt),
    dispose() {
      disposed = true
      nextAt = undefined
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
    },
  }
}
