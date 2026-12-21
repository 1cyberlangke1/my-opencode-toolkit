import { describe, expect, it } from "vitest"

import {
  clampRetentionDays,
  createSessionPruneScheduler,
  deleteManagedSession,
  isSessionExpired,
  isSessionRunning,
  listManagedSessions,
  pruneExpiredSessions,
  toEpochMs,
  type SessionApiLike,
} from "../src/sessions/index.ts"
import { DEFAULT_SETTINGS, normalizeSettings, type Settings } from "../src/shared/settings.ts"

const DAY_MS = 24 * 60 * 60 * 1000
const NOW = Date.UTC(2026, 11, 19, 12, 0, 0)

type SessionItem = Awaited<ReturnType<SessionApiLike["list"]>>["data"][number]

function fakeSession(overrides: {
  readonly id: string
  readonly title?: string
  readonly directory?: string
  readonly created: number
  readonly updated: number
  readonly busy?: number
  readonly idle?: number
  readonly archived?: number
  readonly tokens?: { readonly input: number; readonly output: number }
}): SessionItem {
  return {
    id: overrides.id,
    projectID: "proj_test",
    ...(overrides.title !== undefined ? { title: overrides.title } : {}),
    location: { directory: overrides.directory ?? "/repo" },
    time: {
      created: new Date(overrides.created).toISOString(),
      updated: new Date(overrides.updated).toISOString(),
      ...(overrides.busy !== undefined ? { busy: new Date(overrides.busy).toISOString() } : {}),
      ...(overrides.idle !== undefined ? { idle: new Date(overrides.idle).toISOString() } : {}),
      ...(overrides.archived !== undefined ? { archived: new Date(overrides.archived).toISOString() } : {}),
    },
    tokens: {
      input: overrides.tokens?.input ?? 100,
      output: overrides.tokens?.output ?? 50,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
  } as unknown as SessionItem
}

function createFakeApi(opts: {
  readonly active?: readonly SessionItem[]
  readonly archived?: readonly SessionItem[]
  readonly failRemoveIDs?: readonly string[]
  readonly pageSize?: number
}): { readonly api: SessionApiLike; readonly removed: string[]; readonly listCalls: unknown[] } {
  const removed: string[] = []
  const listCalls: unknown[] = []
  const activePool = [...(opts.active ?? [])]
  const archivedPool = [...(opts.archived ?? [])]
  const failRemove = new Set(opts.failRemoveIDs ?? [])
  const pageSize = opts.pageSize ?? 100

  const api: SessionApiLike = {
    list: (input) => {
      listCalls.push(input)
      const source = input?.archived === true ? archivedPool : activePool
      const search = input?.search?.toLowerCase()
      const filtered = source.filter((item) => {
        if (removed.includes(item.id)) return false
        if (search !== undefined && search.length > 0) {
          return (item.title ?? "").toLowerCase().includes(search) || item.id.toLowerCase().includes(search)
        }
        return true
      })
      const offset = typeof input?.cursor === "string" ? Number.parseInt(input.cursor, 10) : 0
      const slice = filtered.slice(offset, offset + pageSize)
      const next = offset + pageSize < filtered.length ? String(offset + pageSize) : null
      return Promise.resolve({
        data: slice,
        cursor: { previous: null, next },
      })
    },
    get: ({ sessionID }) => {
      const found = [...activePool, ...archivedPool].find((item) => item.id === sessionID)
      if (found === undefined) return Promise.reject(new Error(`not found: ${sessionID}`))
      return Promise.resolve(found)
    },
    remove: ({ sessionID }) => {
      if (failRemove.has(sessionID)) return Promise.reject(new Error(`remove failed: ${sessionID}`))
      removed.push(sessionID)
      return Promise.resolve()
    },
  }

  return { api, removed, listCalls }
}

describe("sessions helpers", () => {
  it("toEpochMs 兼容 number / Date / ISO 字符串 / Effect DateTimeUtc", () => {
    expect(toEpochMs(1_700_000_000_000)).toBe(1_700_000_000_000)
    expect(toEpochMs(new Date("2026-01-01T00:00:00.000Z"))).toBe(Date.UTC(2026, 0, 1))
    expect(toEpochMs("2026-01-01T00:00:00.000Z")).toBe(Date.UTC(2026, 0, 1))
    expect(toEpochMs({ epochMillis: 1_750_000_000_000 })).toBe(1_750_000_000_000)
    expect(toEpochMs(null)).toBe(0)
    expect(toEpochMs("not-a-date")).toBe(0)
  })

  it("clampRetentionDays 限制在 1~365 天，非法回退 30 天", () => {
    expect(clampRetentionDays(undefined)).toBe(30)
    expect(clampRetentionDays(Number.NaN)).toBe(30)
    expect(clampRetentionDays(0)).toBe(1)
    expect(clampRetentionDays(-5)).toBe(1)
    expect(clampRetentionDays(14.9)).toBe(14)
    expect(clampRetentionDays(999)).toBe(365)
  })

  it("isSessionExpired 优先按 updatedAt 判定，缺失时回落 createdAt", () => {
    expect(isSessionExpired(NOW - 5 * DAY_MS, NOW - 40 * DAY_MS, NOW, 30)).toBe(false)
    expect(isSessionExpired(NOW - 31 * DAY_MS, NOW - 40 * DAY_MS, NOW, 30)).toBe(true)
    expect(isSessionExpired(0, NOW - 35 * DAY_MS, NOW, 30)).toBe(true)
    expect(isSessionExpired(0, 0, NOW, 30)).toBe(false)
  })

  it("isSessionRunning 根据 busy 与 idle 比较判断运行中状态", () => {
    const running = fakeSession({ id: "a", created: NOW - 10_000, updated: NOW, busy: NOW - 1_000, idle: NOW - 5_000 })
    const idle = fakeSession({ id: "b", created: NOW - 10_000, updated: NOW, busy: NOW - 5_000, idle: NOW - 1_000 })
    expect(isSessionRunning(running.time)).toBe(true)
    expect(isSessionRunning(idle.time)).toBe(false)
  })

  it("normalizeSettings 正确归一化 sessionCleanup 字段", () => {
    expect(DEFAULT_SETTINGS.sessionCleanup).toEqual({
      enabled: false,
      retentionDays: 30,
      showInSidebar: false,
    })
    expect(normalizeSettings({ sessionCleanup: { enabled: true, retentionDays: 14 } }).sessionCleanup).toEqual({
      enabled: true,
      retentionDays: 14,
      showInSidebar: false,
    })
    expect(normalizeSettings({ sessionCleanup: { enabled: "yes", retentionDays: 0, showInSidebar: "yes" } }).sessionCleanup).toEqual({
      enabled: false,
      retentionDays: 30,
      showInSidebar: false,
    })
  })
})

describe("listManagedSessions / deleteManagedSession / pruneExpiredSessions", () => {
  it("支持分页拉取、去重、归档标记、运行中标记并按 updatedAt 降序排列", async () => {
    const s1 = fakeSession({ id: "ses_1", title: "Alpha", created: NOW - 10 * DAY_MS, updated: NOW - 2 * DAY_MS })
    const s2 = fakeSession({
      id: "ses_2",
      title: "Beta",
      created: NOW - 5 * DAY_MS,
      updated: NOW - 1 * DAY_MS,
      busy: NOW - 1_000,
    })
    const s3 = fakeSession({
      id: "ses_3",
      title: "Archived Old",
      created: NOW - 50 * DAY_MS,
      updated: NOW - 45 * DAY_MS,
      archived: NOW - 40 * DAY_MS,
    })

    const { api } = createFakeApi({
      active: [s1, s2],
      archived: [s3, s1],
      pageSize: 1,
    })

    const res = await listManagedSessions(api, { includeArchived: true })
    expect(res.ok).toBe(true)
    expect(res.sessions.map((s) => s.id)).toEqual(["ses_2", "ses_1", "ses_3"])
    expect(res.sessions[0]?.running).toBe(true)
    expect(res.sessions[2]?.archived).toBe(true)
  })

  it("deleteManagedSession 拒绝删除运行中会话，允许删除空闲会话", async () => {
    const busy = fakeSession({ id: "ses_busy", created: NOW - 5_000, updated: NOW, busy: NOW - 500 })
    const idle = fakeSession({ id: "ses_idle", created: NOW - 5_000, updated: NOW, busy: NOW - 2_000, idle: NOW - 500 })
    const { api, removed } = createFakeApi({ active: [busy, idle] })

    const busyRes = await deleteManagedSession(api, "ses_busy")
    expect(busyRes.ok).toBe(false)
    expect(removed).toEqual([])

    const idleRes = await deleteManagedSession(api, "ses_idle")
    expect(idleRes.ok).toBe(true)
    expect(removed).toEqual(["ses_idle"])
  })

  it("pruneExpiredSessions 只删超期且非运行/非排除的会话，支持 dryRun 预演", async () => {
    const fresh = fakeSession({ id: "ses_fresh", title: "Fresh", created: NOW - 50 * DAY_MS, updated: NOW - 3 * DAY_MS })
    const oldIdle = fakeSession({ id: "ses_old", title: "Old", created: NOW - 60 * DAY_MS, updated: NOW - 45 * DAY_MS })
    const oldRunning = fakeSession({
      id: "ses_old_run",
      title: "Old Running",
      created: NOW - 60 * DAY_MS,
      updated: NOW - 45 * DAY_MS,
      busy: NOW - 1_000,
    })
    const oldExcluded = fakeSession({ id: "ses_old_cur", title: "Old Current", created: NOW - 60 * DAY_MS, updated: NOW - 45 * DAY_MS })
    const oldArchived = fakeSession({
      id: "ses_old_arch",
      title: "Old Archived",
      created: NOW - 90 * DAY_MS,
      updated: NOW - 60 * DAY_MS,
      archived: NOW - 55 * DAY_MS,
    })

    const { api, removed } = createFakeApi({
      active: [fresh, oldIdle, oldRunning, oldExcluded],
      archived: [oldArchived],
    })

    const preview = await pruneExpiredSessions(api, {
      retentionDays: 30,
      dryRun: true,
      excludeSessionIDs: ["ses_old_cur"],
      nowMs: NOW,
    })
    expect(preview.ok).toBe(true)
    expect(preview.matchedCount).toBe(2)
    expect(preview.deletedIDs).toEqual([])
    expect(preview.skippedRunning).toBe(2)
    expect(removed).toEqual([])

    const actual = await pruneExpiredSessions(api, {
      retentionDays: 30,
      dryRun: false,
      excludeSessionIDs: ["ses_old_cur"],
      nowMs: NOW,
    })
    expect(actual.ok).toBe(true)
    expect(actual.matchedCount).toBe(2)
    expect(actual.deletedIDs).toEqual(["ses_old", "ses_old_arch"])
    expect(actual.skippedRunning).toBe(2)
    expect(actual.failedCount).toBe(0)
    expect(removed).toEqual(["ses_old", "ses_old_arch"])
  })

  it("createSessionPruneScheduler 关闭时不删，开启后按 retentionDays 清理", async () => {
    const oldIdle = fakeSession({ id: "ses_old", title: "Old", created: NOW - 60 * DAY_MS, updated: NOW - 45 * DAY_MS })
    const { api, removed } = createFakeApi({ active: [oldIdle] })

    let currentSettings: Settings = {
      ...DEFAULT_SETTINGS,
      sessionCleanup: { enabled: false, retentionDays: 30, showInSidebar: false },
    }
    let clock = NOW
    const scheduler = createSessionPruneScheduler({
      sessionApi: api,
      readSettings: () => Promise.resolve(currentSettings),
      initialDelayMs: 60_000,
      intervalMs: 3600_000,
      now: () => clock,
    })

    try {
      expect(scheduler.nextRunAt()).toBe(NOW + 60_000)
      expect(await scheduler.runNow()).toBeUndefined()
      expect(removed).toEqual([])
      expect(scheduler.nextRunAt()).toBe(NOW + 3600_000)

      clock = NOW + 10_000
      currentSettings = {
        ...DEFAULT_SETTINGS,
        sessionCleanup: { enabled: true, retentionDays: 30, showInSidebar: true },
      }
      const result = await scheduler.runNow()
      expect(result?.ok).toBe(true)
      expect(result?.deletedIDs).toEqual(["ses_old"])
      expect(removed).toEqual(["ses_old"])
      expect(scheduler.nextRunAt()).toBe(clock + 3600_000)
    } finally {
      scheduler.dispose()
    }
    expect(scheduler.nextRunAt()).toBeUndefined()
  })

  it("pruneExpiredSessions 支持并发删除与 onProgress 进度回调（含失败项统计）", async () => {
    const expired = Array.from({ length: 6 }, (_, i) =>
      fakeSession({
        id: `ses_old_${String(i)}`,
        title: `Old ${String(i)}`,
        created: NOW - 60 * DAY_MS,
        updated: NOW - 45 * DAY_MS,
      }),
    )

    let activeCount = 0
    let maxActiveCount = 0
    const api: SessionApiLike = {
      list: (opts) => Promise.resolve({ data: opts?.archived === true ? [] : expired, cursor: {} }),
      get: ({ sessionID }) => {
        const hit = expired.find((s) => s.id === sessionID)
        if (hit === undefined) return Promise.reject(new Error("not found"))
        return Promise.resolve(hit)
      },
      remove: async ({ sessionID }) => {
        activeCount += 1
        if (activeCount > maxActiveCount) maxActiveCount = activeCount
        await new Promise((resolve) => setTimeout(resolve, 10))
        activeCount -= 1
        if (sessionID === "ses_old_2") {
          throw new Error("boom")
        }
      },
    }

    const events: { done: number; total: number; deleted: number; failed: number }[] = []
    const res = await pruneExpiredSessions(api, {
      retentionDays: 30,
      nowMs: NOW,
      concurrency: 3,
      onProgress: (ev) => {
        events.push({ ...ev })
      },
    })

    expect(res.ok).toBe(false)
    expect(res.matchedCount).toBe(6)
    expect(res.deletedIDs).toHaveLength(5)
    expect(res.failedCount).toBe(1)
    expect(maxActiveCount).toBeGreaterThan(1)
    expect(maxActiveCount).toBeLessThanOrEqual(3)
    expect(events.length).toBeGreaterThanOrEqual(2)
    expect(events[0]).toEqual({ done: 0, total: 6, deleted: 0, failed: 0 })
    expect(events[events.length - 1]).toEqual({ done: 6, total: 6, deleted: 5, failed: 1 })
  })

  it("sessionCleanup.showInSidebar 默认关闭，normalizeSettings 正确归一化", () => {
    expect(DEFAULT_SETTINGS.sessionCleanup.showInSidebar).toBe(false)
    expect(normalizeSettings({}).sessionCleanup.showInSidebar).toBe(false)
    expect(
      normalizeSettings({ sessionCleanup: { enabled: true, retentionDays: 14, showInSidebar: true } })
        .sessionCleanup,
    ).toEqual({ enabled: true, retentionDays: 14, showInSidebar: true })
  })

  it("二次复核 get() 失败时 fail-closed 不删除，且会话变新不再过期时跳过删除", async () => {
    const oldGetFail = fakeSession({ id: "ses_get_fail", created: NOW - 50 * DAY_MS, updated: NOW - 40 * DAY_MS })
    const oldBecameFresh = fakeSession({ id: "ses_became_fresh", created: NOW - 50 * DAY_MS, updated: NOW - 40 * DAY_MS })
    const removed: string[] = []
    const api: SessionApiLike = {
      list: (opts) => Promise.resolve({ data: opts?.archived === true ? [] : [oldGetFail, oldBecameFresh], cursor: {} }),
      get: ({ sessionID }) => {
        if (sessionID === "ses_get_fail") return Promise.reject(new Error("transient network error"))
        return Promise.resolve(fakeSession({ id: sessionID, created: NOW - 50 * DAY_MS, updated: NOW - 1000 }))
      },
      remove: ({ sessionID }) => {
        removed.push(sessionID)
        return Promise.resolve()
      },
    }

    const res = await pruneExpiredSessions(api, { retentionDays: 30, nowMs: NOW })
    expect(removed).toEqual([])
    expect(res.deletedIDs).toEqual([])
    expect(res.failedCount).toBe(1)
  })
})
