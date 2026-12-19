/**
 * TUI 自定义提供商详情配置与微调面板。
 */

import { npmPresetOptions } from "../provider/npm-presets.ts"
import type { CustomProviderConfig } from "../provider/types.ts"
import { manageModelsDialog } from "./provider-model-dialog.ts"
import type { MutableProviderDraft, ProviderMenuOptions } from "./provider-menu-types.ts"
import {
  showUnifiedConfirm,
  showUnifiedPrompt,
  showUnifiedSelect,
} from "./settings/sub-dialogs.tsx"

/**
 * 提供商详情配置与微调面板。
 */
export async function editProviderDialog(
  opts: ProviderMenuOptions,
  initialProvider: CustomProviderConfig,
  isNew: boolean,
): Promise<void> {
  const { context, client, copy, rpcOptions } = opts
  const draft: MutableProviderDraft = {
    id: initialProvider.id,
    name: initialProvider.name,
    npm: initialProvider.npm,
    options: { ...initialProvider.options },
    models: { ...initialProvider.models },
  }

  const persist = async (): Promise<void> => {
    const saveRes = await client.providerSave({ provider: draft }, rpcOptions())
    if (!saveRes.ok) {
      context.ui.toast.show({
        message: `${copy().provider.saveFailed}: ${saveRes.error ?? copy().provider.unknownError}`,
        variant: "error",
      })
    }
  }

  for (;;) {
    const text = copy()
    const options = [
      {
        title: text.provider.manageModels,
        value: "models",
        detail: text.provider.modelsCount(Object.keys(draft.models).length),
      },
      {
        title: text.provider.refetchModels,
        value: "refetch",
      },
      {
        title: text.provider.fieldName,
        value: "name",
        detail: draft.name && draft.name.length > 0 ? draft.name : draft.id,
      },
      {
        title: text.provider.fieldBaseUrl,
        value: "baseURL",
        detail: draft.options.baseURL,
      },
      {
        title: text.provider.fieldApiKey,
        value: "apiKey",
        detail: draft.options.apiKey && draft.options.apiKey.length > 0 ? "******" : text.provider.notSet,
      },
      {
        title: text.provider.fieldNpm,
        value: "npm",
        detail: draft.npm,
      },
      ...(!isNew
        ? [
            {
              title: text.provider.delete,
              value: "delete",
              tone: "danger" as const,
            },
          ]
        : []),
    ]

    const choice = await showUnifiedSelect<string>(context, {
      title: `${text.provider.editTitle}: ${draft.name && draft.name.length > 0 ? draft.name : draft.id}`,
      options,
      hint: text.menu.footerHintPicker,
    })

    if (choice === undefined) return

    if (choice === "name") {
      const newName = await showUnifiedPrompt(context, {
        title: text.provider.promptName,
        ...(draft.name !== undefined ? { value: draft.name } : {}),
        hint: text.menu.footerHintEditing,
      })
      if (newName !== undefined) {
        draft.name = newName.trim()
        await persist()
      }
    } else if (choice === "baseURL") {
      const newUrl = await showUnifiedPrompt(context, {
        title: text.provider.promptBaseUrl,
        value: draft.options.baseURL,
        hint: text.menu.footerHintEditing,
      })
      if (newUrl !== undefined && newUrl.trim().length > 0) {
        draft.options = { ...draft.options, baseURL: newUrl.trim() }
        await persist()
      }
    } else if (choice === "apiKey") {
      const newKey = await showUnifiedPrompt(context, {
        title: text.provider.promptApiKey,
        ...(draft.options.apiKey !== undefined ? { value: draft.options.apiKey } : {}),
        hint: text.menu.footerHintEditing,
      })
      if (newKey !== undefined) {
        const trimmed = newKey.trim()
        draft.options = {
          ...draft.options,
          ...(trimmed.length > 0 ? { apiKey: trimmed } : { apiKey: undefined }),
        }
        await persist()
      }
    } else if (choice === "npm") {
      const selectedNpm = await showUnifiedSelect<string>(context, {
        title: text.provider.fieldNpm,
        options: [...npmPresetOptions(), { title: text.provider.customInput, value: "__custom__" }],
        current: draft.npm,
        hint: text.menu.footerHintPicker,
      })
      if (selectedNpm === "__custom__") {
        const customNpm = await showUnifiedPrompt(context, {
          title: text.provider.fieldNpm,
          value: draft.npm,
          hint: text.menu.footerHintEditing,
        })
        if (customNpm !== undefined && customNpm.trim().length > 0) {
          draft.npm = customNpm.trim()
          await persist()
        }
      } else if (selectedNpm !== undefined) {
        draft.npm = selectedNpm
        await persist()
      }
    } else if (choice === "refetch") {
      context.ui.toast.show({ message: text.provider.refetching, variant: "info" })
      const res = await client.providerModelsFetch(
        { baseURL: draft.options.baseURL, ...(draft.options.apiKey ? { apiKey: draft.options.apiKey } : {}) },
        rpcOptions(),
      )
      if (res.ok && res.models !== undefined) {
        for (const m of res.models) {
          draft.models[m.id] = m
        }
        await persist()
        context.ui.toast.show({
          message: text.provider.refetchSuccess(res.models.length),
          variant: "success",
        })
      } else {
        context.ui.toast.show({
          message: `${text.provider.refetchFailed}: ${res.error ?? text.provider.unknownError}`,
          variant: "warning",
        })
      }
    } else if (choice === "models") {
      await manageModelsDialog(opts, draft, persist)
    } else if (choice === "delete") {
      const confirmed = await showUnifiedConfirm(context, {
        title: text.provider.delete,
        message: text.provider.confirmDelete(draft.name && draft.name.length > 0 ? draft.name : draft.id),
        danger: true,
        hint: text.menu.footerHintEditing,
      })
      if (confirmed) {
        const delRes = await client.providerDelete({ providerID: draft.id }, rpcOptions())
        if (delRes.ok) {
          context.ui.toast.show({
            message: text.provider.deleteSuccess,
            variant: "success",
          })
          return
        }
        context.ui.toast.show({
          message: delRes.error ?? text.panel.error,
          variant: "error",
        })
      }
    }
  }
}
