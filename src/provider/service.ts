/**
 * 提供商管理服务层：编排配置读写、远端拉取与能力匹配。
 */

import {
  deleteCustomProvider,
  loadCustomProviders,
  resolveOpenCodeConfigFile,
  saveCustomProvider,
} from "./config.ts"
import { fetchRemoteModels } from "./fetcher.ts"
import { matchModelCapabilities } from "./matcher.ts"
import type {
  CustomModelConfig,
  CustomProviderConfig,
  KnownModelRef,
  MatchedModelResult,
} from "./types.ts"

/** 抽象模型列表查询函数。 */
export type KnownModelsLister = () => Promise<readonly KnownModelRef[]>

/** 提供商服务选项。 */
export type ProviderServiceOptions = {
  readonly configFilePath?: string | undefined
  readonly listKnownModels?: KnownModelsLister | undefined
}

/** 已知模型库缓存时长；短时间内多次 rematch / 拉取复用同一份列表。 */
const KNOWN_MODELS_TTL_MS = 10_000

/** 提供商业务服务。 */
export class ProviderService {
  private readonly configPath: string
  private readonly listKnown: KnownModelsLister
  private knownCache: { readonly at: number; readonly models: readonly KnownModelRef[] } | undefined
  private knownInflight: Promise<readonly KnownModelRef[]> | undefined

  constructor(options?: ProviderServiceOptions) {
    this.configPath = options?.configFilePath ?? resolveOpenCodeConfigFile()
    this.listKnown = options?.listKnownModels ?? (() => Promise.resolve([]))
  }

  /**
   * 输入：无。
   * 输出：已知模型列表；失败时为空数组。
   * 预期：TTL 内复用；并发调用只打一次宿主接口；失败不缓存为永久结果。
   */
  private async knownModels(): Promise<readonly KnownModelRef[]> {
    const cached = this.knownCache
    const age = cached !== undefined ? Date.now() - cached.at : -1
    if (cached !== undefined && age >= 0 && age < KNOWN_MODELS_TTL_MS) return cached.models
    if (this.knownInflight !== undefined) return this.knownInflight
    this.knownInflight = this.listKnown()
      .then((models) => {
        this.knownCache = { at: Date.now(), models }
        return models
      })
      .catch(() => [] as readonly KnownModelRef[])
      .finally(() => {
        this.knownInflight = undefined
      })
    return this.knownInflight
  }

  /** 获取所有自定义提供商列表。 */
  async getProviders(): Promise<{ readonly ok: boolean; readonly providers: CustomProviderConfig[]; readonly error?: string }> {
    const result = await loadCustomProviders(this.configPath)
    if (!result.ok) {
      return { ok: false, providers: [], error: result.error }
    }
    return { ok: true, providers: result.providers }
  }

  /** 保存一个自定义提供商。 */
  async saveProvider(provider: CustomProviderConfig): Promise<{ readonly ok: boolean; readonly error?: string }> {
    return saveCustomProvider(this.configPath, provider)
  }

  /** 删除一个自定义提供商。 */
  async deleteProvider(providerID: string): Promise<{ readonly ok: boolean; readonly error?: string }> {
    return deleteCustomProvider(this.configPath, providerID)
  }

  /**
   * 从远端提供商拉取模型列表，并与已知模型库做模糊匹配。
   */
  async fetchAndMatchModels(
    baseURL: string,
    apiKey?: string,
  ): Promise<{ readonly ok: boolean; readonly models?: CustomModelConfig[]; readonly error?: string }> {
    const fetchResult = await fetchRemoteModels(baseURL, apiKey)
    if (!fetchResult.ok) {
      return { ok: false, error: fetchResult.error }
    }

    const knownModels = await this.knownModels()

    const models: CustomModelConfig[] = fetchResult.modelIDs.map((id) => {
      const matched = matchModelCapabilities(id, knownModels)
      return {
        id,
        name: matched.name,
        enabled: true,
        limit: matched.limit,
        capabilities: matched.capabilities,
      }
    })

    return { ok: true, models }
  }

  /**
   * 对单个模型名称在已知库中重新做一次模糊匹配。
   */
  async rematchModel(modelID: string): Promise<MatchedModelResult> {
    const knownModels = await this.knownModels()
    return matchModelCapabilities(modelID, knownModels)
  }
}
