import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"

import type { PanelData, ToolkitRpcClient } from "../src/shared/rpc.ts"
import { PANEL_CACHE_MAX_ENTRIES, createPanelReader, panelRpcOptions } from "../src/tui/panel-cache.ts"

/** 输入：步数；输出：最小面板数据。 */
function panel(steps: number): PanelData {
  return {
    loops: [],
    jobs: [],
    stats: { steps, input: 0, output: 0, cached: 0, hitRate: 0, subagents: 0, lastTool: null, tools: [] },
    subagents: [],
  }
}

/** 输入：调用计数对象；输出：只实现 panelGet 的假 RPC 客户端。 */
function fakeRpc(counter: { calls: number }): ToolkitRpcClient {
  return {
    panelGet: () => {
      counter.calls += 1
      return Promise.resolve(panel(counter.calls))
    },
  } as unknown as ToolkitRpcClient
}

const CTX = { location: { directory: "/work" } } as unknown as Context

describe("createPanelReader", () => {
  test("同一会话同一 tick 的请求只发一次 RPC", async () => {
    const counter = { calls: 0 }
    const reader = createPanelReader(fakeRpc(counter))
    await Promise.all(Array.from({ length: 10 }, () => reader(CTX, "ses_same")))
    expect(counter.calls).toBe(1)
  })

  test("缓存条目数有界，最旧会话会被淘汰并重查", async () => {
    const counter = { calls: 0 }
    const reader = createPanelReader(fakeRpc(counter))
    await reader(CTX, "ses_first")
    expect(counter.calls).toBe(1)

    for (let index = 0; index < PANEL_CACHE_MAX_ENTRIES + 5; index += 1) {
      await reader(CTX, `ses_${String(index)}`)
    }
    const afterFill = counter.calls

    // 第一个会话的条目已被淘汰；即使还在 150ms 合并窗口内也必须重新请求。
    await reader(CTX, "ses_first")
    expect(counter.calls).toBe(afterFill + 1)
  })

  test("跨目录打开会话时优先按 session.location（含 workspaceID）路由 panelGet", async () => {
    const seenOptions: unknown[] = []
    const rpc = {
      panelGet: (_input: { readonly sessionID: string }, options?: unknown) => {
        seenOptions.push(options)
        return Promise.resolve(panel(1))
      },
    } as unknown as ToolkitRpcClient
    const crossDirCtx = {
      location: { directory: "D:\\Git_Repository\\oldblock" },
      data: {
        session: {
          get: (id: string) =>
            id === "ses_ysm"
              ? { id, location: { directory: "C:/Users/35317/Desktop/YSM", workspaceID: "ws_ysm" } }
              : undefined,
        },
      },
    } as unknown as Context

    expect(panelRpcOptions(crossDirCtx, "ses_ysm")).toEqual({
      location: { directory: "C:/Users/35317/Desktop/YSM", workspaceID: "ws_ysm" },
    })
    expect(panelRpcOptions(crossDirCtx, "ses_unknown")).toEqual({
      location: { directory: "D:\\Git_Repository\\oldblock" },
    })

    const reader = createPanelReader(rpc)
    await reader(crossDirCtx, "ses_ysm")
    expect(seenOptions).toEqual([
      { location: { directory: "C:/Users/35317/Desktop/YSM", workspaceID: "ws_ysm" } },
    ])
  })
})
