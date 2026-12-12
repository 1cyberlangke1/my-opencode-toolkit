import type { Context } from "@opencode/plugin/tui/context"

import type { Messages } from "../i18n/index.ts"
import { openProviderMenu } from "./provider-menu.ts"
import type { Lang, Settings } from "../shared/settings.ts"
import type { RpcCallOptions, ToolkitRpcClient } from "../shared/rpc.ts"
import type { UpdateCheckResult } from "../shared/update.ts"
import { updateEntryState } from "./update-entry.ts"
import { createUpdateMenu } from "./update-menu.tsx"
import { createChooseEditor } from "./settings-editor-menu.ts"
import { createChooseTime } from "./settings-time-menu.ts"
import { FEATURE_ENABLED_BY_CHOICE, getBooleanSettingLeaf } from "./settings-bindings.ts"

export { SETTING_UI_BINDINGS } from "./settings-bindings.ts"
export type { LeafPaths, SettingLeafPath, SettingUiBinding } from "./settings-bindings.ts"

/** 主菜单条目。 */
type MenuChoice = "features" | "appearance" | "update"

/** 功能子菜单条目。 */
type FeatureChoice = "goal" | "scheduling" | "time" | "notifications" | "editor" | "provider"


/** 界面子菜单条目。 */
type AppearanceChoice = "language" | "sidebar" | "contextStats"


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
        const featuresFooter = Object.values(FEATURE_ENABLED_BY_CHOICE)
          .map((path) => onOff(getBooleanSettingLeaf(current, path)))
          .join(" · ")
        const appearanceFooter = `${current.lang} · ${onOff(current.contextStats.enabled)}`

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
          options: [
            {
              title: text.menu.scheduling,
              value: "scheduling",
              footer: onOff(getBooleanSettingLeaf(current, FEATURE_ENABLED_BY_CHOICE.scheduling)),
            },
            {
              title: text.menu.time,
              value: "time",
              footer: onOff(getBooleanSettingLeaf(current, FEATURE_ENABLED_BY_CHOICE.time)),
            },
            {
              title: text.menu.notifications,
              value: "notifications",
              footer: onOff(getBooleanSettingLeaf(current, FEATURE_ENABLED_BY_CHOICE.notifications)),
            },
            {
              title: text.menu.editor,
              value: "editor",
              footer: onOff(getBooleanSettingLeaf(current, FEATURE_ENABLED_BY_CHOICE.editor)),
            },
            { title: text.provider.menuTitle, value: "provider" },
            {
              title: `${text.menu.goal}${text.menu.deprecatedSuffix}`,
              value: "goal",
              footer: onOff(getBooleanSettingLeaf(current, FEATURE_ENABLED_BY_CHOICE.goal)),
            },
          ],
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

    /** 界面子菜单：语言 / 侧栏 / 上下文统计。 */
    const chooseAppearance = async (): Promise<void> => {
      for (;;) {
        const current = settings()
        const text = copy()
        const choice = await context.ui.dialog.select<AppearanceChoice>({
          title: text.menu.appearance,
          options: [
            { title: text.menu.language, value: "language", footer: current.lang },
            { title: text.menu.sidebar, value: "sidebar" },
            { title: text.menu.contextStats, value: "contextStats", footer: onOff(current.contextStats.enabled) },
          ],
        })
        if (choice === undefined) return
        if (choice === "language") await chooseLanguage()
        else if (choice === "sidebar") await chooseSidebar()
        else await chooseContextStats()
      }
    }

  return { openMenu }
}
