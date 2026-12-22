/**
 * TUI 自定义提供商模型清单与单模型编辑弹窗。
 */

import { formatCapabilitiesEmoji, toggleInputModality } from "../provider/matcher.ts"
import type { CustomModelConfig } from "../provider/types.ts"
import type { MutableProviderDraft, ProviderMenuOptions } from "./provider-menu-types.ts"
import { showUnifiedPrompt, showUnifiedSelect } from "./settings/sub-dialogs.tsx"

/**
 * 模型清单列表与微调入口。
 */
export async function manageModelsDialog(
  opts: ProviderMenuOptions,
  draft: MutableProviderDraft,
  persist: () => Promise<boolean>,
): Promise<void> {
  const { context, client, copy, rpcOptions } = opts

  for (;;) {
    const text = copy()
    const modelList = Object.values(draft.models)
    const options = [
      {
        title: text.provider.addModelManual,
        value: "__add_manual__",
        tone: "add" as const,
      },
      ...modelList.map((m) => ({
        title: `[${m.enabled !== false ? "✓" : " "}] ${m.id}`,
        ...(m.name && m.name !== m.id ? { description: m.name } : {}),
        detail: formatCapabilitiesEmoji(m),
        value: m.id,
      })),
    ]

    const choice = await showUnifiedSelect<string>(context, {
      title: `${text.provider.modelsTitle} (${modelList.length.toString()})`,
      options,
      hint: text.menu.footerHintPicker,
    })

    if (choice === undefined) return

    const openModelEditor = (id: string, model: CustomModelConfig): Promise<void> =>
      editSingleModelDialog(
        opts,
        model,
        async (updated) => {
          const prevModels = { ...draft.models }
          draft.models[id] = updated
          try {
            const ok = await persist()
            if (!ok) draft.models = prevModels
            return ok
          } catch {
            draft.models = prevModels
            return false
          }
        },
        async () => {
          const prevModels = { ...draft.models }
          Reflect.deleteProperty(draft.models, id)
          try {
            const ok = await persist()
            if (!ok) draft.models = prevModels
            return ok
          } catch {
            draft.models = prevModels
            return false
          }
        },
      )

    if (choice === "__add_manual__") {
      const modelID = await showUnifiedPrompt(context, {
        title: text.provider.promptModelId,
        placeholder: "custom-chat-v1",
        hint: text.menu.footerHintEditing,
      })
      if (modelID !== undefined && modelID.trim().length > 0) {
        const cleanID = modelID.trim()
        if (cleanID === "__proto__" || cleanID === "constructor" || cleanID === "prototype") {
          continue
        }
        const existingModel = Object.hasOwn(draft.models, cleanID) ? draft.models[cleanID] : undefined
        if (existingModel !== undefined) {
          await openModelEditor(cleanID, existingModel)
          continue
        }
        try {
          const matchRes = await client.providerModelMatch({ modelID: cleanID }, rpcOptions())
          const addedModel: CustomModelConfig = {
            id: cleanID,
            name: matchRes.model.name,
            enabled: true,
            limit: matchRes.model.limit,
            capabilities: matchRes.model.capabilities,
          }
          const prevModels = { ...draft.models }
          draft.models[cleanID] = addedModel
          const ok = await persist().catch(() => false)
          if (!ok) {
            draft.models = prevModels
            continue
          }
          await openModelEditor(cleanID, addedModel)
        } catch (err) {
          const msg = err instanceof Error ? err.message : text.provider.unknownError
          context.ui.toast.show({ message: `${text.provider.modelMatchFailed}: ${msg}`, variant: "error" })
        }
      }
    } else {
      const selectedModel = Object.hasOwn(draft.models, choice) ? draft.models[choice] : undefined
      if (selectedModel !== undefined) {
        await openModelEditor(choice, selectedModel)
      }
    }
  }
}

const DEFAULT_MODEL_LIMIT = { context: 128000, output: 4096 } as const

/**
 * 单个模型的细粒度微调弹窗（满足“支持直接选中模型自定义修改”）。
 */
async function editSingleModelDialog(
  opts: ProviderMenuOptions,
  initialModel: CustomModelConfig,
  onUpdate: (updated: CustomModelConfig) => Promise<boolean>,
  onDelete: () => Promise<boolean>,
): Promise<void> {
  const { context, client, copy, rpcOptions } = opts
  let current: CustomModelConfig = { ...initialModel }
  const apply = async (patch: Partial<CustomModelConfig>): Promise<boolean> => {
    const prev = current
    const next = { ...current, ...patch }
    current = next
    const ok = await onUpdate(next)
    if (!ok) current = prev
    return ok
  }

  for (;;) {
    const text = copy()
    const flag = (on: boolean) => (on ? text.menu.on : text.menu.off)
    const inputs = current.capabilities?.input ?? []
    const limit = current.limit ?? DEFAULT_MODEL_LIMIT
    const options = [
      { title: `${text.provider.modelEnabled}: ${flag(current.enabled !== false)}`, value: "enabled" },
      { title: `${text.provider.modelName}: ${current.name && current.name.length > 0 ? current.name : current.id}`, value: "name" },
      { title: `🪟 ${text.provider.modelContextWindow}: ${limit.context.toLocaleString()}`, value: "context" },
      { title: `📤 ${text.provider.modelMaxOutput}: ${limit.output.toLocaleString()}`, value: "output" },
      { title: `🛠️ ${text.provider.modelTools}: ${flag(current.capabilities?.tools !== false)}`, value: "tools" },
      { title: `👁️ ${text.provider.modelVision}: ${flag(inputs.includes("image"))}`, value: "vision" },
      { title: `🎙️ ${text.provider.modelAudio}: ${flag(inputs.includes("audio"))}`, value: "audio" },
      { title: `🎬 ${text.provider.modelVideo}: ${flag(inputs.includes("video"))}`, value: "video" },
      { title: `🔍 ${text.provider.modelRematch}`, value: "rematch" },
      { title: `🗑️ ${text.provider.deleteModel}`, value: "delete", tone: "danger" as const },
    ]

    const choice = await showUnifiedSelect<string>(context, {
      title: `${text.provider.modelEditTitle}: ${current.id}`,
      options,
      hint: text.menu.footerHintPicker,
    })

    if (choice === undefined) {
      return
    }

    if (choice === "enabled") {
      await apply({ enabled: current.enabled === false })
    } else if (choice === "name") {
      const newName = await showUnifiedPrompt(context, {
        title: text.provider.modelName,
        ...(current.name !== undefined ? { value: current.name } : {}),
        hint: text.menu.footerHintEditing,
      })
      if (newName !== undefined) await apply({ name: newName.trim() })
    } else if (choice === "context" || choice === "output") {
      const isContext = choice === "context"
      const rawNum = await showUnifiedPrompt(context, {
        title: isContext ? text.provider.modelContextWindow : text.provider.modelMaxOutput,
        value: (isContext ? limit.context : limit.output).toString(),
        hint: text.menu.footerHintEditing,
      })
      if (rawNum !== undefined && /^\d+$/.test(rawNum.trim())) {
        const num = Number.parseInt(rawNum.trim(), 10)
        if (Number.isSafeInteger(num) && num > 0) {
          await apply({ limit: isContext ? { context: num, output: limit.output } : { context: limit.context, output: num } })
        }
      }
    } else if (choice === "tools" || choice === "vision" || choice === "audio" || choice === "video") {
      const prev = current.capabilities
      const tools = choice === "tools" ? prev?.tools === false : prev?.tools !== false
      const input =
        choice === "tools"
          ? (prev?.input ?? ["text"])
          : toggleInputModality(prev, choice === "vision" ? "image" : choice)
      await apply({ capabilities: { tools, input, output: prev?.output ?? ["text"] } })
    } else if (choice === "rematch") {
      try {
        const { model } = await client.providerModelMatch({ modelID: current.id }, rpcOptions())
        if (await apply({ name: model.name, limit: model.limit, capabilities: model.capabilities })) {
          context.ui.toast.show({ message: text.provider.refetchSuccess(1), variant: "success" })
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : text.provider.unknownError
        context.ui.toast.show({ message: `${text.provider.modelMatchFailed}: ${msg}`, variant: "error" })
      }
    } else if (choice === "delete") {
      if (await onDelete()) return
    }
  }
}
