/**
 * 设置面板内联搜索选择器视图。
 *
 * 输入：TUI 上下文、选择器状态、查询词/光标/悬浮 signal 访问器及选择回调。
 * 输出：可过滤、支持键盘与鼠标悬停高亮的选项列表视图。
 * 预期：保持 SolidJS 响应式读取在 JSX 表达式或 thunk 内执行。
 */

import type { Context } from "@opencode/plugin/tui/context"
import { For, Show } from "solid-js"

import type { SelectOption } from "./kit-types.ts"
import { FocusTextarea } from "./ui-primitives.tsx"

export type PickerState = {
  readonly title: string
  readonly current: string
  readonly options: readonly SelectOption[]
  readonly onPick: (value: string) => void | Promise<void>
}

export function SettingsPickerView(props: {
  readonly context: Context
  readonly current: () => PickerState
  readonly height: () => number
  readonly query: () => string
  readonly placeholder: () => string
  readonly options: () => readonly SelectOption[]
  readonly pickerIndex: () => number
  readonly hoveredPickerIdx: () => number | undefined
  readonly onQueryChange: (text: string) => void
  readonly onHover: (idx: number | undefined) => void
  readonly onPick: (value: string) => void
}) {
  const theme = () => props.context.theme
  return (
    <box flexDirection="column" gap={1} height={props.height()} width="100%">
      <text fg={theme().text.base} wrapMode="none"><b>{props.current().title}</b></text>
      <FocusTextarea
        context={props.context}
        value={props.query()}
        placeholder={props.placeholder()}
        flexGrow={0}
        onChange={props.onQueryChange}
      />
      <scrollbox flexGrow={1} width="100%">
        <For each={props.options()}>
          {(opt, idx) => {
            const active = () => idx() === props.pickerIndex()
            const hovered = () => props.hoveredPickerIdx() === idx()
            const isCurrent = () => opt.value === props.current().current
            return (
              <box
                flexDirection="row"
                justifyContent="space-between"
                width="100%"
                height={1}
                gap={2}
                paddingLeft={1}
                paddingRight={1}
                backgroundColor={active() || hovered() ? theme().background.raised.high : theme().background.base}
                onMouseOver={() => { props.onHover(idx()) }}
                onMouseOut={() => { if (props.hoveredPickerIdx() === idx()) props.onHover(undefined) }}
                onMouseUp={() => { props.onPick(opt.value) }}
              >
                <text
                  fg={hovered() ? theme().text.feedback.info.base : theme().text.base}
                  wrapMode="none"
                  selectable={false}
                >
                  {`${isCurrent() ? "● " : "  "}${opt.label}`}
                </text>
                <Show when={opt.detail !== undefined}>
                  <text fg={theme().text.muted} wrapMode="none" selectable={false}>{opt.detail}</text>
                </Show>
              </box>
            )
          }}
        </For>
      </scrollbox>
    </box>
  )
}
