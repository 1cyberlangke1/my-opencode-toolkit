/**
 * 界面文案。
 *
 * 源码里只引用键名，所有用户可见文字都来自语言文件。
 */
export type Messages = {
  readonly command: {
    readonly title: string
    readonly description: string
    readonly group: string
    readonly loop: string
    readonly cron: string
  }
  readonly menu: {
    readonly title: string
    readonly language: string
    readonly notifications: string
    readonly scheduling: string
    readonly sidebar: string
    readonly contextStats: string
    readonly showInput: string
    readonly showOutput: string
    readonly showHitRate: string
    readonly onComplete: string
    readonly onQuestion: string
    readonly onPermission: string
    readonly onlyMainSession: string
    readonly on: string
    readonly off: string
    readonly auto: string
    readonly chinese: string
    readonly english: string
    readonly showCache: string
    readonly showTools: string
    readonly showSubagents: string
    /** 套餐配额侧边栏设置。 */
    readonly quotaDisplayMode: string
    readonly quotaModePlanOnly: string
    readonly quotaModeAlways: string
    readonly quotaModeOff: string
    readonly quotaPlans: string
    readonly quotaPlansAllEnabled: string
    readonly quotaPlansDisabledCount: (count: number) => string
    readonly quotaPlansPickerTitle: string
    readonly quotaPlansPickerDesc: string
    readonly quotaPlansEmpty: string
    readonly quotaPlansEnabled: string
    readonly quotaPlansDisabled: string
    /** 主菜单分类：界面偏好。 */
    readonly appearance: string
    /** 外部编辑器子菜单。 */
    readonly editor: string
    readonly editorCommand: string
    readonly editorShowHint: string
    readonly editorOpenNow: string
    /** 会话管理与定时自动清理。 */
    readonly sessionCleanup: string
    readonly sessionCleanupRetentionDays: string
    readonly sessionCleanupShowInSidebar: string
    readonly sessionCleanupDaysSuffix: (days: number) => string
    readonly sessionCleanupManageNow: string
    /** 子代理模型白名单守卫。 */
    readonly subagentModelGuard: string
    readonly subagentModelGuardModels: string
    readonly subagentModelGuardPruneUnavailable: string
    readonly subagentModelGuardCount: (count: number) => string
    readonly subagentModelGuardNone: string
    readonly subagentModelGuardPickerTitle: string
    readonly subagentModelGuardPickerDesc: string
    readonly subagentModelGuardPickerHint: string
    readonly subagentModelGuardToggleKey: string
    readonly subagentModelGuardSave: string
    readonly subagentModelGuardCancel: string
    readonly subagentModelGuardClear: string
    readonly subagentModelGuardEmpty: string
    readonly subagentModelGuardUnavailable: string
    readonly subagentModelGuardLoadFailed: string
    readonly subagentModelGuardFilterAll: string
    readonly subagentModelGuardFilterSelected: string
    readonly subagentModelGuardToggleAllKey: string
    readonly subagentModelGuardSelectAll: string
    readonly subagentModelGuardInvert: string
    readonly subagentModelGuardInvertKey: string
    readonly subagentModelGuardExpandKey: string
    readonly subagentModelGuardEffortAll: (count: number) => string
    readonly subagentModelGuardEffortPartial: (selected: number, total: number) => string
    readonly subagentModelGuardEffortNone: (total: number) => string
    readonly subagentModelGuardPruneBtn: (count: number) => string
    readonly subagentModelGuardAutoPruned: (count: number) => string
    readonly subagentModelGuardSavedWhileOff: string
    /** 时间感知子菜单。 */
    readonly time: string
    readonly timeMode: string
    readonly timeModeInterval: string
    readonly timeModeSteps: string
    readonly timeFormat: string
    readonly timeTimezone: string
    /** 时间设置非法时的提示。 */
    readonly timeInvalidTimezone: string
    readonly timeStepsSuffix: (steps: number) => string
    /** 计费守护子菜单。 */
    readonly billingGuard: string
    /** 底栏计费守护 emoji 图例说明。 */
    readonly billingLegend: string
    /** 设置面板分页标题与分组头。 */
    readonly tabFeatures: string
    readonly tabUi: string
    readonly tabCommit: string
    readonly tabProviders: string
    readonly footerHeader: string
    readonly timeSecondsLabel: string
    readonly timeStepsLabel: string
    readonly footerHint: string
    readonly footerHintEditing: string
    readonly footerHintPicker: string
    readonly searchPlaceholder: string
    readonly invalidInput: string
    /** 提交共作者署名子菜单。 */
    readonly commitAttribution: string
    readonly commitAttributionMainEnabled: string
    readonly commitAttributionSubagentEnabled: string
    readonly commitAttributionIncludeSwitchedModels: string
    readonly commitAttributionRestoreDefaults: string
    readonly commitAttributionRestoreConfirm: string
    readonly commitAttributionRestoreYes: string
    readonly commitAttributionRestoreCancel: string
    readonly commitAttributionRestored: string
    readonly commitAttributionMainTemplate: string
    readonly commitAttributionSubagentTemplate: string
    readonly commitAttributionShowTokenUsage: string
    readonly commitAttributionShowCost: string
    readonly commitAttributionCostCurrency: string
    readonly commitAttributionUsageTemplate: string
    readonly commitAttributionUsageTemplateAuto: string
    readonly commitAttributionUsageTemplateHint: string
    readonly commitAttributionTemplateHint: string
    readonly commitAttributionDefaultEmail: string
    readonly commitAttributionRules: string
    readonly commitAttributionRuleAdd: string
    readonly commitAttributionRuleMoveUp: string
    readonly commitAttributionRuleMoveDown: string
    readonly commitAttributionRuleEditKeywords: string
    readonly commitAttributionRuleEditEmail: string
    readonly commitAttributionRuleDelete: string
    readonly commitAttributionRulePromptKeywords: string
    readonly commitAttributionRulePromptEmail: string
    readonly commitAttributionRuleInvalidKeywords: string
    readonly commitAttributionRuleInvalidEmail: string
  }
  /** 更新检查与启动更新的文案。 */
  readonly update: {
    readonly title: string
    readonly upToDate: string
    readonly failed: string
    readonly updateNow: string
    readonly cancel: string
    readonly confirm: (currentVersion: string, latestVersion: string) => string
    readonly running: string
    readonly succeeded: string
    readonly runFailed: string
  }
  readonly panel: {
    readonly quota: string
    readonly quotaLimited: string
    readonly quotaPlanClaude: string
    readonly quotaPlanOpenAI: string
    readonly quotaPlanConsole: string
    readonly quotaWindowBudget: string
    readonly quotaWindowPremium: string
    readonly noTools: string
    readonly scheduling: string
    readonly sessionCleanup: string
    readonly next: string
    readonly hitRate: string
    readonly input: string
    readonly output: string
    readonly cached: string
    readonly tools: string
    readonly subagents: string
    readonly ago: string
    readonly loading: string
    readonly error: string
    readonly rpcUnavailable: string
    readonly more: (hidden: number) => string
    /** 循环任务剩余天数；到期后会被自动清理。 */
    readonly expires: (days: string) => string
  }
  readonly toast: {
    /** Plan 模式跳过 cron 注入时的提示。 */
    readonly planSkippedCron: string
    /** Plan 模式跳过 loop 注入时的提示。 */
    readonly planSkippedLoop: string
  }
  readonly notification: {
    readonly title: string
    readonly completed: string
    readonly question: string
    readonly permission: string
    readonly user: string
    readonly assistant: string
  }
  readonly footer: {
    /** 输入框底栏左侧的外部编辑器按键提示标签。 */
    readonly editorHint: string
  }
  /** cron 的人类可读描述；days 是周日到周六的短名。 */
  readonly cron: {
    readonly everyMinute: string
    readonly everyNMinutes: (n: string) => string
    readonly everyHour: string
    readonly everyHourAt: (minute: string) => string
    readonly everyNHoursAt: (n: string, minute: string) => string
    readonly daily: (time: string) => string
    readonly weekly: (day: string, time: string) => string
    readonly weekdays: (time: string) => string
    readonly oneShot: (time: string) => string
    readonly days: readonly string[]
  }
  /** 自定义提供商管理文案。 */
  readonly provider: {
    readonly commandTitle: string
    readonly commandDescription: string
    readonly menuTitle: string
    readonly addProvider: string
    readonly editTitle: string
    readonly promptBaseUrl: string
    readonly promptApiKey: string
    readonly promptName: string
    readonly fieldBaseUrl: string
    readonly fieldApiKey: string
    readonly fieldName: string
    readonly fieldNpm: string
    readonly customInput: string
    readonly unknownError: string
    readonly notSet: string
    readonly modelsCount: (count: number) => string
    readonly refetchModels: string
    readonly refetching: string
    readonly refetchSuccess: (count: number) => string
    readonly refetchFailed: string
    readonly modelMatchFailed: string
    readonly manageModels: string
    readonly modelsTitle: string
    readonly addModelManual: string
    readonly promptModelId: string
    readonly modelEditTitle: string
    readonly modelEnabled: string
    readonly modelName: string
    readonly modelContextWindow: string
    readonly modelMaxOutput: string
    readonly modelTools: string
    readonly modelVision: string
    readonly modelAudio: string
    readonly modelVideo: string
    readonly modelRematch: string
    readonly deleteModel: string
    readonly delete: string
    readonly confirmDelete: (name: string) => string
    readonly saveSuccess: (name: string) => string
    readonly saveFailed: string
    readonly deleteSuccess: string
  }
  /** 计费守护纯符号图标（与上下文统计行风格一致）。 */
  readonly billing: {
    readonly icons: {
      readonly offPeak: string
      readonly peak: string
      readonly standard: string
      readonly cliff: string
      readonly cache: string
      readonly cacheExpired: string
      readonly modelSwitched: string
      readonly prefixChanged: string
    }
  }
  /** 会话管理与定时清理文案。 */
  readonly sessions: {
    readonly commandTitle: string
    readonly commandDescription: string
    readonly menuTitle: (count: number) => string
    readonly searchPlaceholder: string
    readonly emptyList: string
    readonly pruneAction: (days: number) => string
    readonly pruneMatchedDetail: (count: number) => string
    readonly pruneNone: (days: number) => string
    readonly pruneConfirm: (count: number, days: number) => string
    readonly pruneRunning: (done: number, total: number) => string
    readonly pruneSuccess: (count: number) => string
    readonly prunePartial: (deleted: number, failed: number) => string
    readonly pruneFailed: string
    readonly deleteTitle: string
    readonly deleteConfirm: (title: string, id: string) => string
    readonly deleting: (title: string) => string
    readonly deleteSuccess: (title: string) => string
    readonly deleteFailed: string
    readonly confirmDeleteLabel: string
    readonly cannotDeleteActive: string
    readonly runningTag: string
    readonly archivedTag: string
    readonly ageUnknown: string
    readonly ageJustNow: string
    readonly ageMinutes: (n: number) => string
    readonly ageHours: (n: number) => string
    readonly ageDays: (n: number) => string
  }
  readonly dialog: {
    readonly selectHint: string
    readonly promptHint: string
    readonly confirmHint: string
    readonly alertHint: string
    readonly ok: string
    readonly cancel: string
    readonly emptySearch: string
    readonly groupSettings: string
    readonly groupDialog: string
    readonly keyUp: string
    readonly keyDown: string
    readonly keyAdjustMinus: string
    readonly keyAdjustPlus: string
    readonly keyToggle: string
    readonly keyActivate: string
    readonly keyNextTab: string
    readonly keyPrevTab: string
    readonly keyUpdate: string
    readonly keyClose: string
    readonly keyCommit: string
    readonly keyCancelEdit: string
    readonly keySelect: string
    readonly keyPrev: string
    readonly keyNext: string
    readonly keyConfirm: string
  }
  readonly trace: {
    readonly commandTitle: string
    readonly commandDescription: string
    readonly title: string
    readonly noSession: string
    readonly initialSystem: string
    readonly toolbarDuration: string
    readonly toolbarTurns: string
    readonly toolbarCalls: string
    readonly toolbarSubCalls: string
    readonly searchLabel: string
    readonly searchPlaceholder: string
    readonly refreshLabel: string
    readonly backLabel: string
    readonly laneInput: string
    readonly laneModel: string
    readonly laneTool: string
    readonly kindSystem: string
    readonly kindUser: string
    readonly kindContext: string
    readonly kindAssistant: string
    readonly kindTool: string
    readonly kindSubtool: string
    readonly kindCompaction: string
    readonly tabOverview: string
    readonly tabPreview: string
    readonly tabRaw: string
    readonly tabInput: string
    readonly tabOutput: string
    readonly tabSystemPrompt: string
    readonly tabTools: string
    readonly statusCompleted: string
    readonly statusRunning: string
    readonly statusError: string
    readonly fieldSource: string
    readonly fieldStatus: string
    readonly fieldTokens: string
    readonly sectionPreview: string
    readonly thinkingLabel: string
    readonly sectionTiming: string
    readonly fieldStartedAt: string
    readonly fieldTotalDuration: string
    readonly fieldReasoningDuration: string
    readonly fieldGenDuration: string
    readonly fieldThroughput: string
    readonly emptyTrace: string
    readonly emptyContent: string
    readonly emptyTools: string
    readonly footerHint: string
    readonly turnBadge: (turn: number) => string
    readonly turnStep: (turn: number, step: number) => string
    readonly turnsCount: (count: number) => string
    readonly requestNumber: (num: number) => string
    readonly lineRange: (start: number, end: number, total: number) => string
    readonly scrollHint: string
    readonly scrollHintPaged: string
  }
  readonly rules: {
    readonly commandTitle: string
    readonly commandDescription: string
    readonly title: string
    readonly searchPlaceholder: string
    readonly scopeGlobal: string
    readonly scopeProject: string
    readonly scopeNested: string
    readonly scopeInstruction: string
    readonly statusActive: string
    readonly statusFallback: string
    readonly statusLazy: string
    readonly statusMissing: string
    readonly statusUrl: string
    readonly actionEdit: string
    readonly actionCreate: string
    readonly actionOpenExternal: string
    readonly actionRefresh: string
    readonly actionSave: string
    readonly actionCancel: string
    readonly actionBack: string
    readonly emptySelection: string
    readonly emptyFile: string
    readonly missingFileHint: string
    readonly remoteUrlHint: string
    readonly loadFailed: string
    readonly saveFailed: string
    readonly openExternalFailed: string
    readonly refreshedToast: string
    readonly savedToast: (displayPath: string) => string
    readonly createdToast: (displayPath: string) => string
    readonly openedExternalToast: (editor: string) => string
    readonly summaryStats: (files: number, lines: number, tokens: string) => string
    readonly footerHint: string
    readonly footerHintEditing: string
  }
  /** 提交前单 AI 模型 Token 消耗与花费的内置多语言格式化。 */
  readonly commitUsage: {
    readonly format: (input: {
      readonly actor: string
      readonly showTokens: boolean
      readonly showCost: boolean
      readonly totalTokens: string
      readonly inputTokens: string
      readonly outputTokens: string
      readonly reasoningTokens?: string
      readonly cacheReadTokens: string
      readonly cacheWriteTokens: string
      readonly hasCache: boolean
      readonly cost: string
    }) => string
  }
}
