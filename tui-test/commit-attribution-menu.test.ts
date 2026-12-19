import { describe, expect, test } from "bun:test"

import { resolveMessages } from "../src/i18n/index.ts"
import type { CoauthorRule } from "../src/shared/coauthor.ts"
import { DEFAULT_SETTINGS, type Settings } from "../src/shared/settings.ts"
import { parseRuleKeywords } from "../src/tui/settings-menu.tsx"
import type { SettingsRow } from "../src/tui/settings/kit-types.ts"
import { buildSettingsTabs } from "../src/tui/settings/tabs.ts"

function makeHarness(initial: Settings = DEFAULT_SETTINGS) {
  let current = initial
  const updates: Settings[] = []
  const editedRules: { readonly index: number; readonly rule: CoauthorRule }[] = []
  let addCount = 0
  let restoreCount = 0

  const build = () =>
    buildSettingsTabs({
      settings: current,
      copy: resolveMessages("zh"),
      providers: [],
      update: async (next) => {
        updates.push(next)
        current = next
      },
      onOpenEditorNow: () => undefined,
      onAddRule: () => {
        addCount += 1
      },
      onEditRule: (index, rule) => {
        editedRules.push({ index, rule })
      },
      onRestoreAttribution: () => {
        restoreCount += 1
      },
      onAddProvider: () => undefined,
      onEditProvider: () => undefined,
    })

  const findRow = (id: string): SettingsRow => {
    const row = build()
      .find((tab) => tab.id === "commitAttribution")
      ?.rows.find((item) => item.id === id)
    if (row === undefined) throw new Error(`row not found: ${id}`)
    return row
  }

  return {
    build,
    findRow,
    updates,
    editedRules,
    getCurrent: () => current,
    getAddCount: () => addCount,
    getRestoreCount: () => restoreCount,
  }
}

describe("parseRuleKeywords", () => {
  test("支持逗号/中文逗号/空白分隔并大小写不敏感去重", () => {
    expect(parseRuleKeywords(" DeepSeek，qwen  QWEN, ,doubao\tseedance ")).toEqual([
      "DeepSeek",
      "qwen",
      "doubao",
      "seedance",
    ])
    expect(parseRuleKeywords("   ")).toEqual([])
  })
})

describe("共同提交作者设置分页", () => {
  test("开关与模板字段独立修改，空模板被 validate 拦截、空默认邮箱允许清空", async () => {
    const h = makeHarness()

    const enabledRow = h.findRow("commitAttribution.enabled")
    if (enabledRow.kind === "toggle") await enabledRow.onToggle()
    expect(h.getCurrent().commitAttribution.enabled).toBe(false)

    const mainRow = h.findRow("commitAttribution.mainEnabled")
    if (mainRow.kind === "toggle") await mainRow.onToggle()
    expect(h.getCurrent().commitAttribution.mainEnabled).toBe(false)

    const subRow = h.findRow("commitAttribution.subagentEnabled")
    if (subRow.kind === "toggle") await subRow.onToggle()
    expect(h.getCurrent().commitAttribution.subagentEnabled).toBe(false)

    const mainTpl = h.findRow("commitAttribution.mainTemplate")
    if (mainTpl.kind === "text") {
      expect(mainTpl.validate?.("   ")).toBeDefined()
      await mainTpl.onCommit("  opencode-{model}-meow  ")
      expect(h.getCurrent().commitAttribution.mainTemplate).toBe("opencode-{model}-meow")
    }

    const subTpl = h.findRow("commitAttribution.subagentTemplate")
    if (subTpl.kind === "text") {
      await subTpl.onCommit(" sub-{model} ")
      expect(h.getCurrent().commitAttribution.subagentTemplate).toBe("sub-{model}")
    }

    const emailRow = h.findRow("commitAttribution.defaultEmail")
    if (emailRow.kind === "text") {
      await emailRow.onCommit("")
      expect(h.getCurrent().commitAttribution.defaultEmail).toBe("")
    }
  })

  test("关键词规则平铺展示并支持原地上下移动排序与编辑回调", async () => {
    const base: Settings = {
      ...DEFAULT_SETTINGS,
      commitAttribution: {
        ...DEFAULT_SETTINGS.commitAttribution,
        rules: [
          { keywords: ["deepseek"], email: "d@example.com" },
          { keywords: ["hunyuan", "hy"], email: "h@example.com" },
        ],
      },
    }
    const h = makeHarness(base)

    const firstRule = h.findRow("commitAttribution-rule-0")
    expect(firstRule.kind).toBe("action")
    if (firstRule.kind !== "action") return
    expect(firstRule.label).toBe("1. deepseek")
    expect(firstRule.detail).toBe("d@example.com")

    await firstRule.onRun()
    expect(h.editedRules).toEqual([
      { index: 0, rule: { keywords: ["deepseek"], email: "d@example.com" } },
    ])

    // 向下移动第 0 条 -> 与第 1 条互换
    await firstRule.onMove?.(1)
    expect(h.getCurrent().commitAttribution.rules).toEqual([
      { keywords: ["hunyuan", "hy"], email: "h@example.com" },
      { keywords: ["deepseek"], email: "d@example.com" },
    ])

    // 边界检查：第 0 条再向上移动不应产生更新
    const beforeCount = h.updates.length
    const newFirst = h.findRow("commitAttribution-rule-0")
    if (newFirst.kind === "action") await newFirst.onMove?.(-1)
    expect(h.updates.length).toBe(beforeCount)

    const addRow = h.findRow("commitAttribution.rules")
    if (addRow.kind === "action") await addRow.onRun()
    expect(h.getAddCount()).toBe(1)

    const restoreRow = h.findRow("commitAttribution-restore")
    if (restoreRow.kind === "action") await restoreRow.onRun()
    expect(h.getRestoreCount()).toBe(1)
  })
})
