/**
 * `my-opencode-toolkit` 单窗双栏设置中心入口。
 *
 * 输入：TUI 上下文、设置信号、写回函数、文案访问器、RPC 客户端与更新状态。
 * 输出：`openMenu(initialTabId?)`，直接挂载单窗 `<SettingsPanel>` 并支持规则增删改与提供商管理。
 */

import type { Context } from "@opencode/plugin/tui/context"
import { createMemo, createSignal } from "solid-js"

import type { Messages } from "../i18n/index.ts"
import type { CustomProviderConfig } from "../provider/types.ts"
import { DEFAULT_COMMIT_ATTRIBUTION_SETTINGS, type CoauthorRule } from "../shared/coauthor.ts"
import type { RpcCallOptions, ToolkitRpcClient } from "../shared/rpc.ts"
import type { Settings } from "../shared/settings.ts"
import type { UpdateCheckResult } from "../shared/update.ts"
import { PLUGIN_VERSION } from "../shared/version.ts"
import { editProviderDialog } from "./provider-edit-dialog.ts"
import { startAddProviderWizard } from "./provider-menu.ts"
import { openSessionMenu } from "./session-menu.ts"
import type { HeaderUpdateBadge } from "./settings/kit-types.ts"
import {
  showUnifiedConfirm,
  showUnifiedPrompt,
  showUnifiedSelect,
  type UnifiedSelectOption,
} from "./settings/sub-dialogs.tsx"
import { buildSettingsTabs, parseRuleKeywords } from "./settings/tabs.ts"
import { SettingsPanel } from "./settings/ui-kit.tsx"
import { createUpdateMenu, type UpdateDeps } from "./update-menu.tsx"

export { SETTING_UI_BINDINGS, BOUND_SETTING_PATHS } from "./settings-bindings.ts"
export type { BoundSettingPath, LeafPaths, SettingLeafPath, SettingUiBinding } from "./settings-bindings.ts"
export { parseRuleKeywords } from "./settings/tabs.ts"

export type SettingsMenuDeps = {
  readonly context: Context
  readonly settings: () => Settings
  readonly update: (next: Settings) => Promise<void>
  readonly copy: () => Messages
  readonly rpc: ToolkitRpcClient
  readonly rpcOptions: () => RpcCallOptions
  readonly updateResult: () => UpdateCheckResult | undefined
  readonly setUpdateResult: (result: UpdateCheckResult) => void
  readonly updateDeps?: UpdateDeps
}

export function createSettingsMenu(deps: SettingsMenuDeps): {
  readonly openMenu: (initialTabId?: string) => Promise<void>
} {
  const {
    context,
    settings,
    update,
    copy,
    rpc,
    rpcOptions,
    updateResult,
    setUpdateResult,
    updateDeps,
  } = deps

  const [providers, setProviders] = createSignal<readonly CustomProviderConfig[]>([])

  const refreshProviders = async (): Promise<void> => {
    try {
      const res = await rpc.providersGet({}, rpcOptions())
      if (res.ok) setProviders(res.providers)
    } catch {
      // ignore transient provider read error
    }
  }

  const chooseUpdates = createUpdateMenu(context, copy, {
    ...(updateDeps !== undefined ? { deps: updateDeps } : {}),
    onResult: setUpdateResult,
  })

  const openPanel = (initialTabId?: string): void => {
    void refreshProviders()
    const providerOpts = { context, client: rpc, copy, rpcOptions }

    const onAddRule = async (): Promise<void> => {
      const text = copy()
      const rawKeywords = await showUnifiedPrompt(context, {
        title: text.menu.commitAttributionRuleAdd,
        description: text.menu.commitAttributionRulePromptKeywords,
        hint: text.menu.footerHintEditing,
      })
      if (rawKeywords === undefined) {
        openPanel("commitAttribution")
        return
      }
      const keywords = parseRuleKeywords(rawKeywords)
      if (keywords.length === 0) {
        context.ui.toast.show({
          message: text.menu.commitAttributionRuleInvalidKeywords,
          variant: "warning",
        })
        openPanel("commitAttribution")
        return
      }
      const rawEmail = await showUnifiedPrompt(context, {
        title: text.menu.commitAttributionRuleAdd,
        description: text.menu.commitAttributionRulePromptEmail,
        placeholder: "bot@users.noreply.github.com",
        hint: text.menu.footerHintEditing,
      })
      if (rawEmail === undefined) {
        openPanel("commitAttribution")
        return
      }
      const email = rawEmail.trim()
      if (email.length === 0) {
        context.ui.toast.show({
          message: text.menu.commitAttributionRuleInvalidEmail,
          variant: "warning",
        })
        openPanel("commitAttribution")
        return
      }
      const current = settings()
      await update({
        ...current,
        commitAttribution: {
          ...current.commitAttribution,
          rules: [...current.commitAttribution.rules, { keywords, email }],
        },
      })
      openPanel("commitAttribution")
    }

    const onEditRule = async (index: number, rule: CoauthorRule): Promise<void> => {
      const text = copy()
      const current = settings()
      const rules = current.commitAttribution.rules
      type RuleAction = "move_up" | "move_down" | "keywords" | "email" | "delete"
      const options: UnifiedSelectOption<RuleAction>[] = []
      if (index > 0) {
        options.push({ title: text.menu.commitAttributionRuleMoveUp, value: "move_up" })
      }
      if (index < rules.length - 1) {
        options.push({ title: text.menu.commitAttributionRuleMoveDown, value: "move_down" })
      }
      options.push(
        { title: text.menu.commitAttributionRuleEditKeywords, value: "keywords" },
        { title: text.menu.commitAttributionRuleEditEmail, value: "email" },
        { title: text.menu.commitAttributionRuleDelete, value: "delete", tone: "danger" },
      )
      const action = await showUnifiedSelect<RuleAction>(context, {
        title: `${(index + 1).toString()}. ${rule.keywords.join(", ")} → ${rule.email}`,
        options,
        hint: text.menu.footerHintPicker,
      })
      if (action === "move_up" || action === "move_down") {
        const target = action === "move_up" ? index - 1 : index + 1
        const currentRule = rules[index]
        const targetRule = rules[target]
        if (currentRule !== undefined && targetRule !== undefined) {
          const next = [...rules]
          next[index] = targetRule
          next[target] = currentRule
          await update({
            ...current,
            commitAttribution: {
              ...current.commitAttribution,
              rules: next,
            },
          })
        }
      } else if (action === "delete") {
        await update({
          ...current,
          commitAttribution: {
            ...current.commitAttribution,
            rules: current.commitAttribution.rules.filter((_, i) => i !== index),
          },
        })
      } else if (action === "keywords") {
        const raw = await showUnifiedPrompt(context, {
          title: text.menu.commitAttributionRuleEditKeywords,
          description: text.menu.commitAttributionRulePromptKeywords,
          value: rule.keywords.join(", "),
          hint: text.menu.footerHintEditing,
        })
        if (raw !== undefined) {
          const keywords = parseRuleKeywords(raw)
          if (keywords.length === 0) {
            context.ui.toast.show({
              message: text.menu.commitAttributionRuleInvalidKeywords,
              variant: "warning",
            })
          } else {
            await update({
              ...current,
              commitAttribution: {
                ...current.commitAttribution,
                rules: current.commitAttribution.rules.map((item, i) =>
                  i === index ? { keywords, email: item.email } : item,
                ),
              },
            })
          }
        }
      } else if (action === "email") {
        const raw = await showUnifiedPrompt(context, {
          title: text.menu.commitAttributionRuleEditEmail,
          description: text.menu.commitAttributionRulePromptEmail,
          value: rule.email,
          hint: text.menu.footerHintEditing,
        })
        if (raw !== undefined) {
          const email = raw.trim()
          if (email.length === 0) {
            context.ui.toast.show({
              message: text.menu.commitAttributionRuleInvalidEmail,
              variant: "warning",
            })
          } else {
            await update({
              ...current,
              commitAttribution: {
                ...current.commitAttribution,
                rules: current.commitAttribution.rules.map((item, i) =>
                  i === index ? { keywords: item.keywords, email } : item,
                ),
              },
            })
          }
        }
      }
      openPanel("commitAttribution")
    }

    const onRestoreAttribution = async (): Promise<void> => {
      const text = copy()
      const confirmed = await showUnifiedConfirm(context, {
        title: text.menu.commitAttributionRestoreDefaults,
        message: text.menu.commitAttributionRestoreConfirm,
        confirmLabel: text.menu.commitAttributionRestoreYes,
        cancelLabel: text.menu.commitAttributionRestoreCancel,
        danger: true,
        hint: text.menu.footerHintEditing,
      })
      if (confirmed) {
        const current = settings()
        await update({
          ...current,
          commitAttribution: {
            ...DEFAULT_COMMIT_ATTRIBUTION_SETTINGS,
            rules: DEFAULT_COMMIT_ATTRIBUTION_SETTINGS.rules.map((r) => ({
              keywords: [...r.keywords],
              email: r.email,
            })),
          },
        })
        context.ui.toast.show({
          message: text.menu.commitAttributionRestored,
          variant: "success",
        })
      }
      openPanel("commitAttribution")
    }

    const onAddProvider = async (): Promise<void> => {
      await startAddProviderWizard(providerOpts)
      await refreshProviders()
      openPanel("providers")
    }

    const onEditProvider = async (provider: CustomProviderConfig): Promise<void> => {
      await editProviderDialog(providerOpts, provider, false)
      await refreshProviders()
      openPanel("providers")
    }

    const onManageSessions = async (): Promise<void> => {
      await openSessionMenu({
        context,
        client: rpc,
        copy,
        rpcOptions,
        getRetentionDays: () => settings().sessionCleanup.retentionDays,
      })
      openPanel("features")
    }

    const updateBadge = createMemo<HeaderUpdateBadge>(() => {
      const result = updateResult()
      if (result?.kind === "update-available") {
        return {
          label: `↑ v${result.latestVersion}`,
          tone: "warning",
          onTrigger: async () => {
            const updated = await chooseUpdates()
            if (!updated) openPanel()
          },
        }
      }
      if (result?.kind === "failed") {
        return {
          label: `v${PLUGIN_VERSION} !`,
          tone: "error",
          onTrigger: async () => {
            const updated = await chooseUpdates()
            if (!updated) openPanel()
          },
        }
      }
      return {
        label: `v${PLUGIN_VERSION}`,
        tone: "muted",
        onTrigger: async () => {
          const updated = await chooseUpdates()
          if (!updated) openPanel()
        },
      }
    })

    const tabs = createMemo(() =>
      buildSettingsTabs({
        settings: settings(),
        copy: copy(),
        providers: providers(),
        update,
        onOpenEditorNow: () => {
          context.ui.dialog.clear()
          context.keymap.dispatch("prompt.editor")
        },
        onAddRule,
        onEditRule,
        onRestoreAttribution,
        onAddProvider,
        onEditProvider,
        onManageSessions,
      }),
    )

    context.ui.dialog.show(() => (
      <SettingsPanel
        context={context}
        title={copy().menu.title}
        tabs={tabs}
        updateBadge={updateBadge}
        uiCopy={() => ({
          footerHint: copy().menu.footerHint,
          footerHintEditing: copy().menu.footerHintEditing,
          footerHintPicker: copy().menu.footerHintPicker,
          searchPlaceholder: copy().menu.searchPlaceholder,
          invalidInput: copy().menu.invalidInput,
        })}
        {...(initialTabId !== undefined ? { initialTabId } : {})}
      />
    ))
    context.ui.dialog.set({ size: "large", centered: true })
  }

  return {
    openMenu: (initialTabId?: string): Promise<void> => {
      openPanel(initialTabId)
      return Promise.resolve()
    },
  }
}
