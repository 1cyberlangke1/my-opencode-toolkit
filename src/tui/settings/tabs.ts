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
import { SUPPORTED_CURRENCIES, type CoauthorRule } from "../../shared/coauthor.ts"
import type { Lang, QuotaDisplayMode, Settings, TimeTriggerMode } from "../../shared/settings.ts"
import { isValidTimezone } from "../../time/index.ts"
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

type BuildToolkitTabsInput = {
  readonly settings: Settings
  readonly copy: Messages
  readonly providers: readonly CustomProviderConfig[]
  readonly update: (next: Settings) => Promise<void>
  readonly onOpenEditorNow: () => void
  readonly onManageSessions?: () => void | Promise<void>
  readonly onManageSubagentModels?: () => void | Promise<void>
  readonly onManageQuotaPlans?: () => void | Promise<void>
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
  | "subagentModelGuard"
  | "quota"

type RowMeta = { readonly indent?: 1; readonly isLastChild?: boolean; readonly dimmed?: boolean }

const child = (dimmed: boolean, isLastChild = false): RowMeta =>
  isLastChild ? { indent: 1, isLastChild: true, dimmed } : { indent: 1, dimmed }

const nonEmpty = (raw: string): string | undefined => (raw.trim().length === 0 ? "empty" : undefined)

export function buildSettingsTabs(input: BuildToolkitTabsInput): readonly SettingsTab[] {
  const { settings, copy, providers, update } = input
  const rules = settings.commitAttribution.rules
  const timeOff = !settings.time.enabled
  const notifyOff = !settings.notification.enabled
  const editorOff = !settings.editor.enabled
  const statsOff = !settings.contextStats.enabled
  const attrOff = !settings.commitAttribution.enabled
  const cleanupOff = !settings.sessionCleanup.enabled
  const subagentGuardOff = !settings.subagentModelGuard.enabled
  const quotaOff = settings.quota.displayMode === "off"
  const disabledQuotaCount = settings.quota.disabledPlans.length
  const allowedSubagentCount = settings.subagentModelGuard.allowedModels.length

  const updateSection = <S extends SectionKey>(section: S, patch: Partial<Settings[S]>): Promise<void> =>
    update({ ...settings, [section]: { ...settings[section], ...patch } })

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
      onToggle: () => updateSection(section, { [key]: !value } as Partial<Settings[S]>),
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
      onCommit: (raw) => updateSection(section, { [key]: raw.trim() } as Partial<Settings[S]>),
    }
  }

  const stepperRow = <S extends SectionKey>(
    section: S,
    key: keyof Settings[S] & string,
    label: string,
    opts: RowMeta & {
      readonly display: string
      readonly initialEdit: string
      readonly placeholder: string
      readonly onStep: (delta: -1 | 1) => Promise<void>
      readonly parse: (raw: string) => number | undefined
    },
  ): SettingsRow => ({
    kind: "stepper",
    id: `${section}.${key}`,
    label,
    ...opts,
    onCommit: (next) => updateSection(section, { [key]: next } as Partial<Settings[S]>),
  })

  // 编译期穷举映射：Settings 新增功能字段并认领为 menu 后，若此处漏写直接编译失败。
  const rowByPath: Record<BoundSettingPath, SettingsRow> = {
    "scheduling.enabled": toggleRow("scheduling", "enabled", copy.menu.scheduling),
    "time.enabled": toggleRow("time", "enabled", copy.menu.time),
    "time.mode": {
      kind: "segment",
      id: "time.mode",
      label: copy.menu.timeMode,
      ...child(timeOff),
      value: settings.time.mode,
      options: [
        { value: "interval", label: copy.menu.timeModeInterval },
        { value: "steps", label: copy.menu.timeModeSteps },
      ],
      onChange: (next) => updateSection("time", { mode: next as TimeTriggerMode }),
    },
    "time.intervalSeconds": stepperRow("time", "intervalSeconds", copy.menu.timeSecondsLabel, {
      ...child(timeOff || settings.time.mode !== "interval"),
      display: formatIntervalSeconds(settings.time.intervalSeconds),
      initialEdit: formatIntervalSeconds(settings.time.intervalSeconds),
      placeholder: "5m",
      onStep: (delta) =>
        updateSection("time", { intervalSeconds: stepInPresets(TIME_INTERVAL_PRESETS, settings.time.intervalSeconds, delta) }),
      parse: (raw) => parseIntervalSeconds(raw),
    }),
    "time.intervalSteps": stepperRow("time", "intervalSteps", copy.menu.timeStepsLabel, {
      ...child(timeOff || settings.time.mode !== "steps"),
      display: copy.menu.timeStepsSuffix(settings.time.intervalSteps),
      initialEdit: settings.time.intervalSteps.toString(),
      placeholder: "3",
      onStep: (delta) =>
        updateSection("time", { intervalSteps: stepLinear(settings.time.intervalSteps, delta, 1, 1, 100) }),
      parse: (raw) => parseBoundedInt(raw, 1, 100),
    }),
    "time.format": textRow("time", "format", copy.menu.timeFormat, {
      ...child(timeOff),
      placeholder: "YYYY-MM-DD HH:mm:ss",
      validate: nonEmpty,
    }),
    "time.timezone": textRow("time", "timezone", copy.menu.timeTimezone, {
      ...child(timeOff, true),
      display: settings.time.timezone.length > 0 ? settings.time.timezone : copy.menu.auto,
      placeholder: "Asia/Shanghai",
      validate: (raw) => (isValidTimezone(raw.trim()) ? undefined : copy.menu.timeInvalidTimezone),
    }),
    "notification.enabled": toggleRow("notification", "enabled", copy.menu.notifications),
    "notification.onComplete": toggleRow("notification", "onComplete", copy.menu.onComplete, child(notifyOff)),
    "notification.onQuestion": toggleRow("notification", "onQuestion", copy.menu.onQuestion, child(notifyOff)),
    "notification.onPermission": toggleRow("notification", "onPermission", copy.menu.onPermission, child(notifyOff)),
    "notification.onlyMainSession": toggleRow("notification", "onlyMainSession", copy.menu.onlyMainSession, child(notifyOff, true)),
    "editor.enabled": toggleRow("editor", "enabled", copy.menu.editor),
    "editor.command": textRow("editor", "command", copy.menu.editorCommand, {
      ...child(editorOff),
      display: settings.editor.command.length > 0 ? settings.editor.command : copy.menu.auto,
      placeholder: "notepad",
    }),
    "editor.showHint": toggleRow("editor", "showHint", copy.menu.editorShowHint, child(editorOff)),
    lang: {
      kind: "select",
      id: "lang",
      label: copy.menu.language,
      value: settings.lang,
      display: settings.lang === "zh" ? copy.menu.chinese : settings.lang === "en" ? copy.menu.english : copy.menu.auto,
      options: languageOptions(copy),
      onChange: (next) => update({ ...settings, lang: next as Lang }),
    },
    "scheduling.showInSidebar": toggleRow("scheduling", "showInSidebar", copy.menu.scheduling, {
      dimmed: !settings.scheduling.enabled,
    }),
    "sessionCleanup.showInSidebar": toggleRow("sessionCleanup", "showInSidebar", copy.menu.sessionCleanupShowInSidebar, {
      dimmed: cleanupOff,
    }),
    "sidebar.showTools": toggleRow("sidebar", "showTools", copy.menu.showTools),
    "sidebar.showSubagents": toggleRow("sidebar", "showSubagents", copy.menu.showSubagents),
    "contextStats.enabled": toggleRow("contextStats", "enabled", copy.menu.contextStats),
    "contextStats.showInput": toggleRow("contextStats", "showInput", copy.menu.showInput, child(statsOff)),
    "contextStats.showOutput": toggleRow("contextStats", "showOutput", copy.menu.showOutput, child(statsOff)),
    "contextStats.showCache": toggleRow("contextStats", "showCache", copy.menu.showCache, child(statsOff)),
    "contextStats.showHitRate": toggleRow("contextStats", "showHitRate", copy.menu.showHitRate, child(statsOff, true)),
    "billingGuard.enabled": toggleRow("billingGuard", "enabled", copy.menu.billingGuard),
    "commitAttribution.enabled": toggleRow("commitAttribution", "enabled", copy.menu.commitAttribution),
    "commitAttribution.mainEnabled": toggleRow("commitAttribution", "mainEnabled", copy.menu.commitAttributionMainEnabled, child(attrOff)),
    "commitAttribution.subagentEnabled": toggleRow("commitAttribution", "subagentEnabled", copy.menu.commitAttributionSubagentEnabled, child(attrOff)),
    "commitAttribution.includeSwitchedModels": toggleRow(
      "commitAttribution",
      "includeSwitchedModels",
      copy.menu.commitAttributionIncludeSwitchedModels,
      child(attrOff),
    ),
    "commitAttribution.defaultEmail": textRow("commitAttribution", "defaultEmail", copy.menu.commitAttributionDefaultEmail, {
      ...child(attrOff),
      display: settings.commitAttribution.defaultEmail.length > 0 ? settings.commitAttribution.defaultEmail : copy.menu.off,
      placeholder: "bot@users.noreply.github.com",
    }),
    "commitAttribution.mainTemplate": textRow("commitAttribution", "mainTemplate", copy.menu.commitAttributionMainTemplate, {
      ...child(attrOff),
      validate: nonEmpty,
    }),
    "commitAttribution.subagentTemplate": textRow("commitAttribution", "subagentTemplate", copy.menu.commitAttributionSubagentTemplate, {
      ...child(attrOff),
      validate: nonEmpty,
    }),
    "commitAttribution.showTokenUsage": toggleRow(
      "commitAttribution",
      "showTokenUsage",
      copy.menu.commitAttributionShowTokenUsage,
      child(attrOff),
    ),
    "commitAttribution.showCost": toggleRow(
      "commitAttribution",
      "showCost",
      copy.menu.commitAttributionShowCost,
      child(attrOff),
    ),
    "commitAttribution.costCurrency": {
      kind: "select",
      id: "commitAttribution.costCurrency",
      label: copy.menu.commitAttributionCostCurrency,
      ...child(attrOff || !settings.commitAttribution.showCost),
      value: settings.commitAttribution.costCurrency,
      display: settings.commitAttribution.costCurrency,
      options: (
        SUPPORTED_CURRENCIES.includes(
          settings.commitAttribution.costCurrency as (typeof SUPPORTED_CURRENCIES)[number],
        )
          ? SUPPORTED_CURRENCIES
          : [settings.commitAttribution.costCurrency, ...SUPPORTED_CURRENCIES]
      ).map((code) => ({ value: code, label: code })),
      onChange: (next) => updateSection("commitAttribution", { costCurrency: next }),
    },
    "commitAttribution.usageTemplate": textRow(
      "commitAttribution",
      "usageTemplate",
      copy.menu.commitAttributionUsageTemplate,
      {
        ...child(attrOff || (!settings.commitAttribution.showTokenUsage && !settings.commitAttribution.showCost), true),
        display:
          settings.commitAttribution.usageTemplate.length > 0
            ? settings.commitAttribution.usageTemplate
            : copy.menu.commitAttributionUsageTemplateAuto,
        placeholder: "{total_tokens} tokens, {cost}",
      },
    ),
    "commitAttribution.rules": {
      kind: "action",
      id: "commitAttribution.rules",
      label: `+ ${copy.menu.commitAttributionRuleAdd}`,
      dimmed: attrOff,
      onRun: input.onAddRule,
    },
    "sessionCleanup.enabled": toggleRow("sessionCleanup", "enabled", copy.menu.sessionCleanup),
    "sessionCleanup.retentionDays": stepperRow("sessionCleanup", "retentionDays", copy.menu.sessionCleanupRetentionDays, {
      ...child(cleanupOff),
      display: copy.menu.sessionCleanupDaysSuffix(settings.sessionCleanup.retentionDays),
      initialEdit: settings.sessionCleanup.retentionDays.toString(),
      placeholder: "30",
      onStep: (delta) =>
        updateSection("sessionCleanup", { retentionDays: stepInPresets(SESSION_RETENTION_PRESETS, settings.sessionCleanup.retentionDays, delta) }),
      parse: (raw) => parseBoundedInt(raw, 1, 365, /d$/i),
    }),
    "subagentModelGuard.enabled": toggleRow("subagentModelGuard", "enabled", copy.menu.subagentModelGuard),
    "subagentModelGuard.allowedModels": {
      kind: "action",
      id: "subagentModelGuard.allowedModels",
      label: copy.menu.subagentModelGuardModels,
      detail:
        allowedSubagentCount > 0
          ? copy.menu.subagentModelGuardCount(allowedSubagentCount)
          : copy.menu.subagentModelGuardNone,
      ...child(subagentGuardOff),
      onRun: () => input.onManageSubagentModels?.(),
    },
    "subagentModelGuard.pruneUnavailableModels": toggleRow(
      "subagentModelGuard",
      "pruneUnavailableModels",
      copy.menu.subagentModelGuardPruneUnavailable,
      child(subagentGuardOff, true),
    ),
    "quota.displayMode": {
      kind: "segment",
      id: "quota.displayMode",
      label: copy.menu.quotaDisplayMode,
      value: settings.quota.displayMode,
      options: [
        { value: "plan-only", label: copy.menu.quotaModePlanOnly },
        { value: "always", label: copy.menu.quotaModeAlways },
        { value: "off", label: copy.menu.quotaModeOff },
      ],
      onChange: (next) => updateSection("quota", { displayMode: next as QuotaDisplayMode }),
    },
    "quota.disabledPlans": {
      kind: "action",
      id: "quota.disabledPlans",
      label: copy.menu.quotaPlans,
      detail:
        disabledQuotaCount > 0
          ? copy.menu.quotaPlansDisabledCount(disabledQuotaCount)
          : copy.menu.quotaPlansAllEnabled,
      ...child(quotaOff, true),
      onRun: () => input.onManageQuotaPlans?.(),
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
      id: `provider-item-${provider.id}`,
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
        rowByPath["subagentModelGuard.enabled"],
        rowByPath["subagentModelGuard.allowedModels"],
        rowByPath["subagentModelGuard.pruneUnavailableModels"],
      ],
    },
    {
      id: "ui",
      label: copy.menu.tabUi,
      rows: [
        rowByPath.lang,
        { kind: "header", id: "header-sidebar", label: copy.menu.sidebar },
        rowByPath["quota.displayMode"],
        rowByPath["quota.disabledPlans"],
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
        rowByPath["commitAttribution.includeSwitchedModels"],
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
        rowByPath["commitAttribution.showTokenUsage"],
        rowByPath["commitAttribution.showCost"],
        rowByPath["commitAttribution.costCurrency"],
        rowByPath["commitAttribution.usageTemplate"],
        {
          kind: "note",
          id: "note-commit-usage-template-hint",
          text: copy.menu.commitAttributionUsageTemplateHint,
          indent: 1,
          dimmed:
            !settings.commitAttribution.enabled ||
            (!settings.commitAttribution.showTokenUsage && !settings.commitAttribution.showCost),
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
