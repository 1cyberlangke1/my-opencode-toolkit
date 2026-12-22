import type { Rpc } from "@opencode/plugin/rpc"

import { RPC_ID } from "./identity.ts"
import {
  PanelOutputJson,
  PanelSubagentDetailJson,
  PanelUpdatedEventJson,
  ToastEventJson,
} from "./rpc-panel.ts"
import { ContextTraceOutputJson } from "./rpc-trace.ts"
import {
  RuleOpenExternalInputJson,
  RuleOpenExternalOutputJson,
  RuleSaveInputJson,
  RuleSaveOutputJson,
  RulesListOutputJson,
} from "./rpc-rules.ts"
import {
  AvailableModelsGetOutputJson,
  EmptyInputJson,
  OkResultJson,
  ProviderDeleteInputJson,
  ProviderModelMatchInputJson,
  ProviderModelMatchOutputJson,
  ProviderModelsFetchInputJson,
  ProviderModelsFetchOutputJson,
  ProviderSaveInputJson,
  ProvidersGetOutputJson,
} from "./rpc-provider.ts"
import {
  SessionsListInputJson,
  SessionsListOutputJson,
  SessionsPruneInputJson,
  SessionsPruneOutputJson,
  SessionsPruneProgressEventJson,
} from "./rpc-sessions.ts"
import { SettingsGetInputJson, SettingsJson, SettingsSetInputJson } from "./rpc-settings.ts"
import { QuotaGetOutputJson } from "./rpc-quota.ts"
import type { ToolkitRpcClient } from "./rpc-types.ts"

export type {
  AvailableModelInfo,
  PanelData,
  PanelJob,
  PanelSubagent,
  PanelSubagentDetail,
  RpcCallOptions,
  SessionsPruneProgressEvent,
  ToolkitRpcClient,
} from "./rpc-types.ts"

/**
 * 服务端与 TUI 共用的 RPC 定义。
 *
 * 这里用字面量而不是 `Rpc.define(...)`：`define` 只做「错误名不能以 rpc. 开头」的运行时校验
 * 并把入参原样返回，没有别的副作用。改成纯字面量后 TUI 产物不再需要运行时导入
 * `@opencode/plugin/rpc`（该模块不在宿主的运行时模块表里，npm 安装后无法解析）。
 */
const SessionIdInputJson = {
  type: "object",
  properties: { sessionID: { type: "string" } },
  required: ["sessionID"],
  additionalProperties: false,
} as const

export const ToolkitRpc: Rpc.PortableDefinition = {
  id: RPC_ID,
  methods: {
    settingsGet: { input: SettingsGetInputJson, output: SettingsJson },
    settingsSet: { input: SettingsSetInputJson, output: SettingsJson },
    panelGet: { input: SessionIdInputJson, output: PanelOutputJson },
    subagentGet: { input: SessionIdInputJson, output: PanelSubagentDetailJson },
    providersGet: { input: EmptyInputJson, output: ProvidersGetOutputJson },
    providerSave: { input: ProviderSaveInputJson, output: OkResultJson },
    providerDelete: { input: ProviderDeleteInputJson, output: OkResultJson },
    providerModelsFetch: { input: ProviderModelsFetchInputJson, output: ProviderModelsFetchOutputJson },
    providerModelMatch: { input: ProviderModelMatchInputJson, output: ProviderModelMatchOutputJson },
    availableModelsGet: { input: EmptyInputJson, output: AvailableModelsGetOutputJson },
    sessionsList: { input: SessionsListInputJson, output: SessionsListOutputJson },
    sessionDelete: { input: SessionIdInputJson, output: OkResultJson },
    sessionsPrune: { input: SessionsPruneInputJson, output: SessionsPruneOutputJson },
    contextTraceGet: { input: SessionIdInputJson, output: ContextTraceOutputJson },
    rulesList: { input: EmptyInputJson, output: RulesListOutputJson },
    ruleSave: { input: RuleSaveInputJson, output: RuleSaveOutputJson },
    ruleOpenExternal: { input: RuleOpenExternalInputJson, output: RuleOpenExternalOutputJson },
    quotaGet: { input: EmptyInputJson, output: QuotaGetOutputJson },
  },
  events: {
    toast: { schema: ToastEventJson },
    panelUpdated: { schema: PanelUpdatedEventJson },
    settingsUpdated: { schema: SettingsJson },
    sessionsPruneProgress: { schema: SessionsPruneProgressEventJson },
  },
}

/**
 * 输入：带 `rpc` 方法的 TUI client。
 * 输出：类型化 RPC 客户端。
 * 预期：只做类型断言，不改变运行时行为；
 *       调用方必须通过 options.location 指定会话所在 location，
 *       否则请求会路由到 home 实例，读不到本会话的 jobs/统计。
 */
export function toolkitRpc(client: {
  rpc(definition: Rpc.PortableDefinition): unknown
}): ToolkitRpcClient {
  return client.rpc(ToolkitRpc) as ToolkitRpcClient
}
