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

  const displayName = () => (draft.name && draft.name.length > 0 ? draft.name : draft.id)
  const toast = (message: string, variant: "info" | "success" | "warning" | "error") => {
    context.ui.toast.show({ message, variant })
  }

  let persisted = !isNew
  const persist = async (): Promise<boolean> => {
    try {
      const saveRes = await client.providerSave({ provider: draft }, rpcOptions())
      if (!saveRes.ok) {
        toast(`${copy().provider.saveFailed}: ${saveRes.error ?? copy().provider.unknownError}`, "error")
        return false
      }
      persisted = true
      return true
    } catch (err) {
      const msg = err instanceof Error ? err.message : copy().provider.unknownError
      toast(`${copy().provider.saveFailed}: ${msg}`, "error")
      return false
    }
  }

  const promptField = (title: string, value?: string): Promise<string | undefined> =>
    showUnifiedPrompt(context, {
      title,
      ...(value !== undefined ? { value } : {}),
      hint: copy().menu.footerHintEditing,
    })

  for (;;) {
    const text = copy()
    const options = [
      { title: text.provider.manageModels, value: "models", detail: text.provider.modelsCount(Object.keys(draft.models).length) },
      { title: text.provider.refetchModels, value: "refetch" },
      { title: text.provider.fieldName, value: "name", detail: displayName() },
      { title: text.provider.fieldBaseUrl, value: "baseURL", detail: draft.options.baseURL },
      { title: text.provider.fieldApiKey, value: "apiKey", detail: draft.options.apiKey && draft.options.apiKey.length > 0 ? "******" : text.provider.notSet },
      { title: text.provider.fieldNpm, value: "npm", detail: draft.npm },
      ...(persisted ? [{ title: text.provider.delete, value: "delete", tone: "danger" as const }] : []),
    ]

    const choice = await showUnifiedSelect<string>(context, {
      title: `${text.provider.editTitle}: ${displayName()}`,
      options,
      hint: text.menu.footerHintPicker,
    })

    if (choice === undefined) return

    if (choice === "name") {
      const newName = await promptField(text.provider.promptName, draft.name)
      if (newName !== undefined) {
        const prevName = draft.name
        draft.name = newName.trim()
        if (!(await persist())) draft.name = prevName
      }
    } else if (choice === "baseURL") {
      const newUrl = await promptField(text.provider.promptBaseUrl, draft.options.baseURL)
      if (newUrl !== undefined && newUrl.trim().length > 0) {
        const prevOptions = draft.options
        draft.options = { ...draft.options, baseURL: newUrl.trim() }
        if (!(await persist())) draft.options = prevOptions
      }
    } else if (choice === "apiKey") {
      const newKey = await promptField(text.provider.promptApiKey, draft.options.apiKey)
      if (newKey !== undefined) {
        const prevOptions = draft.options
        const trimmed = newKey.trim()
        draft.options = { ...draft.options, ...(trimmed.length > 0 ? { apiKey: trimmed } : { apiKey: undefined }) }
        if (!(await persist())) draft.options = prevOptions
      }
    } else if (choice === "npm") {
      const selectedNpm = await showUnifiedSelect<string>(context, {
        title: text.provider.fieldNpm,
        options: [...npmPresetOptions(), { title: text.provider.customInput, value: "__custom__" }],
        current: draft.npm,
        hint: text.menu.footerHintPicker,
      })
      const nextNpm =
        selectedNpm === "__custom__" ? (await promptField(text.provider.fieldNpm, draft.npm))?.trim() : selectedNpm
      if (nextNpm !== undefined && nextNpm.length > 0) {
        const prevNpm = draft.npm
        draft.npm = nextNpm
        if (!(await persist())) draft.npm = prevNpm
      }
    } else if (choice === "refetch") {
      toast(text.provider.refetching, "info")
      try {
        const res = await client.providerModelsFetch(
          { baseURL: draft.options.baseURL, ...(draft.options.apiKey ? { apiKey: draft.options.apiKey } : {}) },
          rpcOptions(),
        )
        if (res.ok && res.models !== undefined) {
          const prevModels = { ...draft.models }
          for (const m of res.models) {
            if (m.id === "__proto__" || m.id === "constructor" || m.id === "prototype") continue
            draft.models[m.id] = m
          }
          if (await persist()) {
            toast(text.provider.refetchSuccess(res.models.length), "success")
          } else {
            draft.models = prevModels
          }
        } else {
          toast(`${text.provider.refetchFailed}: ${res.error ?? text.provider.unknownError}`, "warning")
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : text.provider.unknownError
        toast(`${text.provider.refetchFailed}: ${msg}`, "warning")
      }
    } else if (choice === "models") {
      await manageModelsDialog(opts, draft, () => persist())
    } else if (choice === "delete") {
      const confirmed = await showUnifiedConfirm(context, {
        title: text.provider.delete,
        message: text.provider.confirmDelete(displayName()),
        danger: true,
        hint: text.menu.footerHintEditing,
      })
      if (confirmed) {
        try {
          const delRes = await client.providerDelete({ providerID: draft.id }, rpcOptions())
          if (delRes.ok) {
            toast(text.provider.deleteSuccess, "success")
            return
          }
          toast(delRes.error ?? text.panel.error, "error")
        } catch (err) {
          toast(err instanceof Error ? err.message : text.panel.error, "error")
        }
      }
    }
  }
}
