import { describe, expect, test } from "vitest"

import { scanCommand } from "../src/commit-attribution/shell-scan.ts"
import { matchModelCapabilities } from "../src/provider/matcher.ts"
import type { TraceEntry } from "../src/shared/rpc-trace.ts"
import { collapsePreview } from "../src/trace/extract.ts"
import { clampViewportOffset, stepScrollOffset } from "../src/tui/layout.ts"
import { formatRuleTokens, formatRuleUpdatedAt, resolveRulesLayout } from "../src/tui/rules-model.ts"
import {
  buildSwimlaneGrid,
  formatThroughput,
  formatTraceTimestamp,
  resolveTraceLayout,
} from "../src/tui/trace-model.ts"
import { compressLaneRuns, formatEntryMetric, roleStyle } from "../src/tui/trace-theme.ts"

function makeTraceEntry(overrides: Partial<TraceEntry> = {}): TraceEntry {
  return {
    id: "e0",
    index: 0,
    turn: 1,
    lane: 1,
    kind: "assistant",
    title: "t",
    preview: "p",
    rawContent: "r",
    ...overrides,
  } as TraceEntry
}

describe("Round 17 regressions (my-opencode-toolkit)", () => {
  test("TK-R17-2: skipBacktick must handle single-quoted backtick safely", () => {
    const cmd = "echo `printf '%s' '`'`"
    const res = scanCommand(cmd)
    expect(res.ok).toBe(true)
  })

  test("TK-R17-3: matchModelCapabilities must not reject matching idGen due to mismatched nameGen", () => {
    const matched = matchModelCapabilities("gpt-4o-mini", [
      { id: "gpt-4o-mini-alias", name: "GPT 4.1 Mini", limit: { context: 128000, output: 16384 } },
    ])
    expect(matched.matched).toBe(true)
  })

  test("TK-R17-4: collapsePreview must not split a UTF-16 surrogate pair", () => {
    const raw = `${"a".repeat(238)}😀${"b".repeat(20)}`
    const out = collapsePreview(raw)
    expect(out.endsWith("…")).toBe(true)
    const beforeEllipsis = out.charCodeAt(out.length - 2)
    const isHighSurrogate = beforeEllipsis >= 0xd800 && beforeEllipsis <= 0xdbff
    expect(isHighSurrogate).toBe(false)
  })

  test("TUI-R17-1: trace-theme must safely handle prototype/unknown kind keys", () => {
    expect(() => compressLaneRuns([{ char: "█", kind: "toString" as never }])).not.toThrow()
    const style = roleStyle(makeTraceEntry({ kind: "toString" as never }))
    expect(style).toBeDefined()
    expect(typeof style.fg).toBe("string")
  })

  test("TUI-R17-2: buildSwimlaneGrid must not throw on out-of-range lane", () => {
    expect(() =>
      buildSwimlaneGrid({
        entries: [makeTraceEntry({ lane: 99 as never })],
        width: 20,
        mode: "sequence",
        selectedIndex: undefined,
        matchedIndices: new Set(),
        hasSearch: false,
      }),
    ).not.toThrow()
  })

  test("TUI-R17-4: trace-model guards NaN/Infinity inputs", () => {
    expect(formatTraceTimestamp(Number.NaN)).toBe("-")
    expect(formatThroughput(makeTraceEntry({ durationMs: 100, tokens: { output: Number.NaN } }))).toBeUndefined()
    const layout = resolveTraceLayout(Number.NaN, Number.NaN, true)
    expect(Number.isFinite(layout.dialogWidth)).toBe(true)
    expect(Number.isFinite(layout.dialogHeight)).toBe(true)
  })

  test("TUI-R17-5: rules-model guards NaN/Infinity inputs", () => {
    expect(formatRuleTokens(Number.NaN)).toBe("0t")
    expect(formatRuleUpdatedAt(Number.NaN)).toBe("-")
    const layout = resolveRulesLayout(Number.NaN, Number.NaN)
    expect(Number.isFinite(layout.width)).toBe(true)
    expect(Number.isFinite(layout.height)).toBe(true)
  })

  test("TUI-R17-8: formatEntryMetric ignores Infinity token/duration values", () => {
    const out = formatEntryMetric(
      makeTraceEntry({ tokens: { total: Number.POSITIVE_INFINITY }, durationMs: Number.POSITIVE_INFINITY }),
    )
    expect(out).toBe("")
  })

  test("TUI-R17-9: layout scroll/viewport helpers guard NaN and zero viewportSize", () => {
    expect(Number.isFinite(stepScrollOffset(Number.NaN, 1, 10, 5))).toBe(true)
    expect(clampViewportOffset(0, 5, 10, 0)).toBe(0)
  })

  test("TUI-R17-11: dialog dimensions do not exceed ultra-narrow/short terminals", () => {
    const trace = resolveTraceLayout(30, 12, false)
    expect(trace.dialogWidth).toBeLessThanOrEqual(30)
    expect(trace.dialogHeight).toBeLessThanOrEqual(12)
    const rules = resolveRulesLayout(30, 12)
    expect(rules.width).toBeLessThanOrEqual(30)
    expect(rules.height).toBeLessThanOrEqual(12)
  })
})
