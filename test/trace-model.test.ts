import { describe, expect, it } from "vitest"

import type { TraceEntry } from "../src/shared/rpc-trace.ts"
import {
  buildSwimlaneGrid,
  detailTabsForEntry,
  filterTraceEntries,
  formatThroughput,
  formatTraceDuration,
  resolveTraceLayout,
  wrapTextLines,
} from "../src/tui/trace-model.ts"

const ENTRIES: readonly TraceEntry[] = [
  {
    id: "sys",
    index: 0,
    turn: 0,
    step: 0,
    kind: "system",
    lane: 0,
    title: "初始系统提示词",
    preview: "System prompt",
    rawContent: "System prompt full",
  },
  {
    id: "u1",
    index: 1,
    turn: 1,
    step: 0,
    kind: "user",
    lane: 0,
    title: "ping",
    preview: "ping",
    rawContent: "ping",
  },
  {
    id: "a1",
    index: 2,
    turn: 1,
    step: 1,
    kind: "assistant",
    lane: 1,
    title: "pong",
    preview: "pong",
    rawContent: "pong",
    reasoning: "thinking",
    durationMs: 2000,
    reasoningMs: 500,
    tokens: { input: 100, output: 100, total: 200 },
  },
  {
    id: "t1",
    index: 3,
    turn: 1,
    step: 1,
    kind: "tool",
    lane: 2,
    parentIndex: 2,
    title: "read",
    preview: "read file.ts",
    rawContent: '{"filePath":"file.ts"}',
    durationMs: 400,
  },
  {
    id: "st1",
    index: 4,
    turn: 1,
    step: 1,
    kind: "subtool",
    lane: 2,
    parentIndex: 2,
    title: "subagent",
    preview: "subagent task",
    rawContent: '{"description":"task"}',
    durationMs: 1200,
  },
]

describe("trace-model", () => {
  it("按终端宽度三档响应式切换大弹窗 split / stacked / compact", () => {
    const xl = resolveTraceLayout(180, 46, true)
    expect(xl.mode).toBe("split")
    expect(xl.dialogWidth).toBeGreaterThanOrEqual(165)
    expect(xl.dialogHeight).toBeGreaterThanOrEqual(40)

    const snug = resolveTraceLayout(180, 46, true, 16)
    expect(snug.dialogWidth).toBe(xl.dialogWidth)
    expect(snug.dialogHeight).toBe(26)

    const full = resolveTraceLayout(180, 46, true, 80)
    expect(full.dialogHeight).toBe(xl.dialogHeight)

    const wide = resolveTraceLayout(140, 38, true)
    expect(wide.mode).toBe("split")
    expect(wide.listWidth).toBeGreaterThan(40)
    expect(wide.detailWidth).toBeGreaterThan(36)

    const medium = resolveTraceLayout(96, 30, true)
    expect(medium.mode).toBe("stacked")
    expect(medium.listWidth).toBe(medium.detailWidth)

    const compact = resolveTraceLayout(68, 26, true)
    expect(compact.mode).toBe("compact")
    expect(compact.showListMetrics).toBe(false)
  })

  it("支持轮次/调用/子调用折叠与关键词搜索高亮过滤", () => {
    const foldSub = filterTraceEntries(ENTRIES, {
      collapseTurns: false,
      collapseCalls: false,
      collapseSubCalls: true,
      searchQuery: "",
    })
    expect(foldSub.visible.map((e) => e.id)).toEqual(["sys", "u1", "a1", "t1"])

    const foldCalls = filterTraceEntries(ENTRIES, {
      collapseTurns: false,
      collapseCalls: true,
      collapseSubCalls: false,
      searchQuery: "",
    })
    expect(foldCalls.visible.map((e) => e.id)).toEqual(["sys", "u1", "a1"])

    const foldTurns = filterTraceEntries(ENTRIES, {
      collapseTurns: true,
      collapseCalls: false,
      collapseSubCalls: false,
      searchQuery: "",
    })
    expect(foldTurns.visible.map((e) => e.id)).toEqual(["sys", "u1"])

    const searched = filterTraceEntries(ENTRIES, {
      collapseTurns: false,
      collapseCalls: false,
      collapseSubCalls: false,
      searchQuery: "file.ts",
    })
    expect(searched.hasSearch).toBe(true)
    expect(searched.visible.map((e) => e.id)).toEqual(["t1"])
    expect(searched.matchedIndices.has(3)).toBe(true)
  })

  it("三泳道网格支持等宽序列与耗时比例两种模式，并正确标记思考段、选中态与搜索变暗", () => {
    const seq = buildSwimlaneGrid({
      entries: ENTRIES,
      width: 50,
      mode: "sequence",
      selectedIndex: 2,
      matchedIndices: new Set([2]),
      hasSearch: true,
    })
    expect(seq.lanes).toHaveLength(3)
    expect(seq.lanes[0]).toHaveLength(50)
    expect(seq.lanes[1].some((c) => c.entryIndex === 2 && c.selected)).toBe(true)
    expect(seq.lanes[0].some((c) => c.entryIndex === 0 && c.dimmed)).toBe(true)

    const dur = buildSwimlaneGrid({
      entries: ENTRIES,
      width: 50,
      mode: "duration",
      selectedIndex: 4,
      matchedIndices: new Set([0, 1, 2, 3, 4]),
      hasSearch: false,
    })
    const a1Cols = dur.lanes[1].filter((c) => c.entryIndex === 2).length
    const t1Cols = dur.lanes[2].filter((c) => c.entryIndex === 3).length
    expect(a1Cols).toBeGreaterThan(t1Cols)
  })

  it("按条目类型返回对应详情页签，并正确格式化时长、吞吐量与中文折行", () => {
    const [sysEntry, , asstEntry, toolEntry] = ENTRIES
    if (sysEntry === undefined || asstEntry === undefined || toolEntry === undefined) {
      throw new Error("fixture missing entries")
    }
    expect(detailTabsForEntry(sysEntry, true)).toEqual(["overview", "systemPrompt", "tools"])
    expect(detailTabsForEntry(asstEntry, true)).toEqual(["overview", "preview", "raw"])
    expect(detailTabsForEntry(toolEntry, true)).toEqual(["overview", "input", "output"])

    expect(formatTraceDuration(420)).toBe("420ms")
    expect(formatTraceDuration(8320)).toBe("8.32s")
    expect(formatThroughput(asstEntry)).toBe("50.0 tok/s")

    const wrapped = wrapTextLines("你好世界ABCDEFGH", 8)
    expect(wrapped.length).toBeGreaterThanOrEqual(2)
  })
})
