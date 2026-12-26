import type { Settings } from "./settings.ts"
import type { QuotaSnapshotResponse } from "./quota.ts"
import type { ContextTraceData } from "./rpc-trace.ts"
import type { RuleOpenExternalResult, RuleSaveResult, RulesListData } from "./rpc-rules.ts"
import type {
  CustomModelConfig,
  CustomProviderConfig,
  MatchedModelResult,
} from "../provider/types.ts"

/** 面板循环摘要。 */
type PanelLoop = {
  readonly id: string
  readonly mode: "fixed" | "dynamic"
  readonly prompt: string
  readonly nextFireAt?: number
}

/** 面板任务摘要。 */
export type PanelJob = {
  readonly id: string
  readonly cron: string
  readonly prompt: string
  /** true = 循环任务；false/缺失 = 一次性任务。 */
  readonly recurring?: boolean
  /** 用户请求的准点时刻（不含提前量），一次性任务展示用。 */
  readonly requestedAt?: number
  /** 循环任务到期时刻（7 天后自动清理），用于展示剩余天数。 */
  readonly expiresAt?: number
  readonly nextRunAt?: number
}

/** 面板统计。 */
type PanelStats = {
  readonly steps: number
  readonly input: number
  readonly output: number
  readonly cached: number
  /** 最近一步提示词输入 token（单次上下文规模）。 */
  readonly lastInput?: number
  /** 最近一次缓存命中时刻（ms epoch）。 */
  readonly lastCachedAt?: number
  readonly hitRate: number
  readonly subagents: number
  /** 最近一次被调用的工具名；没有记录时为 null。 */
  readonly lastTool: string | null
  readonly tools: readonly { readonly name: string; readonly count: number }[]
}

/** 面板子代理摘要。 */
export type PanelSubagent = {
  readonly id: string
  readonly title: string
  readonly agent?: string
  readonly providerID?: string
  readonly modelID?: string
  readonly outcome?: "succeeded" | "failed" | "interrupted"
  readonly updatedAt: number
  readonly input: number
  readonly output: number
  readonly cached: number
}

/** 子代理展开详情。 */
export type PanelSubagentDetail = {
  readonly steps: number
  readonly input: number
  readonly output: number
  readonly cached: number
  readonly hitRate: number
  readonly tools: readonly { readonly name: string; readonly count: number }[]
}

/** 面板数据。 */
export type PanelData = {
  readonly loops: readonly PanelLoop[]
  readonly jobs: readonly PanelJob[]
  readonly stats: PanelStats
  readonly subagents: readonly PanelSubagent[]
  /** 下次后台自动清理过期会话的计划时刻（ms epoch）。 */
  readonly sessionPruneNextAt?: number
}

/** toast 事件的载荷。 */
type ToolkitToastEvent = {
  readonly reason: "planSkipped"
  readonly kind: "cron" | "loop"
  readonly sessionID: string
}

/** 面板刷新事件的载荷。 */
type PanelUpdatedEvent = {
  readonly sessionID: string
}

/** 受管会话摘要（供 /sessions 列表与清理展示）。 */
export type ManagedSessionSummary = {
  readonly id: string
  readonly title: string
  readonly directory: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly archived: boolean
  readonly running: boolean
  readonly totalTokens: number
}

/** 批量清理过期会话结果。 */
export type SessionsPruneResult = {
  readonly ok: boolean
  readonly retentionDays: number
  readonly matchedCount: number
  readonly deletedIDs: readonly string[]
  readonly skippedRunning: number
  readonly failedCount: number
  readonly error?: string
}

/** 批量清理过期会话的实时进度事件。 */
export type SessionsPruneProgressEvent = {
  readonly done: number
  readonly total: number
  readonly deleted: number
  readonly failed: number
}

/** OpenCode 当前已连接提供商的可用模型条目（供子代理模型白名单选择）。 */
export type AvailableModelInfo = {
  readonly providerID: string
  readonly id: string
  readonly name: string
  /** 模型支持的思考强度 / 变体列表（如 `["low", "medium", "high"]`），无变体时省略。 */
  readonly variants?: readonly string[]
}

/** RPC 调用选项：`location` 决定请求路由到哪个 location 实例。 */
export type RpcCallOptions = {
  readonly location?: { readonly directory: string; readonly workspaceID?: string }
}

/** TUI 侧对 ToolkitRpc 的类型化视图。 */
export type ToolkitRpcClient = {
  settingsGet(input: { readonly layers?: readonly string[] }, options?: RpcCallOptions): Promise<Settings>
  settingsSet(input: Settings & { readonly layers?: readonly string[] }, options?: RpcCallOptions): Promise<Settings>
  panelGet(input: { readonly sessionID: string }, options?: RpcCallOptions): Promise<PanelData>
  subagentGet(input: { readonly sessionID: string }, options?: RpcCallOptions): Promise<PanelSubagentDetail>
  providersGet(input: Record<string, never>, options?: RpcCallOptions): Promise<{ readonly ok: boolean; readonly providers: CustomProviderConfig[]; readonly error?: string }>
  providerSave(input: { readonly provider: CustomProviderConfig }, options?: RpcCallOptions): Promise<{ readonly ok: boolean; readonly error?: string }>
  providerDelete(input: { readonly providerID: string }, options?: RpcCallOptions): Promise<{ readonly ok: boolean; readonly error?: string }>
  providerModelsFetch(input: { readonly baseURL: string; readonly apiKey?: string | undefined }, options?: RpcCallOptions): Promise<{ readonly ok: boolean; readonly models?: CustomModelConfig[]; readonly error?: string }>
  providerModelMatch(input: { readonly modelID: string }, options?: RpcCallOptions): Promise<{ readonly model: MatchedModelResult }>
  availableModelsGet(input: Record<string, never>, options?: RpcCallOptions): Promise<{ readonly ok: boolean; readonly models: readonly AvailableModelInfo[]; readonly error?: string }>
  sessionsList(input: { readonly search?: string; readonly includeArchived?: boolean }, options?: RpcCallOptions): Promise<{ readonly ok: boolean; readonly sessions: ManagedSessionSummary[]; readonly error?: string }>
  sessionDelete(input: { readonly sessionID: string }, options?: RpcCallOptions): Promise<{ readonly ok: boolean; readonly error?: string }>
  sessionsPrune(input: { readonly retentionDays?: number; readonly dryRun?: boolean; readonly excludeSessionIDs?: readonly string[] }, options?: RpcCallOptions): Promise<SessionsPruneResult>
  contextTraceGet(input: { readonly sessionID: string }, options?: RpcCallOptions): Promise<ContextTraceData>
  rulesList(input: Record<string, never>, options?: RpcCallOptions): Promise<RulesListData>
  ruleSave(input: { readonly path: string; readonly content: string }, options?: RpcCallOptions): Promise<RuleSaveResult>
  ruleOpenExternal(input: { readonly path: string; readonly editorCommand?: string }, options?: RpcCallOptions): Promise<RuleOpenExternalResult>
  quotaGet(input: Record<string, never>, options?: RpcCallOptions): Promise<QuotaSnapshotResponse>
  events: {
    on(
      name: "toast",
      handler: (event: { readonly data: ToolkitToastEvent }) => void,
    ): () => void
    on(
      name: "panelUpdated",
      handler: (event: { readonly data: PanelUpdatedEvent }) => void,
    ): () => void
    on(
      name: "settingsUpdated",
      handler: (event: { readonly data: Settings }) => void,
    ): () => void
    on(
      name: "sessionsPruneProgress",
      handler: (event: { readonly data: SessionsPruneProgressEvent }) => void,
    ): () => void
  }
}
