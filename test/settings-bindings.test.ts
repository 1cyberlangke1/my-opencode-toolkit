import { describe, expect, it } from "vitest"

import { resolveMessages } from "../src/i18n/index.ts"
import { DEFAULT_SETTINGS } from "../src/shared/settings.ts"
import { BOUND_SETTING_PATHS, SETTING_UI_BINDINGS } from "../src/tui/settings-bindings.ts"
import { auditSettingsTabs } from "../src/tui/settings/kit-types.ts"
import { buildSettingsTabs } from "../src/tui/settings/tabs.ts"

/**
 * 输入：任意设置值与当前路径前缀。
 * 输出：全部叶子点分路径。
 * 预期：嵌套普通对象继续下探，其余值（基本类型/数组）为叶子；不修改输入。
 */
function collectLeafPaths(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return prefix.length > 0 ? [prefix] : []
  }
  const paths: string[] = []
  for (const [key, child] of Object.entries(value)) {
    const path = prefix.length > 0 ? `${prefix}.${key}` : key
    paths.push(...collectLeafPaths(child, path))
  }
  return paths
}

describe("SETTING_UI_BINDINGS", () => {
  it("穷举认领 DEFAULT_SETTINGS 的全部叶子路径且无多余键", () => {
    const expected = collectLeafPaths(DEFAULT_SETTINGS).sort()
    expect(Object.keys(SETTING_UI_BINDINGS).sort()).toEqual(expected)
  })

  it("每条绑定都有合法形态", () => {
    for (const binding of Object.values(SETTING_UI_BINDINGS)) {
      if (binding.kind === "menu") {
        expect(binding.menu.length).toBeGreaterThan(0)
      } else {
        expect(binding.reason.length).toBeGreaterThan(0)
      }
    }
    expect(SETTING_UI_BINDINGS.enabled.kind).toBe("ui-state")
  })

  it("buildSettingsTabs 覆盖全部 BOUND_SETTING_PATHS 且通过架构自检", () => {
    for (const locale of ["zh", "en"] as const) {
      const copy = resolveMessages(locale)
      const tabs = buildSettingsTabs({
        settings: DEFAULT_SETTINGS,
        copy,
        providers: [],
        update: () => Promise.resolve(),
        onOpenEditorNow: () => undefined,
        onAddRule: () => undefined,
        onEditRule: () => undefined,
        onRestoreAttribution: () => undefined,
        onAddProvider: () => undefined,
        onEditProvider: () => undefined,
      })

      expect(auditSettingsTabs(tabs)).toEqual([])

      const rowIds = new Set(tabs.flatMap((tab) => tab.rows.map((row) => row.id)))
      for (const path of BOUND_SETTING_PATHS) {
        expect(rowIds.has(path)).toBe(true)
      }

      // 计费守护图例必须解释底栏全部 8 个 emoji。
      for (const icon of Object.values(copy.billing.icons)) {
        expect(copy.menu.billingLegend).toContain(icon)
      }
    }
  })
})
