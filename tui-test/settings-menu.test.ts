import { describe, expect, test } from "bun:test"

import { resolveMessages } from "../src/i18n/index.ts"
import { DEFAULT_SETTINGS, type Settings } from "../src/shared/settings.ts"
import { auditSettingsTabs, type SettingsRow } from "../src/tui/settings/kit-types.ts"
import { buildSettingsTabs } from "../src/tui/settings/tabs.ts"

function makeTabsHarness(initial: Settings = DEFAULT_SETTINGS, locale: "zh" | "en" = "zh") {
  let current = initial
  const updates: Settings[] = []
  let openEditorCount = 0
  const copy = resolveMessages(locale)

  const build = () =>
    buildSettingsTabs({
      settings: current,
      copy,
      providers: [
        {
          id: "deepseek",
          name: "DeepSeek",
          apiUrl: "https://api.deepseek.com",
          apiKey: "sk-test",
          models: { "deepseek-chat": { name: "DeepSeek Chat" } },
        },
      ],
      update: async (next) => {
        updates.push(next)
        current = next
      },
      onOpenEditorNow: () => {
        openEditorCount += 1
      },
      onAddRule: () => undefined,
      onEditRule: () => undefined,
      onRestoreAttribution: () => undefined,
      onAddProvider: () => undefined,
      onEditProvider: () => undefined,
    })

  const findRow = (id: string): SettingsRow => {
    const found = build()
      .flatMap((tab) => tab.rows)
      .find((row) => row.id === id)
    if (found === undefined) throw new Error(`row not found: ${id}`)
    return found
  }

  return {
    copy,
    build,
    findRow,
    updates,
    getCurrent: () => current,
    getOpenEditorCount: () => openEditorCount,
  }
}

describe("buildSettingsTabs (single-window two-pane)", () => {
  test("四个分页完整且通过 auditSettingsTabs 自检", () => {
    for (const locale of ["zh", "en"] as const) {
      const h = makeTabsHarness(DEFAULT_SETTINGS, locale)
      const tabs = h.build()
      expect(tabs.map((tab) => tab.id)).toEqual(["features", "ui", "commitAttribution", "providers"])
      expect(auditSettingsTabs(tabs)).toEqual([])
    }
  })

  test("语言设置使用 select 行，避免写死在 segment 里", () => {
    const h = makeTabsHarness(DEFAULT_SETTINGS, "zh")
    const row = h.findRow("lang")
    expect(row.kind).toBe("select")
    if (row.kind !== "select") return
    expect(row.options.map((opt) => opt.value)).toEqual(["auto", "zh", "en"])
    row.onChange("en")
    expect(h.getCurrent().lang).toBe("en")
  })

  test("计费守护下方内嵌底栏 emoji 图例 NoteRow，解释全部 8 个图标", () => {
    const h = makeTabsHarness(DEFAULT_SETTINGS, "zh")
    const note = h.findRow("note-billing-legend")
    expect(note.kind).toBe("note")
    if (note.kind !== "note") return
    for (const icon of Object.values(h.copy.billing.icons)) {
      expect(note.text).toContain(icon)
    }
  })

  test("父功能关闭时侧栏子项置灰但仍可切换写回", async () => {
    const h = makeTabsHarness({
      ...DEFAULT_SETTINGS,
      scheduling: { ...DEFAULT_SETTINGS.scheduling, enabled: false, showInSidebar: true },
    })
    const row = h.findRow("scheduling.showInSidebar")
    expect(row.kind).toBe("toggle")
    if (row.kind !== "toggle") return
    expect(row.dimmed).toBe(true)
    await row.onToggle()
    expect(h.getCurrent().scheduling.showInSidebar).toBe(false)
  })

  test("时间感知：步进、模式切换与非法间隔/时区校验", async () => {
    const h = makeTabsHarness(DEFAULT_SETTINGS, "zh")

    const intervalRow = h.findRow("time.intervalSeconds")
    expect(intervalRow.kind).toBe("stepper")
    if (intervalRow.kind === "stepper") {
      expect(intervalRow.parse?.("20s")).toBeUndefined()
      const parsed = intervalRow.parse?.("5m")
      expect(parsed).toBe(300)
      if (parsed !== undefined) await intervalRow.onCommit?.(parsed)
      expect(h.getCurrent().time.intervalSeconds).toBe(300)
    }

    const modeRow = h.findRow("time.mode")
    expect(modeRow.kind).toBe("segment")
    if (modeRow.kind === "segment") {
      await modeRow.onChange("steps")
      expect(h.getCurrent().time.mode).toBe("steps")
    }

    const stepsRow = h.findRow("time.intervalSteps")
    expect(stepsRow.kind).toBe("stepper")
    if (stepsRow.kind === "stepper") {
      expect(stepsRow.parse?.("0")).toBeUndefined()
      const parsed = stepsRow.parse?.("5")
      expect(parsed).toBe(5)
      if (parsed !== undefined) await stepsRow.onCommit?.(parsed)
      expect(h.getCurrent().time.intervalSteps).toBe(5)
    }

    const formatRow = h.findRow("time.format")
    if (formatRow.kind === "text") {
      expect(formatRow.validate?.("   ")).toBeDefined()
      await formatRow.onCommit("HH:mm:ss")
      expect(h.getCurrent().time.format).toBe("HH:mm:ss")
    }

    const tzRow = h.findRow("time.timezone")
    if (tzRow.kind === "text") {
      expect(tzRow.validate?.("Not/AZone")).toBe(h.copy.menu.timeInvalidTimezone)
      expect(tzRow.validate?.("Asia/Shanghai")).toBeUndefined()
      await tzRow.onCommit("Asia/Shanghai")
      expect(h.getCurrent().time.timezone).toBe("Asia/Shanghai")
    }
  })

  test("外部编辑器：修改命令、切换提示与立即打开", async () => {
    const h = makeTabsHarness(DEFAULT_SETTINGS, "zh")
    const cmdRow = h.findRow("editor.command")
    if (cmdRow.kind === "text") {
      await cmdRow.onCommit("code --wait")
      expect(h.getCurrent().editor.command).toBe("code --wait")
    }
    const hintRow = h.findRow("editor.showHint")
    if (hintRow.kind === "toggle") {
      await hintRow.onToggle()
      expect(h.getCurrent().editor.showHint).toBe(false)
    }
    const openRow = h.findRow("editor-open-now")
    if (openRow.kind === "action") {
      await openRow.onRun()
      expect(h.getOpenEditorCount()).toBe(1)
    }
  })

  test("提供商分页渲染已有提供商与新增入口", () => {
    const h = makeTabsHarness(DEFAULT_SETTINGS, "zh")
    const providersTab = h.build().find((tab) => tab.id === "providers")
    expect(providersTab).toBeDefined()
    const ids = providersTab?.rows.map((row) => row.id) ?? []
    expect(ids).toContain("provider-item-deepseek")
    expect(ids).toContain("provider-add")
  })

  test("共同提交分页：token 与花费独立开关、币种选择与自定义模板", async () => {
    const h = makeTabsHarness(DEFAULT_SETTINGS, "zh")
    const tokenRow = h.findRow("commitAttribution.showTokenUsage")
    expect(tokenRow.kind).toBe("toggle")
    if (tokenRow.kind === "toggle") {
      expect(tokenRow.value).toBe(true)
      await tokenRow.onToggle()
      expect(h.getCurrent().commitAttribution.showTokenUsage).toBe(false)
      expect(h.getCurrent().commitAttribution.showCost).toBe(true)
    }

    const currencyRow = h.findRow("commitAttribution.costCurrency")
    expect(currencyRow.kind).toBe("select")
    if (currencyRow.kind === "select") {
      expect(currencyRow.dimmed).toBe(false)
      await currencyRow.onChange("CNY")
      expect(h.getCurrent().commitAttribution.costCurrency).toBe("CNY")
    }

    const costRow = h.findRow("commitAttribution.showCost")
    if (costRow.kind === "toggle") {
      await costRow.onToggle()
      expect(h.getCurrent().commitAttribution.showCost).toBe(false)
    }
    const dimmedCurrency = h.findRow("commitAttribution.costCurrency")
    expect(dimmedCurrency.dimmed).toBe(true)

    const tplRow = h.findRow("commitAttribution.usageTemplate")
    expect(tplRow.kind).toBe("text")
    if (tplRow.kind === "text") {
      expect(tplRow.dimmed).toBe(true)
      await tplRow.onCommit("{total_tokens} tokens / {cost}")
      expect(h.getCurrent().commitAttribution.usageTemplate).toBe("{total_tokens} tokens / {cost}")
    }
  })
})
