/**
 * `my-opencode-toolkit` 声明式设置分页构建器。
 *
 * 输入：当前设置、文案、已加载提供商列表与回调。
 * 输出：四大功能域分页（功能 / 界面 / 共同提交 / 提供商）的 `SettingsTab[]`。
 * 预期：
 *   1. 通过 `Record<BoundSettingPath, SettingsRow>` 编译期穷举全部需展示的 `Settings` 叶子路径；
 *      往 `Settings` 新增功能字段且未接入此处时，`tsc --noEmit` 直接失败；
 *   2. 计费守护开关下方内嵌 `NoteRow` 图例，自解释底栏 8 个 emoji 含义；
 *   3. 共同提交规则平铺展示并支持 `K`/`J` 或 `Shift+Up`/`Shift+Down` 原地调整优先级。
 */

import type { Messages } from "../../i18n/index.ts"
import type { CustomProviderConfig } from "../../provider/types.ts"
import type { CoauthorRule } from "../../shared/coauthor.ts"
import type { Lang, Settings, TimeTriggerMode } from "../../shared/settings.ts"
import { formatIntervalSeconds, parseIntervalSeconds } from "../format.ts"
import type { BoundSettingPath } from "../settings-bindings.ts"
import {
  stepInPresets,
  stepLinear,
  type SelectOption,
  type SettingsRow,
  type SettingsTab,
} from "./kit-types.ts"

const TIME_INTERVAL_PRESETS = [30, 60, 120, 300, 600, 900, 1800, 3600] as const
const SESSION_RETENTION_PRESETS = [7, 14, 30, 60, 90, 180, 365] as const

/**
 * 输入：用户输入的原始关键词字符串。
 * 输出：去空白、去空项、大小写不敏感去重后的关键词列表。
 */
export function parseRuleKeywords(raw: string): readonly string[] {
  const keywords: string[] = []
  const seen = new Set<string>()
  for (const part of raw.split(/[,，\s]+/)) {
    const keyword = part.trim()
    if (keyword.length === 0) continue
    const lower = keyword.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    keywords.push(keyword)
  }
  return keywords
}

function languageOptions(copy: Messages): readonly SelectOption<Lang>[] {
  return [
    { value: "auto", label: copy.menu.auto },
    { value: "zh", label: copy.menu.chinese },
    { value: "en", label: copy.menu.english },
  ]
}

function languageDisplay(lang: Lang, copy: Messages): string {
  if (lang === "zh") return copy.menu.chinese
  if (lang === "en") return copy.menu.english
  return copy.menu.auto
}

function isValidTimezone(zone: string): boolean {
  if (zone.length === 0) return true
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone })
    return true
  } catch {
    return false
  }
}

export type BuildToolkitTabsInput = {
  readonly settings: Settings
  readonly copy: Messages
  readonly providers: readonly CustomProviderConfig[]
  readonly update: (next: Settings) => Promise<void>
  readonly onOpenEditorNow: () => void
  readonly onManageSessions?: () => void | Promise<void>
  readonly onAddRule: () => void | Promise<void>
  readonly onEditRule: (index: number, rule: CoauthorRule) => void | Promise<void>
  readonly onRestoreAttribution: () => void | Promise<void>
  readonly onAddProvider: () => void | Promise<void>
  readonly onEditProvider: (provider: CustomProviderConfig) => void | Promise<void>
}

export function buildSettingsTabs(input: BuildToolkitTabsInput): readonly SettingsTab[] {
  const { settings, copy, providers, update } = input
  const rules = settings.commitAttribution.rules

  // 编译期穷举映射：Settings 新增功能字段并认领为 menu 后，若此处漏写直接编译失败。
  const rowByPath: Record<BoundSettingPath, SettingsRow> = {
    "scheduling.enabled": {
      kind: "toggle",
      id: "scheduling.enabled",
      label: copy.menu.scheduling,
      value: settings.scheduling.enabled,
      onToggle: () =>
        update({
          ...settings,
          scheduling: { ...settings.scheduling, enabled: !settings.scheduling.enabled },
        }),
    },
    "time.enabled": {
      kind: "toggle",
      id: "time.enabled",
      label: copy.menu.time,
      value: settings.time.enabled,
      onToggle: () =>
        update({
          ...settings,
          time: { ...settings.time, enabled: !settings.time.enabled },
        }),
    },
    "time.mode": {
      kind: "segment",
      id: "time.mode",
      label: copy.menu.timeMode,
      indent: 1,
      dimmed: !settings.time.enabled,
      value: settings.time.mode,
      options: [
        { value: "interval", label: copy.menu.timeModeInterval },
        { value: "steps", label: copy.menu.timeModeSteps },
      ],
      onChange: (next) =>
        update({
          ...settings,
          time: { ...settings.time, mode: next as TimeTriggerMode },
        }),
    },
    "time.intervalSeconds": {
      kind: "stepper",
      id: "time.intervalSeconds",
      label: copy.menu.timeSecondsLabel,
      indent: 1,
      dimmed: !settings.time.enabled || settings.time.mode !== "interval",
      display: formatIntervalSeconds(settings.time.intervalSeconds),
      initialEdit: formatIntervalSeconds(settings.time.intervalSeconds),
      placeholder: "5m",
      onStep: (delta) => {
        const next = stepInPresets(TIME_INTERVAL_PRESETS, settings.time.intervalSeconds, delta)
        return update({ ...settings, time: { ...settings.time, intervalSeconds: next } })
      },
      parse: (raw) => parseIntervalSeconds(raw),
      onCommit: (next) =>
        update({ ...settings, time: { ...settings.time, intervalSeconds: next } }),
    },
    "time.intervalSteps": {
      kind: "stepper",
      id: "time.intervalSteps",
      label: copy.menu.timeStepsLabel,
      indent: 1,
      dimmed: !settings.time.enabled || settings.time.mode !== "steps",
      display: copy.menu.timeStepsSuffix(settings.time.intervalSteps),
      initialEdit: settings.time.intervalSteps.toString(),
      placeholder: "3",
      onStep: (delta) => {
        const next = stepLinear(settings.time.intervalSteps, delta, 1, 1, 100)
        return update({ ...settings, time: { ...settings.time, intervalSteps: next } })
      },
      parse: (raw) => {
        const trimmed = raw.trim()
        if (!/^\d+$/.test(trimmed)) return undefined
        const num = Number.parseInt(trimmed, 10)
        return Number.isSafeInteger(num) && num >= 1 && num <= 100 ? num : undefined
      },
      onCommit: (next) =>
        update({ ...settings, time: { ...settings.time, intervalSteps: next } }),
    },
    "time.format": {
      kind: "text",
      id: "time.format",
      label: copy.menu.timeFormat,
      indent: 1,
      dimmed: !settings.time.enabled,
      display: settings.time.format,
      initialEdit: settings.time.format,
      placeholder: "YYYY-MM-DD HH:mm:ss",
      validate: (raw) => (raw.trim().length === 0 ? "empty" : undefined),
      onCommit: (raw) =>
        update({ ...settings, time: { ...settings.time, format: raw.trim() } }),
    },
    "time.timezone": {
      kind: "text",
      id: "time.timezone",
      label: copy.menu.timeTimezone,
      indent: 1,
      isLastChild: true,
      dimmed: !settings.time.enabled,
      display: settings.time.timezone.length > 0 ? settings.time.timezone : copy.menu.auto,
      initialEdit: settings.time.timezone,
      placeholder: "Asia/Shanghai",
      validate: (raw) =>
        isValidTimezone(raw.trim()) ? undefined : copy.menu.timeInvalidTimezone,
      onCommit: (raw) =>
        update({ ...settings, time: { ...settings.time, timezone: raw.trim() } }),
    },
    "notification.enabled": {
      kind: "toggle",
      id: "notification.enabled",
      label: copy.menu.notifications,
      value: settings.notification.enabled,
      onToggle: () =>
        update({
          ...settings,
          notification: { ...settings.notification, enabled: !settings.notification.enabled },
        }),
    },
    "notification.onComplete": {
      kind: "toggle",
      id: "notification.onComplete",
      label: copy.menu.onComplete,
      indent: 1,
      dimmed: !settings.notification.enabled,
      value: settings.notification.onComplete,
      onToggle: () =>
        update({
          ...settings,
          notification: {
            ...settings.notification,
            onComplete: !settings.notification.onComplete,
          },
        }),
    },
    "notification.onQuestion": {
      kind: "toggle",
      id: "notification.onQuestion",
      label: copy.menu.onQuestion,
      indent: 1,
      dimmed: !settings.notification.enabled,
      value: settings.notification.onQuestion,
      onToggle: () =>
        update({
          ...settings,
          notification: {
            ...settings.notification,
            onQuestion: !settings.notification.onQuestion,
          },
        }),
    },
    "notification.onPermission": {
      kind: "toggle",
      id: "notification.onPermission",
      label: copy.menu.onPermission,
      indent: 1,
      dimmed: !settings.notification.enabled,
      value: settings.notification.onPermission,
      onToggle: () =>
        update({
          ...settings,
          notification: {
            ...settings.notification,
            onPermission: !settings.notification.onPermission,
          },
        }),
    },
    "notification.onlyMainSession": {
      kind: "toggle",
      id: "notification.onlyMainSession",
      label: copy.menu.onlyMainSession,
      indent: 1,
      isLastChild: true,
      dimmed: !settings.notification.enabled,
      value: settings.notification.onlyMainSession,
      onToggle: () =>
        update({
          ...settings,
          notification: {
            ...settings.notification,
            onlyMainSession: !settings.notification.onlyMainSession,
          },
        }),
    },
    "editor.enabled": {
      kind: "toggle",
      id: "editor.enabled",
      label: copy.menu.editor,
      value: settings.editor.enabled,
      onToggle: () =>
        update({
          ...settings,
          editor: { ...settings.editor, enabled: !settings.editor.enabled },
        }),
    },
    "editor.command": {
      kind: "text",
      id: "editor.command",
      label: copy.menu.editorCommand,
      indent: 1,
      dimmed: !settings.editor.enabled,
      display: settings.editor.command.length > 0 ? settings.editor.command : copy.menu.auto,
      initialEdit: settings.editor.command,
      placeholder: "notepad",
      onCommit: (raw) =>
        update({ ...settings, editor: { ...settings.editor, command: raw.trim() } }),
    },
    "editor.showHint": {
      kind: "toggle",
      id: "editor.showHint",
      label: copy.menu.editorShowHint,
      indent: 1,
      dimmed: !settings.editor.enabled,
      value: settings.editor.showHint,
      onToggle: () =>
        update({
          ...settings,
          editor: { ...settings.editor, showHint: !settings.editor.showHint },
        }),
    },
    "goal.enabled": {
      kind: "toggle",
      id: "goal.enabled",
      label: `${copy.menu.goal}${copy.menu.deprecatedSuffix}`,
      value: settings.goal.enabled,
      onToggle: () =>
        update({
          ...settings,
          goal: { ...settings.goal, enabled: !settings.goal.enabled },
        }),
    },
    lang: {
      kind: "select",
      id: "lang",
      label: copy.menu.language,
      value: settings.lang,
      display: languageDisplay(settings.lang, copy),
      options: languageOptions(copy),
      onChange: (next) => update({ ...settings, lang: next as Lang }),
    },
    "scheduling.showInSidebar": {
      kind: "toggle",
      id: "scheduling.showInSidebar",
      label: copy.menu.scheduling,
      dimmed: !settings.scheduling.enabled,
      value: settings.scheduling.showInSidebar,
      onToggle: () =>
        update({
          ...settings,
          scheduling: {
            ...settings.scheduling,
            showInSidebar: !settings.scheduling.showInSidebar,
          },
        }),
    },
    "sidebar.showTools": {
      kind: "toggle",
      id: "sidebar.showTools",
      label: copy.menu.showTools,
      value: settings.sidebar.showTools,
      onToggle: () =>
        update({
          ...settings,
          sidebar: { ...settings.sidebar, showTools: !settings.sidebar.showTools },
        }),
    },
    "sidebar.showSubagents": {
      kind: "toggle",
      id: "sidebar.showSubagents",
      label: copy.menu.showSubagents,
      value: settings.sidebar.showSubagents,
      onToggle: () =>
        update({
          ...settings,
          sidebar: { ...settings.sidebar, showSubagents: !settings.sidebar.showSubagents },
        }),
    },
    "goal.showInSidebar": {
      kind: "toggle",
      id: "goal.showInSidebar",
      label: `${copy.menu.goal}${copy.menu.deprecatedSuffix}`,
      dimmed: !settings.goal.enabled,
      value: settings.goal.showInSidebar,
      onToggle: () =>
        update({
          ...settings,
          goal: { ...settings.goal, showInSidebar: !settings.goal.showInSidebar },
        }),
    },
    "contextStats.enabled": {
      kind: "toggle",
      id: "contextStats.enabled",
      label: copy.menu.contextStats,
      value: settings.contextStats.enabled,
      onToggle: () =>
        update({
          ...settings,
          contextStats: { ...settings.contextStats, enabled: !settings.contextStats.enabled },
        }),
    },
    "contextStats.showInput": {
      kind: "toggle",
      id: "contextStats.showInput",
      label: copy.menu.showInput,
      indent: 1,
      dimmed: !settings.contextStats.enabled,
      value: settings.contextStats.showInput,
      onToggle: () =>
        update({
          ...settings,
          contextStats: {
            ...settings.contextStats,
            showInput: !settings.contextStats.showInput,
          },
        }),
    },
    "contextStats.showOutput": {
      kind: "toggle",
      id: "contextStats.showOutput",
      label: copy.menu.showOutput,
      indent: 1,
      dimmed: !settings.contextStats.enabled,
      value: settings.contextStats.showOutput,
      onToggle: () =>
        update({
          ...settings,
          contextStats: {
            ...settings.contextStats,
            showOutput: !settings.contextStats.showOutput,
          },
        }),
    },
    "contextStats.showCache": {
      kind: "toggle",
      id: "contextStats.showCache",
      label: copy.menu.showCache,
      indent: 1,
      dimmed: !settings.contextStats.enabled,
      value: settings.contextStats.showCache,
      onToggle: () =>
        update({
          ...settings,
          contextStats: {
            ...settings.contextStats,
            showCache: !settings.contextStats.showCache,
          },
        }),
    },
    "contextStats.showHitRate": {
      kind: "toggle",
      id: "contextStats.showHitRate",
      label: copy.menu.showHitRate,
      indent: 1,
      isLastChild: true,
      dimmed: !settings.contextStats.enabled,
      value: settings.contextStats.showHitRate,
      onToggle: () =>
        update({
          ...settings,
          contextStats: {
            ...settings.contextStats,
            showHitRate: !settings.contextStats.showHitRate,
          },
        }),
    },
    "billingGuard.enabled": {
      kind: "toggle",
      id: "billingGuard.enabled",
      label: copy.menu.billingGuard,
      value: settings.billingGuard.enabled,
      onToggle: () =>
        update({
          ...settings,
          billingGuard: { enabled: !settings.billingGuard.enabled },
        }),
    },
    "commitAttribution.enabled": {
      kind: "toggle",
      id: "commitAttribution.enabled",
      label: copy.menu.commitAttribution,
      value: settings.commitAttribution.enabled,
      onToggle: () =>
        update({
          ...settings,
          commitAttribution: {
            ...settings.commitAttribution,
            enabled: !settings.commitAttribution.enabled,
          },
        }),
    },
    "commitAttribution.mainEnabled": {
      kind: "toggle",
      id: "commitAttribution.mainEnabled",
      label: copy.menu.commitAttributionMainEnabled,
      indent: 1,
      dimmed: !settings.commitAttribution.enabled,
      value: settings.commitAttribution.mainEnabled,
      onToggle: () =>
        update({
          ...settings,
          commitAttribution: {
            ...settings.commitAttribution,
            mainEnabled: !settings.commitAttribution.mainEnabled,
          },
        }),
    },
    "commitAttribution.subagentEnabled": {
      kind: "toggle",
      id: "commitAttribution.subagentEnabled",
      label: copy.menu.commitAttributionSubagentEnabled,
      indent: 1,
      dimmed: !settings.commitAttribution.enabled,
      value: settings.commitAttribution.subagentEnabled,
      onToggle: () =>
        update({
          ...settings,
          commitAttribution: {
            ...settings.commitAttribution,
            subagentEnabled: !settings.commitAttribution.subagentEnabled,
          },
        }),
    },
    "commitAttribution.defaultEmail": {
      kind: "text",
      id: "commitAttribution.defaultEmail",
      label: copy.menu.commitAttributionDefaultEmail,
      indent: 1,
      dimmed: !settings.commitAttribution.enabled,
      display:
        settings.commitAttribution.defaultEmail.length > 0
          ? settings.commitAttribution.defaultEmail
          : copy.menu.off,
      initialEdit: settings.commitAttribution.defaultEmail,
      placeholder: "bot@users.noreply.github.com",
      onCommit: (raw) =>
        update({
          ...settings,
          commitAttribution: {
            ...settings.commitAttribution,
            defaultEmail: raw.trim(),
          },
        }),
    },
    "commitAttribution.mainTemplate": {
      kind: "text",
      id: "commitAttribution.mainTemplate",
      label: copy.menu.commitAttributionMainTemplate,
      indent: 1,
      dimmed: !settings.commitAttribution.enabled,
      display: settings.commitAttribution.mainTemplate,
      initialEdit: settings.commitAttribution.mainTemplate,
      validate: (raw) => (raw.trim().length === 0 ? "empty" : undefined),
      onCommit: (raw) =>
        update({
          ...settings,
          commitAttribution: {
            ...settings.commitAttribution,
            mainTemplate: raw.trim(),
          },
        }),
    },
    "commitAttribution.subagentTemplate": {
      kind: "text",
      id: "commitAttribution.subagentTemplate",
      label: copy.menu.commitAttributionSubagentTemplate,
      indent: 1,
      isLastChild: true,
      dimmed: !settings.commitAttribution.enabled,
      display: settings.commitAttribution.subagentTemplate,
      initialEdit: settings.commitAttribution.subagentTemplate,
      validate: (raw) => (raw.trim().length === 0 ? "empty" : undefined),
      onCommit: (raw) =>
        update({
          ...settings,
          commitAttribution: {
            ...settings.commitAttribution,
            subagentTemplate: raw.trim(),
          },
        }),
    },
    "commitAttribution.rules": {
      kind: "action",
      id: "commitAttribution.rules",
      label: `+ ${copy.menu.commitAttributionRuleAdd}`,
      dimmed: !settings.commitAttribution.enabled,
      onRun: input.onAddRule,
    },
    "sessionCleanup.enabled": {
      kind: "toggle",
      id: "sessionCleanup.enabled",
      label: copy.menu.sessionCleanup,
      value: settings.sessionCleanup.enabled,
      onToggle: () =>
        update({
          ...settings,
          sessionCleanup: {
            ...settings.sessionCleanup,
            enabled: !settings.sessionCleanup.enabled,
          },
        }),
    },
    "sessionCleanup.retentionDays": {
      kind: "stepper",
      id: "sessionCleanup.retentionDays",
      label: copy.menu.sessionCleanupRetentionDays,
      indent: 1,
      dimmed: !settings.sessionCleanup.enabled,
      display: copy.menu.sessionCleanupDaysSuffix(settings.sessionCleanup.retentionDays),
      initialEdit: settings.sessionCleanup.retentionDays.toString(),
      placeholder: "30",
      onStep: (delta) => {
        const next = stepInPresets(SESSION_RETENTION_PRESETS, settings.sessionCleanup.retentionDays, delta)
        return update({
          ...settings,
          sessionCleanup: { ...settings.sessionCleanup, retentionDays: next },
        })
      },
      parse: (raw) => {
        const trimmed = raw.trim().replace(/d$/i, "")
        if (!/^\d+$/.test(trimmed)) return undefined
        const num = Number.parseInt(trimmed, 10)
        return Number.isSafeInteger(num) && num >= 1 && num <= 365 ? num : undefined
      },
      onCommit: (next) =>
        update({
          ...settings,
          sessionCleanup: { ...settings.sessionCleanup, retentionDays: next },
        }),
    },
  }

  const ruleRows: readonly SettingsRow[] = rules.map((rule, index) => ({
    kind: "action",
    id: `commitAttribution-rule-${index.toString()}`,
    label: `${(index + 1).toString()}. ${rule.keywords.join(", ")}`,
    dimmed: !settings.commitAttribution.enabled,
    onRun: () => input.onEditRule(index, rule),
  }))

  const providerRows: readonly SettingsRow[] = [
    {
      kind: "action",
      id: "provider-add",
      label: copy.provider.addProvider,
      onRun: input.onAddProvider,
    },
    ...providers.map((provider): SettingsRow => ({
      kind: "action",
      id: `provider-${provider.id}`,
      label: provider.name && provider.name.length > 0 ? provider.name : provider.id,
      detail: copy.provider.modelsCount(Object.keys(provider.models).length),
      onRun: () => input.onEditProvider(provider),
    })),
  ]

  return [
    {
      id: "features",
      label: copy.menu.tabFeatures,
      rows: [
        rowByPath["scheduling.enabled"],
        rowByPath["time.enabled"],
        rowByPath["time.mode"],
        rowByPath["time.intervalSeconds"],
        rowByPath["time.intervalSteps"],
        rowByPath["time.format"],
        rowByPath["time.timezone"],
        rowByPath["notification.enabled"],
        rowByPath["notification.onComplete"],
        rowByPath["notification.onQuestion"],
        rowByPath["notification.onPermission"],
        rowByPath["notification.onlyMainSession"],
        rowByPath["editor.enabled"],
        rowByPath["editor.command"],
        rowByPath["editor.showHint"],
        {
          kind: "action",
          id: "editor-open-now",
          label: copy.menu.editorOpenNow,
          indent: 1,
          isLastChild: true,
          dimmed: !settings.editor.enabled,
          onRun: input.onOpenEditorNow,
        },
        rowByPath["sessionCleanup.enabled"],
        rowByPath["sessionCleanup.retentionDays"],
        {
          kind: "action",
          id: "sessions-manage-now",
          label: copy.menu.sessionCleanupManageNow,
          indent: 1,
          isLastChild: true,
          onRun: () => input.onManageSessions?.(),
        },
        rowByPath["goal.enabled"],
      ],
    },
    {
      id: "ui",
      label: copy.menu.tabUi,
      rows: [
        rowByPath.lang,
        { kind: "header", id: "header-sidebar", label: copy.menu.sidebar },
        rowByPath["scheduling.showInSidebar"],
        rowByPath["sidebar.showTools"],
        rowByPath["sidebar.showSubagents"],
        rowByPath["goal.showInSidebar"],
        { kind: "header", id: "header-footer", label: copy.menu.footerHeader },
        rowByPath["contextStats.enabled"],
        rowByPath["contextStats.showInput"],
        rowByPath["contextStats.showOutput"],
        rowByPath["contextStats.showCache"],
        rowByPath["contextStats.showHitRate"],
        rowByPath["billingGuard.enabled"],
        {
          kind: "note",
          id: "note-billing-legend",
          text: copy.menu.billingLegend,
          indent: 1,
          dimmed: !settings.billingGuard.enabled,
        },
      ],
    },
    {
      id: "commitAttribution",
      label: copy.menu.tabCommit,
      rows: [
        rowByPath["commitAttribution.enabled"],
        rowByPath["commitAttribution.mainEnabled"],
        rowByPath["commitAttribution.subagentEnabled"],
        rowByPath["commitAttribution.defaultEmail"],
        rowByPath["commitAttribution.mainTemplate"],
        rowByPath["commitAttribution.subagentTemplate"],
        {
          kind: "note",
          id: "note-commit-template-hint",
          text: copy.menu.commitAttributionTemplateHint,
          indent: 1,
          dimmed: !settings.commitAttribution.enabled,
        },
        { kind: "header", id: "header-rules", label: copy.menu.commitAttributionRules },
        ...ruleRows,
        rowByPath["commitAttribution.rules"],
        {
          kind: "action",
          id: "commitAttribution-restore",
          label: copy.menu.commitAttributionRestoreDefaults,
          onRun: input.onRestoreAttribution,
        },
      ],
    },
    {
      id: "providers",
      label: copy.menu.tabProviders,
      rows: providerRows,
    },
  ]
}
