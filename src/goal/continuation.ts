import type { Plugin } from "@opencode/plugin"

import { setBounded } from "../shared/bounded.ts"
import { isIdleEvent, readEventData, readEventSessionID } from "../shared/events.ts"
import type { PluginEvent } from "../shared/events.ts"
import { lastMessageIsUserInput } from "../shared/messages.ts"
import { loadSettings } from "../shared/settings-store.ts"
import type { Settings } from "../shared/settings.ts"
import { ownsSession } from "../shared/session.ts"
import { globalRegistry } from "../shared/serial.ts"
import { tokenParts } from "../stats.ts"
import type { GoalController, GoalUsage, GoalUsageTransition } from "./controller.ts"
import { classifyGoalFailure } from "./error.ts"
import { buildBudgetLimitPrompt, buildContinuationPrompt } from "./prompts.ts"
import type { SessionRoles } from "./session-role.ts"

/** 注入消息的 metadata 标记，用于识别“这条 user 消息是我们发的”。 */
const CONTINUATION_MARKER = "goalContinuation"

/**
 * goal 用量记账的进程级去重表。
 *
 * OpenCode 可能为同一个插件按 location 加载多份实例；每份实例的模块状态彼此独立。
 * 同一 `session.step.ended` 会送到每份实例，如果只在实例内去重，token 会被重复累加。
 * 这里挂到 `globalThis` 的 Symbol，让同进程内所有实例共享最后记账的 message 和时间。
 */
type UsageRegistry = {
  readonly lastMessage: Map<string, string>
  readonly lastAt: Map<string, number>
}

const USAGE_REGISTRY_KEY = Symbol.for("my-opencode-toolkit.goal.usage")

/** 进程级记账表上限：每会话两条（时间+消息），超出按最旧淘汰，防长跑无界增长。 */
export const GOAL_USAGE_REGISTRY_MAX = 4_096

/** 单实例运行状态上限；超出淘汰最旧会话（下次访问按默认值重建）。 */
export const GOAL_RUN_STATES_MAX = 512

/** 输入：无；输出：进程级共享的 goal 记账表。预期：同一个进程只创建一次。 */
function usageRegistry(): UsageRegistry {
  return globalRegistry(USAGE_REGISTRY_KEY, () => ({ lastMessage: new Map(), lastAt: new Map() }))
}

/** 会话运行期锁死标志。 */
type RunState = {
  /** 用户打断过，暂停后需显式 resume。 */
  wasCancelled: boolean
  /** 上下文超长，等下一次模型活动自动解除。 */
  tokenLimitDetected: boolean
  /** 余额不足，只有显式 resume 才解除。 */
  insufficientFundsDetected: boolean
}

/** 续作控制器。 */
export type GoalContinuation = {
  /** 输入：会话事件；输出：无。预期：按事件类型记账、续作或暂停。 */
  handle(event: PluginEvent): Promise<void>
  /** 输入：会话 ID；输出：无。预期：清除打断/超长/余额锁死与待确认注入。 */
  resetRunState(sessionID: string): void
}

/**
 * 输入：插件上下文、存储、目标控制器、可选时钟。
 * 输出：续作控制器。
 * 预期：只在 goal 处于 active 且未被锁死时注入续作；一次 idle 最多注入一条。
 */
export function createGoalContinuation(args: {
  readonly ctx: Plugin.Context
  readonly controller: GoalController
  readonly roles: SessionRoles
  /** 测试注入；生产路径从 JSONC 读取。 */
  readonly settings?: Settings
  readonly now?: () => number
}): GoalContinuation {
  const { ctx, controller, roles } = args
  const now = args.now ?? Date.now
  const runStates = new Map<string, RunState>()
  const pending = new Set<string>()
  const inFlight = new Set<string>()
  const usage = usageRegistry()
  const lastAccountAt = usage.lastAt
  const lastAccountMessage = usage.lastMessage

  /** 输入：会话 ID；输出：可变的运行状态。预期：不存在时以有界 LRU 写入创建默认值，命中视为刷新。 */
  const stateOf = (sessionID: string): RunState => {
    const existing = runStates.get(sessionID)
    if (existing !== undefined) {
      setBounded(runStates, sessionID, existing, GOAL_RUN_STATES_MAX)
      return existing
    }
    const created: RunState = { wasCancelled: false, tokenLimitDetected: false, insufficientFundsDetected: false }
    setBounded(runStates, sessionID, created, GOAL_RUN_STATES_MAX)
    return created
  }

  /** 输入：会话 ID；输出：设置是否允许续作。预期：总开关或 goal 开关关闭时不续作。 */
  const enabled = async (): Promise<boolean> => {
    const settings = args.settings ?? (await loadSettings(ctx))
    return settings.enabled && settings.goal.enabled
  }

  /**
   * 输入：会话 ID + token 增量。
   * 输出：记账后的目标与「本次是否刚跨过预算」。
   * 预期：只对 active 目标记账；一次控制器调用同时完成读、写、状态跃迁判断，
   *       不再先 getGoal 再 accountUsage 读两遍存储。
   */
  const account = async (
    sessionID: string,
    usage: Omit<GoalUsage, "elapsedSeconds">,
  ): Promise<GoalUsageTransition> => {
    const at = now()
    const last = lastAccountAt.get(sessionID)
    const elapsedSeconds = last === undefined ? 0 : Math.max(0, Math.floor((at - last) / 1000))
    setBounded(lastAccountAt, sessionID, at, GOAL_USAGE_REGISTRY_MAX)
    if (usage.tokens === 0 && elapsedSeconds === 0) return { goal: null, budgetLimited: false }
    return controller.accountUsageWithTransition(sessionID, { ...usage, elapsedSeconds })
  }

  /**
   * 输入：会话 ID + 文本。
   * 输出：无。
   * 预期：以 synthetic 消息注入续作提示并唤醒会话；`description` 与正文完全一致，
   *       TUI 灰字 notice 显示的就是模型收到的内容。并发或失败时静默跳过。
   */
  const inject = async (sessionID: string, text: string): Promise<void> => {
    if (inFlight.has(sessionID)) return
    inFlight.add(sessionID)
    try {
      await ctx.session.synthetic({
        sessionID,
        text,
        description: text,
        delivery: "steer",
        resume: true,
        metadata: { [CONTINUATION_MARKER]: true },
      })
      pending.add(sessionID)
    } catch {
      // 注入失败：下一轮 idle 再试，不阻塞其他会话
    } finally {
      inFlight.delete(sessionID)
    }
  }

  /**
   * 输入：会话 ID。
   * 输出：末条消息是否是真实用户输入。
   * 预期：委托共享 helper，读不到消息时返回 false。
   */
  const userInputPending = (sessionID: string): Promise<boolean> =>
    lastMessageIsUserInput(ctx, sessionID, CONTINUATION_MARKER)

  /** 输入：会话 ID；输出：无。预期：active 且未锁死、且不是子代理时注入续作。 */
  const handleIdle = async (sessionID: string): Promise<void> => {
    if (!(await enabled())) return
    // 插件按 location 各加载一份；只让 session 所属 location 注入。
    // 会话查不到（别的实例的会话）也拒绝，宁可少注入不可重复续作。
    if (!(await ownsSession(ctx, sessionID))) return
    // 子代理不续作：子代理的生命周期由主会话的工具调用驱动。
    if (await roles.isSubagent(sessionID)) return

    const state = stateOf(sessionID)
    if (state.wasCancelled || state.tokenLimitDetected || state.insufficientFundsDetected) return

    // 已注入续作但还没有真实 step：同一轮多个 idle 事件都跳过，避免重复催。
    if (pending.has(sessionID)) return

    const goal = await controller.getGoal(sessionID)
    if (goal?.status !== "active") return

    // 末条是真实用户输入（上一条续作还没被回复）时跳过，避免叠加。
    if (await userInputPending(sessionID)) return

    await inject(sessionID, buildContinuationPrompt(goal))
  }

  /** 输入：会话 ID + 错误载荷；输出：无。预期：余额不足/超长锁死，其余只记录。 */
  const handleFailure = async (sessionID: string, error: unknown): Promise<void> => {
    // 这一轮已经失败，清掉待确认注入，下一次 idle 才能重试。
    pending.delete(sessionID)
    if (!(await enabled())) return
    // 共享目标可能由别的 workspace 实例写入；非归属实例不能暂停它。
    if (!(await ownsSession(ctx, sessionID))) return

    const state = stateOf(sessionID)
    const kind = classifyGoalFailure(error)
    if (kind === "insufficient_funds") {
      state.insufficientFundsDetected = true
      await controller.pauseGoal(sessionID)
      return
    }
    if (kind === "token_limit") {
      state.tokenLimitDetected = true
    }
  }

  /** 输入：会话 ID + 打断原因；输出：无。预期：用户打断时暂停目标。 */
  const handleInterrupted = async (sessionID: string, reason: string): Promise<void> => {
    // 任何打断都意味着这一轮结束，清掉待确认注入。
    pending.delete(sessionID)
    if (reason !== "user") return
    if (!(await enabled())) return
    // 同上：只有会话归属实例才能因为用户打断暂停共享目标。
    if (!(await ownsSession(ctx, sessionID))) return
    const state = stateOf(sessionID)
    state.wasCancelled = true
    await controller.pauseGoal(sessionID)
  }

  /** 输入：任意值；输出：本步的完整提示词/输出/缓存增量。预期：形状不对的字段按 0。 */
  const readUsage = (raw: unknown): Omit<GoalUsage, "elapsedSeconds"> => {
    const { input, output, cached } = tokenParts(raw)
    return { tokens: input + output, input, output, cached }
  }

  return {
    async handle(event) {
      const data = readEventData(event)
      if (data === undefined) return
      const sessionID = readEventSessionID(event)
      if (sessionID === undefined) return

      switch (event.type) {
        case "session.step.ended": {
          // 模型活动：解除打断/超长锁死，并记账。
          const state = stateOf(sessionID)
          state.wasCancelled = false
          state.tokenLimitDetected = false
          pending.delete(sessionID)
          if (!(await enabled())) return
          // 插件按 location 各加载一份；只让 session 所属 location 记账，
          // 会话查不到（别的实例的会话）也拒绝，避免同一事件被多实例重复累加。
          if (!(await ownsSession(ctx, sessionID))) return
          // 同一个 assistant message 只记一次账。
          const messageID = data["assistantMessageID"]
          if (typeof messageID === "string" && lastAccountMessage.get(sessionID) === messageID) return
          if (typeof messageID === "string") setBounded(lastAccountMessage, sessionID, messageID, GOAL_USAGE_REGISTRY_MAX)
          const transition = await account(sessionID, readUsage(data["tokens"]))
          if (!transition.budgetLimited || transition.goal === null) return
          // 预算刚用尽：发一次收尾提示，让模型总结进度并给出下一步。
          await inject(sessionID, buildBudgetLimitPrompt(transition.goal))
          return
        }
        case "session.idle":
        case "session.execution.succeeded":
        case "session.status":
          if (isIdleEvent(event)) await handleIdle(sessionID)
          return
        case "session.execution.failed":
          await handleFailure(sessionID, data["error"])
          return
        case "session.execution.interrupted":
          await handleInterrupted(sessionID, typeof data["reason"] === "string" ? data["reason"] : "")
          return
        case "session.deleted":
          runStates.delete(sessionID)
          pending.delete(sessionID)
          inFlight.delete(sessionID)
          lastAccountAt.delete(sessionID)
          lastAccountMessage.delete(sessionID)
          roles.forget(sessionID)
          // 会话删了就把目标一起清掉，避免插件存储里留下永远读不到的 key。
          await controller.clearGoal(sessionID)
          return
        default:
          return
      }
    },

    resetRunState(sessionID) {
      const state = stateOf(sessionID)
      state.wasCancelled = false
      state.tokenLimitDetected = false
      state.insufficientFundsDetected = false
      pending.delete(sessionID)
      lastAccountAt.delete(sessionID)
      lastAccountMessage.delete(sessionID)
    },
  }
}
