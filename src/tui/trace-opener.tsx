/**
 * `/trace` 上下文轨迹弹窗宿主挂载器（优先 `app` slot 全屏浮层，无 slot 回退 `dialog.show`）。
 *
 * 输入：TUI 上下文、国际化文案与轨迹数据加载函数。
 * 输出：`openTraceDialog` 异步函数（弹窗关闭时 resolve）。
 * 预期：无活跃会话时弹 warning toast 不打开空弹窗。
 */

import type { Context } from "@opencode/plugin/tui/context"

import type { Messages } from "../i18n/index.ts"
import type { ContextTraceData } from "../shared/rpc-trace.ts"
import { TraceDialogView } from "./trace-dialog.tsx"
import { PALETTE } from "./trace-theme.ts"

/**
 * 打开当前会话的上下文轨迹大弹窗（`/trace`）。
 * 优先挂载在 `app` slot 全屏浮层中以突破默认 dialog 尺寸上限；无 slot 的极简上下文自动回退 `dialog.show`。
 */
export async function openTraceDialog(args: {
  readonly context: Context
  readonly copy: () => Messages
  readonly loadTrace: () => Promise<ContextTraceData | undefined>
}): Promise<void> {
  const data = await args.loadTrace()
  if (data === undefined) {
    args.context.ui.toast.show({
      message: args.copy().trace.noSession,
      variant: "warning",
    })
    return
  }

  if (typeof args.context.ui.slot === "function") {
    return new Promise<void>((resolve) => {
      let settled = false
      const close = (): void => {
        if (settled) return
        settled = true
        setTimeout(() => {
          dispose()
          resolve()
        }, 0)
      }

      const dispose = args.context.ui.slot({
        append: "app",
        render: () => (
          <box
            position="absolute"
            top={0}
            left={0}
            width="100%"
            height="100%"
            zIndex={100}
            justifyContent="center"
            alignItems="center"
            backgroundColor={PALETTE.backdropBg}
            onMouseUp={close}
          >
            <TraceDialogView
              context={args.context}
              copy={args.copy()}
              data={data}
              onRefresh={args.loadTrace}
              onClose={close}
            />
          </box>
        ),
      })
    })
  }

  return new Promise<void>((resolve) => {
    let settled = false
    const close = (): void => {
      if (settled) return
      settled = true
      setTimeout(() => {
        args.context.ui.dialog.clear()
        resolve()
      }, 0)
    }

    args.context.ui.dialog.show(
      () => (
        <TraceDialogView
          context={args.context}
          copy={args.copy()}
          data={data}
          onRefresh={args.loadTrace}
          onClose={close}
        />
      ),
      () => {
        if (settled) return
        settled = true
        resolve()
      },
    )
    args.context.ui.dialog.set({ size: "xlarge", centered: true })
  })
}
