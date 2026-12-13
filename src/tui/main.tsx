import { Plugin } from "@opencode/plugin/tui"
import { createSignal } from "solid-js"

import { localeOf, resolveMessages, type Messages } from "../i18n/index.ts"
import { EditorHint } from "./editor-hint.tsx"
import { PROVIDER_COMMAND_ID, PROVIDER_SLASH_NAME, SETTINGS_COMMAND_ID, SETTINGS_SLASH_NAME, TUI_PLUGIN_ID } from "../shared/identity.ts"
import { openProviderMenu } from "./provider-menu.ts"
import { applyEditorEnvironment, DEFAULT_SETTINGS, type Settings } from "../shared/settings.ts"
import { toolkitRpc } from "../shared/rpc.ts"
import { configFileLayers } from "./config-layers.ts"
import { createPanelReader, createTuiRuntime, panelRpcOptions as rpcOptions, type TuiRuntime } from "./panel-cache.ts"
import type { UpdateCheckResult } from "../shared/update.ts"
import { BillingFooter, BillingPanel } from "./billing.tsx"
import { ContextStats } from "./context-stats.tsx"
import { Sidebar, type SidebarSection } from "./sidebar.tsx"
import { createSettingsMenu } from "./settings-menu.ts"

export { createUpdateMenu } from "./update-menu.tsx"
export type { UpdateDeps } from "./update-menu.tsx"
export { BillingFooter, BillingPanel }
export { ContextStats }
export { Sidebar }
export type { SidebarSection }

/**
 * 输入：TUI 插件上下文（含插件 options）。
 * 输出：侧栏面板 + `/my-opencode-toolkit` 设置命令。
 * 预期：设置以服务端存储为准，启动时通过 RPC 读取；写入失败时回滚本地值。
 */
export default Plugin.define({
  id: TUI_PLUGIN_ID,

  async setup(context) {
    const rpc = toolkitRpc(context.client)
    // 每次调用现算路由：setup 时 context.location 可能还没就绪，不能固化成常量。
    const callOptions = (): ReturnType<typeof rpcOptions> => rpcOptions(context)
    const readPanel = createPanelReader(rpc)
    // 每会话一份共享运行时：四个侧栏分区与底栏复用它，只订阅一次、只走一份钟与呼吸灯喵。
    const runtimes = new Map<string, TuiRuntime>()
    const getRuntime = (sessionID: string): TuiRuntime => {
      const existing = runtimes.get(sessionID)
      if (existing !== undefined) return existing
      while (runtimes.size >= 32) {
        const oldest = runtimes.keys().next().value
        if (oldest === undefined) break
        runtimes.get(oldest)?.dispose()
        runtimes.delete(oldest)
      }
      const runtime = createTuiRuntime({ context, sessionID, readPanel })
      runtimes.set(sessionID, runtime)
      return runtime
    }
    const layers = await configFileLayers(context)
    const initial = await rpc.settingsGet({ layers }, callOptions()).catch((): Settings => DEFAULT_SETTINGS)
    applyEditorEnvironment(initial.editor)
    const [settings, setSettings] = createSignal<Settings>(initial)
    const [updateResult, setUpdateResult] = createSignal<UpdateCheckResult | undefined>(undefined)

    /** 输入：新设置；输出：无；预期：先乐观更新，失败回滚。 */
    const update = async (next: Settings): Promise<void> => {
      const previous = settings()
      setSettings(next)
      applyEditorEnvironment(next.editor)
      try {
        const saved = await rpc.settingsSet({ ...next, layers }, callOptions())
        setSettings(saved)
        applyEditorEnvironment(saved.editor)
      } catch {
        setSettings(previous)
        applyEditorEnvironment(previous.editor)
      }
    }

    const copy = (): Messages => resolveMessages(localeOf(settings().lang))

    const offToast = rpc.events.on("toast", (event) => {
      // 事件会广播给所有 location 的 TUI；本 TUI 不认识的会话直接忽略，避免跨目录弹提示。
      if (context.data.session.get(event.data.sessionID) === undefined) return
      const text = copy()
      context.ui.toast.show({
        message: event.data.kind === "cron" ? text.toast.planSkippedCron : text.toast.planSkippedLoop,
        variant: "warning",
      })
    })

    const offSettingsUpdated = rpc.events.on("settingsUpdated", (event) => {
      setSettings(event.data)
      applyEditorEnvironment(event.data.editor)
    })

    const { openMenu } = createSettingsMenu({
      context,
      settings,
      update,
      copy,
      rpc,
      rpcOptions: callOptions,
      updateResult,
      setUpdateResult,
    })

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: SETTINGS_COMMAND_ID,
          title: copy().command.title,
          description: copy().command.description,
          group: copy().command.group,
          slash: { name: SETTINGS_SLASH_NAME },
          palette: true,
          run() {
            void openMenu()
          },
        },
        {
          id: PROVIDER_COMMAND_ID,
          title: copy().provider.commandTitle,
          description: copy().provider.commandDescription,
          group: copy().command.group,
          slash: { name: PROVIDER_SLASH_NAME },
          palette: true,
          run() {
            void openProviderMenu({
              context,
              client: rpc,
              copy,
              rpcOptions: callOptions,
            })
          },
        },
      ],
    }))

    const disposeBillingPanel = context.ui.slot({
      prepend: "sidebar.content",
      render: (input) => (
        <BillingPanel
          context={context}
          sessionID={input.sessionID}
          settings={settings}
          copy={copy}
          runtime={getRuntime(input.sessionID)}
        />
      ),
    })

    const sections: readonly SidebarSection[] = ["goal", "scheduling", "tools", "subagents"]
    const disposeSections = sections.map((section) =>
      context.ui.slot({
        append: "sidebar.content",
        render: (input) => (
          <Sidebar
            context={context}
            sessionID={input.sessionID}
            settings={settings}
            copy={copy}
            section={section}
            runtime={getRuntime(input.sessionID)}
          />
        ),
      }),
    )

    const disposeStats = context.ui.slot({
      append: "prompt.footer",
      render: (input) =>
        input.sessionID === undefined ? null : (
          <ContextStats
            context={context}
            sessionID={input.sessionID}
            settings={settings}
            copy={copy}
            runtime={getRuntime(input.sessionID)}
          />
        ),
    })

    const disposeBillingFooter = context.ui.slot({
      append: "prompt.footer",
      render: (input) =>
        input.sessionID === undefined ? null : (
          <BillingFooter
            context={context}
            sessionID={input.sessionID}
            settings={settings}
            copy={copy}
            runtime={getRuntime(input.sessionID)}
          />
        ),
    })

    const disposeHint = context.ui.slot({
      prepend: "prompt.footer",
      render: (input) => (
        <EditorHint
          context={context}
          settings={settings}
          copy={copy}
          mode={input.mode}
        />
      ),
    })

    return () => {
      for (const runtime of runtimes.values()) runtime.dispose()
      runtimes.clear()
      offToast()
      offSettingsUpdated()
      disposeBillingPanel()
      for (const dispose of disposeSections) dispose()
      disposeStats()
      disposeBillingFooter()
      disposeHint()
    }
  },
})
