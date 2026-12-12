/**
 * TUI 自定义提供商管理共享类型。
 */

import type { Context } from "@opencode/plugin/tui/context"

import type { Messages } from "../i18n/index.ts"
import type { CustomModelConfig } from "../provider/types.ts"
import type { RpcCallOptions, ToolkitRpcClient } from "../shared/rpc.ts"

/** 提供商菜单依赖。 */
export type ProviderMenuOptions = {
  readonly context: Context
  readonly client: ToolkitRpcClient
  readonly copy: () => Messages
  readonly rpcOptions: () => RpcCallOptions
}

/** 内部可变草稿结构。 */
export type MutableProviderDraft = {
  id: string
  name?: string | undefined
  npm: string
  options: {
    baseURL: string
    apiKey?: string | undefined
  }
  models: Record<string, CustomModelConfig>
}
