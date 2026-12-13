import type { Context, DialogSelectOption } from "@opencode/plugin/tui/context"

import type { Messages } from "../i18n/index.ts"
import { openProviderMenu } from "./provider-menu.ts"
import type { BillingGuardPlacement, Lang, Settings } from "../shared/settings.ts"
import type { RpcCallOptions, ToolkitRpcClient } from "../shared/rpc.ts"
import type { UpdateCheckResult } from "../shared/update.ts"
import { updateEntryState } from "./update-entry.ts"
import { createUpdateMenu } from "./update-menu.tsx"
import { createChooseEditor } from "./settings-editor-menu.ts"
import { createChooseTime } from "./settings-time-menu.ts"

export { SETTING_UI_BINDINGS } from "./settings-bindings.ts"
export type { LeafPaths, SettingLeafPath, SettingUiBinding } from "./settings-bindings.ts"

/** 主菜单条目。 */
type MenuChoice = "features" | "appearance" | "update"

/** 功能子菜单条目。 */
type FeatureChoice = "goal" | "scheduling" | "time" | "notifications" | "editor" | "provider"


/** 界面子菜单条目。 */
type AppearanceChoice = "language" | "sidebar" | "contextStats" | "billingGuard"

/** 计费守护子菜单条目。 */
type BillingGuardChoice = "enabled" | "placement"


/** 侧栏子菜单条目：全部侧栏配置集中在这里（目标已弃用移至最下方）。 */
type SidebarChoice =
  | "scheduling.showInSidebar"
  | "showTools"
  | "showSubagents"
  | "goal.showInSidebar"

/** 上下文统计子菜单条目。 */
type ContextStatsChoice = "enabled" | "showInput" | "showOutput" | "showCache" | "showHitRate"

/** 通知子菜单条目。 */
type NotificationChoice = "enabled" | "onComplete" | "onQuestion" | "onPermission" | "onlyMainSession"

/**
 * 输入：菜单选项列表。
 * 输出：每项非空 `footer` 用 `" · "` 拼接的字符串（无非空 footer 时为空字符串）。
 * 预期：顺序与选项顺序一致，跳过缺失或空的 `footer`，不修改输入。
 */
export function summarizeOptionFooters(options: readonly { readonly footer?: string | undefined }[]): string {
  const footers: string[] = []
  for (const option of options) {
    if (option.footer !== undefined && option.footer.length > 0) footers.push(option.footer)
  }
  return footers.join(" · ")
}

/**
 * 输入：当前设置与文案。
 * 输出：「功能」子菜单选项列表（顺序：定时任务、时间感知、通知、外部编辑器、提供商、目标）。
 * 预期：各开关项 `footer` 为对应 `enabled` 的开/关文案；提供商项无 `footer`，故不进入主菜单摘要。
 */
export function buildFeatureOptions(current: Settings, text: Messages): readonly DialogSelectOption<FeatureChoice>[] {
  const onOff = (value: boolean): string => (value ? text.menu.on : text.menu.off)
  return [
    { title: text.menu.scheduling, value: "scheduling", footer: onOff(current.scheduling.enabled) },
    { title: text.menu.time, value: "time", footer: onOff(current.time.enabled) },
    { title: text.menu.notifications, value: "notifications", footer: onOff(current.notification.enabled) },
    { title: text.menu.editor, value: "editor", footer: onOff(current.editor.enabled) },
    { title: text.provider.menuTitle, value: "provider" },
    {
      title: `${text.menu.goal}${text.menu.deprecatedSuffix}`,
      value: "goal",
      footer: onOff(current.goal.enabled),
    },
  ]
}

/**
 * 输入：当前设置与文案。
 * 输出：「界面」子菜单选项列表（顺序：语言、侧栏、上下文统计）。
 * 预期：语言项 `footer` 为当前语言值，上下文统计项 `footer` 为其开关开/关文案；侧栏项无 `footer`。
 */
export function buildAppearanceOptions(
  current: Settings,
  text: Messages,
): readonly DialogSelectOption<AppearanceChoice>[] {
  const onOff = (value: boolean): string => (value ? text.menu.on : text.menu.off)
  return [
    { title: text.menu.language, value: "language", footer: current.lang },
    { title: text.menu.sidebar, value: "sidebar" },
    { title: text.menu.contextStats, value: "contextStats", footer: onOff(current.contextStats.enabled) },
    { title: text.menu.billingGuard, value: "billingGuard", footer: onOff(current.billingGuard.enabled) },
  ]
}

/** 设置主菜单依赖。 */
export type SettingsMenuDeps = {
  readonly context: Context
  readonly settings: () => Settings
  readonly update: (next: Settings) => Promise<void>
  readonly copy: () => Messages
  readonly rpc: ToolkitRpcClient
  readonly rpcOptions: () => RpcCallOptions
  readonly updateResult: () => UpdateCheckResult | undefined
  readonly setUpdateResult: (result: UpdateCheckResult) => void
}

/**
 * 输入：设置信号、写回函数、文案访问器与 RPC 客户端。
 * 输出：设置主菜单打开函数。
 * 预期：功能 / 界面 / 检查更新三分类循环导航；各子菜单自带循环，取消逐层返回。
 */
export function createSettingsMenu(deps: SettingsMenuDeps): { readonly openMenu: () => Promise<void> } {
  const { context, settings, update, copy, rpc, rpcOptions: callOptions, updateResult, setUpdateResult } = deps

    /** 选择语言并写回。 */
    const chooseLanguage = async (): Promise<void> => {
      const picked = await context.ui.dialog.select<Lang>({
        title: copy().menu.language,
        current: settings().lang,
        options: [
          { title: copy().menu.auto, value: "auto" },
          { title: copy().menu.chinese, value: "zh" },
          { title: copy().menu.english, value: "en" },
        ],
      })
      if (picked === undefined) return
      await update({ ...settings(), lang: picked })
    }

    const onOff = (value: boolean): string => (value ? copy().menu.on : copy().menu.off)

    /** 目标子菜单：只留功能开关（侧栏显示在「界面 → 侧栏」）。 */
    const chooseFeature = async (key: "goal" | "scheduling"): Promise<void> => {
      for (;;) {
        const current = settings()
        const text = copy()
        const choice = await context.ui.dialog.select<"enabled">({
          title:
            key === "goal" ? `${text.menu.goal}${text.menu.deprecatedSuffix}` : text.menu.scheduling,
          options: [
            { title: text.menu.function, value: "enabled", footer: onOff(current[key].enabled) },
          ],
        })
        if (choice === undefined) return
        await update(
          key === "goal"
            ? { ...current, goal: { ...current.goal, enabled: !current.goal.enabled } }
            : { ...current, scheduling: { ...current.scheduling, enabled: !current.scheduling.enabled } },
        )
      }
    }

    /** 目标子菜单：只留功能开关。 */
    const chooseGoal = (): Promise<void> => chooseFeature("goal")

    /** 定时任务子菜单：只留功能开关。 */
    const chooseScheduling = (): Promise<void> => chooseFeature("scheduling")

    /** 侧栏显示子菜单：目标/定时/工具/子代理全部侧栏配置集中这里。 */
    const chooseSidebar = async (): Promise<void> => {
      for (;;) {
        const current = settings()
        const text = copy()
        const choice = await context.ui.dialog.select<SidebarChoice>({
          title: text.menu.sidebar,
          options: [
            {
              title: text.menu.scheduling,
              value: "scheduling.showInSidebar",
              footer: `${onOff(current.scheduling.showInSidebar)}${current.scheduling.enabled ? "" : text.menu.inactiveSuffix}`,
            },
            { title: text.menu.showTools, value: "showTools", footer: onOff(current.sidebar.showTools) },
            { title: text.menu.showSubagents, value: "showSubagents", footer: onOff(current.sidebar.showSubagents) },
            {
              title: text.menu.goal,
              value: "goal.showInSidebar",
              footer: `${onOff(current.goal.showInSidebar)}${current.goal.enabled ? "" : text.menu.inactiveSuffix}`,
            },
          ],
        })
        if (choice === undefined) return
        // 功能关闭时配置仍可见可改可保存，只是渲染不生效（inactiveSuffix 提示）。
        await update(
          choice === "goal.showInSidebar"
            ? { ...current, goal: { ...current.goal, showInSidebar: !current.goal.showInSidebar } }
            : choice === "scheduling.showInSidebar"
              ? { ...current, scheduling: { ...current.scheduling, showInSidebar: !current.scheduling.showInSidebar } }
              : { ...current, sidebar: { ...current.sidebar, [choice]: !current.sidebar[choice] } },
        )
      }
    }

    /** 底部上下文统计子菜单。 */
    const chooseContextStats = async (): Promise<void> => {
      for (;;) {
        const current = settings()
        const text = copy()
        const choice = await context.ui.dialog.select<ContextStatsChoice>({
          title: text.menu.contextStats,
          options: [
            { title: text.menu.showLine, value: "enabled", footer: onOff(current.contextStats.enabled) },
            { title: text.menu.showInput, value: "showInput", footer: onOff(current.contextStats.showInput) },
            { title: text.menu.showOutput, value: "showOutput", footer: onOff(current.contextStats.showOutput) },
            { title: text.menu.showCache, value: "showCache", footer: onOff(current.contextStats.showCache) },
            { title: text.menu.showHitRate, value: "showHitRate", footer: onOff(current.contextStats.showHitRate) },
          ],
        })
        if (choice === undefined) return
        await update({
          ...current,
          contextStats: { ...current.contextStats, [choice]: !current.contextStats[choice] },
        })
      }
    }

    /** 通知子菜单。 */
    const chooseNotifications = async (): Promise<void> => {
      for (;;) {
        const current = settings()
        const text = copy()
        const choice = await context.ui.dialog.select<NotificationChoice>({
          title: text.menu.notifications,
          options: [
            { title: text.menu.notificationEnabled, value: "enabled", footer: onOff(current.notification.enabled) },
            { title: text.menu.onComplete, value: "onComplete", footer: onOff(current.notification.onComplete) },
            { title: text.menu.onQuestion, value: "onQuestion", footer: onOff(current.notification.onQuestion) },
            { title: text.menu.onPermission, value: "onPermission", footer: onOff(current.notification.onPermission) },
            {
              title: text.menu.onlyMainSession,
              value: "onlyMainSession",
              footer: onOff(current.notification.onlyMainSession),
            },
          ],
        })
        if (choice === undefined) return
        await update({
          ...current,
          notification: { ...current.notification, [choice]: !current.notification[choice] },
        })
      }
    }

    const chooseUpdates = createUpdateMenu(context, copy, { onResult: setUpdateResult })

    /** 外部编辑器子菜单：开关 / 命令编辑 / 底栏提示 / 立即打开。 */
    const chooseEditor = createChooseEditor({ context, settings, update, copy, onOff })

    /** 时间感知子菜单：开关 / 间隔步数 / 格式模板 / 时区。 */
    const chooseTime = createChooseTime({ context, settings, update, copy, onOff })

    /** 主菜单：功能 / 界面 / 检查更新 三分类。 */
    const openMenu = async (): Promise<void> => {
      for (;;) {
        const current = settings()
        const text = copy()
        const featuresFooter = summarizeOptionFooters(buildFeatureOptions(current, text))
        const appearanceFooter = summarizeOptionFooters(buildAppearanceOptions(current, text))

        const choice = await context.ui.dialog.select<MenuChoice>({
          title: text.menu.title,
          options: [
            { title: text.menu.features, value: "features", footer: featuresFooter },
            { title: text.menu.appearance, value: "appearance", footer: appearanceFooter },
            {
              value: "update",
              ...updateEntryState(text, updateResult(), {
                warning: context.theme.text.feedback.warning.base,
                error: context.theme.text.feedback.error.base,
              }),
            },
          ],
        })
        if (choice === undefined) return
        if (choice === "features") {
          await chooseFeatures()
          continue
        }
        if (choice === "appearance") await chooseAppearance()
        else if (await chooseUpdates()) return
      }
    }

    /** 功能子菜单：定时任务 / 时间感知 / 通知 / 外部编辑器 / 目标（已弃用移至最下方）。 */
    const chooseFeatures = async (): Promise<void> => {
      for (;;) {
        const current = settings()
        const text = copy()
        const choice = await context.ui.dialog.select<FeatureChoice>({
          title: text.menu.features,
          options: buildFeatureOptions(current, text),
        })
        if (choice === undefined) return
        if (choice === "scheduling") await chooseScheduling()
        else if (choice === "time") await chooseTime()
        else if (choice === "notifications") await chooseNotifications()
        else if (choice === "editor") await chooseEditor()
        else if (choice === "provider") await openProviderMenu({ context, client: rpc, copy, rpcOptions: callOptions })
        else await chooseGoal()
      }
    }

    /** 计费守护子菜单：开关与摆放位置。 */
    const chooseBillingGuard = async (): Promise<void> => {
      const placementLabel = (placement: BillingGuardPlacement, text: Messages): string => {
        switch (placement) {
          case "auto":
            return text.menu.billingGuardPlacementAuto
          case "sidebar":
            return text.menu.billingGuardPlacementSidebar
          case "footer":
            return text.menu.billingGuardPlacementFooter
          case "both":
            return text.menu.billingGuardPlacementBoth
        }
      }
      for (;;) {
        const current = settings()
        const text = copy()
        const choice = await context.ui.dialog.select<BillingGuardChoice>({
          title: text.menu.billingGuard,
          options: [
            { title: text.menu.function, value: "enabled", footer: onOff(current.billingGuard.enabled) },
            {
              title: text.menu.billingGuardPlacement,
              value: "placement",
              footer: placementLabel(current.billingGuard.placement, text),
            },
          ],
        })
        if (choice === undefined) return
        if (choice === "enabled") {
          await update({
            ...current,
            billingGuard: { ...current.billingGuard, enabled: !current.billingGuard.enabled },
          })
          continue
        }
        const picked = await context.ui.dialog.select<BillingGuardPlacement>({
          title: text.menu.billingGuardPlacement,
          current: current.billingGuard.placement,
          options: [
            { title: text.menu.billingGuardPlacementAuto, value: "auto" },
            { title: text.menu.billingGuardPlacementSidebar, value: "sidebar" },
            { title: text.menu.billingGuardPlacementFooter, value: "footer" },
            { title: text.menu.billingGuardPlacementBoth, value: "both" },
          ],
        })
        if (picked === undefined) continue
        await update({
          ...current,
          billingGuard: { ...current.billingGuard, placement: picked },
        })
      }
    }

    /** 界面子菜单：语言 / 侧栏 / 上下文统计 / 计费守护。 */
    const chooseAppearance = async (): Promise<void> => {
      for (;;) {
        const current = settings()
        const text = copy()
        const choice = await context.ui.dialog.select<AppearanceChoice>({
          title: text.menu.appearance,
          options: buildAppearanceOptions(current, text),
        })
        if (choice === undefined) return
        if (choice === "language") await chooseLanguage()
        else if (choice === "sidebar") await chooseSidebar()
        else if (choice === "contextStats") await chooseContextStats()
        else await chooseBillingGuard()
      }
    }

  return { openMenu }
}
