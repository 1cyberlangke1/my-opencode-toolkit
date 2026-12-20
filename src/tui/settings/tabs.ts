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

function parseBoundedInt(raw: string, min: number, max: number, stripSuffix?: RegExp): number | undefined {
  const cleaned = stripSuffix ? raw.trim().replace(stripSuffix, "") : raw.trim()
  if (!/^\d+$/.test(cleaned)) return undefined
  const num = Number.parseInt(cleaned, 10)
  return Number.isSafeInteger(num) && num >= min && num <= max ? num : undefined
}

type SectionKey =
  | "scheduling"
  | "time"
  | "notification"
  | "editor"
  | "sidebar"
  | "contextStats"
  | "billingGuard"
  | "commitAttribution"
  | "sessionCleanup"

type RowMeta = {
  readonly indent?: 1
  readonly isLastChild?: boolean
  readonly dimmed?: boolean
}

export function buildSettingsTabs(input: BuildToolkitTabsInput): readonly SettingsTab[] {
  const { settings, copy, providers, update } = input
  const rules = settings.commitAttribution.rules

  const updateSection = <S extends SectionKey>(
    section: S,
    patch: Partial<Settings[S]>,
  ): Promise<void> =>
    update({
      ...settings,
      [section]: { ...settings[section], ...patch },
    })

  const toggleRow = <S extends SectionKey>(
    section: S,
    key: keyof Settings[S] & string,
    label: string,
    meta?: RowMeta,
  ): SettingsRow => {
    const value = Boolean(settings[section][key])
    return {
      kind: "toggle",
      id: `${section}.${key}`,
      label,
      value,
      ...meta,
      onToggle: () =>
        updateSection(section, { [key]: !value } as Partial<Settings[S]>),
    }
  }

  const textRow = <S extends SectionKey>(
    section: S,
    key: keyof Settings[S] & string,
    label: string,
    opts: RowMeta & {
      readonly display?: string
      readonly placeholder?: string
      readonly validate?: (raw: string) => string | undefined
    } = {},
  ): SettingsRow => {
    const current = String(settings[section][key])
    const { display, placeholder, validate, ...meta } = opts
    return {
      kind: "text",
      id: `${section}.${key}`,
      label,
      display: display ?? current,
      initialEdit: current,
      ...(placeholder !== undefined ? { placeholder } : {}),
      ...(validate !== undefined ? { validate } : {}),
      ...meta,
      onCommit: (raw) =>
        updateSection(section, { [key]: raw.trim() } as Partial<Settings[S]>),
    }
  }

  const nonEmpty = (raw: string): string | undefined =>
    raw.trim().length === 0 ? "empty" : undefined

  // 编译期穷举映射：Settings 新增功能字段并认领为 menu 后，若此处漏写直接编译失败。
  const rowByPath: Record<BoundSettingPath, SettingsRow> = {
    "scheduling.enabled": toggleRow("scheduling", "enabled", copy.menu.scheduling),
    "time.enabled": toggleRow("time", "enabled", copy.menu.time),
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
      onChange: (next) => updateSection("time", { mode: next as TimeTriggerMode }),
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
      onStep: (delta) =>
        updateSection("time", {
          intervalSeconds: stepInPresets(TIME_INTERVAL_PRESETS, settings.time.intervalSeconds, delta),
        }),
      parse: (raw) => parseIntervalSeconds(raw),
      onCommit: (next) => updateSection("time", { intervalSeconds: next }),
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
      onStep: (delta) =>
        updateSection("time", {
          intervalSteps: stepLinear(settings.time.intervalSteps, delta, 1, 1, 100),
        }),
      parse: (raw) => parseBoundedInt(raw, 1, 100),
      onCommit: (next) => updateSection("time", { intervalSteps: next }),
    },
    "time.format": textRow("time", "format", copy.menu.timeFormat, {
      indent: 1,
      dimmed: !settings.time.enabled,
      placeholder: "YYYY-MM-DD HH:mm:ss",
      validate: nonEmpty,
    }),
    "time.timezone": textRow("time", "timezone", copy.menu.timeTimezone, {
      indent: 1,
      isLastChild: true,
      dimmed: !settings.time.enabled,
      display: settings.time.timezone.length > 0 ? settings.time.timezone : copy.menu.auto,
      placeholder: "Asia/Shanghai",
      validate: (raw) => (isValidTimezone(raw.trim()) ? undefined : copy.menu.timeInvalidTimezone),
    }),
    "notification.enabled": toggleRow("notification", "enabled", copy.menu.notifications),
    "notification.onComplete": toggleRow("notification", "onComplete", copy.menu.onComplete, {
      indent: 1,
      dimmed: !settings.notification.enabled,
    }),
    "notification.onQuestion": toggleRow("notification", "onQuestion", copy.menu.onQuestion, {
      indent: 1,
      dimmed: !settings.notification.enabled,
    }),
    "notification.onPermission": toggleRow("notification", "onPermission", copy.menu.onPermission, {
      indent: 1,
      dimmed: !settings.notification.enabled,
    }),
    "notification.onlyMainSession": toggleRow("notification", "onlyMainSession", copy.menu.onlyMainSession, {
      indent: 1,
      isLastChild: true,
      dimmed: !settings.notification.enabled,
    }),
    "editor.enabled": toggleRow("editor", "enabled", copy.menu.editor),
    "editor.command": textRow("editor", "command", copy.menu.editorCommand, {
      indent: 1,
      dimmed: !settings.editor.enabled,
      display: settings.editor.command.length > 0 ? settings.editor.command : copy.menu.auto,
      placeholder: "notepad",
    }),
    "editor.showHint": toggleRow("editor", "showHint", copy.menu.editorShowHint, {
      indent: 1,
      dimmed: !settings.editor.enabled,
    }),
    lang: {
      kind: "select",
      id: "lang",
      label: copy.menu.language,
      value: settings.lang,
      display: languageDisplay(settings.lang, copy),
      options: languageOptions(copy),
      onChange: (next) => update({ ...settings, lang: next as Lang }),
    },
    "scheduling.showInSidebar": toggleRow("scheduling", "showInSidebar", copy.menu.scheduling, {
      dimmed: !settings.scheduling.enabled,
    }),
    "sessionCleanup.showInSidebar": toggleRow(
      "sessionCleanup",
      "showInSidebar",
      copy.menu.sessionCleanupShowInSidebar,
      { dimmed: !settings.sessionCleanup.enabled },
    ),
    "sidebar.showTools": toggleRow("sidebar", "showTools", copy.menu.showTools),
    "sidebar.showSubagents": toggleRow("sidebar", "showSubagents", copy.menu.showSubagents),
    "contextStats.enabled": toggleRow("contextStats", "enabled", copy.menu.contextStats),
    "contextStats.showInput": toggleRow("contextStats", "showInput", copy.menu.showInput, {
      indent: 1,
      dimmed: !settings.contextStats.enabled,
    }),
    "contextStats.showOutput": toggleRow("contextStats", "showOutput", copy.menu.showOutput, {
      indent: 1,
      dimmed: !settings.contextStats.enabled,
    }),
    "contextStats.showCache": toggleRow("contextStats", "showCache", copy.menu.showCache, {
      indent: 1,
      dimmed: !settings.contextStats.enabled,
    }),
    "contextStats.showHitRate": toggleRow("contextStats", "showHitRate", copy.menu.showHitRate, {
      indent: 1,
      isLastChild: true,
      dimmed: !settings.contextStats.enabled,
    }),
    "billingGuard.enabled": toggleRow("billingGuard", "enabled", copy.menu.billingGuard),
    "commitAttribution.enabled": toggleRow("commitAttribution", "enabled", copy.menu.commitAttribution),
    "commitAttribution.mainEnabled": toggleRow(
      "commitAttribution",
      "mainEnabled",
      copy.menu.commitAttributionMainEnabled,
      { indent: 1, dimmed: !settings.commitAttribution.enabled },
    ),
    "commitAttribution.subagentEnabled": toggleRow(
      "commitAttribution",
      "subagentEnabled",
      copy.menu.commitAttributionSubagentEnabled,
      { indent: 1, dimmed: !settings.commitAttribution.enabled },
    ),
    "commitAttribution.defaultEmail": textRow(
      "commitAttribution",
      "defaultEmail",
      copy.menu.commitAttributionDefaultEmail,
      {
        indent: 1,
        dimmed: !settings.commitAttribution.enabled,
        display:
          settings.commitAttribution.defaultEmail.length > 0
            ? settings.commitAttribution.defaultEmail
            : copy.menu.off,
        placeholder: "bot@users.noreply.github.com",
      },
    ),
    "commitAttribution.mainTemplate": textRow(
      "commitAttribution",
      "mainTemplate",
      copy.menu.commitAttributionMainTemplate,
      { indent: 1, dimmed: !settings.commitAttribution.enabled, validate: nonEmpty },
    ),
    "commitAttribution.subagentTemplate": textRow(
      "commitAttribution",
      "subagentTemplate",
      copy.menu.commitAttributionSubagentTemplate,
      {
        indent: 1,
        isLastChild: true,
        dimmed: !settings.commitAttribution.enabled,
        validate: nonEmpty,
      },
    ),
    "commitAttribution.rules": {
      kind: "action",
      id: "commitAttribution.rules",
      label: `+ ${copy.menu.commitAttributionRuleAdd}`,
      dimmed: !settings.commitAttribution.enabled,
      onRun: input.onAddRule,
    },
    "sessionCleanup.enabled": toggleRow("sessionCleanup", "enabled", copy.menu.sessionCleanup),
    "sessionCleanup.retentionDays": {
      kind: "stepper",
      id: "sessionCleanup.retentionDays",
      label: copy.menu.sessionCleanupRetentionDays,
      indent: 1,
      dimmed: !settings.sessionCleanup.enabled,
      display: copy.menu.sessionCleanupDaysSuffix(settings.sessionCleanup.retentionDays),
      initialEdit: settings.sessionCleanup.retentionDays.toString(),
      placeholder: "30",
      onStep: (delta) =>
        updateSection("sessionCleanup", {
          retentionDays: stepInPresets(
            SESSION_RETENTION_PRESETS,
            settings.sessionCleanup.retentionDays,
            delta,
          ),
        }),
      parse: (raw) => parseBoundedInt(raw, 1, 365, /d$/i),
      onCommit: (next) => updateSection("sessionCleanup", { retentionDays: next }),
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
      ],
    },
    {
      id: "ui",
      label: copy.menu.tabUi,
      rows: [
        rowByPath.lang,
        { kind: "header", id: "header-sidebar", label: copy.menu.sidebar },
        rowByPath["scheduling.showInSidebar"],
        rowByPath["sessionCleanup.showInSidebar"],
        rowByPath["sidebar.showTools"],
        rowByPath["sidebar.showSubagents"],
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
