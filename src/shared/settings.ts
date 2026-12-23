import { asRecord, dedupeTrimmedStrings } from "./json.ts"
import {
  DEFAULT_COMMIT_ATTRIBUTION_SETTINGS,
  normalizeCoauthorRules,
  type CommitAttributionSettings,
} from "./coauthor.ts"

/** 计费守护设置：总开关（只显示在底栏）。 */
type BillingGuardSettings = {
  readonly enabled: boolean
}

/** 界面语言；`auto` 跟随系统。 */
export type Lang = "auto" | "zh" | "en"

/** 系统通知开关。 */
type NotificationSettings = {
  /** 总开关，关掉后其余字段都不生效。 */
  readonly enabled: boolean
  /** 会话完成（空闲）时通知。 */
  readonly onComplete: boolean
  /** 代理提问时通知。 */
  readonly onQuestion: boolean
  /** 请求权限时通知。 */
  readonly onPermission: boolean
  /** 只通知主会话，忽略子代理。 */
  readonly onlyMainSession: boolean
}

/** 定时任务开关。 */
type SchedulingSettings = {
  readonly enabled: boolean
  /** 是否在侧栏显示定时分区；关闭不影响功能。 */
  readonly showInSidebar: boolean
}

/** TUI 侧栏显示项。 */
type SidebarSettings = {
  readonly showTools: boolean
  readonly showSubagents: boolean
}

/** 底部上下文统计行。 */
type ContextStatsSettings = {
  readonly enabled: boolean
  readonly showInput: boolean
  readonly showOutput: boolean
  readonly showCache: boolean
  readonly showHitRate: boolean
}

/** 时间感知触发模式："interval" 按时间流逝间隔；"steps" 按执行步骤计数。 */
export type TimeTriggerMode = "interval" | "steps"

/** 时间间隔最短下限：30 秒，防止过度注入产生刷屏噪声。 */
export const MIN_TIME_INTERVAL_SECONDS = 30
/** 默认时间注入间隔：300 秒（5 分钟）。 */
const DEFAULT_TIME_INTERVAL_SECONDS = 300

/** 时间感知：向会话注入当前时间。 */
export type TimeSettings = {
  readonly enabled: boolean
  /** 触发模式："interval" 按时间间隔；"steps" 按步数。 */
  readonly mode: TimeTriggerMode
  /** 按时间模式下的注入间隔（秒数）；最小 30。 */
  readonly intervalSeconds: number
  /** 每隔多少步注入一次；最小 1。 */
  readonly intervalSteps: number
  /** 时间格式模板；token：YYYY MM DD HH mm ss。 */
  readonly format: string
  /** IANA 时区；空 = 宿主时区；非法值回落宿主。 */
  readonly timezone: string
}

/** 外部编辑器设置。 */
type EditorSettings = {
  /** 是否启用外部编辑器支持（自动注入环境变量）。 */
  readonly enabled: boolean
  /** 编辑器命令（如 notepad、code --wait、nvim）；Windows 默认 notepad。 */
  readonly command: string
  /** 是否在输入框底栏左侧显示快捷键提示。 */
  readonly showHint: boolean
}

/** 默认外部编辑器开关：仅 Windows 默认启用，非 Windows 平台默认禁用。 */
const DEFAULT_EDITOR_ENABLED = process.platform === "win32"

/** 默认编辑器命令：Windows 平台默认为绝对存在的记事本 notepad，其它平台保持为空。 */
const DEFAULT_EDITOR_COMMAND = process.platform === "win32" ? "notepad" : ""

/** 会话自动清理保留天数范围（1 ~ 365 天，默认 30 天）。 */
export const MIN_SESSION_RETENTION_DAYS = 1
export const MAX_SESSION_RETENTION_DAYS = 365
export const DEFAULT_SESSION_RETENTION_DAYS = 30

/** 定时清理过期会话设置。 */
type SessionCleanupSettings = {
  /** 是否启用后台定时自动清理（默认关闭，需手动开启）。 */
  readonly enabled: boolean
  /** 超过多少天未更新的会话将被清理（1 ~ 365，默认 30）。 */
  readonly retentionDays: number
  /** 是否在侧栏显示下次自动清理倒计时（默认关闭）。 */
  readonly showInSidebar: boolean
}

/** 子代理模型白名单守卫设置：默认关闭，开启后仅允许派发白名单内的模型。 */
export type SubagentModelGuardSettings = {
  /** 总开关；默认关闭，关闭时完全不注入、不拦截，与原生 OpenCode 一致。 */
  readonly enabled: boolean
  /** 允许子代理使用的模型列表（格式：`providerID/modelID`，可选 `#variant`）。 */
  readonly allowedModels: readonly string[]
  /** 自动移除提供商里已下架或不可用的模型（默认开启）。 */
  readonly pruneUnavailableModels: boolean
}

/** 套餐配额侧边栏显示模式：默认仅在使用套餐模型（含未清理子代理）时显示。 */
export type QuotaDisplayMode = "plan-only" | "always" | "off"

/** 套餐配额侧边栏设置。 */
export type QuotaSettings = {
  /** 显示模式：`plan-only`（默认）/ `always` / `off`。 */
  readonly displayMode: QuotaDisplayMode
  /** 用户在设置里主动隐藏的套餐 ID 列表；空数组表示所有已登录套餐默认开启。 */
  readonly disabledPlans: readonly string[]
}

/** 插件全部设置。 */
export type Settings = {
  readonly lang: Lang
  /** 插件总开关；关掉后不注册工具、不注入、不通知。 */
  readonly enabled: boolean
  readonly notification: NotificationSettings
  readonly scheduling: SchedulingSettings
  readonly sidebar: SidebarSettings
  readonly contextStats: ContextStatsSettings
  readonly time: TimeSettings
  readonly editor: EditorSettings
  readonly billingGuard: BillingGuardSettings
  /** 提交共作者署名：自动给 git commit 加 Co-authored-by trailer。 */
  readonly commitAttribution: CommitAttributionSettings
  /** 定时清理过期会话设置。 */
  readonly sessionCleanup: SessionCleanupSettings
  /** 子代理模型白名单守卫设置。 */
  readonly subagentModelGuard: SubagentModelGuardSettings
  /** 套餐配额侧边栏设置。 */
  readonly quota: QuotaSettings
}

/**
 * 默认设置。
 *
 * 预期：通知默认开、定时默认开、侧栏默认开；
 *       语言跟随系统；侧栏默认展开。
 */
export const DEFAULT_SETTINGS: Settings = {
  lang: "auto",
  enabled: true,
  notification: {
    enabled: true,
    onComplete: true,
    onQuestion: true,
    onPermission: true,
    onlyMainSession: true,
  },
  scheduling: { enabled: true, showInSidebar: true },
  sidebar: {
    showTools: false,
    showSubagents: false,
  },
  contextStats: {
    enabled: true,
    showInput: true,
    showOutput: true,
    showCache: true,
    showHitRate: false,
  },
  time: {
    enabled: true,
    mode: "interval",
    intervalSeconds: DEFAULT_TIME_INTERVAL_SECONDS,
    intervalSteps: 3,
    format: "YYYY-MM-DD HH:mm:ss",
    timezone: "",
  },
  editor: {
    enabled: DEFAULT_EDITOR_ENABLED,
    command: DEFAULT_EDITOR_COMMAND,
    showHint: true,
  },
  billingGuard: {
    enabled: true,
  },
  commitAttribution: DEFAULT_COMMIT_ATTRIBUTION_SETTINGS,
  sessionCleanup: {
    enabled: false,
    retentionDays: DEFAULT_SESSION_RETENTION_DAYS,
    showInSidebar: false,
  },
  subagentModelGuard: {
    enabled: false,
    allowedModels: [],
    pruneUnavailableModels: true,
  },
  quota: {
    displayMode: "plan-only",
    disabledPlans: [],
  },
}

/**
 * 输入：任意值（通常来自存储或插件 options）。
 * 输出：字段完整、类型合法的设置。
 * 预期：缺失或类型错误的字段回退到默认值；未知字段被丢弃；不抛异常。
 */
export function normalizeSettings(raw: unknown): Settings {
  const record = asRecord(raw) ?? {}
  const d = DEFAULT_SETTINGS
  const notification = asRecord(record["notification"]) ?? {}
  const scheduling = asRecord(record["scheduling"]) ?? {}
  const sidebar = asRecord(record["sidebar"]) ?? {}
  const contextStats = asRecord(record["contextStats"]) ?? {}
  const time = asRecord(record["time"]) ?? {}
  const editor = asRecord(record["editor"]) ?? {}
  const billingGuard = asRecord(record["billingGuard"]) ?? {}
  const commitAttribution = asRecord(record["commitAttribution"]) ?? {}
  const sessionCleanup = asRecord(record["sessionCleanup"]) ?? {}
  const subagentModelGuard = asRecord(record["subagentModelGuard"]) ?? {}
  const quota = asRecord(record["quota"]) ?? {}

  return {
    lang: readEnum(record["lang"], ["auto", "zh", "en"], d.lang),
    enabled: readBoolean(record["enabled"], d.enabled),
    notification: {
      enabled: readBoolean(notification["enabled"], d.notification.enabled),
      onComplete: readBoolean(notification["onComplete"], d.notification.onComplete),
      onQuestion: readBoolean(notification["onQuestion"], d.notification.onQuestion),
      onPermission: readBoolean(notification["onPermission"], d.notification.onPermission),
      onlyMainSession: readBoolean(notification["onlyMainSession"], d.notification.onlyMainSession),
    },
    scheduling: {
      enabled: readBoolean(scheduling["enabled"], d.scheduling.enabled),
      showInSidebar: readBoolean(scheduling["showInSidebar"], d.scheduling.showInSidebar),
    },
    sidebar: {
      showTools: readBoolean(sidebar["showTools"], d.sidebar.showTools),
      showSubagents: readBoolean(sidebar["showSubagents"], d.sidebar.showSubagents),
    },
    contextStats: {
      enabled: readBoolean(contextStats["enabled"], d.contextStats.enabled),
      showInput: readBoolean(contextStats["showInput"], d.contextStats.showInput),
      showOutput: readBoolean(contextStats["showOutput"], d.contextStats.showOutput),
      showCache: readBoolean(contextStats["showCache"], d.contextStats.showCache),
      showHitRate: readBoolean(contextStats["showHitRate"], d.contextStats.showHitRate),
    },
    time: {
      enabled: readBoolean(time["enabled"], d.time.enabled),
      mode: readEnum(time["mode"], ["interval", "steps"], d.time.mode),
      intervalSeconds: readBoundedInt(time["intervalSeconds"], d.time.intervalSeconds, MIN_TIME_INTERVAL_SECONDS, 30 * 86_400),
      intervalSteps: readBoundedInt(time["intervalSteps"], d.time.intervalSteps, 1, Number.MAX_SAFE_INTEGER),
      format: readString(time["format"], d.time.format),
      timezone: readString(time["timezone"], d.time.timezone),
    },
    editor: {
      enabled: readBoolean(editor["enabled"], d.editor.enabled),
      command: readString(editor["command"], d.editor.command),
      showHint: readBoolean(editor["showHint"], d.editor.showHint),
    },
    billingGuard: {
      enabled: readBoolean(billingGuard["enabled"], d.billingGuard.enabled),
    },
    commitAttribution: {
      enabled: readBoolean(commitAttribution["enabled"], d.commitAttribution.enabled),
      mainEnabled: readBoolean(commitAttribution["mainEnabled"], d.commitAttribution.mainEnabled),
      subagentEnabled: readBoolean(commitAttribution["subagentEnabled"], d.commitAttribution.subagentEnabled),
      includeSwitchedModels: readBoolean(
        commitAttribution["includeSwitchedModels"],
        d.commitAttribution.includeSwitchedModels,
      ),
      mainTemplate: readCoauthorTemplate(commitAttribution["mainTemplate"], d.commitAttribution.mainTemplate),
      subagentTemplate: readCoauthorTemplate(commitAttribution["subagentTemplate"], d.commitAttribution.subagentTemplate),
      showTokenUsage: readBoolean(commitAttribution["showTokenUsage"], d.commitAttribution.showTokenUsage),
      showCost: readBoolean(commitAttribution["showCost"], d.commitAttribution.showCost),
      costCurrency: readCurrencyCode(commitAttribution["costCurrency"], d.commitAttribution.costCurrency),
      usageTemplate: readString(commitAttribution["usageTemplate"], d.commitAttribution.usageTemplate).trim(),
      defaultEmail: readString(commitAttribution["defaultEmail"], d.commitAttribution.defaultEmail).trim(),
      rules: normalizeCoauthorRules(commitAttribution["rules"], d.commitAttribution.rules),
    },
    sessionCleanup: {
      enabled: readBoolean(sessionCleanup["enabled"], d.sessionCleanup.enabled),
      retentionDays: readBoundedInt(
        sessionCleanup["retentionDays"],
        d.sessionCleanup.retentionDays,
        MIN_SESSION_RETENTION_DAYS,
        MAX_SESSION_RETENTION_DAYS,
      ),
      showInSidebar: readBoolean(sessionCleanup["showInSidebar"], d.sessionCleanup.showInSidebar),
    },
    subagentModelGuard: {
      enabled: readBoolean(subagentModelGuard["enabled"], d.subagentModelGuard.enabled),
      allowedModels: readModelList(subagentModelGuard["allowedModels"], d.subagentModelGuard.allowedModels),
      pruneUnavailableModels: readBoolean(
        subagentModelGuard["pruneUnavailableModels"],
        d.subagentModelGuard.pruneUnavailableModels,
      ),
    },
    quota: {
      displayMode: readEnum(quota["displayMode"], ["plan-only", "always", "off"], d.quota.displayMode),
      disabledPlans: readModelList(quota["disabledPlans"], d.quota.disabledPlans),
    },
  }
}

/**
 * 输入：完整插件设置。
 * 输出：实际生效的提交共作者设置。
 * 预期：插件总开关关闭时强制 enabled=false，不修改其他字段。
 */
export function commitAttributionSettingsFor(settings: Settings): CommitAttributionSettings {
  return settings.enabled ? settings.commitAttribution : { ...settings.commitAttribution, enabled: false }
}

/**
 * 输入：完整插件设置。
 * 输出：实际生效的子代理模型守卫设置。
 * 预期：插件总开关关闭时强制 enabled=false，不修改其他字段。
 */
export function subagentModelGuardSettingsFor(settings: Settings): SubagentModelGuardSettings {
  return settings.enabled ? settings.subagentModelGuard : { ...settings.subagentModelGuard, enabled: false }
}

/**
 * 输入：编辑器设置。
 * 输出：无。
 * 预期：如果启用且命令非空，把命令注入 process.env.EDITOR / process.env.VISUAL，
 *       使 OpenCode 原生的 openEditor 能开箱即用拉起指定的编辑器。
 */
export function applyEditorEnvironment(editor: EditorSettings): void {
  if (!editor.enabled) return
  const command = editor.command.trim()
  if (command.length === 0) return
  process.env["EDITOR"] = command
  process.env["VISUAL"] = command
}

/**
 * 输入：任意值 + 默认值。
 * 输出：布尔值，非布尔时用默认值。
 * 预期：不做字符串/数字到布尔的隐式转换。
 */
function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback
}

/**
 * 输入：任意值 + 合法枚举集合 + 默认值。
 * 输出：命中枚举则返回原值，否则回退默认值。
 */
function readEnum<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback
}

/**
 * 输入：任意值 + 默认值 + 下界 + 可选上界。
 * 输出：向下取整后的合法整数；非有限数或越界回退默认值。
 */
function readBoundedInt(value: unknown, fallback: number, min: number, max?: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  const rounded = Math.floor(value)
  if (!Number.isSafeInteger(rounded)) return fallback
  if (rounded < min) return fallback
  if (max !== undefined && rounded > max) return fallback
  return rounded
}

/**
 * 输入：任意值 + 默认字符串。
 * 输出：非空字符串原样返回；其余回退默认值。
 * 预期：时间格式与时区都是自由文本，不做语义校验（非法时区在渲染时回落宿主）。
 */
function readString(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback
}

/**
 * 输入：任意值 + 默认 co-author 模板字符串。
 * 输出：去除首尾空白后的合法模板；非字符串、纯空白或清洗控制字符/`<>`后为空则回退默认值。
 */
function readCoauthorTemplate(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback
  const trimmed = value.trim()
  const sanitized = trimmed.replace(/[\p{Cc}\u2028\u2029<>]+/gu, " ").trim()
  return sanitized.length > 0 ? trimmed : fallback
}

/**
 * 输入：任意值 + 默认 3 位 ISO 币种代码。
 * 输出：大写 3 位字母币种代码；非法值回退默认值。
 */
function readCurrencyCode(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback
  const normalized = value.trim().toUpperCase()
  return /^[A-Z]{3}$/.test(normalized) ? normalized : fallback
}

/**
 * 输入：任意值 + 默认模型白名单。
 * 输出：去空白、去空项、大小写不敏感去重后的模型列表。
 */
function readModelList(value: unknown, fallback: readonly string[]): readonly string[] {
  return Array.isArray(value) ? dedupeTrimmedStrings(value) : [...fallback]
}

