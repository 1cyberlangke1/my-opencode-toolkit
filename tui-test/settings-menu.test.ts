import { describe, expect, test } from "bun:test"

import { resolveMessages } from "../src/i18n/index.ts"
import { DEFAULT_SETTINGS } from "../src/shared/settings.ts"
import { buildAppearanceOptions, buildFeatureOptions, summarizeOptionFooters } from "../src/tui/settings-menu.ts"

describe("buildFeatureOptions + summarizeOptionFooters", () => {
  test("顺序与 footer 与既有功能摘要一致", () => {
    const text = resolveMessages("zh")
    const onOff = (value: boolean): string => (value ? text.menu.on : text.menu.off)
    const options = buildFeatureOptions(DEFAULT_SETTINGS, text)
    expect(options.map((option) => option.value)).toEqual([
      "scheduling",
      "time",
      "notifications",
      "editor",
      "commitAttribution",
      "provider",
      "goal",
    ])
    expect(options.map((option) => option.footer)).toEqual([
      onOff(DEFAULT_SETTINGS.scheduling.enabled),
      onOff(DEFAULT_SETTINGS.time.enabled),
      onOff(DEFAULT_SETTINGS.notification.enabled),
      onOff(DEFAULT_SETTINGS.editor.enabled),
      onOff(DEFAULT_SETTINGS.commitAttribution.enabled),
      undefined,
      onOff(DEFAULT_SETTINGS.goal.enabled),
    ])
    expect(summarizeOptionFooters(options)).toBe(
      [
        onOff(DEFAULT_SETTINGS.scheduling.enabled),
        onOff(DEFAULT_SETTINGS.time.enabled),
        onOff(DEFAULT_SETTINGS.notification.enabled),
        onOff(DEFAULT_SETTINGS.editor.enabled),
        onOff(DEFAULT_SETTINGS.commitAttribution.enabled),
        onOff(DEFAULT_SETTINGS.goal.enabled),
      ].join(" · "),
    )
  })

  test("开关变化时摘要随选项自动变化", () => {
    const text = resolveMessages("en")
    const onOff = (value: boolean): string => (value ? text.menu.on : text.menu.off)
    const modified = {
      ...DEFAULT_SETTINGS,
      scheduling: { ...DEFAULT_SETTINGS.scheduling, enabled: false },
      goal: { ...DEFAULT_SETTINGS.goal, enabled: true },
    }
    expect(summarizeOptionFooters(buildFeatureOptions(modified, text))).toBe(
      [
        onOff(false),
        onOff(modified.time.enabled),
        onOff(modified.notification.enabled),
        onOff(modified.editor.enabled),
        onOff(modified.commitAttribution.enabled),
        onOff(true),
      ].join(" · "),
    )
  })
})

describe("buildAppearanceOptions + summarizeOptionFooters", () => {
  test("顺序与 footer 与既有界面摘要一致", () => {
    const text = resolveMessages("zh")
    const onOff = (value: boolean): string => (value ? text.menu.on : text.menu.off)
    const options = buildAppearanceOptions(DEFAULT_SETTINGS, text)
    expect(options.map((option) => option.value)).toEqual(["language", "sidebar", "contextStats", "billingGuard"])
    expect(options.map((option) => option.footer)).toEqual([
      DEFAULT_SETTINGS.lang,
      undefined,
      onOff(DEFAULT_SETTINGS.contextStats.enabled),
      onOff(DEFAULT_SETTINGS.billingGuard.enabled),
    ])
    expect(summarizeOptionFooters(options)).toBe(
      `${DEFAULT_SETTINGS.lang} · ${onOff(DEFAULT_SETTINGS.contextStats.enabled)} · ${onOff(DEFAULT_SETTINGS.billingGuard.enabled)}`,
    )
  })

  test("语言或上下文统计开关变化时摘要随选项自动变化", () => {
    const text = resolveMessages("en")
    const modified = {
      ...DEFAULT_SETTINGS,
      lang: "en" as const,
      contextStats: { ...DEFAULT_SETTINGS.contextStats, enabled: false },
    }
    expect(summarizeOptionFooters(buildAppearanceOptions(modified, text))).toBe(
      `en · ${text.menu.off} · ${text.menu.on}`,
    )
  })
})

describe("summarizeOptionFooters", () => {
  test("跳过缺失与空 footer，无非空项时为空字符串", () => {
    expect(summarizeOptionFooters([{ footer: "a" }, {}, { footer: "" }, { footer: "b" }])).toBe("a · b")
    expect(summarizeOptionFooters([])).toBe("")
    expect(summarizeOptionFooters([{}, { footer: "" }])).toBe("")
  })
})
