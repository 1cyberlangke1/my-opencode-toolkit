import { testRender } from "@opentui/solid"
import { afterEach, describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import type { JSX } from "solid-js"

import { parseIntervalSeconds } from "../src/tui/format.ts"
import {
  getSidebarHub,
  registerSidebarItem,
  resetSidebarHubForTest,
  SIDEBAR_HUB_SYMBOL,
  SIDEBAR_PRIORITY,
  SidebarHubHost,
} from "../src/tui/sidebar-hub.tsx"

function makeFakeContext(slotCalls: string[], disposeCalls: string[]): Context {
  return {
    ui: {
      slot: (claim: { readonly append?: string; readonly render: (input: { readonly sessionID: string }) => JSX.Element }) => {
        slotCalls.push(claim.append ?? "unknown")
        return () => {
          disposeCalls.push(claim.append ?? "unknown")
        }
      },
    },
  } as unknown as Context
}

afterEach(() => {
  resetSidebarHubForTest()
})

describe("sidebar-hub 跨插件优先级调度中心", () => {
  test("两个插件的卡片可按 priority 交织排列，且只挂载 1 个宿主 sidebar.content 槽位", async () => {
    const slotCallsA: string[] = []
    const disposeCallsA: string[] = []
    const slotCallsB: string[] = []
    const disposeCallsB: string[] = []
    const ctxA = makeFakeContext(slotCallsA, disposeCallsA)
    const ctxB = makeFakeContext(slotCallsB, disposeCallsB)

    // 故意乱序注册：先注册 toolkit，再注册 compressed-context
    const dScheduling = registerSidebarItem(ctxB, {
      id: "toolkit:scheduling",
      priority: SIDEBAR_PRIORITY.SCHEDULING,
      render: () => <text>[B] 定时 Scheduling</text>,
    })
    const dTools = registerSidebarItem(ctxB, {
      id: "toolkit:tools",
      priority: SIDEBAR_PRIORITY.TOOLS,
      render: () => <text>[B] 工具 Tools</text>,
    })
    const dDrops = registerSidebarItem(ctxA, {
      id: "cc:cache-drops",
      priority: SIDEBAR_PRIORITY.CACHE_DROPS,
      render: () => <text>[A] 缓存突变 Drops</text>,
    })
    const dSummary = registerSidebarItem(ctxA, {
      id: "cc:summary",
      priority: SIDEBAR_PRIORITY.SUMMARY,
      render: () => <text>[A] 摘要 Summary</text>,
    })
    const dCache = registerSidebarItem(ctxA, {
      id: "cc:cache",
      priority: SIDEBAR_PRIORITY.CACHE,
      render: () => <text>[A] 缓存记录 Cache</text>,
    })
    const dContext = registerSidebarItem(ctxA, {
      id: "cc:context",
      priority: SIDEBAR_PRIORITY.CONTEXT,
      render: () => <text>[A] 上下文占用 68%</text>,
    })
    const dProgress = registerSidebarItem(ctxA, {
      id: "cc:compaction-progress",
      priority: SIDEBAR_PRIORITY.COMPACTION_PROGRESS,
      render: () => <text>[A] 压缩 原文→T1 ██████░░ 75%</text>,
    })

    // 两个插件共用同一个宿主 slot（由首个注册者挂载）
    expect(slotCallsB).toEqual(["sidebar.content"])
    expect(slotCallsA).toEqual([])

    const hub = getSidebarHub()
    const { captureCharFrame, renderOnce, renderer } = await testRender(
      () => <SidebarHubHost hub={hub} sessionID="ses_interleave" />,
      { width: 40, height: 20 },
    )
    await renderOnce()
    const frame = captureCharFrame()

    // 严格验证交织顺序：[A 上下文 10] -> [A 进度 12] -> [A 缓存 30] -> [A 摘要 35] -> [B 定时 40] -> [A 缓存突变 50] -> [B 工具 60]
    const iContext = frame.indexOf("[A] 上下文占用 68%")
    const iProgress = frame.indexOf("[A] 压缩 原文→T1")
    const iCache = frame.indexOf("[A] 缓存记录 Cache")
    const iSummary = frame.indexOf("[A] 摘要 Summary")
    const iScheduling = frame.indexOf("[B] 定时 Scheduling")
    const iDrops = frame.indexOf("[A] 缓存突变 Drops")
    const iTools = frame.indexOf("[B] 工具 Tools")

    expect(iContext).toBeGreaterThanOrEqual(0)
    expect(iProgress).toBeGreaterThan(iContext)
    expect(iCache).toBeGreaterThan(iProgress)
    expect(iSummary).toBeGreaterThan(iCache)
    expect(iScheduling).toBeGreaterThan(iSummary)
    expect(iDrops).toBeGreaterThan(iScheduling)
    expect(iTools).toBeGreaterThan(iDrops)

    // 宿主插件 B 全部注销后，托管权自动移交给插件 A
    dScheduling()
    dTools()
    expect(disposeCallsB).toEqual(["sidebar.content"])
    expect(slotCallsA).toEqual(["sidebar.content"])

    await renderOnce()
    const afterHandover = captureCharFrame()
    expect(afterHandover).toContain("[A] 上下文占用 68%")
    expect(afterHandover).not.toContain("[B] 定时 Scheduling")

    dDrops()
    dSummary()
    dCache()
    dContext()
    dProgress()
    expect(disposeCallsA).toEqual(["sidebar.content"])
    renderer.destroy()
  })

  test("重复注销与同优先级稳定排序在随机鹦鹉操作下不崩溃", () => {
    const slotCalls: string[] = []
    const disposeCalls: string[] = []
    const ctx = makeFakeContext(slotCalls, disposeCalls)

    const d1 = registerSidebarItem(ctx, { id: "x:1", priority: 30, render: () => <text>1</text> })
    const d2 = registerSidebarItem(ctx, { id: "x:2", priority: 30, render: () => <text>2</text> })
    // 覆盖同名 id 应保持原位置并更新渲染函数
    const d1Replace = registerSidebarItem(ctx, { id: "x:1", priority: 30, render: () => <text>1b</text> })

    expect([...getSidebarHub().items.keys()]).toEqual(["x:1", "x:2"])
    d1()
    d1() // 重复注销无副作用
    d2()
    d1Replace()
    expect(getSidebarHub().items.size).toBe(0)
    expect(disposeCalls).toEqual(["sidebar.content"])
  })

  test("红队加固：单插件 render 抛错隔离、宿主移交容错、坏 globalThis 自愈、超大间隔拒绝溢出", async () => {
    ;(globalThis as Record<PropertyKey, unknown>)[SIDEBAR_HUB_SYMBOL] = { items: {}, listeners: null }
    const ctx = makeFakeContext([], [])
    registerSidebarItem(ctx, {
      id: "broken:item",
      priority: 10,
      render: () => {
        throw new Error("boom")
      },
    })
    registerSidebarItem(ctx, {
      id: "healthy:item",
      priority: 20,
      render: () => <text>健康插件正常显示</text>,
    })

    const hub = getSidebarHub()
    const { captureCharFrame, renderOnce, renderer } = await testRender(
      () => <SidebarHubHost hub={hub} sessionID="ses_iso" />,
      { width: 40, height: 8 },
    )
    await renderOnce()
    expect(captureCharFrame()).toContain("健康插件正常显示")
    renderer.destroy()

    resetSidebarHubForTest()
    let mountedOnC = false
    const ctxA = {
      ui: {
        slot: () => () => {
          throw new Error("dispose A failed")
        },
      },
    } as unknown as Context
    const ctxB = {
      ui: {
        slot: () => {
          throw new Error("slot B failed")
        },
      },
    } as unknown as Context
    const ctxC = {
      ui: {
        slot: () => {
          mountedOnC = true
          return () => undefined
        },
      },
    } as unknown as Context

    const offA = registerSidebarItem(ctxA, { id: "a", priority: 10, render: () => <text>A</text> })
    registerSidebarItem(ctxB, { id: "b", priority: 20, render: () => <text>B</text> })
    registerSidebarItem(ctxC, { id: "c", priority: 30, render: () => <text>C</text> })
    expect(() => offA()).not.toThrow()
    expect(mountedOnC).toBe(true)

    expect(parseIntervalSeconds("999999999999999999h")).toBeUndefined()
    expect(parseIntervalSeconds("30s")).toBe(30)
  })

  test("同一 id 重复注册后调用旧 dispose 不会误删新条目", () => {
    resetSidebarHubForTest()
    const ctx = {
      ui: {
        slot: () => () => undefined,
      },
    } as unknown as Context
    const oldDispose = registerSidebarItem(ctx, { id: "dup", priority: 10, render: () => <text>OLD</text> })
    const newDispose = registerSidebarItem(ctx, { id: "dup", priority: 10, render: () => <text>NEW</text> })
    oldDispose()
    expect(getSidebarHub().items.has("dup")).toBe(true)
    newDispose()
    expect(getSidebarHub().items.has("dup")).toBe(false)
  })
})
