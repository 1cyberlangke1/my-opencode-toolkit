import { describe, expect, it } from "vitest"

import { DEFAULT_SETTINGS } from "../src/shared/settings.ts"
import {
  FEATURE_ENABLED_BY_CHOICE,
  SETTING_UI_BINDINGS,
  getBooleanSettingLeaf,
} from "../src/tui/settings-bindings.ts"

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

  it("功能摘要路径顺序与既有 footer 顺序一致且均可读为布尔", () => {
    expect(Object.values(FEATURE_ENABLED_BY_CHOICE)).toEqual([
      "scheduling.enabled",
      "time.enabled",
      "notification.enabled",
      "editor.enabled",
      "goal.enabled",
    ])
    for (const path of Object.values(FEATURE_ENABLED_BY_CHOICE)) {
      expect(typeof getBooleanSettingLeaf(DEFAULT_SETTINGS, path)).toBe("boolean")
    }
    expect(getBooleanSettingLeaf(DEFAULT_SETTINGS, "scheduling.enabled")).toBe(true)
    expect(getBooleanSettingLeaf(DEFAULT_SETTINGS, "goal.enabled")).toBe(false)
  })
})
