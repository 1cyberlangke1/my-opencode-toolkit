import type { JsonStore } from "../shared/json.ts"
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

/** 目标控制器：所有方法异步，读写都经过插件存储。 */
export type GoalController = {
  setGoal(sessionID: string, objective: string, tokenBudget?: number): Promise<Goal>
  getGoal(sessionID: string): Promise<Goal | null>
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
   */
  const accountUsageWithTransition = async (
    sessionID: string,
    usage: GoalUsage,
  ): Promise<GoalUsageTransition> => {
    const goal = await readGoal(store, sessionID)
    if (goal?.status !== "active") return { goal, budgetLimited: false }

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

    getGoal(sessionID: string) {
      return readGoal(store, sessionID)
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

    clearGoal(sessionID: string) {
      return clearGoal(store, sessionID)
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
