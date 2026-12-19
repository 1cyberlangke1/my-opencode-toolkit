import { asRecord } from "./json.ts"
import {
  DEFAULT_COMMIT_ATTRIBUTION_SETTINGS,
  normalizeCoauthorRules,
  type CommitAttributionSettings,
} from "./coauthor.ts"

/** 计费守护设置：总开关（只显示在底栏）。 */
export type BillingGuardSettings = {
  readonly enabled: boolean
}

/** 界面语言；`auto` 跟随系统。 */
export type Lang = "auto" | "zh" | "en"

/** 系统通知开关。 */
export type NotificationSettings = {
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

/** 持久目标开关。 */
export type GoalSettings = {
  readonly enabled: boolean
  /** 是否在侧栏显示目标分区；关闭不影响功能。 */
  readonly showInSidebar: boolean
}

/** 定时任务开关。 */
export type SchedulingSettings = {
  readonly enabled: boolean
  /** 是否在侧栏显示定时分区；关闭不影响功能。 */
  readonly showInSidebar: boolean
}

/** TUI 侧栏显示项。 */
export type SidebarSettings = {
  readonly showTools: boolean
  readonly showSubagents: boolean
}

/** 底部上下文统计行。 */
export type ContextStatsSettings = {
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
export const DEFAULT_TIME_INTERVAL_SECONDS = 300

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
export type EditorSettings = {
  /** 是否启用外部编辑器支持（自动注入环境变量）。 */
  readonly enabled: boolean
  /** 编辑器命令（如 notepad、code --wait、nvim）；Windows 默认 notepad。 */
  readonly command: string
  /** 是否在输入框底栏左侧显示快捷键提示。 */
  readonly showHint: boolean
}

/** 默认外部编辑器开关：仅 Windows 默认启用，非 Windows 平台默认禁用。 */
export const DEFAULT_EDITOR_ENABLED = process.platform === "win32"

/** 默认编辑器命令：Windows 平台默认为绝对存在的记事本 notepad，其它平台保持为空。 */
export const DEFAULT_EDITOR_COMMAND = process.platform === "win32" ? "notepad" : ""

/** 会话自动清理保留天数范围（1 ~ 365 天，默认 30 天）。 */
export const MIN_SESSION_RETENTION_DAYS = 1
export const MAX_SESSION_RETENTION_DAYS = 365
export const DEFAULT_SESSION_RETENTION_DAYS = 30

/** 定时清理过期会话设置。 */
export type SessionCleanupSettings = {
  /** 是否启用后台定时自动清理（默认关闭，需手动开启）。 */
  readonly enabled: boolean
  /** 超过多少天未更新的会话将被清理（1 ~ 365，默认 30）。 */
  readonly retentionDays: number
}

/** 插件全部设置。 */
export type Settings = {
  readonly lang: Lang
  /** 插件总开关；关掉后不注册工具、不注入、不通知。 */
  readonly enabled: boolean
  readonly notification: NotificationSettings
  readonly goal: GoalSettings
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
}

/**
 * 默认设置。
 *
 * 预期：通知默认开、Goal 默认关（官方 /goal 已内置，本功能弃用）、定时默认开、侧栏默认开；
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
  goal: { enabled: false, showInSidebar: true },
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
    showHitRate: true,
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
  },
}

/**
 * 输入：任意值（通常来自存储或插件 options）。
 * 输出：字段完整、类型合法的设置。
 * 预期：缺失或类型错误的字段回退到默认值；未知字段被丢弃；不抛异常。
 */
export function normalizeSettings(raw: unknown): Settings {
  const record = asRecord(raw) ?? {}
  const notification = asRecord(record["notification"]) ?? {}
  const goal = asRecord(record["goal"]) ?? {}
  const scheduling = asRecord(record["scheduling"]) ?? {}
  const sidebar = asRecord(record["sidebar"]) ?? {}
  const contextStats = asRecord(record["contextStats"]) ?? {}
  const time = asRecord(record["time"]) ?? {}
  const editor = asRecord(record["editor"]) ?? {}
  const billingGuard = asRecord(record["billingGuard"]) ?? {}
  const commitAttribution = asRecord(record["commitAttribution"]) ?? {}
  const sessionCleanup = asRecord(record["sessionCleanup"]) ?? {}
  const legacyShowCache = typeof sidebar["showCache"] === "boolean" ? sidebar["showCache"] : undefined

  return {
    lang: readLang(record["lang"], DEFAULT_SETTINGS.lang),
    enabled: readBoolean(record["enabled"], DEFAULT_SETTINGS.enabled),
    notification: {
      enabled: readBoolean(notification["enabled"], DEFAULT_SETTINGS.notification.enabled),
      onComplete: readBoolean(notification["onComplete"], DEFAULT_SETTINGS.notification.onComplete),
      onQuestion: readBoolean(notification["onQuestion"], DEFAULT_SETTINGS.notification.onQuestion),
      onPermission: readBoolean(notification["onPermission"], DEFAULT_SETTINGS.notification.onPermission),
      onlyMainSession: readBoolean(
        notification["onlyMainSession"],
        DEFAULT_SETTINGS.notification.onlyMainSession,
      ),
    },
    goal: {
      enabled: readBoolean(goal["enabled"], DEFAULT_SETTINGS.goal.enabled),
      showInSidebar: readBoolean(goal["showInSidebar"], DEFAULT_SETTINGS.goal.showInSidebar),
    },
    scheduling: {
      enabled: readBoolean(scheduling["enabled"], DEFAULT_SETTINGS.scheduling.enabled),
      showInSidebar: readBoolean(scheduling["showInSidebar"], DEFAULT_SETTINGS.scheduling.showInSidebar),
    },
    sidebar: {
      showTools: readBoolean(sidebar["showTools"], DEFAULT_SETTINGS.sidebar.showTools),
      showSubagents: readBoolean(sidebar["showSubagents"], DEFAULT_SETTINGS.sidebar.showSubagents),
    },
    contextStats: {
      enabled: readBoolean(
        contextStats["enabled"],
        legacyShowCache ?? DEFAULT_SETTINGS.contextStats.enabled,
      ),
      showInput: readBoolean(contextStats["showInput"], DEFAULT_SETTINGS.contextStats.showInput),
      showOutput: readBoolean(contextStats["showOutput"], DEFAULT_SETTINGS.contextStats.showOutput),
      showCache: readBoolean(contextStats["showCache"], DEFAULT_SETTINGS.contextStats.showCache),
      showHitRate: readBoolean(contextStats["showHitRate"], DEFAULT_SETTINGS.contextStats.showHitRate),
    },
    time: {
      enabled: readBoolean(time["enabled"], DEFAULT_SETTINGS.time.enabled),
      mode: readTimeMode(time["mode"], DEFAULT_SETTINGS.time.mode),
      intervalSeconds: readIntervalSeconds(time["intervalSeconds"], DEFAULT_SETTINGS.time.intervalSeconds),
      intervalSteps: readIntervalSteps(time["intervalSteps"], DEFAULT_SETTINGS.time.intervalSteps),
      format: readString(time["format"], DEFAULT_SETTINGS.time.format),
      timezone: readString(time["timezone"], DEFAULT_SETTINGS.time.timezone),
    },
    editor: {
      enabled: readBoolean(editor["enabled"], DEFAULT_SETTINGS.editor.enabled),
      command: readString(editor["command"], DEFAULT_SETTINGS.editor.command),
      showHint: readBoolean(editor["showHint"], DEFAULT_SETTINGS.editor.showHint),
    },
    billingGuard: {
      enabled: readBoolean(billingGuard["enabled"], DEFAULT_SETTINGS.billingGuard.enabled),
    },
    commitAttribution: {
      enabled: readBoolean(
        commitAttribution["enabled"],
        DEFAULT_SETTINGS.commitAttribution.enabled,
      ),
      mainEnabled: readBoolean(
        commitAttribution["mainEnabled"],
        DEFAULT_SETTINGS.commitAttribution.mainEnabled,
      ),
      subagentEnabled: readBoolean(
        commitAttribution["subagentEnabled"],
        DEFAULT_SETTINGS.commitAttribution.subagentEnabled,
      ),
      mainTemplate: readNonEmptyString(
        commitAttribution["mainTemplate"],
        DEFAULT_SETTINGS.commitAttribution.mainTemplate,
      ),
      subagentTemplate: readNonEmptyString(
        commitAttribution["subagentTemplate"],
        DEFAULT_SETTINGS.commitAttribution.subagentTemplate,
      ),
      defaultEmail: readString(
        commitAttribution["defaultEmail"],
        DEFAULT_SETTINGS.commitAttribution.defaultEmail,
      ).trim(),
      rules: normalizeCoauthorRules(
        commitAttribution["rules"],
        DEFAULT_SETTINGS.commitAttribution.rules,
      ),
    },
    sessionCleanup: {
      enabled: readBoolean(sessionCleanup["enabled"], DEFAULT_SETTINGS.sessionCleanup.enabled),
      retentionDays: readRetentionDays(
        sessionCleanup["retentionDays"],
        DEFAULT_SETTINGS.sessionCleanup.retentionDays,
      ),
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
 * 输入：任意值 + 默认语言。
 * 输出：合法语言枚举，其余回退默认值。
 */
function readLang(value: unknown, fallback: Lang): Lang {
  return value === "auto" || value === "zh" || value === "en" ? value : fallback
}

/**
 * 输入：任意值 + 默认触发模式。
 * 输出：合法的 TimeTriggerMode 枚举，非合法值回退默认。
 */
function readTimeMode(value: unknown, fallback: TimeTriggerMode): TimeTriggerMode {
  return value === "interval" || value === "steps" ? value : fallback
}

/**
 * 输入：任意值 + 默认秒数。
 * 输出：正整数（向下取整）；小于 MIN_TIME_INTERVAL_SECONDS（30秒）、NaN 或非数字回退默认值。
 */
function readIntervalSeconds(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  const rounded = Math.floor(value)
  return rounded >= MIN_TIME_INTERVAL_SECONDS ? rounded : fallback
}

/**
 * 输入：任意值 + 默认步数。
 * 输出：正整数，向下取整；0、负数、NaN、非数字回退默认值。
 */
function readIntervalSteps(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  const rounded = Math.floor(value)
  return rounded >= 1 ? rounded : fallback
}

/**
 * 输入：任意值 + 默认保留天数。
 * 输出：落在 `[1, 365]` 内的正整数；越界、NaN 或非数字回退默认值。
 */
function readRetentionDays(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  const rounded = Math.floor(value)
  return rounded >= MIN_SESSION_RETENTION_DAYS && rounded <= MAX_SESSION_RETENTION_DAYS
    ? rounded
    : fallback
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
 * 输入：任意值 + 默认字符串。
 * 输出：去除首尾空白后的非空字符串；非字符串或空白回退默认值。
 * 预期：模板等不允许为空的字段使用；空字符串不视为合法覆盖。
 */
function readNonEmptyString(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : fallback
}

