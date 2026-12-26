import type { Plugin } from "@opencode/plugin"
import { describe, expect, it, vi } from "vitest"

import { registerToolkitRpc } from "../src/rpc-handlers.ts"
import type { PanelData } from "../src/shared/rpc.ts"
import { sameLocation } from "../src/shared/session.ts"
import { createStatsTracker } from "../src/stats-tracker.ts"
import { saveStats } from "../src/stats-store.ts"
import { createSubagentListCache } from "../src/stats.ts"

function createMemoryStorage() {
  const map = new Map<string, unknown>()
  const set = vi.fn((key: string, value: unknown) => {
    map.set(key, structuredClone(value))
    return Promise.resolve()
  })
  return {
    set,
    store: {
      get(key: string) {
        return Promise.resolve(map.has(key) ? structuredClone(map.get(key)) : undefined)
      },
      set,
      remove(key: string) {
        map.delete(key)
        return Promise.resolve()
      },
      keys() {
        return Promise.resolve([...map.keys()])
      },
    },
  }
}

describe("多会话与跨目录统计隔离/回读", () => {
  it("sameLocation 兼容 Windows 路径分隔符、尾斜杠与盘符大小写差异", () => {
    expect(
      sameLocation(
        { directory: "C:/Users/35317/Desktop/YSM" },
        { directory: "C:\\Users\\35317\\Desktop\\YSM\\" },
      ),
    ).toBe(true)
    expect(
      sameLocation(
        { directory: "c:\\Users\\35317\\Desktop\\YSM" },
        { directory: "C:/Users/35317/Desktop/YSM" },
      ),
    ).toBe(true)
    expect(
      sameLocation(
        { directory: "C:/Users/35317/Desktop/YSM", workspaceID: "ws_a" },
        { directory: "C:/Users/35317/Desktop/YSM", workspaceID: "ws_b" },
      ),
    ).toBe(false)
    expect(
      sameLocation(
        { directory: "D:/Git_Repository/oldblock" },
        { directory: "C:/Users/35317/Desktop/YSM" },
      ),
    ).toBe(false)
  })

  it("非归属实例收到 panelGet 时只读回查共享 storage 的真实统计，不返回全零也不写盘", async () => {
    const { store, set } = createMemoryStorage()
    await saveStats(store, "ses_ysm", {
      steps: 191,
      input: 39_811_293,
      output: 251_507,
      cached: 39_397_760,
      lastInput: 306_118,
      lastCachedAt: 1_798_282_659_612,
      lastTool: "edit",
      tools: { read: 83, edit: 80 },
    })
    set.mockClear()

    let panelGetHandler: ((input: unknown) => Promise<PanelData>) | undefined
    const ctx = {
      location: { directory: "D:\\Git_Repository\\oldblock" },
      storage: store,
      session: {
        get: vi.fn(({ sessionID }: { sessionID: string }) =>
          Promise.resolve({
            id: sessionID,
            location: { directory: "C:/Users/35317/Desktop/YSM" },
          }),
        ),
        list: vi.fn(() => Promise.resolve({ data: [] })),
        context: vi.fn(() => Promise.resolve([])),
      },
      rpc: {
        register: vi.fn((_def: unknown, handlers: Record<string, (input: unknown) => Promise<unknown>>) => {
          panelGetHandler = handlers["panelGet"] as (input: unknown) => Promise<PanelData>
          return Promise.resolve({
            events: { emit: vi.fn(() => Promise.resolve()) },
            dispose: vi.fn(() => Promise.resolve()),
          })
        }),
      },
      provider: { reload: vi.fn(() => Promise.resolve()) },
      model: { reload: vi.fn(() => Promise.resolve()), list: vi.fn(() => Promise.resolve([])) },
    } as unknown as Plugin.Context

    await registerToolkitRpc({
      ctx,
      scheduling: {
        scheduler: { listLoops: () => [] },
        jobs: { listJobs: () => [] },
      } as never,
      stats: createStatsTracker(ctx),
      subagents: createSubagentListCache(ctx),
      providerService: {} as never,
      onSettingsSaved: () => Promise.resolve(),
    })

    if (panelGetHandler === undefined) throw new Error("panelGet was not registered")
    const panel = await panelGetHandler({ sessionID: "ses_ysm" })
    expect(panel.stats.steps).toBe(191)
    expect(panel.stats.input).toBe(39_811_293)
    expect(panel.stats.output).toBe(251_507)
    expect(panel.stats.cached).toBe(39_397_760)
    expect(panel.stats.lastTool).toBe("edit")
    expect(set).not.toHaveBeenCalled()
  })

  it("非归属实例收到 panelGet 且 storage 尚未落盘时，只读从消息历史重建统计且不写盘", async () => {
    const { store, set } = createMemoryStorage()
    let panelGetHandler: ((input: unknown) => Promise<PanelData>) | undefined
    const ctx = {
      location: { directory: "D:\\Git_Repository\\oldblock" },
      storage: store,
      session: {
        get: vi.fn(({ sessionID }: { sessionID: string }) =>
          Promise.resolve({
            id: sessionID,
            location: { directory: "C:/Users/35317/Desktop/YSM" },
          }),
        ),
        list: vi.fn(() => Promise.resolve({ data: [] })),
        context: vi.fn(() =>
          Promise.resolve([
            {
              type: "assistant",
              tokens: { input: 1_000, output: 200, reasoning: 50, cache: { read: 8_000, write: 500 } },
              content: [{ type: "tool", name: "read" }],
            },
          ]),
        ),
      },
      rpc: {
        register: vi.fn((_def: unknown, handlers: Record<string, (input: unknown) => Promise<unknown>>) => {
          panelGetHandler = handlers["panelGet"] as (input: unknown) => Promise<PanelData>
          return Promise.resolve({
            events: { emit: vi.fn(() => Promise.resolve()) },
            dispose: vi.fn(() => Promise.resolve()),
          })
        }),
      },
      provider: { reload: vi.fn(() => Promise.resolve()) },
      model: { reload: vi.fn(() => Promise.resolve()), list: vi.fn(() => Promise.resolve([])) },
    } as unknown as Plugin.Context

    await registerToolkitRpc({
      ctx,
      scheduling: {
        scheduler: { listLoops: () => [] },
        jobs: { listJobs: () => [] },
      } as never,
      stats: createStatsTracker(ctx),
      subagents: createSubagentListCache(ctx),
      providerService: {} as never,
      onSettingsSaved: () => Promise.resolve(),
    })

    if (panelGetHandler === undefined) throw new Error("panelGet was not registered")
    const panel = await panelGetHandler({ sessionID: "ses_ysm_unflushed" })
    expect(panel.stats.steps).toBe(1)
    expect(panel.stats.input).toBe(9_500)
    expect(panel.stats.output).toBe(250)
    expect(panel.stats.cached).toBe(8_000)
    expect(set).not.toHaveBeenCalled()
  })
})
