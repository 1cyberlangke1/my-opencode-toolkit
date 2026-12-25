/**
 * `my-opencode-toolkit` 单窗双栏设置中心入口。
 *
 * 输入：TUI 上下文、设置信号、写回函数、文案访问器、RPC 客户端与更新状态。
 * 输出：`openMenu(initialTabId?)`，直接挂载单窗 `<SettingsPanel>` 并支持规则增删改与提供商管理。
 */

import type { Context } from "@opencode/plugin/tui/context"
import { createMemo, createSignal, onCleanup } from "solid-js"

import type { Messages } from "../i18n/index.ts"
import type { CustomProviderConfig } from "../provider/types.ts"
import { DEFAULT_COMMIT_ATTRIBUTION_SETTINGS, type CoauthorRule } from "../shared/coauthor.ts"
import { mergeQuotaPlans, type QuotaPlanSnapshot } from "../shared/quota.ts"
import type { RpcCallOptions, ToolkitRpcClient } from "../shared/rpc.ts"
import type { Settings } from "../shared/settings.ts"
import type { UpdateCheckResult } from "../shared/update.ts"
import { PLUGIN_VERSION } from "../shared/version.ts"
import { editProviderDialog } from "./provider-edit-dialog.ts"
import { startAddProviderWizard } from "./provider-menu.ts"
import { localizeQuotaPlanLabel, readNativeUsagePlans } from "./quota-section.tsx"
import { openSessionMenu } from "./session-menu.ts"
import { setActiveDialogLocale } from "./settings/dialog-shell.tsx"
import type { HeaderUpdateBadge } from "./settings/kit-types.ts"
import {
  showUnifiedConfirm,
  showUnifiedPrompt,
  showUnifiedSelect,
  type UnifiedSelectOption,
} from "./settings/sub-dialogs.tsx"
import { showSubagentModelsDialog } from "./settings/subagent-models-dialog.tsx"
import { pruneUnavailableSelectedModels } from "./settings/subagent-models-helpers.ts"
import { buildSettingsTabs, parseRuleKeywords } from "./settings/tabs.ts"
import { SettingsPanel } from "./settings/ui-kit.tsx"
import { createUpdateMenu, type UpdateDeps } from "./update-menu.tsx"

type SettingsMenuDeps = {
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
    setActiveDialogLocale(settings().lang)
    let panelClosed = false
    const isPanelClosed = (): boolean => panelClosed
    void refreshProviders()
    const providerOpts = { context, client: rpc, copy, rpcOptions }
    const toast = (message: string, variant: "warning" | "success" = "warning"): void => {
      context.ui.toast.show({ message, variant })
    }

    const promptRuleField = async (
      title: string,
      description: string,
      invalidMessage: string,
      initial?: string,
      placeholder?: string,
    ): Promise<string | undefined> => {
      const extra: { value?: string; placeholder?: string } = {}
      if (initial !== undefined) extra.value = initial
      else if (placeholder !== undefined) extra.placeholder = placeholder
      const raw = await showUnifiedPrompt(context, {
        title,
        description,
        ...extra,
        hint: copy().menu.footerHintEditing,
      })
      if (raw === undefined) return undefined
      const trimmed = raw.trim()
      if (trimmed.length === 0) {
        toast(invalidMessage)
        return undefined
      }
      return trimmed
    }

    const promptRuleKeywords = async (title: string, initial?: string): Promise<readonly string[] | undefined> => {
      const text = copy()
      const raw = await promptRuleField(title, text.menu.commitAttributionRulePromptKeywords, text.menu.commitAttributionRuleInvalidKeywords, initial)
      if (raw === undefined) return undefined
      const keywords = parseRuleKeywords(raw)
      if (keywords.length === 0) {
        toast(text.menu.commitAttributionRuleInvalidKeywords)
        return undefined
      }
      return keywords
    }

    const promptRuleEmail = (title: string, initial?: string): Promise<string | undefined> => {
      const text = copy()
      return promptRuleField(title, text.menu.commitAttributionRulePromptEmail, text.menu.commitAttributionRuleInvalidEmail, initial, "bot@users.noreply.github.com")
    }

    const updateRules = (nextRules: readonly CoauthorRule[]): Promise<void> => {
      const current = settings()
      return update({
        ...current,
        commitAttribution: { ...current.commitAttribution, rules: [...nextRules] },
      })
    }

    const replaceRule = (index: number, patch: Partial<CoauthorRule>): Promise<void> =>
      updateRules(settings().commitAttribution.rules.map((item, i) => (i === index ? { ...item, ...patch } : item)))

    const onAddRule = async (): Promise<void> => {
      const text = copy()
      const keywords = await promptRuleKeywords(text.menu.commitAttributionRuleAdd)
      if (keywords !== undefined) {
        const email = await promptRuleEmail(text.menu.commitAttributionRuleAdd)
        if (email !== undefined) await updateRules([...settings().commitAttribution.rules, { keywords, email }])
      }
      openPanel("commitAttribution")
    }

    const onEditRule = async (index: number, rule: CoauthorRule): Promise<void> => {
      const text = copy()
      const rules = settings().commitAttribution.rules
      type RuleAction = "move_up" | "move_down" | "keywords" | "email" | "delete"
      const options: UnifiedSelectOption<RuleAction>[] = [
        ...(index > 0 ? [{ title: text.menu.commitAttributionRuleMoveUp, value: "move_up" as const }] : []),
        ...(index < rules.length - 1 ? [{ title: text.menu.commitAttributionRuleMoveDown, value: "move_down" as const }] : []),
        { title: text.menu.commitAttributionRuleEditKeywords, value: "keywords" },
        { title: text.menu.commitAttributionRuleEditEmail, value: "email" },
        { title: text.menu.commitAttributionRuleDelete, value: "delete", tone: "danger" },
      ]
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
          await updateRules(next)
        }
      } else if (action === "delete") {
        await updateRules(rules.filter((_, i) => i !== index))
      } else if (action === "keywords") {
        const keywords = await promptRuleKeywords(text.menu.commitAttributionRuleEditKeywords, rule.keywords.join(", "))
        if (keywords !== undefined) await replaceRule(index, { keywords })
      } else if (action === "email") {
        const email = await promptRuleEmail(text.menu.commitAttributionRuleEditEmail, rule.email)
        if (email !== undefined) await replaceRule(index, { email })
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
        await update({
          ...settings(),
          commitAttribution: {
            ...DEFAULT_COMMIT_ATTRIBUTION_SETTINGS,
            rules: DEFAULT_COMMIT_ATTRIBUTION_SETTINGS.rules.map((r) => ({ keywords: [...r.keywords], email: r.email })),
          },
        })
        toast(text.menu.commitAttributionRestored, "success")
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
        getCurrentSessionID: () => {
          const route = context.ui.router.current()
          return route.type === "session" ? route.sessionID : undefined
        },
      })
      openPanel("features")
    }

    const onManageSubagentModels = async (): Promise<void> => {
      const text = copy()
      let availableModels: readonly { readonly providerID: string; readonly id: string; readonly name: string }[] = []
      try {
        const res = await rpc.availableModelsGet({}, rpcOptions())
        if (isPanelClosed()) return
        if (res.ok) availableModels = res.models
        else toast(res.error ?? text.menu.subagentModelGuardLoadFailed)
      } catch {
        if (isPanelClosed()) return
        toast(text.menu.subagentModelGuardLoadFailed)
      }
      if (isPanelClosed()) return
      const current = settings()
      const guard = current.subagentModelGuard
      let selected = guard.allowedModels
      // 开启「自动移除不可用模型」时，打开选择器前先清理并持久化已保存的不可用条目，避免还要手动点「清理不可用」。
      // 可用模型列表为空（读取失败或提供商未就绪）时 pruneUnavailableSelectedModels 原样返回，不会误删。
      if (guard.pruneUnavailableModels) {
        const { effective, pruned } = pruneUnavailableSelectedModels(guard.allowedModels, availableModels)
        if (pruned.length > 0) {
          selected = effective
          await update({
            ...current,
            subagentModelGuard: { ...guard, allowedModels: [...effective] },
          })
          toast(text.menu.subagentModelGuardAutoPruned(pruned.length), "success")
        }
      }
      if (isPanelClosed()) return
      const next = await showSubagentModelsDialog(context, {
        copy: text,
        availableModels,
        selected,
      })
      if (next !== undefined) {
        const current = settings()
        await update({
          ...current,
          subagentModelGuard: { ...current.subagentModelGuard, allowedModels: [...next] },
        })
        if (next.length > 0 && !current.subagentModelGuard.enabled) {
          toast(text.menu.subagentModelGuardSavedWhileOff)
        }
      }
      openPanel("features")
    }

    const onManageQuotaPlans = async (): Promise<void> => {
      const text = copy()
      let serverPlans: readonly QuotaPlanSnapshot[] = []
      try {
        const res = await rpc.quotaGet({}, rpcOptions())
        if (isPanelClosed()) return
        if (res.ok) serverPlans = res.plans
      } catch {
        // 服务端拉取失败时仍展示原生已登录套餐
      }
      if (isPanelClosed()) return
      const detected = mergeQuotaPlans(readNativeUsagePlans(context, Date.now()), serverPlans)
      const knownIds = new Set(detected.map((p) => p.id.toLowerCase()))
      const extraDisabled = settings().quota.disabledPlans.filter((id) => !knownIds.has(id.toLowerCase()))
      if (detected.length === 0 && extraDisabled.length === 0) {
        toast(text.menu.quotaPlansEmpty)
        openPanel("ui")
        return
      }
      while (!isPanelClosed()) {
        const current = settings()
        const disabledSet = new Set(current.quota.disabledPlans.map((id) => id.toLowerCase()))
        const options: UnifiedSelectOption[] = [
          ...detected.map((plan) => {
            const isDisabled = disabledSet.has(plan.id.toLowerCase())
            return {
              title: `${isDisabled ? "[ ]" : "[x]"} ${localizeQuotaPlanLabel(plan, text)}`,
              value: plan.id,
              description: isDisabled ? text.menu.quotaPlansDisabled : text.menu.quotaPlansEnabled,
            }
          }),
          ...extraDisabled.map((id) => {
            const isDisabled = disabledSet.has(id.toLowerCase())
            return {
              title: `${isDisabled ? "[ ]" : "[x]"} ${id}`,
              value: id,
              description: isDisabled ? text.menu.quotaPlansDisabled : text.menu.quotaPlansEnabled,
            }
          }),
        ]
        const chosen = await showUnifiedSelect<string>(context, {
          title: text.menu.quotaPlansPickerTitle,
          description: text.menu.quotaPlansPickerDesc,
          options,
          hint: text.menu.footerHintPicker,
        })
        if (chosen === undefined) break
        const lower = chosen.toLowerCase()
        const nextDisabled = disabledSet.has(lower)
          ? current.quota.disabledPlans.filter((id) => id.toLowerCase() !== lower)
          : [...current.quota.disabledPlans, chosen]
        await update({
          ...current,
          quota: { ...current.quota, disabledPlans: nextDisabled },
        })
      }
      if (!isPanelClosed()) openPanel("ui")
    }

    const onTriggerUpdate = async (): Promise<void> => {
      let cancelled = false
      const isCancelled = (): boolean => cancelled
      const updated = await chooseUpdates(() => {
        if (isPanelClosed()) cancelled = true
        return isPanelClosed()
      })
      if (!updated && !isCancelled()) openPanel()
    }

    context.ui.dialog.show(() => {
      onCleanup(() => {
        panelClosed = true
      })
      const updateBadge = createMemo<HeaderUpdateBadge>(() => {
        const result = updateResult()
        if (result?.kind === "update-available") {
          return { label: `↑ v${result.latestVersion}`, tone: "warning", onTrigger: onTriggerUpdate }
        }
        if (result?.kind === "failed") {
          return { label: `v${PLUGIN_VERSION} !`, tone: "error", onTrigger: onTriggerUpdate }
        }
        return { label: `v${PLUGIN_VERSION}`, tone: "muted", onTrigger: onTriggerUpdate }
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
          onManageSubagentModels,
          onManageQuotaPlans,
        }),
      )

      return (
        <SettingsPanel
          context={context}
          title={copy().menu.title}
          tabs={tabs}
          updateBadge={updateBadge}
          dialogCopy={() => copy().dialog}
          uiCopy={() => ({
            footerHint: copy().menu.footerHint,
            footerHintEditing: copy().menu.footerHintEditing,
            footerHintPicker: copy().menu.footerHintPicker,
            searchPlaceholder: copy().menu.searchPlaceholder,
            invalidInput: copy().menu.invalidInput,
          })}
          {...(initialTabId !== undefined ? { initialTabId } : {})}
        />
      )
    }, () => {
      panelClosed = true
    })
    context.ui.dialog.set({ size: "large", centered: true })
  }

  return {
    openMenu: (initialTabId?: string): Promise<void> => {
      openPanel(initialTabId)
      return Promise.resolve()
    },
  }
}
