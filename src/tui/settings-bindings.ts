import type { Settings } from "../shared/settings.ts"

/**
 * 输入：任意设置对象类型 `T`。
 * 输出：`T` 全部叶子字段的点分路径字面量联合。
 * 预期：嵌套对象继续下探，基本类型（含数组与联合）为叶子；新增字段自动进入联合。
 */
type LeafPaths<T> = {
  [K in keyof T & string]: T[K] extends readonly unknown[]
    ? K
    : T[K] extends Record<string, unknown>
      ? `${K}.${LeafPaths<T[K]>}`
      : K
}[keyof T & string]

/** `Settings` 全部叶子路径联合（编译期穷举）。 */
type SettingLeafPath = LeafPaths<Settings>

/** 设置叶子所属的 TUI 功能域分页。 */
type SettingMenu = "features" | "ui" | "commitAttribution"

/**
 * 单个设置叶子的 TUI 绑定。
 * 输入：叶子路径（由认领表键提供）。
 * 输出：二选一——功能域分页入口，或无菜单入口时的 `ui-state` 理由。
 * 预期：未认领的叶子无法通过 `satisfies Record<SettingLeafPath, ...>` 编译。
 */
type SettingUiBinding =
  | { readonly kind: "menu"; readonly menu: SettingMenu }
  | { readonly kind: "ui-state"; readonly reason: string }

/**
 * `Settings` 每个叶子字段的 TUI 入口认领表（单一事实源）。
 * 输入：无。
 * 输出：键为全部叶子路径、值为绑定。
 * 预期：往 `Settings` 任意层级加字段未在此认领时，`tsc` 直接报错；
 *       认领为 `kind: "menu"` 后会自动进入 `BoundSettingPath`，逼迫 `tabs.ts` 补齐 TUI 行。
 */
export const SETTING_UI_BINDINGS = {
  lang: { kind: "menu", menu: "ui" },
  enabled: {
    kind: "ui-state",
    reason: "插件总开关无 TUI 菜单入口，仅由 server 侧配置控制工具注册、注入与通知",
  },
  "notification.enabled": { kind: "menu", menu: "features" },
  "notification.onComplete": { kind: "menu", menu: "features" },
  "notification.onQuestion": { kind: "menu", menu: "features" },
  "notification.onPermission": { kind: "menu", menu: "features" },
  "notification.onlyMainSession": { kind: "menu", menu: "features" },
  "scheduling.enabled": { kind: "menu", menu: "features" },
  "scheduling.showInSidebar": { kind: "menu", menu: "ui" },
  "sidebar.showTools": { kind: "menu", menu: "ui" },
  "sidebar.showSubagents": { kind: "menu", menu: "ui" },
  "contextStats.enabled": { kind: "menu", menu: "ui" },
  "contextStats.showInput": { kind: "menu", menu: "ui" },
  "contextStats.showOutput": { kind: "menu", menu: "ui" },
  "contextStats.showCache": { kind: "menu", menu: "ui" },
  "contextStats.showHitRate": { kind: "menu", menu: "ui" },
  "time.enabled": { kind: "menu", menu: "features" },
  "time.mode": { kind: "menu", menu: "features" },
  "time.intervalSeconds": { kind: "menu", menu: "features" },
  "time.intervalSteps": { kind: "menu", menu: "features" },
  "time.format": { kind: "menu", menu: "features" },
  "time.timezone": { kind: "menu", menu: "features" },
  "editor.enabled": { kind: "menu", menu: "features" },
  "editor.command": { kind: "menu", menu: "features" },
  "editor.showHint": { kind: "menu", menu: "features" },
  "billingGuard.enabled": { kind: "menu", menu: "ui" },
  "commitAttribution.enabled": { kind: "menu", menu: "commitAttribution" },
  "commitAttribution.mainEnabled": { kind: "menu", menu: "commitAttribution" },
  "commitAttribution.subagentEnabled": { kind: "menu", menu: "commitAttribution" },
  "commitAttribution.includeSwitchedModels": { kind: "menu", menu: "commitAttribution" },
  "commitAttribution.mainTemplate": { kind: "menu", menu: "commitAttribution" },
  "commitAttribution.subagentTemplate": { kind: "menu", menu: "commitAttribution" },
  "commitAttribution.showTokenUsage": { kind: "menu", menu: "commitAttribution" },
  "commitAttribution.showCost": { kind: "menu", menu: "commitAttribution" },
  "commitAttribution.costCurrency": { kind: "menu", menu: "commitAttribution" },
  "commitAttribution.usageTemplate": { kind: "menu", menu: "commitAttribution" },
  "commitAttribution.defaultEmail": { kind: "menu", menu: "commitAttribution" },
  "commitAttribution.rules": { kind: "menu", menu: "commitAttribution" },
  "sessionCleanup.enabled": { kind: "menu", menu: "features" },
  "sessionCleanup.retentionDays": { kind: "menu", menu: "features" },
  "sessionCleanup.showInSidebar": { kind: "menu", menu: "ui" },
  "subagentModelGuard.enabled": { kind: "menu", menu: "features" },
  "subagentModelGuard.allowedModels": { kind: "menu", menu: "features" },
  "subagentModelGuard.pruneUnavailableModels": { kind: "menu", menu: "features" },
  "quota.displayMode": { kind: "menu", menu: "ui" },
  "quota.disabledPlans": { kind: "menu", menu: "ui" },
} as const satisfies Record<SettingLeafPath, SettingUiBinding>

/** 编译期自动推导的全部需渲染 TUI 行的设置路径联合。 */
export type BoundSettingPath = {
  [K in SettingLeafPath]: (typeof SETTING_UI_BINDINGS)[K] extends { readonly kind: "menu" } ? K : never
}[SettingLeafPath]

/** 运行时从 `SETTING_UI_BINDINGS` 自动推导的全部菜单绑定路径。 */
export const BOUND_SETTING_PATHS: readonly BoundSettingPath[] = (
  Object.entries(SETTING_UI_BINDINGS) as readonly (readonly [SettingLeafPath, SettingUiBinding])[]
)
  .filter(([, binding]) => binding.kind === "menu")
  .map(([path]) => path as BoundSettingPath)
