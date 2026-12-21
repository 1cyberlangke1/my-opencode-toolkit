import { describe, expect, it } from "vitest"

import type { RuleEntry } from "../src/shared/rpc-rules.ts"
import {
  defaultRuleTemplate,
  filterRuleEntries,
  formatRuleTokens,
  resolveRulesLayout,
  wrapPreviewLines,
} from "../src/tui/rules-model.ts"

const sampleEntries: readonly RuleEntry[] = [
  {
    id: "/home/.config/opencode/AGENTS.md",
    path: "/home/.config/opencode/AGENTS.md",
    displayPath: "~/.config/opencode/AGENTS.md",
    scope: "global",
    status: "active",
    exists: true,
    lines: 12,
    bytes: 240,
    estimatedTokens: 80,
    updatedAt: 1700000000000,
    content: "# Global\nAlways run tests",
    truncated: false,
  },
  {
    id: "/repo/AGENTS.md",
    path: "/repo/AGENTS.md",
    displayPath: "AGENTS.md",
    scope: "project",
    status: "missing",
    exists: false,
    lines: 0,
    bytes: 0,
    estimatedTokens: 0,
    updatedAt: 0,
    content: "",
    truncated: false,
  },
]

describe("rules-model", () => {
  it("resolveRulesLayout 区分宽窄屏并按内容行数紧凑收敛高度", () => {
    const snug = resolveRulesLayout(140, 48, 12)
    expect(snug.wide).toBe(true)
    expect(snug.bodyHeight).toBe(12)
    expect(snug.height).toBeLessThan(26)

    const tall = resolveRulesLayout(140, 48, 200)
    expect(tall.bodyHeight).toBeGreaterThan(snug.bodyHeight)
    expect(tall.height).toBeLessThanOrEqual(46)

    const narrow = resolveRulesLayout(80, 30, 14)
    expect(narrow.wide).toBe(false)
    expect(narrow.listWidth).toBe(narrow.detailWidth)
  })

  it("filterRuleEntries 支持按路径、层级与正文过滤", () => {
    expect(filterRuleEntries(sampleEntries, "").length).toBe(2)
    expect(filterRuleEntries(sampleEntries, "global").length).toBe(1)
    expect(filterRuleEntries(sampleEntries, "always run").length).toBe(1)
    expect(filterRuleEntries(sampleEntries, "nonexistent").length).toBe(0)
  })

  it("wrapPreviewLines 保留首行行号并按列宽折行", () => {
    const wrapped = wrapPreviewLines("第一行内容比较长需要折行展示\n第二行", 12)
    expect(wrapped[0]?.lineNumber).toBe(1)
    expect(wrapped[1]?.lineNumber).toBeUndefined()
    expect(wrapped[wrapped.length - 1]?.lineNumber).toBe(2)
  })

  it("formatRuleTokens 与 defaultRuleTemplate 输出符合预期", () => {
    expect(formatRuleTokens(0)).toBe("0t")
    expect(formatRuleTokens(420)).toBe("~420t")
    expect(formatRuleTokens(1540)).toBe("~1.5kt")
    expect(defaultRuleTemplate("global", "zh")).toContain("全局 AGENTS")
    expect(defaultRuleTemplate("project", "en")).toContain("Project AGENTS")
  })
})
