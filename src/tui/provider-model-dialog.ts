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
  persist: () => Promise<void>,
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

    if (choice === "__add_manual__") {
      const modelID = await showUnifiedPrompt(context, {
        title: text.provider.promptModelId,
        placeholder: "custom-chat-v1",
        hint: text.menu.footerHintEditing,
      })
      if (modelID !== undefined && modelID.trim().length > 0) {
        const cleanID = modelID.trim()
        const matchRes = await client.providerModelMatch({ modelID: cleanID }, rpcOptions())
        const addedModel: CustomModelConfig = {
          id: cleanID,
          name: matchRes.model.name,
          enabled: true,
          limit: matchRes.model.limit,
          capabilities: matchRes.model.capabilities,
        }
        draft.models[cleanID] = addedModel
        await persist()
        await editSingleModelDialog(
          opts,
          addedModel,
          (updated) => {
            draft.models[cleanID] = updated
            void persist()
          },
          () => {
            Reflect.deleteProperty(draft.models, cleanID)
            void persist()
          },
        )
      }
    } else {
      const selectedModel = draft.models[choice]
      if (selectedModel !== undefined) {
        await editSingleModelDialog(
          opts,
          selectedModel,
          (updated) => {
            draft.models[choice] = updated
            void persist()
          },
          () => {
            Reflect.deleteProperty(draft.models, choice)
            void persist()
          },
        )
      }
    }
  }
}

/**
 * 单个模型的细粒度微调弹窗（满足“支持直接选中模型自定义修改”）。
 */
async function editSingleModelDialog(
  opts: ProviderMenuOptions,
  initialModel: CustomModelConfig,
  onUpdate: (updated: CustomModelConfig) => void,
  onDelete: () => void,
): Promise<void> {
  const { context, client, copy, rpcOptions } = opts
  let current: CustomModelConfig = { ...initialModel }

  for (;;) {
    const text = copy()
    const options = [
      {
        title: `${text.provider.modelEnabled}: ${current.enabled !== false ? text.menu.on : text.menu.off}`,
        value: "enabled",
      },
      {
        title: `${text.provider.modelName}: ${current.name && current.name.length > 0 ? current.name : current.id}`,
        value: "name",
      },
      {
        title: `🪟 ${text.provider.modelContextWindow}: ${(current.limit?.context ?? 128000).toLocaleString()}`,
        value: "context",
      },
      {
        title: `📤 ${text.provider.modelMaxOutput}: ${(current.limit?.output ?? 4096).toLocaleString()}`,
        value: "output",
      },
      {
        title: `🛠️ ${text.provider.modelTools}: ${current.capabilities?.tools !== false ? text.menu.on : text.menu.off}`,
        value: "tools",
      },
      {
        title: `👁️ ${text.provider.modelVision}: ${current.capabilities?.input.includes("image") ?? false ? text.menu.on : text.menu.off}`,
        value: "vision",
      },
      {
        title: `🎙️ ${text.provider.modelAudio}: ${current.capabilities?.input.includes("audio") ?? false ? text.menu.on : text.menu.off}`,
        value: "audio",
      },
      {
        title: `🎬 ${text.provider.modelVideo}: ${current.capabilities?.input.includes("video") ?? false ? text.menu.on : text.menu.off}`,
        value: "video",
      },
      {
        title: `🔍 ${text.provider.modelRematch}`,
        value: "rematch",
      },
      {
        title: `🗑️ ${text.provider.deleteModel}`,
        value: "delete",
        tone: "danger" as const,
      },
    ]

    const choice = await showUnifiedSelect<string>(context, {
      title: `${text.provider.modelEditTitle}: ${current.id}`,
      options,
      hint: text.menu.footerHintPicker,
    })

    if (choice === undefined) {
      onUpdate(current)
      return
    }

    if (choice === "enabled") {
      current = { ...current, enabled: current.enabled === false }
      onUpdate(current)
    } else if (choice === "name") {
      const newName = await showUnifiedPrompt(context, {
        title: text.provider.modelName,
        ...(current.name !== undefined ? { value: current.name } : {}),
        hint: text.menu.footerHintEditing,
      })
      if (newName !== undefined) {
        current = { ...current, name: newName.trim() }
        onUpdate(current)
      }
    } else if (choice === "context") {
      const rawNum = await showUnifiedPrompt(context, {
        title: text.provider.modelContextWindow,
        value: (current.limit?.context ?? 128000).toString(),
        hint: text.menu.footerHintEditing,
      })
      if (rawNum !== undefined && /^\d+$/.test(rawNum.trim())) {
        const num = Number.parseInt(rawNum.trim(), 10)
        current = {
          ...current,
          limit: {
            context: num,
            output: current.limit?.output ?? 4096,
          },
        }
        onUpdate(current)
      }
    } else if (choice === "output") {
      const rawNum = await showUnifiedPrompt(context, {
        title: text.provider.modelMaxOutput,
        value: (current.limit?.output ?? 4096).toString(),
        hint: text.menu.footerHintEditing,
      })
      if (rawNum !== undefined && /^\d+$/.test(rawNum.trim())) {
        const num = Number.parseInt(rawNum.trim(), 10)
        current = {
          ...current,
          limit: {
            context: current.limit?.context ?? 128000,
            output: num,
          },
        }
        onUpdate(current)
      }
    } else if (choice === "tools") {
      const tools = current.capabilities?.tools === false
      current = {
        ...current,
        capabilities: {
          tools,
          input: current.capabilities?.input ?? ["text"],
          output: current.capabilities?.output ?? ["text"],
        },
      }
      onUpdate(current)
    } else if (choice === "vision" || choice === "audio" || choice === "video") {
      // 三种输入模态共用一套开关逻辑：vision 对应 image，其余直接用选项名。
      const modality = choice === "vision" ? "image" : choice
      current = {
        ...current,
        capabilities: {
          tools: current.capabilities?.tools !== false,
          input: toggleInputModality(current.capabilities, modality),
          output: current.capabilities?.output ?? ["text"],
        },
      }
      onUpdate(current)
    } else if (choice === "rematch") {
      // 重新在已知库匹配一次该模型能力
      const matchRes = await client.providerModelMatch({ modelID: current.id }, rpcOptions())
      current = {
        ...current,
        name: matchRes.model.name,
        limit: matchRes.model.limit,
        capabilities: matchRes.model.capabilities,
      }
      onUpdate(current)
      context.ui.toast.show({
        message: text.provider.refetchSuccess(1),
        variant: "success",
      })
    } else if (choice === "delete") {
      onDelete()
      return
    }
  }
}
