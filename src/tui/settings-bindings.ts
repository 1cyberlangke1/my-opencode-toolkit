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
export type SettingMenu =
  | "root"
  | "appearance"
  | "features"
  | "sidebar"
  | "notification"
  | "contextStats"
  | "time"
  | "editor"
  | "billingGuard"
  | "commitAttribution"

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
  "billingGuard.enabled": { kind: "menu", menu: "billingGuard" },
  "commitAttribution.enabled": { kind: "menu", menu: "commitAttribution" },
  "commitAttribution.mainEnabled": { kind: "menu", menu: "commitAttribution" },
  "commitAttribution.subagentEnabled": { kind: "menu", menu: "commitAttribution" },
  "commitAttribution.mainTemplate": { kind: "menu", menu: "commitAttribution" },
  "commitAttribution.subagentTemplate": { kind: "menu", menu: "commitAttribution" },
  "commitAttribution.defaultEmail": { kind: "menu", menu: "commitAttribution" },
  "commitAttribution.rules": { kind: "menu", menu: "commitAttribution" },
} as const satisfies Record<SettingLeafPath, SettingUiBinding>
