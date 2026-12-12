import type { Settings } from "../shared/settings.ts"

/**
 * 输入：任意设置对象类型 `T`。
 * 输出：`T` 全部叶子字段的点分路径字面量联合。
 * 预期：嵌套对象继续下探，基本类型（含字符串/数字/布尔联合）为叶子；新增字段自动进入联合。
 */
export type LeafPaths<T> = {
  [K in keyof T & string]: T[K] extends Record<string, unknown> ? `${K}.${LeafPaths<T[K]>}` : K
}[keyof T & string]

/** `Settings` 全部叶子路径联合（编译期穷举）。 */
export type SettingLeafPath = LeafPaths<Settings>

/** 设置叶子所属的 TUI 菜单入口。 */
export type SettingMenu = "root" | "appearance" | "features" | "sidebar" | "notification" | "contextStats" | "time" | "editor"

/**
 * 单个设置叶子的 TUI 绑定。
 * 输入：叶子路径（由认领表键提供）。
 * 输出：二选一——菜单入口，或无菜单入口时的 `ui-state` 理由。
 * 预期：未认领的叶子无法通过 `satisfies Record<SettingLeafPath, ...>` 编译。
 */
export type SettingUiBinding =
  | { readonly kind: "menu"; readonly menu: SettingMenu }
  | { readonly kind: "ui-state"; readonly reason: string }

/**
 * `Settings` 每个叶子字段的 TUI 入口认领表（单源）。
 * 输入：无。
 * 输出：键为全部叶子路径、值为绑定。
 * 预期：往 `Settings` 任意层级加字段未在此认领时，`tsc` 直接报错。
 */
export const SETTING_UI_BINDINGS = {
  lang: { kind: "menu", menu: "appearance" },
  enabled: {
    kind: "ui-state",
    reason: "插件总开关无 TUI 菜单入口，仅由 server 侧配置控制工具注册、注入与通知",
  },
  "notification.enabled": { kind: "menu", menu: "notification" },
  "notification.onComplete": { kind: "menu", menu: "notification" },
  "notification.onQuestion": { kind: "menu", menu: "notification" },
  "notification.onPermission": { kind: "menu", menu: "notification" },
  "notification.onlyMainSession": { kind: "menu", menu: "notification" },
  "goal.enabled": { kind: "menu", menu: "features" },
  "goal.showInSidebar": { kind: "menu", menu: "sidebar" },
  "scheduling.enabled": { kind: "menu", menu: "features" },
  "scheduling.showInSidebar": { kind: "menu", menu: "sidebar" },
  "sidebar.showTools": { kind: "menu", menu: "sidebar" },
  "sidebar.showSubagents": { kind: "menu", menu: "sidebar" },
  "contextStats.enabled": { kind: "menu", menu: "contextStats" },
  "contextStats.showInput": { kind: "menu", menu: "contextStats" },
  "contextStats.showOutput": { kind: "menu", menu: "contextStats" },
  "contextStats.showCache": { kind: "menu", menu: "contextStats" },
  "contextStats.showHitRate": { kind: "menu", menu: "contextStats" },
  "time.enabled": { kind: "menu", menu: "time" },
  "time.mode": { kind: "menu", menu: "time" },
  "time.intervalSeconds": { kind: "menu", menu: "time" },
  "time.intervalSteps": { kind: "menu", menu: "time" },
  "time.format": { kind: "menu", menu: "time" },
  "time.timezone": { kind: "menu", menu: "time" },
  "editor.enabled": { kind: "menu", menu: "editor" },
  "editor.command": { kind: "menu", menu: "editor" },
  "editor.showHint": { kind: "menu", menu: "editor" },
} as const satisfies Record<SettingLeafPath, SettingUiBinding>

/**
 * 功能子菜单各入口的开关叶子映射（上层摘要与子菜单 footer 的单一来源，顺序即摘要顺序）。
 * 输入：功能子菜单条目键。
 * 输出：对应的 `enabled` 叶子路径。
 * 预期：主菜单功能摘要顺序为定时 · 时间 · 通知 · 编辑器 · 目标，新增功能入口须同步在此登记。
 */
export const FEATURE_ENABLED_BY_CHOICE = {
  scheduling: "scheduling.enabled",
  time: "time.enabled",
  notifications: "notification.enabled",
  editor: "editor.enabled",
  goal: "goal.enabled",
} as const satisfies Record<string, SettingLeafPath>

/** 功能子菜单条目键在摘要映射中的键类型。 */
export type FeatureEnabledChoice = keyof typeof FEATURE_ENABLED_BY_CHOICE

/**
 * 输入：设置对象与叶子路径。
 * 输出：该叶子值（路径不存在时为 `undefined`）。
 * 预期：按点分路径逐层读取，不抛异常，不修改输入。
 */
export function getSettingLeafValue(settings: Settings, path: SettingLeafPath): unknown {
  let current: unknown = settings
  for (const part of path.split(".")) {
    if (typeof current !== "object" || current === null) return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

/**
 * 输入：设置对象与布尔叶子路径。
 * 输出：该叶子是否为 `true`。
 * 预期：非布尔/缺失值视为 `false`，供上层摘要与子菜单 footer 共用读取。
 */
export function getBooleanSettingLeaf(settings: Settings, path: SettingLeafPath): boolean {
  return getSettingLeafValue(settings, path) === true
}
