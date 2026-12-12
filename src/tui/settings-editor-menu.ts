import type { Context } from "@opencode/plugin/tui/context"

import type { Messages } from "../i18n/index.ts"
import type { Settings } from "../shared/settings.ts"

/** 外部编辑器子菜单条目。 */
type EditorChoice = "enabled" | "command" | "showHint" | "openNow"

/** 外部编辑器子菜单依赖。 */
export type EditorMenuDeps = {
  readonly context: Context
  readonly settings: () => Settings
  readonly update: (next: Settings) => Promise<void>
  readonly copy: () => Messages
  readonly onOff: (value: boolean) => string
}

/**
 * 输入：菜单依赖。
 * 输出：外部编辑器子菜单函数。
 * 预期：开关 / 命令编辑 / 底栏提示 / 立即打开四项循环处理，取消即返回。
 */
export function createChooseEditor(deps: EditorMenuDeps): () => Promise<void> {
  const { context, settings, update, copy, onOff } = deps

    /** 外部编辑器子菜单：开关 / 命令编辑 / 底栏提示 / 立即打开。 */
    const chooseEditor = async (): Promise<void> => {
      for (;;) {
        const current = settings()
        const text = copy()
        const choice = await context.ui.dialog.select<EditorChoice>({
          title: text.menu.editor,
          options: [
            { title: text.menu.editorEnabled, value: "enabled", footer: onOff(current.editor.enabled) },
            {
              title: text.menu.editorCommand,
              value: "command",
              footer: current.editor.command.length > 0 ? current.editor.command : text.menu.auto,
            },
            { title: text.menu.editorShowHint, value: "showHint", footer: onOff(current.editor.showHint) },
            { title: text.menu.editorOpenNow, value: "openNow" },
          ],
        })
        if (choice === undefined) return
        if (choice === "enabled") {
          await update({
            ...current,
            editor: { ...current.editor, enabled: !current.editor.enabled },
          })
          continue
        }
        if (choice === "command") {
          const raw = await context.ui.dialog.prompt({
            title: text.menu.editorPromptCommand,
            value: current.editor.command,
          })
          if (raw === undefined) continue
          await update({
            ...current,
            editor: { ...current.editor, command: raw.trim() },
          })
          continue
        }
        if (choice === "showHint") {
          await update({
            ...current,
            editor: { ...current.editor, showHint: !current.editor.showHint },
          })
          continue
        }
        context.keymap.dispatch("prompt.editor")
        return
      }
    }
  return chooseEditor
}
