import type { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/tui/context"
import { describe, expect, it, vi } from "vitest"

import { registerToolkitRpc } from "../src/rpc-handlers.ts"
import type { PanelSubagentDetail } from "../src/shared/rpc.ts"
import { createStatsTracker } from "../src/stats-tracker.ts"
import { createSubagentListCache } from "../src/stats.ts"
import { panelRpcOptions } from "../src/tui/panel-cache.ts"

describe("多会话与跨目录 RPC/location 剩余边界回归", () => {
  it("非归属实例收到只读 subagentGet 时仍返回真实子代理详情，不返回空壳", async () => {
    let subagentGetHandler: ((input: unknown) => Promise<PanelSubagentDetail>) | undefined
    const ctx = {
      location: { directory: "D:\\Git_Repository\\oldblock" },
      storage: {
        get: vi.fn(() => Promise.resolve(undefined)),
        set: vi.fn(() => Promise.resolve()),
        remove: vi.fn(() => Promise.resolve()),
        keys: vi.fn(() => Promise.resolve([])),
      },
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
              tokens: { input: 2_000, output: 300, reasoning: 0, cache: { read: 5_000, write: 100 } },
              content: [{ type: "tool", name: "read" }],
            },
          ]),
        ),
      },
      rpc: {
        register: vi.fn((_def: unknown, handlers: Record<string, (input: unknown) => Promise<unknown>>) => {
          subagentGetHandler = handlers["subagentGet"] as (input: unknown) => Promise<PanelSubagentDetail>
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

    if (subagentGetHandler === undefined) throw new Error("subagentGet was not registered")
    const detail = await subagentGetHandler({ sessionID: "ses_child_ysm" })
    expect(detail.steps).toBe(1)
    expect(detail.input).toBe(7_100)
    expect(detail.output).toBe(300)
    expect(detail.cached).toBe(5_000)
    expect(detail.tools).toEqual([{ name: "read", count: 1 }])
  })

  it("panelRpcOptions 在子会话未缓存 location 时可回退到父会话 location 并保留 workspaceID", () => {
    const context = {
      location: { directory: "D:/Git_Repository/oldblock" },
      data: {
        session: {
          get: (id: string) =>
            id === "ses_parent"
              ? { location: { directory: "C:/Users/35317/Desktop/YSM", workspaceID: "ws_ysm" } }
              : undefined,
        },
      },
    } as unknown as Context

    const opts = panelRpcOptions(context, "ses_child_unknown", "ses_parent")
    expect(opts).toEqual({
      location: { directory: "C:/Users/35317/Desktop/YSM", workspaceID: "ws_ysm" },
    })
  })
})
