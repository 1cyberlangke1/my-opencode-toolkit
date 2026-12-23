import type { QuotaSettings } from "./settings.ts"

/** 单个配额时间窗口（如 5h 滚动、周、月、Premium 次数等）。 */
export type QuotaWindow = {
  readonly id: string
  readonly label: string
  /** 已用百分比（0 ~ 100，允许保留一位小数或取整展示）。 */
  readonly percent: number
  /** 是否已触发限流。 */
  readonly limited: boolean
  /** 重置时刻（ms epoch），未知时省略。 */
  readonly resetsAt?: number
  /** 可选附加说明（如 `$12.5/$60` 或 `120/300`）。 */
  readonly detail?: string
}

/** 单个已登录套餐的配额快照（仅含脱敏后的可视化字段，不含任何凭证）。 */
export type QuotaPlanSnapshot = {
  readonly id: string
  /** 关联的 OpenCode providerID 列表（小写归一化匹配）。 */
  readonly providerIDs: readonly string[]
  /** 若该套餐/预算仅覆盖特定模型，填入 `providerID/modelID` 列表；缺省表示覆盖整个 provider。 */
  readonly modelIDs?: readonly string[]
  readonly label: string
  readonly source: "native" | "oauth" | "api"
  readonly windows: readonly QuotaWindow[]
  readonly fetchedAt: number
}

/** 服务端 RPC `quotaGet` 返回结构。 */
export type QuotaSnapshotResponse = {
  readonly ok: boolean
  readonly plans: readonly QuotaPlanSnapshot[]
  readonly fetchedAt: number
}

/** 当前会话或存活子代理正在使用的模型引用。 */
export type ActiveModelRef = {
  readonly providerID: string
  readonly modelID: string
}

/** OpenCode 原生 `UsageLimitsInfo` 的最小鸭子类型，避免 shared 层直接耦合宿主 schema。 */
export type NativeUsageLimitsLike = {
  readonly go?: {
    readonly rolling: { readonly percent: number; readonly limited: boolean; readonly resetsAt: number }
    readonly weekly: { readonly percent: number; readonly limited: boolean; readonly resetsAt: number }
    readonly monthly: { readonly percent: number; readonly limited: boolean; readonly resetsAt: number }
  }
  readonly budgets?: readonly {
    readonly id: string
    readonly limit: number
    readonly spent: number
    readonly coverage: "all" | "models"
    readonly models: readonly { readonly providerID: string; readonly modelID: string; readonly name: string }[]
    readonly resetsAt: number
  }[]
}

/** 输入：任意数值；输出：钳制到 `[0, 100]` 的有限数。 */
export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  if (value <= 0) return 0
  if (value >= 100) return 100
  return Math.round(value * 10) / 10
}

/**
 * 输入：时间戳（可能是秒或毫秒）。
 * 输出：归一化后的毫秒时间戳；无效时 `undefined`。
 */
export function normalizeEpochMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    // 10 位秒级时间戳统一转为毫秒。
    return value < 1_000_000_000_000 ? Math.round(value * 1000) : Math.round(value)
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
  }
  return undefined
}

/**
 * 输入：OpenCode 原生 `UsageLimitsInfo` + 当前时间戳。
 * 输出：归一化后的套餐配额列表（OpenCode Go + Console Budgets）。
 */
export function normalizeUsageLimitsToPlans(
  limits: NativeUsageLimitsLike | null | undefined,
  now = Date.now(),
): readonly QuotaPlanSnapshot[] {
  if (limits === null || limits === undefined) return []
  const plans: QuotaPlanSnapshot[] = []

  if (limits.go !== undefined) {
    const go = limits.go
    const toWindow = (
      id: string,
      label: string,
      meter: { readonly percent: number; readonly limited: boolean; readonly resetsAt: number },
    ): QuotaWindow => {
      const resetsAt = normalizeEpochMs(meter.resetsAt)
      return {
        id,
        label,
        percent: clampPercent(meter.percent),
        limited: meter.limited,
        ...(resetsAt === undefined ? {} : { resetsAt }),
      }
    }
    plans.push({
      id: "opencode-go",
      providerIDs: ["opencode-go"],
      label: "OpenCode Go",
      source: "native",
      windows: [
        toWindow("rolling", "5h", go.rolling),
        toWindow("weekly", "7d", go.weekly),
        toWindow("monthly", "30d", go.monthly),
      ],
      fetchedAt: now,
    })
  }

  const budgets = limits.budgets ?? []
  if (budgets.length > 0) {
    const allWindows: QuotaWindow[] = []
    const modelWindows: QuotaWindow[] = []
    const modelProviderSet = new Set<string>(["opencode"])
    const modelSet = new Set<string>()

    for (let i = 0; i < budgets.length; i += 1) {
      const budget = budgets[i]
      if (budget === undefined || budget.limit <= 0) continue
      const percent = clampPercent((budget.spent / budget.limit) * 100)
      const resetsAt = normalizeEpochMs(budget.resetsAt)
      const win: QuotaWindow = {
        id: budget.id,
        label: budgets.length === 1 ? "budget" : `budget#${String(i + 1)}`,
        percent,
        limited: budget.spent >= budget.limit,
        detail: `$${budget.spent.toFixed(2)}/$${budget.limit.toFixed(2)}`,
        ...(resetsAt === undefined ? {} : { resetsAt }),
      }
      if (budget.coverage === "all") {
        allWindows.push(win)
      } else {
        modelWindows.push(win)
        for (const m of budget.models) {
          if (m.providerID.length > 0) modelProviderSet.add(m.providerID.toLowerCase())
          if (m.providerID.length > 0 && m.modelID.length > 0) {
            modelSet.add(`${m.providerID.toLowerCase()}/${m.modelID.toLowerCase()}`)
          }
        }
      }
    }

    if (allWindows.length > 0) {
      plans.push({
        id: "opencode-budgets",
        providerIDs: ["opencode"],
        label: "OpenCode Console",
        source: "native",
        windows: allWindows,
        fetchedAt: now,
      })
    }
    if (modelWindows.length > 0) {
      plans.push({
        id: allWindows.length > 0 ? "opencode-budgets-models" : "opencode-budgets",
        providerIDs: [...modelProviderSet],
        ...(modelSet.size > 0 ? { modelIDs: [...modelSet] } : {}),
        label: "OpenCode Console",
        source: "native",
        windows: modelWindows,
        fetchedAt: now,
      })
    }
  }

  return plans
}

/** 判断套餐的所有带重置时刻的窗口是否均已过期。 */
function isPlanExpired(plan: QuotaPlanSnapshot, now: number): boolean {
  const timed = plan.windows.filter((w) => w.resetsAt !== undefined)
  return timed.length > 0 && timed.every((w) => (w.resetsAt ?? 0) <= now)
}

/**
 * 输入：原生套餐列表 + 服务端第三方套餐列表 + 可选当前时间。
 * 输出：按 id 去重合并后的列表（未过期优先，其次原生优先，保留稳定顺序）。
 */
export function mergeQuotaPlans(
  nativePlans: readonly QuotaPlanSnapshot[],
  serverPlans: readonly QuotaPlanSnapshot[],
  now = Date.now(),
): readonly QuotaPlanSnapshot[] {
  const indexByKey = new Map<string, number>()
  const merged: QuotaPlanSnapshot[] = []
  for (const plan of [...nativePlans, ...serverPlans]) {
    if (plan.windows.length === 0) continue
    const key = plan.id.toLowerCase()
    const existingIndex = indexByKey.get(key)
    if (existingIndex === undefined) {
      indexByKey.set(key, merged.length)
      merged.push(plan)
      continue
    }
    const existing = merged[existingIndex]
    if (existing === undefined) continue
    const existingExpired = isPlanExpired(existing, now)
    const incomingExpired = isPlanExpired(plan, now)
    if ((existingExpired && !incomingExpired) || (existingExpired && incomingExpired && plan.fetchedAt > existing.fetchedAt)) {
      merged[existingIndex] = plan
    }
  }
  return merged
}

/**
 * 输入：当前会话模型 + 子代理列表（已排除被删除/归档的子代理）。
 * 输出：去重后的活跃模型引用集合（仅包含主会话与运行中子代理，已结束子代理不计入）。
 */
export function collectActiveModelRefs(
  activeModel: ActiveModelRef | undefined,
  subagents: readonly { readonly providerID?: string; readonly modelID?: string; readonly outcome?: string }[],
): readonly ActiveModelRef[] {
  const seen = new Set<string>()
  const refs: ActiveModelRef[] = []
  const push = (providerID: string | undefined, modelID: string | undefined): void => {
    const p = providerID?.trim().toLowerCase() ?? ""
    if (p.length === 0) return
    const m = modelID?.trim().toLowerCase() ?? ""
    const key = `${p}/${m}`
    if (seen.has(key)) return
    seen.add(key)
    refs.push({ providerID: p, modelID: m })
  }

  if (activeModel !== undefined) push(activeModel.providerID, activeModel.modelID)
  for (const subagent of subagents) {
    if (subagent.outcome !== undefined) continue
    push(subagent.providerID, subagent.modelID)
  }
  return refs
}

/**
 * 输入：单个套餐快照 + 活跃模型引用列表（含主会话与未清理子代理）。
 * 输出：当前是否正在使用该套餐的模型。
 */
export function planMatchesActiveModels(
  plan: QuotaPlanSnapshot,
  activeRefs: readonly ActiveModelRef[],
): boolean {
  if (activeRefs.length === 0) return false
  const allowedProviders = new Set(plan.providerIDs.map((id) => id.toLowerCase()))
  const allowedModels =
    plan.modelIDs !== undefined && plan.modelIDs.length > 0
      ? new Set(plan.modelIDs.map((id) => id.toLowerCase()))
      : undefined

  for (const ref of activeRefs) {
    if (allowedModels !== undefined) {
      if (ref.modelID.length > 0 && allowedModels.has(`${ref.providerID}/${ref.modelID}`)) return true
      continue
    }
    if (allowedProviders.has(ref.providerID)) return true
  }
  return false
}

/**
 * 输入：全部已登录套餐 + 用户配额设置 + 主会话模型 + 存活子代理列表。
 * 输出：当前侧边栏应当渲染的套餐列表。
 * 预期：
 *   - `off`：始终返回空；
 *   - `disabledPlans` 中的套餐一律过滤；
 *   - `always`：返回所有未禁用的已登录套餐；
 *   - `plan-only`（默认）：仅返回主会话或运行中子代理命中该套餐模型的项；子代理结束后立即隐藏。
 */
export function filterVisibleQuotaPlans(input: {
  readonly plans: readonly QuotaPlanSnapshot[]
  readonly settings: QuotaSettings
  readonly activeModel?: ActiveModelRef
  readonly subagents: readonly { readonly providerID?: string; readonly modelID?: string; readonly outcome?: string }[]
}): readonly QuotaPlanSnapshot[] {
  if (input.settings.displayMode === "off") return []
  const disabled = new Set(input.settings.disabledPlans.map((id) => id.trim().toLowerCase()))
  const enabledPlans = input.plans.filter(
    (plan) => plan.windows.length > 0 && !disabled.has(plan.id.toLowerCase()),
  )
  if (enabledPlans.length === 0) return []
  if (input.settings.displayMode === "always") return enabledPlans

  const activeRefs = collectActiveModelRefs(input.activeModel, input.subagents)
  return enabledPlans.filter((plan) => planMatchesActiveModels(plan, activeRefs))
}

/**
 * 输入：已用百分比（0~100）+ 进度条字符宽度（默认 10）。
 * 输出：等宽 Unicode 进度条（`█` + `░`）。
 */
export function renderProgressBar(percent: number, width = 10): string {
  const safeWidth = Math.max(4, Math.floor(width))
  const clamped = clampPercent(percent)
  const filled = Math.min(safeWidth, Math.max(0, Math.round((clamped / 100) * safeWidth)))
  return `${"█".repeat(filled)}${"░".repeat(safeWidth - filled)}`
}

/**
 * 输入：距重置剩余毫秒数。
 * 输出：单单位紧凑倒计时（如 `45m`、`4h`、`5d`）；无效或已过期返回空串。
 */
export function formatQuotaReset(remainingMs: number): string {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return ""
  const totalMinutes = Math.ceil(remainingMs / 60_000)
  if (totalMinutes < 60) return `${String(totalMinutes)}m`
  const totalHours = Math.round(remainingMs / 3_600_000)
  if (totalHours < 24) return `${String(totalHours)}h`
  const totalDays = Math.round(remainingMs / 86_400_000)
  return `${String(totalDays)}d`
}

/** 输入：一个或多个套餐；输出：所有窗口中的最高占用百分比与是否触发限流。 */
export function summarizeQuotaPeak(
  plans: readonly QuotaPlanSnapshot[],
): { readonly percent: number; readonly limited: boolean } {
  let maxPercent = 0
  let limited = false
  for (const plan of plans) {
    for (const win of plan.windows) {
      if (win.percent > maxPercent) maxPercent = win.percent
      if (win.limited) limited = true
    }
  }
  return { percent: clampPercent(maxPercent), limited }
}
