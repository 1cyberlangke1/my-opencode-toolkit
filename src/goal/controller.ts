import type { JsonStore } from "../shared/json.ts"
import { globalRegistry } from "../shared/serial.ts"
import { clearGoal, createGoal, nowSeconds, readGoal, setGoalStatus, withGoalLock, writeGoal } from "./store.ts"
import type { Goal } from "./types.ts"

/** 一次记账的增量。 */
export type GoalUsage = {
  readonly tokens: number
  /** 完整提示词增量；旧调用方不传时只更新总量。 */
  readonly input?: number
  /** 输出增量（含 reasoning）。 */
  readonly output?: number
  /** 缓存读取增量。 */
  readonly cached?: number
  readonly elapsedSeconds: number
}

/** 一次记账的结果：新目标 + 本次是否刚刚跨过预算上限。 */
export type GoalUsageTransition = {
  readonly goal: Goal | null
  /** 仅当记账前是 active、记账后变成 budget_limited 时为 true；后续步骤不会重复为 true。 */
  readonly budgetLimited: boolean
}

/**
 * 无目标会话的进程级否定缓存。
 *
 * 输入：会话 ID。
 * 输出：该会话在 TTL 内是否确定没有 goal。
 * 预期：多 location 实例共享同一份（goal 存档与 storage 都是进程级共享）；
 *       `setGoal` / `clearGoal` 同步失效；TTL 只兜底别的进程的写入。
 */
const NEGATIVE_CACHE_KEY = Symbol.for("my-opencode-toolkit.goal-negative-cache")

/** 否定缓存有效期。 */
export const GOAL_NEGATIVE_CACHE_TTL_MS = 60_000

/** 否定缓存上限；超过后按最旧淘汰，避免长期运行无限增长。 */
export const GOAL_NEGATIVE_CACHE_MAX = 4_096

/** 输入：无；输出：进程级共享的「无目标」标记表。 */
function negativeCache(): Map<string, number> {
  return globalRegistry(NEGATIVE_CACHE_KEY, () => new Map<string, number>())
}

/** 输入：会话 + 当前时刻；输出：TTL 内是否确认没有目标。预期：过期条目顺手删除。 */
function hasNoGoal(sessionID: string, at: number): boolean {
  const cache = negativeCache()
  const markedAt = cache.get(sessionID)
  if (markedAt === undefined) return false
  if (at - markedAt < GOAL_NEGATIVE_CACHE_TTL_MS) return true
  cache.delete(sessionID)
  return false
}

/** 输入：会话 + 当前时刻；输出：无。预期：刷新 LRU 位置并保证容量上限。 */
function markNoGoal(sessionID: string, at: number): void {
  const cache = negativeCache()
  cache.delete(sessionID)
  cache.set(sessionID, at)
  while (cache.size > GOAL_NEGATIVE_CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

/** 输入：会话；输出：无。预期：目标出现后同步失效否定缓存。 */
function forgetNoGoal(sessionID: string): void {
  negativeCache().delete(sessionID)
}

/** 输入：无；输出：无。预期：测试或显式刷新时清空进程级否定缓存。 */
export function clearGoalNegativeCache(): void {
  negativeCache().clear()
}

/** 目标控制器：所有方法异步，读写都经过插件存储。 */
export type GoalController = {
  setGoal(sessionID: string, objective: string, tokenBudget?: number): Promise<Goal>
  getGoal(sessionID: string): Promise<Goal | null>
  /**
   * 输入：会话 ID。
   * 输出：TTL 内是否确定没有目标（进程级否定缓存命中）。
   * 预期：可选——旧替身实现可不提供，调用方缺失时回落正常读存储；真实控制器必提供。
   */
  hasNoGoal?(sessionID: string): boolean
  pauseGoal(sessionID: string): Promise<Goal | null>
  resumeGoal(sessionID: string): Promise<Goal | null>
  clearGoal(sessionID: string): Promise<boolean>
  markComplete(sessionID: string): Promise<Goal | null>
  markBlocked(sessionID: string, reason: string): Promise<Goal | null>
  accountUsage(sessionID: string, usage: GoalUsage): Promise<Goal | null>
  /**
   * 输入：会话 + 增量。
   * 输出：记账后的目标 + 是否跨过预算。
   * 预期：一次读改写同时给出两个信息；调用方不需要先 getGoal 再 accountUsage。
   */
  accountUsageWithTransition(sessionID: string, usage: GoalUsage): Promise<GoalUsageTransition>
}

/**
 * 输入：插件存储。
 * 输出：目标控制器。
 * 预期：所有状态转换都落盘；不合法转换返回 `null` 或原目标，不抛异常。
 */
export function createGoalController(store: JsonStore): GoalController {
  /**
   * 输入：会话 + 增量。
   * 输出：记账后的目标 + 是否跨过预算。
   * 预期：一次 readGoal + 一次 writeGoal；调用方不需要再单独 getGoal。
   *       没有目标的会话命中否定缓存时直接返回，跳过 storage.get。
   */
  const accountUsageWithTransition = async (
    sessionID: string,
    usage: GoalUsage,
  ): Promise<GoalUsageTransition> => {
    if (hasNoGoal(sessionID, Date.now())) return { goal: null, budgetLimited: false }
    const goal = await readGoal(store, sessionID)
    if (goal === null) {
      markNoGoal(sessionID, Date.now())
      return { goal: null, budgetLimited: false }
    }
    if (goal.status !== "active") return { goal, budgetLimited: false }

    const delta = (value: number | undefined): number =>
      value !== undefined && Number.isFinite(value) ? Math.max(0, value) : 0
    const tokenDelta = delta(usage.tokens)
    const timeDelta = delta(usage.elapsedSeconds)
    if (tokenDelta === 0 && timeDelta === 0) return { goal, budgetLimited: false }

    const nextTokens = goal.tokensUsed + tokenDelta
    const hasBreakdown = usage.input !== undefined || usage.output !== undefined || usage.cached !== undefined
    const budgetReached = goal.tokenBudget !== undefined && nextTokens >= goal.tokenBudget
    const updated: Goal = {
      ...goal,
      tokensUsed: nextTokens,
      timeUsedSeconds: goal.timeUsedSeconds + timeDelta,
      updatedAt: nowSeconds(),
      ...(hasBreakdown
        ? {
            inputTokens: (goal.inputTokens ?? 0) + delta(usage.input),
            outputTokens: (goal.outputTokens ?? 0) + delta(usage.output),
            cachedTokens: (goal.cachedTokens ?? 0) + delta(usage.cached),
          }
        : {}),
      ...(budgetReached ? { status: "budget_limited" as const } : {}),
    }
    await writeGoal(store, updated)
    return { goal: updated, budgetLimited: budgetReached }
  }

  const core = {
    async setGoal(sessionID: string, objective: string, tokenBudget?: number): Promise<Goal> {
      // 目标即将出现：立刻失效否定缓存，后续记账必须重新读存储。
      forgetNoGoal(sessionID)
      await clearGoal(store, sessionID)
      const goal = await createGoal(store, sessionID, objective)
      // 非法预算（0/负数/NaN）当作没设置，避免第一次记账就直接 budget_limited。
      const budget =
        tokenBudget !== undefined && Number.isFinite(tokenBudget) && tokenBudget > 0 ? tokenBudget : undefined
      if (budget === undefined) return goal
      const withBudget: Goal = { ...goal, tokenBudget: budget }
      await writeGoal(store, withBudget)
      return withBudget
    },

    /**
     * 输入：会话 ID。
     * 输出：目标或 null。
     * 预期：否定缓存命中（TTL 内确定无目标）时直接返回 null，跳过一次 storage 读；
     *       正常读到 null 时顺手标记缓存，下次同会话走快速路径。
     */
    async getGoal(sessionID: string) {
      if (hasNoGoal(sessionID, Date.now())) return null
      const goal = await readGoal(store, sessionID)
      if (goal === null) markNoGoal(sessionID, Date.now())
      return goal
    },

    hasNoGoal(sessionID: string) {
      return hasNoGoal(sessionID, Date.now())
    },

    async pauseGoal(sessionID: string) {
      // 只允许 active → paused：已 complete/blocked/budget_limited 的目标不覆写。
      const existing = await readGoal(store, sessionID)
      if (existing?.status !== "active") return null
      return setGoalStatus(store, sessionID, "paused")
    },

    async resumeGoal(sessionID: string) {
      const existing = await readGoal(store, sessionID)
      if (existing === null) return null
      if (existing.status === "active") return existing
      return setGoalStatus(store, sessionID, "active")
    },

    async clearGoal(sessionID: string) {
      const existed = await clearGoal(store, sessionID)
      // 输入：会话 ID；输出：原本是否有目标。预期：清除成功后确定无目标，标记否定缓存，下一次记账免读存储。
      markNoGoal(sessionID, Date.now())
      return existed
    },

    markComplete(sessionID: string) {
      return setGoalStatus(store, sessionID, "complete")
    },

    async markBlocked(sessionID: string, reason: string) {
      const existing = await readGoal(store, sessionID)
      if (existing === null) return null
      // 只有 active 目标能被标记阻塞；paused/complete/blocked/budget_limited 原样返回。
      // 模型调 update_goal status="blocked" 是显式决定，一次就静默；
      // 什么时候该报 blocked 由提示词里的规则约束（同一阻塞重复出现时），控制器不做二次判定。
      if (existing.status !== "active") return existing

      const updated: Goal = {
        ...existing,
        status: "blocked",
        lastBlockedReason: reason,
        updatedAt: nowSeconds(),
      }
      await writeGoal(store, updated)
      return updated
    },

    async accountUsageWithTransition(
      sessionID: string,
      usage: GoalUsage,
    ): Promise<GoalUsageTransition> {
      return accountUsageWithTransition(sessionID, usage)
    },

    async accountUsage(sessionID: string, usage: GoalUsage): Promise<Goal | null> {
      return (await accountUsageWithTransition(sessionID, usage)).goal
    },
  }

  /**
   * 所有写路径都过同一把会话级锁：`step.ended` 记账与 `/goal pause|complete` 是并发的读改写，
   * 不串行就会出现「暂停后又被记账覆盖回 active」。
   */
  return {
    ...core,
    setGoal: (sessionID, objective, tokenBudget) =>
      withGoalLock(sessionID, () => core.setGoal(sessionID, objective, tokenBudget)),
    pauseGoal: (sessionID) => withGoalLock(sessionID, () => core.pauseGoal(sessionID)),
    resumeGoal: (sessionID) => withGoalLock(sessionID, () => core.resumeGoal(sessionID)),
    clearGoal: (sessionID) => withGoalLock(sessionID, () => core.clearGoal(sessionID)),
    markComplete: (sessionID) => withGoalLock(sessionID, () => core.markComplete(sessionID)),
    markBlocked: (sessionID, reason) =>
      withGoalLock(sessionID, () => core.markBlocked(sessionID, reason)),
    accountUsage: (sessionID, usage) =>
      withGoalLock(sessionID, () => core.accountUsage(sessionID, usage)),
    accountUsageWithTransition: (sessionID, usage) =>
      withGoalLock(sessionID, () => core.accountUsageWithTransition(sessionID, usage)),
  }
}
