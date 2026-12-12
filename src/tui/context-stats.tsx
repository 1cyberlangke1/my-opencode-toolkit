import type { Context } from "@opencode/plugin/tui/context"
import { For, Show } from "solid-js"

import type { Messages } from "../i18n/index.ts"
import type { PanelData } from "../shared/rpc.ts"
import type { Settings } from "../shared/settings.ts"
import { hitRateColor } from "./color.ts"
import { formatTokens } from "./format.ts"
import { createPanelFeed } from "./panel-cache.ts"

/**
 * 输入：TUI 上下文 + 会话 ID + 设置访问器 + 文案访问器。
 * 输出：prompt footer 的上下文统计单行。
 * 预期：只有命中率染色；字段由 contextStats 设置逐项开关。
 */
export function ContextStats(props: {
  readonly context: Context
  readonly sessionID: string
  readonly settings: () => Settings
  readonly copy: () => Messages
  /** 可选的共享面板读取器；不传时自己发 RPC（测试与单独渲染用）。 */
  readonly readPanel?: (context: Context, sessionID: string) => Promise<PanelData>
}) {
  const feed = createPanelFeed({
    context: props.context,
    sessionID: props.sessionID,
    ...(props.readPanel === undefined ? {} : { readPanel: props.readPanel }),
  })
  const panel = feed.panel

  const theme = props.context.theme
  const base = () => theme.text.base
  const muted = () => theme.text.muted

  const parts = (): readonly { readonly text: string; readonly color?: string }[] => {
    const settings = props.settings().contextStats
    if (!settings.enabled) return []
    const stats = panel()?.stats
    const result: { text: string; color?: string }[] = []
    if (settings.showInput) result.push({ text: `↑ ${formatTokens(stats?.input ?? 0)}` })
    if (settings.showOutput) result.push({ text: `↓ ${formatTokens(stats?.output ?? 0)}` })
    if (settings.showCache) result.push({ text: `♻  ${formatTokens(stats?.cached ?? 0)}` })
    if (settings.showHitRate) {
      result.push({
        text: `🎯 ${(stats?.hitRate ?? 0).toFixed(2)}%`,
        color: hitRateColor(stats?.hitRate ?? 0),
      })
    }
    return result
  }

  return (
    <Show when={props.settings().contextStats.enabled && parts().length > 0}>
      <text wrapMode="none">
        <For each={parts()}>
          {(part, index) => (
            <>
              <Show when={index() > 0}>
                <span style={{ fg: muted() }}> </span>
              </Show>
              <span style={{ fg: part.color ?? base() }}>{part.text}</span>
            </>
          )}
        </For>
      </text>
    </Show>
  )
}
