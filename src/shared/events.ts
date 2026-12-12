import { asRecord } from "./json.ts"

/** 插件事件的最小形状。 */
export type PluginEvent = {
  readonly type: string
  readonly data: unknown
}

/**
 * 本插件真正需要处理的事件类型。
 *
 * 输入：无。
 * 输出：交给 `ctx.event.subscribe({ types })` 的白名单。
 * 预期：只保留会进入任一 handler 的事件；`session.text.delta`、`session.reasoning.delta`、
 *       `session.tool.input.delta`、`session.step.streamed` 等流式噪声在宿主侧直接丢弃，
 *       不再跨进程边界送进 JS 分发循环。
 * 维护：新增 handler 分支时必须同步加到这里，否则该事件永远不会到达插件。
 */
export const HANDLED_EVENT_TYPES = [
  "session.deleted",
  "session.idle",
  "session.status",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.step.ended",
  "session.step.failed",
  "session.usage.updated",
  "session.moved",
  "permission.asked",
] as const

/** 白名单事件的联合类型。 */
export type HandledEventType = (typeof HANDLED_EVENT_TYPES)[number]

const HANDLED_EVENT_TYPE_SET: ReadonlySet<string> = new Set(HANDLED_EVENT_TYPES)

/**
 * 输入：事件类型。
 * 输出：是否属于本插件处理的事件。
 * 预期：与 `HANDLED_EVENT_TYPES` 完全一致；仅用于测试/基准验证过滤结果。
 */
export function isHandledEventType(type: string): boolean {
  return HANDLED_EVENT_TYPE_SET.has(type)
}

/**
 * 输入：插件事件。
 * 输出：`data.sessionID`，没有则 `undefined`。
 * 预期：兼容 `sessionID` 字段缺失或类型错误；不抛异常。
 */
export function readEventSessionID(event: PluginEvent): string | undefined {
  const data = asRecord(event.data)
  const value = data?.["sessionID"]
  return typeof value === "string" && value.length > 0 ? value : undefined
}

/**
 * 输入：插件事件。
 * 输出：`data` 的对象视图，非对象时为 `undefined`。
 */
export function readEventData(event: PluginEvent): Record<string, unknown> | undefined {
  return asRecord(event.data)
}

/**
 * 输入：插件事件。
 * 输出：会话是否进入 idle。
 * 预期：兼容新的 `session.status`（`status.type === "idle"`）与旧的 `session.idle`；
 *       其他状态（busy/retry）返回 false。
 */
export function isIdleEvent(event: PluginEvent): boolean {
  // 2.1.x 的插件事件流只送 durable/server 事件；session.idle 是 ephemeral，
  // 实际到达的是 session.execution.succeeded。两者都视为一轮结束。
  if (event.type === "session.idle" || event.type === "session.execution.succeeded") return true
  if (event.type !== "session.status") return false
  const status = asRecord(readEventData(event)?.["status"])
  return status?.["type"] === "idle"
}

/** 事件处理函数。 */
export type EventHandler = (event: PluginEvent) => Promise<void>

/**
 * 输入：处理函数列表 + 事件。
 * 输出：无。
 * 预期：按顺序调用；单个 handler 抛错被吞掉，不影响其他 handler 与后续事件。
 */
export async function dispatchEvent(handlers: readonly EventHandler[], event: PluginEvent): Promise<void> {
  for (const handler of handlers) {
    try {
      await handler(event)
    } catch {
      // 单个 handler 失败不能影响其他 handler 与后续事件
    }
  }
}
