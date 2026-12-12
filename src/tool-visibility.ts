import { hideGoalTools } from "./goal/filter.ts"
import { hideSchedulingTools } from "./scheduling/filter.ts"
import type { Settings } from "./shared/settings.ts"

/**
 * 工具可见性策略。
 *
 * 输入：会话 ID + 即将发给模型的工具表（原地修改）。
 * 输出：无。
 * 预期：设置关闭或子代理会话时移除对应工具。
 */
export type ToolVisibility = (sessionID: string, tools: Record<string, unknown>) => Promise<void>

/**
 * 输入：设置读取器 + 子代理判断器。
 * 输出：可复用的工具可见性策略。
 * 预期：context / compaction / generate 三类请求必须调用同一个策略，
 *       保证工具定义集合完全一致，否则工具段落变化会击穿 provider 的 prompt 前缀缓存。
 */
export function createToolVisibility(args: {
  readonly readSettings: () => Promise<Settings>
  readonly isSubagent: (sessionID: string) => Promise<boolean>
}): ToolVisibility {
  return async (sessionID, tools) => {
    const settings = await args.readSettings()
    if (!settings.enabled) {
      hideGoalTools(tools)
      hideSchedulingTools(tools)
      return
    }
    const subagent = await args.isSubagent(sessionID)
    if (subagent || !settings.goal.enabled) hideGoalTools(tools)
    if (subagent || !settings.scheduling.enabled) hideSchedulingTools(tools)
  }
}
