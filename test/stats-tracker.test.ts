import { describe, expect, it } from "vitest"
import type { Plugin } from "@opencode/plugin"

import { STATS_FLUSH_DELAY_MS, createStatsTracker } from "../src/stats-tracker.ts"
import { loadStats } from "../src/stats-store.ts"
import { captureTimers, flushMicrotasks, MemoryStore } from "./helpers.ts"

type Fixture = {
  readonly ctx: Plugin.Context
  readonly store: MemoryStore
  setCalls(): number
  getCalls(): number
}

/** 输入：目录/会话目录/历史消息；输出：带读写计数的最小插件上下文与存储。 */
function fixture(options?: {
  readonly directory?: string
  readonly sessionDirectory?: string
  readonly messages?: unknown[]
}): Fixture {
  const store = new MemoryStore()
  let setCalls = 0
  let getCalls = 0
  const originalSet = store.set.bind(store)
  store.set = (key, value) => {
    setCalls += 1
    return originalSet(key, value)
  }
  const originalGet = store.get.bind(store)
  store.get = (key) => {
    getCalls += 1
    return originalGet(key)
  }
  const directory = options?.directory ?? "/work"
  const sessionDirectory = options?.sessionDirectory ?? directory
  const ctx = {
    location: { directory },
    storage: store,
    session: {
      get: () => Promise.resolve({ location: { directory: sessionDirectory } }),
      context: () => Promise.resolve(options?.messages ?? []),
    },
  } as unknown as Plugin.Context
  return { ctx, store, setCalls: () => setCalls, getCalls: () => getCalls }
}

describe("createStatsTracker", () => {
  it("连续工具与 step 增量合并成一次存储写入", async () => {
    const f = fixture()
    const tracker = createStatsTracker(f.ctx)
    for (let index = 0; index < 100; index += 1) {
      await tracker.recordTool("ses_coalesce", "read")
    }
    for (let index = 0; index < 50; index += 1) {
      await tracker.recordStep("ses_coalesce", { input: 10, output: 1, cached: 5 })
    }
    // 还没到刷盘点：storage 一次都没写。
    expect(f.setCalls()).toBe(0)
    expect(await loadStats(f.store, "ses_coalesce")).toBeNull()

    await tracker.flushAll()
    expect(f.setCalls()).toBe(1)
    const saved = await loadStats(f.store, "ses_coalesce")
    expect(saved).toMatchObject({
      steps: 50,
      input: 500,
      output: 50,
      cached: 250,
      lastInput: 10,
      lastTool: "read",
      tools: { read: 100 },
    })
    expect(typeof saved?.lastCachedAt).toBe("number")
    await tracker.dispose()
  })

  it("合并定时器带 unref，触发后自动刷盘", async () => {
    const captured = captureTimers()
    try {
      const f = fixture()
      const tracker = createStatsTracker(f.ctx)
      await tracker.recordStep("ses_timer", { input: 7, output: 1, cached: 0 })
      expect(captured.timers).toHaveLength(1)
      expect(captured.timers[0]?.delay).toBe(STATS_FLUSH_DELAY_MS)

      captured.timers[0]?.run()
      await flushMicrotasks()
      expect(await loadStats(f.store, "ses_timer")).toMatchObject({ steps: 1, input: 7 })
      await tracker.dispose()
    } finally {
      captured.restore()
    }
  })

  it("panelGet 直接返回内存最新值，不打断合并刷盘防抖", async () => {
    const f = fixture()
    const tracker = createStatsTracker(f.ctx)
    await tracker.statsForPanel("ses_panel") // 首次重建（空历史）并落盘
    const afterRebuild = f.setCalls()

    await tracker.recordTool("ses_panel", "grep")
    expect(f.setCalls()).toBe(afterRebuild)

    const stats = await tracker.statsForPanel("ses_panel")
    expect(f.setCalls()).toBe(afterRebuild)
    expect(stats.tools).toEqual({ grep: 1 })

    await tracker.flushAll()
    expect(f.setCalls()).toBe(afterRebuild + 1)
    expect((await loadStats(f.store, "ses_panel"))?.tools).toEqual({ grep: 1 })
    await tracker.dispose()
  })

  it("首次重建覆盖工作副本而不是叠加，避免平方级滚大", async () => {
    const f = fixture({
      messages: [
        {
          type: "assistant",
          tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
          content: [],
        },
      ],
    })
    const tracker = createStatsTracker(f.ctx)
    // 重建前已经有一步增量；历史里同样包含这一步，重建后不能变成两步。
    await tracker.recordStep("ses_rebuild", { input: 10, output: 2, cached: 0 })
    const stats = await tracker.statsForPanel("ses_rebuild")
    expect(stats).toMatchObject({ steps: 1, input: 10, output: 2 })
    await tracker.dispose()
  })

  it("已完成重建的会话再次读取面板跳过 storage 读取", async () => {
    const f = fixture()
    const tracker = createStatsTracker(f.ctx)
    await tracker.statsForPanel("ses_cached") // 首次重建：读一次存档再落盘
    const afterRebuild = f.getCalls()

    expect(await tracker.statsForPanel("ses_cached")).toMatchObject({ steps: 0 })
    expect(f.getCalls()).toBe(afterRebuild)

    // 有增量时仍走内存副本：只刷盘，不重新读存档。
    await tracker.recordTool("ses_cached", "read")
    const stats = await tracker.statsForPanel("ses_cached")
    expect(stats.tools).toEqual({ read: 1 })
    expect(f.getCalls()).toBe(afterRebuild)
    await tracker.dispose()
  })

  it("删除后的迟到写入被墓碑挡住，存档不复活", async () => {
    const f = fixture()
    const tracker = createStatsTracker(f.ctx)
    await tracker.recordTool("ses_deleted", "read")
    await tracker.deleteSession("ses_deleted")
    expect(await loadStats(f.store, "ses_deleted")).toBeNull()

    await tracker.recordTool("ses_deleted", "read")
    await tracker.recordStep("ses_deleted", { input: 1, output: 1, cached: 0 })
    await tracker.flushAll()
    expect(await loadStats(f.store, "ses_deleted")).toBeNull()
    await tracker.dispose()
  })

  it("异 location 会话不记账、不写存储", async () => {
    const f = fixture({ directory: "/work", sessionDirectory: "/other" })
    const tracker = createStatsTracker(f.ctx)
    await tracker.recordTool("ses_foreign", "read")
    await tracker.recordStep("ses_foreign", { input: 1, output: 1, cached: 0 })
    await tracker.flushAll()
    expect(f.setCalls()).toBe(0)
    expect(await loadStats(f.store, "ses_foreign")).toBeNull()
    expect(await tracker.statsForPanel("ses_foreign")).toEqual({
      steps: 0,
      input: 0,
      output: 0,
      cached: 0,
      tools: {},
    })
    await tracker.dispose()
  })

  it("dispose 刷掉所有脏工作副本", async () => {
    const f = fixture()
    const tracker = createStatsTracker(f.ctx)
    await tracker.recordTool("ses_dispose", "bash")
    await tracker.dispose()
    expect(await loadStats(f.store, "ses_dispose")).toMatchObject({
      steps: 0,
      tools: { bash: 1 },
      lastTool: "bash",
    })
  })

  it("并发容量淘汰跳过在途链不发生 AB-BA 死锁", { timeout: 500 }, async () => {
    const f = fixture()
    const tracker = createStatsTracker(f.ctx)
    await tracker.recordTool("ses_a", "read")
    for (let i = 0; i < 255; i += 1) {
      await tracker.recordTool(`ses_fill_${String(i)}`, "read")
    }
    const origSet = f.store.set.bind(f.store)
    let releaseA!: () => void
    let markAStarted!: () => void
    const aStarted = new Promise<void>((resolve) => {
      markAStarted = resolve
    })
    const aGate = new Promise<void>((resolve) => {
      releaseA = resolve
    })
    f.store.set = async (key, value) => {
      if (key.includes("ses_a")) {
        markAStarted()
        await aGate
      }
      return origSet(key, value)
    }
    const flushA = tracker.flush("ses_a")
    await aStarted
    // ses_a 持锁期间写入新会话必须跳过 ses_a 的链，不阻塞在 AB-BA 等待上
    await tracker.recordTool("ses_new", "read")
    releaseA()
    await flushA
    await tracker.dispose()
  })

  it("flushAll 失败仍有脏数据时重新调度合并刷盘定时器", async () => {
    const captured = captureTimers()
    try {
      const f = fixture()
      const tracker = createStatsTracker(f.ctx)
      let fail = true
      const origSet = f.store.set.bind(f.store)
      f.store.set = (key, value) => {
        if (fail) return Promise.reject(new Error("disk full"))
        return origSet(key, value)
      }
      await tracker.recordStep("ses_retry", { input: 5, output: 1, cached: 0 })
      expect(captured.timers).toHaveLength(1)

      // 触发第一次刷盘（失败）
      captured.timers[0]?.run()
      await flushMicrotasks()
      // 应该重新安排了下一次刷盘定时器
      expect(captured.timers).toHaveLength(2)

      fail = false
      captured.timers[1]?.run()
      await flushMicrotasks()
      expect(await loadStats(f.store, "ses_retry")).toMatchObject({ steps: 1, input: 5 })
      await tracker.dispose()
    } finally {
      captured.restore()
    }
  })

  it("首次重建保留内存工作副本已有的 lastCachedAt 且 dispose 后不再调度刷盘", async () => {
    const captured = captureTimers()
    try {
      const f = fixture({
        messages: [
          {
            type: "assistant",
            tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 5, write: 0 } },
            content: [],
          },
        ],
      })
      const tracker = createStatsTracker(f.ctx)
      await tracker.recordStep("ses_cached_ts", { input: 10, output: 2, cached: 5 })
      const stats = await tracker.statsForPanel("ses_cached_ts")
      expect(typeof stats.lastCachedAt).toBe("number")

      await tracker.dispose()
      const timersAfterDispose = captured.timers.length
      await tracker.recordTool("ses_after_dispose", "read")
      expect(captured.timers.length).toBe(timersAfterDispose)
    } finally {
      captured.restore()
    }
  })
})
