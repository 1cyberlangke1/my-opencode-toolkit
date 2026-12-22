/**
 * TUI 自定义提供商管理交互流。
 */

import { defaultProviderIdFromName, defaultProviderNameFromUrl } from "../provider/matcher.ts"
import type { CustomModelConfig, CustomProviderConfig } from "../provider/types.ts"
import { errorMessage } from "../shared/json.ts"
import { editProviderDialog } from "./provider-edit-dialog.ts"
import type { ProviderMenuOptions } from "./provider-menu-types.ts"
import { showUnifiedPrompt, showUnifiedSelect } from "./settings/sub-dialogs.tsx"

export type { ProviderMenuOptions }

/**
 * 打开自定义提供商管理主界面。
 */
export async function openProviderMenu(opts: ProviderMenuOptions): Promise<void> {
  const { context, client, copy, rpcOptions } = opts

  try {
    for (;;) {
      const text = copy()
      const getRes = await client.providersGet({}, rpcOptions())
      if (!getRes.ok) {
        context.ui.toast.show({
          message: getRes.error ?? text.panel.error,
          variant: "error",
        })
        return
      }

      const providers = getRes.providers
      const options = [
        {
          title: text.provider.addProvider,
          value: "__add__",
          tone: "add" as const,
        },
        ...providers.map((p) => ({
          title: p.name && p.name.length > 0 ? p.name : p.id,
          value: p.id,
          detail: text.provider.modelsCount(Object.keys(p.models).length),
        })),
      ]

      const choice = await showUnifiedSelect<string>(context, {
        title: text.provider.menuTitle,
        options,
        hint: text.menu.footerHintPicker,
      })

      if (choice === undefined) return

      if (choice === "__add__") {
        await startAddProviderWizard(opts)
      } else {
        const selected = providers.find((p) => p.id === choice)
        if (selected !== undefined) {
          await editProviderDialog(opts, selected, false)
        }
      }
    }
  } catch (error) {
    context.ui.toast.show({
      message: errorMessage(error),
      variant: "error",
    })
  }
}

/**
 * 极简添加提供商向导（URL -> Key -> 自动匹配与拉取）。
 */
export async function startAddProviderWizard(opts: ProviderMenuOptions): Promise<void> {
  const { context, client, copy, rpcOptions } = opts
  const text = copy()

  const rawUrl = await showUnifiedPrompt(context, {
    title: text.provider.promptBaseUrl,
    placeholder: "https://api.example.com/v1",
    hint: text.menu.footerHintEditing,
  })
  if (rawUrl === undefined || rawUrl.trim().length === 0) return

  const baseURL = rawUrl.trim()
  const apiKey = await showUnifiedPrompt(context, {
    title: text.provider.promptApiKey,
    placeholder: "sk-...",
    hint: text.menu.footerHintEditing,
  })
  if (apiKey === undefined) return

  const derivedName = defaultProviderNameFromUrl(baseURL)
  const derivedID = defaultProviderIdFromName(derivedName)

  // 第一次创建自动从远端拉取并模糊匹配模型
  context.ui.toast.show({ message: text.provider.refetching, variant: "info" })
  const modelsRecord: Record<string, CustomModelConfig> = {}
  try {
    const fetchRes = await client.providerModelsFetch(
      { baseURL, ...(apiKey && apiKey.trim().length > 0 ? { apiKey: apiKey.trim() } : {}) },
      rpcOptions(),
    )
    if (fetchRes.ok && fetchRes.models !== undefined) {
      for (const m of fetchRes.models) {
        if (m.id === "__proto__" || m.id === "constructor" || m.id === "prototype") continue
        modelsRecord[m.id] = m
      }
      context.ui.toast.show({ message: text.provider.refetchSuccess(fetchRes.models.length), variant: "success" })
    } else if (!fetchRes.ok) {
      context.ui.toast.show({
        message: `${text.provider.refetchFailed}: ${fetchRes.error ?? text.provider.unknownError}`,
        variant: "warning",
      })
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : text.provider.unknownError
    context.ui.toast.show({ message: `${text.provider.refetchFailed}: ${msg}`, variant: "warning" })
  }

  const draft: CustomProviderConfig = {
    id: derivedID,
    name: derivedName,
    npm: "@ai-sdk/openai-compatible",
    options: {
      baseURL,
      ...(apiKey && apiKey.trim().length > 0 ? { apiKey: apiKey.trim() } : {}),
    },
    models: modelsRecord,
  }

  // 首次添加拉取模型后立即自动保存入盘，保证数据即刻生效
  let saved = false
  try {
    const saveRes = await client.providerSave({ provider: draft }, rpcOptions())
    if (saveRes.ok) {
      saved = true
      context.ui.toast.show({
        message: text.provider.saveSuccess(draft.name && draft.name.length > 0 ? draft.name : draft.id),
        variant: "success",
      })
    } else {
      context.ui.toast.show({
        message: `${text.provider.saveFailed}: ${saveRes.error ?? text.provider.unknownError}`,
        variant: "error",
      })
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : text.provider.unknownError
    context.ui.toast.show({ message: `${text.provider.saveFailed}: ${msg}`, variant: "error" })
  }

  await editProviderDialog(opts, draft, !saved)
}
