/**
 * 侧栏长列表上限与窄屏布局常量。
 *
 * 输入：任意长度的列表（工具 / 子代理 / 定时任务）与上限。
 * 输出：截断后的可见子集 + 被隐藏条数。
 * 预期：大会话渲染行数有界，侧栏不会被刷屏撑爆或冻住；标题计数仍显示总数。
 */

/** 工具分区最多渲染的工具数；超出部分只显示 `+N more`。 */
export const MAX_VISIBLE_TOOLS = 24

/** 子代理分区最多渲染的子代理数；每行带状态灯，超出只显示 `+N more`。 */
export const MAX_VISIBLE_SUBAGENTS = 8

/** 定时任务 / 循环各最多渲染的条数；每条任务占两行，超出只显示 `+N more`。 */
export const MAX_VISIBLE_SCHEDULES = 6

/** 子代理详情里最多渲染的工具行数；超出只显示 `+N more`。 */
export const MAX_VISIBLE_DETAIL_TOOLS = 10

/**
 * 输入：列表 + 最大可见条数。
 * 输出：可见子集与隐藏条数。
 * 预期：`visible.length + hidden === items.length`；上限小于 0 时按 0 处理。
 */
export function capList<T>(items: readonly T[], max: number): { readonly visible: readonly T[]; readonly hidden: number } {
  const limit = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0
  if (items.length <= limit) return { visible: items, hidden: 0 }
  return { visible: items.slice(0, limit), hidden: items.length - limit }
}

/**
 * 输入：隐藏条数。
 * 输出：`+N more` 文本；无隐藏时为空串。
 * 预期：数字不带单位翻译，和计数徽标同风格，窄屏下可整段换行不断数喵。
 */
export function moreLabel(hidden: number, format: (count: number) => string = (count) => `+${String(count)} more`): string {
  return hidden > 0 ? format(hidden) : ""
}
