import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import { basename, join } from "node:path"
import { createSignal } from "solid-js"

import { detectLocale, localeOf, resolveMessages, type Messages } from "../i18n/index.ts"
import { CONFIG_FILE, fallbackConfigFiles, globalConfigDirectory } from "../shared/config-paths.ts"
import { EditorHint } from "./editor-hint.tsx"
import { PROVIDER_COMMAND_ID, PROVIDER_SLASH_NAME, RULES_COMMAND_ID, RULES_SLASH_NAME, SESSIONS_ALIAS_SLASH_NAME, SESSIONS_COMMAND_ID, SESSIONS_SLASH_NAME, SETTINGS_COMMAND_ID, SETTINGS_SLASH_NAME, TRACE_COMMAND_ID, TRACE_SLASH_NAME, TUI_PLUGIN_ID } from "../shared/identity.ts"
import { openProviderMenu } from "./provider-menu.ts"
import { openSessionMenu } from "./session-menu.ts"
import { applyEditorEnvironment, DEFAULT_SETTINGS, type Settings } from "../shared/settings.ts"
import { toolkitRpc } from "../shared/rpc.ts"
import { createPanelReader, createTuiRuntime, panelRpcOptions as rpcOptions, type TuiRuntime } from "./panel-cache.ts"
import type { UpdateCheckResult } from "../shared/update.ts"
import { ContextStats } from "./context-stats.tsx"
import { Sidebar, type SidebarSection } from "./sidebar.tsx"
import { registerSidebarItem, SIDEBAR_PRIORITY } from "./sidebar-hub.tsx"
import { createSettingsMenu } from "./settings-menu.tsx"
import { setActiveDialogLocale } from "./settings/dialog-shell.tsx"
import { openRulesDialog } from "./rules-opener.tsx"
import { openTraceDialog } from "./trace-opener.tsx"

export { createUpdateMenu } from "./update-menu.tsx"
export type { UpdateDeps } from "./update-menu.tsx"
export { ContextStats }
export { Sidebar }
export type { SidebarSection }

/** 输入：TUI 上下文；输出：插件配置层路径（全局在前，项目远→近）。 */
async function configFileLayers(context: Context): Promise<string[]> {
  const opts = rpcOptions(context)
  const directory = opts.location?.directory
  try {
    const entries = await context.client.config.get(opts.location === undefined ? undefined : opts)
    const project = entries
      .filter((entry) => entry.type === "directory")
      .map((entry) => entry.path)
      .filter((path) => basename(path) === ".opencode")
      .map((path) => join(path, CONFIG_FILE))
    return [join(globalConfigDirectory(), CONFIG_FILE), ...new Set(project)]
  } catch {
    return directory === undefined
      ? [join(globalConfigDirectory(), CONFIG_FILE)]
      : fallbackConfigFiles(directory)
  }
}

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
      if (existing !== undefined) {
        // 刷新 LRU 访问顺序，避免常驻会话在访问 32 个其他会话后被提前淘汰。
        runtimes.delete(sessionID)
        runtimes.set(sessionID, existing)
        return existing
      }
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
    let settingsReady = false
    const initial = await rpc
      .settingsGet({ layers }, callOptions())
      .then((loaded) => {
        settingsReady = true
        return loaded
      })
      .catch((): Settings => DEFAULT_SETTINGS)
    applyEditorEnvironment(initial.editor)
    setActiveDialogLocale(initial.lang)
    const [settings, setSettings] = createSignal<Settings>(initial)
    const [updateResult, setUpdateResult] = createSignal<UpdateCheckResult | undefined>(undefined)

    const applySettings = (next: Settings): void => {
      setSettings(next)
      applyEditorEnvironment(next.editor)
      setActiveDialogLocale(next.lang)
    }

    let lastConfirmed = initial
    let settingsSeq = 0
    /** 输入：新设置；输出：无；预期：先乐观更新，失败回滚到 lastConfirmed；启动未读到真实配置前绝不拿默认值覆盖磁盘。 */
    const update = async (next: Settings): Promise<void> => {
      const seq = ++settingsSeq
      if (!settingsReady) {
        try {
          const reloaded = await rpc.settingsGet({ layers }, callOptions())
          settingsReady = true
          if (seq === settingsSeq) {
            lastConfirmed = reloaded
            applySettings(reloaded)
          }
        } catch {
          return
        }
      }
      if (seq !== settingsSeq) return
      applySettings(next)
      try {
        const saved = await rpc.settingsSet({ ...next, layers }, callOptions())
        if (seq === settingsSeq) {
          lastConfirmed = saved
          applySettings(saved)
        }
      } catch {
        if (seq === settingsSeq) {
          applySettings(lastConfirmed)
          context.ui.toast.show({
            message: copy().rules.saveFailed,
            variant: "error",
          })
        }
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
      settingsSeq += 1
      settingsReady = true
      lastConfirmed = event.data
      applySettings(event.data)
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

    const launchSessionMenu = (): void => {
      void openSessionMenu({
        context,
        client: rpc,
        copy,
        rpcOptions: callOptions,
        getRetentionDays: () => settings().sessionCleanup.retentionDays,
        getCurrentSessionID: () => {
          const route = context.ui.router.current()
          return route.type === "session" ? route.sessionID : undefined
        },
      })
    }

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
        {
          id: SESSIONS_COMMAND_ID,
          title: copy().sessions.commandTitle,
          description: copy().sessions.commandDescription,
          group: copy().command.group,
          slash: { name: SESSIONS_SLASH_NAME },
          palette: true,
          run: launchSessionMenu,
        },
        {
          id: `${SESSIONS_COMMAND_ID}.alias`,
          title: copy().sessions.commandTitle,
          description: copy().sessions.commandDescription,
          group: copy().command.group,
          slash: { name: SESSIONS_ALIAS_SLASH_NAME },
          run: launchSessionMenu,
        },
        {
          id: TRACE_COMMAND_ID,
          title: copy().trace.commandTitle,
          description: copy().trace.commandDescription,
          group: copy().command.group,
          slash: { name: TRACE_SLASH_NAME },
          palette: true,
          run() {
            void openTraceDialog({
              context,
              copy,
              loadTrace: async () => {
                const route = context.ui.router.current()
                if (route.type !== "session") return undefined
                return rpc.contextTraceGet({ sessionID: route.sessionID }, rpcOptions(context, route.sessionID))
              },
            })
          },
        },
        {
          id: RULES_COMMAND_ID,
          title: copy().rules.commandTitle,
          description: copy().rules.commandDescription,
          group: copy().command.group,
          slash: { name: RULES_SLASH_NAME },
          palette: true,
          run() {
            const activeRulesOptions = (): ReturnType<typeof rpcOptions> => {
              try {
                const route = context.ui.router.current()
                if (route.type === "session") return rpcOptions(context, route.sessionID)
              } catch {
                // 最小化测试 mock 可能未提供 ui.router；安全回退窗口 location。
              }
              return callOptions()
            }
            void openRulesDialog({
              context,
              copy,
              locale: () => ((localeOf(settings().lang) ?? detectLocale()).toLowerCase().startsWith("zh") ? "zh" : "en"),
              loadRules: () => rpc.rulesList({}, activeRulesOptions()),
              saveRule: (path, content) => rpc.ruleSave({ path, content }, activeRulesOptions()),
              openExternal: (path) =>
                rpc.ruleOpenExternal(
                  {
                    path,
                    ...(settings().editor.enabled && settings().editor.command.trim().length > 0
                      ? { editorCommand: settings().editor.command }
                      : {}),
                  },
                  activeRulesOptions(),
                ),
            })
          },
        },
      ],
    }))

    const sectionSpecs: readonly { readonly section: SidebarSection; readonly priority: number }[] = [
      { section: "quota", priority: SIDEBAR_PRIORITY.QUOTA },
      { section: "scheduling", priority: SIDEBAR_PRIORITY.SCHEDULING },
      { section: "tools", priority: SIDEBAR_PRIORITY.TOOLS },
      { section: "subagents", priority: SIDEBAR_PRIORITY.SUBAGENTS },
    ]
    const disposeSections = sectionSpecs.map(({ section, priority }) =>
      registerSidebarItem(context, {
        id: `my-opencode-toolkit:${section}`,
        priority,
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
            includeBilling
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
      for (const dispose of disposeSections) dispose()
      disposeStats()
      disposeHint()
    }
  },
})
