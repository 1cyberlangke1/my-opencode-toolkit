/**
 * `/rules` 规则管理弹窗宿主挂载器（优先 `app` slot 全屏浮层，无 slot 回退 `dialog.show`）。
 *
 * 输入：TUI 上下文、国际化文案、语言 getter 与规则读写/外部打开回调。
 * 输出：`openRulesDialog` 异步函数。
 * 预期：加载规则失败时弹出 error toast 不打开空弹窗。
 */

import type { Context } from "@opencode/plugin/tui/context"

import type { Messages } from "../i18n/index.ts"
import type {
  RuleOpenExternalResult,
  RuleSaveResult,
  RulesListData,
} from "../shared/rpc-rules.ts"
import { RulesDialogView } from "./rules-dialog.tsx"

export type RulesOpenOptions = {
  readonly context: Context
  readonly copy: () => Messages
  readonly locale: () => "zh" | "en"
  readonly loadRules: () => Promise<RulesListData>
  readonly saveRule: (path: string, content: string) => Promise<RuleSaveResult>
  readonly openExternal: (path: string) => Promise<RuleOpenExternalResult>
}

/** 打开 `/rules` 规则管理浮动大弹窗（优先挂载到 `app` 槽位，不支持时退回 `dialog.show`）。 */
export async function openRulesDialog(options: RulesOpenOptions): Promise<void> {
  let initialData: RulesListData
  try {
    initialData = await options.loadRules()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    options.context.ui.toast.show({
      message: `${options.copy().rules.loadFailed}: ${message}`,
      variant: "error",
    })
    return
  }

  let closed = false
  let disposeSlot: (() => void) | undefined
  const close = (): void => {
    if (closed) return
    closed = true
    setTimeout(() => {
      if (disposeSlot !== undefined) {
        disposeSlot()
        disposeSlot = undefined
      } else {
        options.context.ui.dialog.clear()
      }
    }, 0)
  }

  const renderView = () => (
    <RulesDialogView
      context={options.context}
      copy={options.copy}
      initialData={initialData}
      locale={options.locale}
      onRefresh={options.loadRules}
      onSave={options.saveRule}
      onOpenExternal={options.openExternal}
      onClose={close}
    />
  )

  if (typeof options.context.ui.slot === "function") {
    disposeSlot = options.context.ui.slot({
      append: "app",
      render: renderView,
    })
    return
  }

  options.context.ui.dialog.show(renderView)
}
