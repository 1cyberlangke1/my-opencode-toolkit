import type { Context } from "@opencode/plugin/tui/context"
import { Index, Show, createMemo, onCleanup } from "solid-js"

import type { Messages } from "../i18n/index.ts"
import type { PanelData } from "../shared/rpc.ts"
import type { Settings } from "../shared/settings.ts"
import { useBillingFooterParts } from "./billing.tsx"
import { hitRateColor } from "./color.ts"
import { formatTokens } from "./format.ts"
import { createTuiRuntime, type TuiRuntime } from "./panel-cache.ts"

/**
 * 输入：TUI 上下文 + 会话 ID + 设置访问器 + 文案访问器。
 * 输出：prompt footer 的上下文统计单行。
 * 预期：只有命中率染色；字段由 contextStats 设置逐项开关。
 *       与侧栏共用同一份 TuiRuntime 时不额外订阅、共用一轮面板刷新喵。
 */
export function ContextStats(props: {
  readonly context: Context
  readonly sessionID: string
  readonly settings: () => Settings
  readonly copy: () => Messages
  /** 可选的共享面板读取器；不传时自己发 RPC（测试与单独渲染用）。 */
  readonly readPanel?: (context: Context, sessionID: string) => Promise<PanelData>
  /** 可选的共享运行时；不传时本地新建并随组件卸载清理（测试与单独渲染用）。 */
  readonly runtime?: TuiRuntime
  /** 是否将计费守护底栏片段拼入同一段文本流（默认关，插件底栏槽开启）。 */
  readonly includeBilling?: boolean
}) {
  const runtime =
    props.runtime ??
    createTuiRuntime({
      context: props.context,
      sessionID: props.sessionID,
      ...(props.readPanel === undefined ? {} : { readPanel: props.readPanel }),
    })
  if (props.runtime === undefined) {
    onCleanup(() => {
      runtime.dispose()
    })
  }
  const panel = runtime.panel
  const billingParts = props.includeBilling
    ? useBillingFooterParts({
        context: props.context,
        sessionID: props.sessionID,
        settings: props.settings,
        copy: props.copy,
        runtime,
      })
    : undefined

  const theme = props.context.theme
  const base = () => theme.text.base
  const muted = () => theme.text.muted

  /** 输入：无；输出：要渲染的字段片段（含可选计费守护片段）。
   * 预期：与计费守护共用同一 `<text>` 流，保证间距一致且窄屏一起自然换行喵。 */
  const parts = createMemo(
    (): readonly { readonly text: string; readonly color?: Context["theme"]["text"]["base"] | string }[] => {
      const settings = props.settings().contextStats
      const result: { text: string; color?: Context["theme"]["text"]["base"] | string }[] = []
    if (settings.enabled) {
      const stats = panel()?.stats
      if (settings.showInput) result.push({ text: `↑ ${formatTokens(stats?.input ?? 0)}` })
      if (settings.showOutput) result.push({ text: `↓ ${formatTokens(stats?.output ?? 0)}` })
      if (settings.showCache) result.push({ text: `♻  ${formatTokens(stats?.cached ?? 0)}` })
      if (settings.showHitRate) {
        result.push({
          text: `🎯 ${(stats?.hitRate ?? 0).toFixed(2)}%`,
          color: hitRateColor(stats?.hitRate ?? 0),
        })
      }
    }
    if (billingParts !== undefined) {
      for (const seg of billingParts()) {
        result.push({ text: seg.text, color: seg.fg })
      }
    }
    return result
  })

  return (
    <Show when={parts().length > 0}>
      {/* 窄屏（30/50 列）按词换行：数字不被切断、关键字段换到下一行而非被裁掉喵。 */}
      <text wrapMode="word">
        <Index each={parts()}>
          {(part, index) => (
            <>
              <Show when={index > 0}>
                <span style={{ fg: muted() }}> </span>
              </Show>
              <span style={{ fg: part().color ?? base() }}>{part().text}</span>
            </>
          )}
        </Index>
      </text>
    </Show>
  )
}
