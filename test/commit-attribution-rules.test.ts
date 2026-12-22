import { describe, expect, it } from "vitest"

import {
  DEFAULT_COAUTHOR_EMAIL,
  DEFAULT_COAUTHOR_RULES,
  DEFAULT_MAIN_TEMPLATE,
  DEFAULT_SUBAGENT_TEMPLATE,
  buildCoauthorTrailers,
  formatCoauthorTrailer,
  renderCoauthorTemplate,
  resolveCoauthorEmail,
  type CoauthorRule,
} from "../src/shared/coauthor.ts"
import { DEFAULT_SETTINGS, normalizeSettings } from "../src/shared/settings.ts"

/** 输入：模型 ID；输出：默认规则解析出的邮箱。预期：便于逐条断言默认映射。 */
function defaultEmailFor(modelID: string): string {
  return resolveCoauthorEmail(DEFAULT_COAUTHOR_RULES, modelID, DEFAULT_COAUTHOR_EMAIL)
}

describe("默认共作者设置与规则", () => {
  it("默认启用且模板/默认邮箱符合约定", () => {
    const settings = DEFAULT_SETTINGS.commitAttribution
    expect(settings.enabled).toBe(true)
    expect(settings.mainEnabled).toBe(true)
    expect(settings.subagentEnabled).toBe(true)
    expect(settings.mainTemplate).toBe(DEFAULT_MAIN_TEMPLATE)
    expect(settings.mainTemplate).toBe("opencode-{model}")
    expect(settings.subagentTemplate).toBe(DEFAULT_SUBAGENT_TEMPLATE)
    expect(settings.subagentTemplate).toBe("opencode-subagent-{model}")
    expect(settings.defaultEmail).toBe(DEFAULT_COAUTHOR_EMAIL)
    expect(settings.defaultEmail).toBe("370694233+opencode-chan[bot]@users.noreply.github.com")
    expect(settings.rules).toEqual(DEFAULT_COAUTHOR_RULES)
  })

  it("默认规则覆盖主流模型且别名齐全，不包含框架拟人", () => {
    expect(DEFAULT_COAUTHOR_RULES).toHaveLength(40)
    const emails = DEFAULT_COAUTHOR_RULES.map((rule) => rule.email)
    expect(new Set(emails).size).toBe(emails.length)
    const frameworkEmails = [
      "370691834+claude-code-chan[bot]@users.noreply.github.com",
      "370339372+deepseek-harness-chan[bot]@users.noreply.github.com",
      "370699036+antigravity-chan[bot]@users.noreply.github.com",
      "370680037+codex-chan[bot]@users.noreply.github.com",
      "371007672+hermes-chan[bot]@users.noreply.github.com",
      "371006225+openclaw-chan[bot]@users.noreply.github.com",
      "370998121+pi-moe[bot]@users.noreply.github.com",
    ]
    for (const email of frameworkEmails) expect(emails).not.toContain(email)
    expect(emails).not.toContain("370694233+opencode-chan[bot]@users.noreply.github.com")

    const cases: readonly (readonly [string, string])[] = [
      ["deepseek-v4.1-flash", "370757360+deepseek-moe[bot]@users.noreply.github.com"],
      ["DeepSeek-R1", "370757360+deepseek-moe[bot]@users.noreply.github.com"],
      ["hunyuan-t1", "370988466+hunyuan-moe[bot]@users.noreply.github.com"],
      ["HY3-preview", "370988466+hunyuan-moe[bot]@users.noreply.github.com"],
      ["seedance-1.0-pro", "370793921+seedance-moe[bot]@users.noreply.github.com"],
      ["doubao-seed-1.6", "370793921+seedance-moe[bot]@users.noreply.github.com"],
      ["seedream-4.0", "370793921+seedance-moe[bot]@users.noreply.github.com"],
      ["seed-2-0-lite-260428", "370793921+seedance-moe[bot]@users.noreply.github.com"],
      ["claude-opus-4-6", "370742378+claude-moe[bot]@users.noreply.github.com"],
      ["gpt-4o", "370745680+gpt-moe[bot]@users.noreply.github.com"],
      ["o1-preview", "370745680+gpt-moe[bot]@users.noreply.github.com"],
      ["o3-mini", "370745680+gpt-moe[bot]@users.noreply.github.com"],
      ["o4-mini", "370745680+gpt-moe[bot]@users.noreply.github.com"],
      ["gemini-2.5-pro", "370713483+gemini-moe[bot]@users.noreply.github.com"],
      ["gemma-3", "370766846+gemma-moe[bot]@users.noreply.github.com"],
      ["glm-4.6", "370750183+glm-moe[bot]@users.noreply.github.com"],
      ["grok-4", "370784352+grok-moe[bot]@users.noreply.github.com"],
      ["kimi-k2", "370777285+kimi-moe[bot]@users.noreply.github.com"],
      ["llama-4", "370981290+llama-moegirl[bot]@users.noreply.github.com"],
      ["longcat-flash", "370968265+longcat-moe[bot]@users.noreply.github.com"],
      ["mimo-v2", "370734138+mimo-moe[bot]@users.noreply.github.com"],
      ["minimax-m2", "370799183+minimax-moe[bot]@users.noreply.github.com"],
      ["space-bunny", "370799183+minimax-moe[bot]@users.noreply.github.com"],
      ["spacebunny", "370799183+minimax-moe[bot]@users.noreply.github.com"],
      ["mistral-large", "370797822+mistral-moe[bot]@users.noreply.github.com"],
      ["ministral-8b", "370797822+mistral-moe[bot]@users.noreply.github.com"],
      ["codestral", "370797822+mistral-moe[bot]@users.noreply.github.com"],
      ["devstral", "370797822+mistral-moe[bot]@users.noreply.github.com"],
      ["magistral", "370797822+mistral-moe[bot]@users.noreply.github.com"],
      ["voxtral", "370797822+mistral-moe[bot]@users.noreply.github.com"],
      ["pixtral", "370797822+mistral-moe[bot]@users.noreply.github.com"],
      ["muse-1", "370977881+muse-moe[bot]@users.noreply.github.com"],
      ["nemotron-3", "370973269+nemotron-moe[bot]@users.noreply.github.com"],
      ["qwen3-max", "370771971+qwen-moe[bot]@users.noreply.github.com"],
      ["rwkv7", "370990980+rwkv-moe[bot]@users.noreply.github.com"],
      ["stepfun-3", "371009006+stepfun-moe[bot]@users.noreply.github.com"],
      ["step-5-preview", "371009006+stepfun-moe[bot]@users.noreply.github.com"],
      ["Step-3.7-Flash", "371009006+stepfun-moe[bot]@users.noreply.github.com"],
      ["tencent-model", "370988466+hunyuan-moe[bot]@users.noreply.github.com"],
      ["moonshot-model", "370777285+kimi-moe[bot]@users.noreply.github.com"],
      ["meituan-model", "370968265+longcat-moe[bot]@users.noreply.github.com"],
      ["nvidia-model", "370973269+nemotron-moe[bot]@users.noreply.github.com"],
      ["inkling", "371066415+inkling-moe[bot]@users.noreply.github.com"],
      ["thinkingmachines/inkling-small", "371066415+inkling-moe[bot]@users.noreply.github.com"],
      ["inkling-2-mini", "371066415+inkling-moe[bot]@users.noreply.github.com"],
      ["muse-spark-1.3", "370977881+muse-moe[bot]@users.noreply.github.com"],
      ["inclusionai/ling-3.1-flash", "371066699+ling-moegirl[bot]@users.noreply.github.com"],
      ["ling-3.1-flash", "371066699+ling-moegirl[bot]@users.noreply.github.com"],
      ["ornith-1.5-122b", "371066982+ornith-moe[bot]@users.noreply.github.com"],
      ["deepreinforce/ornith-1.5-122b", "371066982+ornith-moe[bot]@users.noreply.github.com"],
      ["yi-large", "370985571+yi-moegirl[bot]@users.noreply.github.com"],
      ["baichuan3", "370984567+baichuan-moe[bot]@users.noreply.github.com"],
      ["ernie-5", "370802832+ernie-moe[bot]@users.noreply.github.com"],
      ["spark-4.0", "371084383+spark-moe[bot]@users.noreply.github.com"],
      ["iflytek/spark-4.0", "371084383+spark-moe[bot]@users.noreply.github.com"],
      ["xunfei-spark", "371084383+spark-moe[bot]@users.noreply.github.com"],
      ["sensenova-5.0", "371084618+sensenova-moe[bot]@users.noreply.github.com"],
      ["SenseChat-5", "371084618+sensenova-moe[bot]@users.noreply.github.com"],
      ["skywork-3", "371084789+skywork-moe[bot]@users.noreply.github.com"],
      ["openpangu-2.0-pro", "371085191+pangu-moe[bot]@users.noreply.github.com"],
      ["Pangu-7B", "371085191+pangu-moe[bot]@users.noreply.github.com"],
      ["internlm-3", "371085499+internlm-moe[bot]@users.noreply.github.com"],
      ["internvl-3", "371085499+internlm-moe[bot]@users.noreply.github.com"],
      ["MiniCPM-V-4", "371085917+minicpm-moe[bot]@users.noreply.github.com"],
      ["minicpm4", "371085917+minicpm-moe[bot]@users.noreply.github.com"],
      ["lfm-2.5-24b-a2b", "371090760+lfm-moe[bot]@users.noreply.github.com"],
      ["LFM3-1.7B", "371090760+lfm-moe[bot]@users.noreply.github.com"],
      ["liquid/lfm-2.5-24b-a2b", "371090760+lfm-moe[bot]@users.noreply.github.com"],
      ["poolside/laguna-s-2.1", "371092961+laguna-moe[bot]@users.noreply.github.com"],
      ["Laguna-XS-2.1", "371092961+laguna-moe[bot]@users.noreply.github.com"],
      ["poolside-model", "371092961+laguna-moe[bot]@users.noreply.github.com"],
      ["north-mini-code-1.0", "371093125+north-moe[bot]@users.noreply.github.com"],
      ["CohereLabs/north-mini-code-1.0", "371093125+north-moe[bot]@users.noreply.github.com"],
      ["cohere-model", "371093125+north-moe[bot]@users.noreply.github.com"],
      ["command-a-plus-05-2026", "371093125+north-moe[bot]@users.noreply.github.com"],
      ["command-r-plus-08-2024", "371093125+north-moe[bot]@users.noreply.github.com"],
      ["aya-expanse-32b", "371093125+north-moe[bot]@users.noreply.github.com"],
      ["ibm/granite-4.2-8b", "371093312+granite-moe[bot]@users.noreply.github.com"],
      ["granite-4-h-small", "371093312+granite-moe[bot]@users.noreply.github.com"],
      ["Granite-4.2-30B", "371093312+granite-moe[bot]@users.noreply.github.com"],
      ["Phi-4-mini", "372100674+phi-moe[bot]@users.noreply.github.com"],
      ["microsoft/phi-3.5-mini-instruct", "372100674+phi-moe[bot]@users.noreply.github.com"],
      ["PHI-3", "372100674+phi-moe[bot]@users.noreply.github.com"],
      ["beam-contributor", "372104223+beam-moe[bot]@users.noreply.github.com"],
      ["reflection/beam-2.0", "372104223+beam-moe[bot]@users.noreply.github.com"],
      ["subq-savant-1.4-free", "372104413+subq-moe[bot]@users.noreply.github.com"],
      ["subquadratic-model", "372104413+subq-moe[bot]@users.noreply.github.com"],
      ["iceman-contributor-free", "372104722+mai-moe[bot]@users.noreply.github.com"],
      ["MAI-1-preview", "372104722+mai-moe[bot]@users.noreply.github.com"],
    ]
    for (const [modelID, expected] of cases) expect(defaultEmailFor(modelID)).toBe(expected)

    // 框架专属关键词不再有框架规则，未命中 LLM 关键词时回落默认邮箱。
    for (const modelID of [
      "codex-mini",
      "antigravity-model",
      "hermes-model",
      "openclaw-model",
      "opencode-model",
      "pi-moe",
      "seaglass-alpha-free",
    ]) {
      expect(defaultEmailFor(modelID)).toBe(DEFAULT_COAUTHOR_EMAIL)
    }
    // 带 claude/deepseek 的模型 ID 仍命中对应 LLM 模型规则，而不是框架邮箱。
    expect(defaultEmailFor("claude-code-3")).toBe("370742378+claude-moe[bot]@users.noreply.github.com")
    expect(defaultEmailFor("deepseek-harness-v2")).toBe("370757360+deepseek-moe[bot]@users.noreply.github.com")
  })

  it("未命中或空规则时回落到默认邮箱", () => {
    expect(defaultEmailFor("totally-unknown-model")).toBe(DEFAULT_COAUTHOR_EMAIL)
    expect(resolveCoauthorEmail([], "deepseek-r1", "fallback@example.com")).toBe("fallback@example.com")
    expect(resolveCoauthorEmail([], "deepseek-r1", "  fallback@example.com  ")).toBe("fallback@example.com")
    expect(resolveCoauthorEmail([], "deepseek-r1", "")).toBe("")
  })

  it("规则关键词大小写不敏感且按顺序首条命中", () => {
    const rules: readonly CoauthorRule[] = [
      { keywords: ["DEEP"], email: "first@example.com" },
      { keywords: ["deepseek"], email: "second@example.com" },
    ]
    expect(resolveCoauthorEmail(rules, "DeepSeek-R1", "fallback@example.com")).toBe("first@example.com")
    expect(resolveCoauthorEmail(rules, "my-deep-model", "fallback@example.com")).toBe("first@example.com")
    expect(resolveCoauthorEmail([{ keywords: ["  QwEn  "], email: "q@example.com" }], "QWEN3", "")).toBe(
      "q@example.com",
    )
  })

  it("只匹配 modelID，不把 providerID 当作关键词来源", () => {
    const context = {
      modelID: "totally-unknown-model",
      providerID: "deepseek",
      agent: "build",
    }
    const trailers = buildCoauthorTrailers(DEFAULT_SETTINGS.commitAttribution, context, [])
    expect(trailers).toEqual([`Co-authored-by: opencode-totally-unknown-model <${DEFAULT_COAUTHOR_EMAIL}>`])
  })
})

describe("模板与 trailer 生成", () => {
  it("默认模板取 modelID 最后一段并支持自定义模板", () => {
    expect(renderCoauthorTemplate("opencode-{model}-meow", { modelID: "workbuddy-ai/deepseek-v4.1-flash" })).toBe(
      "opencode-deepseek-v4.1-flash-meow",
    )
    expect(renderCoauthorTemplate("opencode-subagent-{model}", { modelID: "hunyuan-t1" })).toBe(
      "opencode-subagent-hunyuan-t1",
    )
  })

  it("支持更多占位符与花括号转义", () => {
    const rendered = renderCoauthorTemplate(
      "{{{model}}}|{model_id}|{model_slug}|{provider}|{agent}|{subagent}|{unknown}",
      {
        modelID: "org/My Model (Pro)",
        providerID: "fake-provider",
        agent: "general",
        subagent: "explore",
      },
    )
    expect(rendered).toBe("{My Model (Pro)}|org/My Model (Pro)|my-model-pro|fake-provider|general|explore|{unknown}")
  })

  it("子代理占位符缺省回落到 agent", () => {
    expect(renderCoauthorTemplate("{subagent}", { modelID: "m", agent: "build" })).toBe("build")
    expect(renderCoauthorTemplate("{agent}", { modelID: "m" })).toBe("")
  })

  it("主代理在前、子代理按顺序在下并按各自 modelID 选邮箱", () => {
    const settings = DEFAULT_SETTINGS.commitAttribution
    const trailers = buildCoauthorTrailers(
      settings,
      { modelID: "DeepSeek-V4.1-Flash", providerID: "p", agent: "build" },
      [
        { modelID: "HUNYUAN-T1", providerID: "p", agent: "explore" },
        { modelID: "doubao-seed-1.6", providerID: "p", agent: "general" },
      ],
    )
    expect(trailers).toEqual([
      "Co-authored-by: opencode-DeepSeek-V4.1-Flash <370757360+deepseek-moe[bot]@users.noreply.github.com>",
      "Co-authored-by: opencode-subagent-HUNYUAN-T1 <370988466+hunyuan-moe[bot]@users.noreply.github.com>",
      "Co-authored-by: opencode-subagent-doubao-seed-1.6 <370793921+seedance-moe[bot]@users.noreply.github.com>",
    ])
  })

  it("重复行去重且空邮箱/空名字跳过", () => {
    const settings = {
      ...DEFAULT_SETTINGS.commitAttribution,
      defaultEmail: "",
      rules: [{ keywords: ["deepseek"], email: "d@example.com" }],
    }
    const trailers = buildCoauthorTrailers(
      settings,
      { modelID: "deepseek-r1", agent: "build" },
      [
        { modelID: "deepseek-r1", agent: "explore" },
        { modelID: "deepseek-r1", agent: "explore" },
        { modelID: "unknown", agent: "general" },
      ],
    )
    expect(trailers).toEqual([
      "Co-authored-by: opencode-deepseek-r1 <d@example.com>",
      "Co-authored-by: opencode-subagent-deepseek-r1 <d@example.com>",
    ])

    expect(formatCoauthorTrailer("  ", "a@b.com")).toBeUndefined()
    expect(formatCoauthorTrailer("name", "  ")).toBeUndefined()
    expect(formatCoauthorTrailer(" name ", " a@b.com ")).toBe("Co-authored-by: name <a@b.com>")
  })
})

describe("commitAttribution 设置归一化", () => {
  it("缺失时使用默认值", () => {
    expect(normalizeSettings({}).commitAttribution).toEqual(DEFAULT_SETTINGS.commitAttribution)
  })

  it("部分字段覆盖并保持幂等", () => {
    const once = normalizeSettings({
      commitAttribution: {
        enabled: false,
        mainEnabled: false,
        subagentEnabled: false,
        mainTemplate: "  bot-{model}  ",
        subagentTemplate: " sub-{model} ",
        defaultEmail: "  fallback@example.com  ",
        rules: [
          { keywords: [" DeepSeek ", "deepseek", ""], email: "  d@example.com " },
          { keywords: ["x"], email: "   " },
          { keywords: "not-array", email: "bad@example.com" },
          { keywords: [], email: "empty@example.com" },
        ],
      },
    })
    expect(once.commitAttribution).toEqual({
      enabled: false,
      mainEnabled: false,
      subagentEnabled: false,
      includeSwitchedModels: true,
      mainTemplate: "bot-{model}",
      subagentTemplate: "sub-{model}",
      showTokenUsage: true,
      showCost: true,
      costCurrency: "USD",
      usageTemplate: "",
      defaultEmail: "fallback@example.com",
      rules: [{ keywords: ["DeepSeek"], email: "d@example.com" }],
    })
    expect(normalizeSettings(once)).toEqual(once)
  })

  it("显式空规则列表保留为空而不是回退默认", () => {
    const once = normalizeSettings({ commitAttribution: { rules: [] } })
    expect(once.commitAttribution.rules).toEqual([])
    expect(normalizeSettings(once)).toEqual(once)
  })

  it("规则非数组或字段类型错误时回退默认", () => {
    const got = normalizeSettings({
      commitAttribution: {
        enabled: "yes",
        mainEnabled: 1,
        subagentEnabled: null,
        mainTemplate: 42,
        subagentTemplate: null,
        defaultEmail: [],
        rules: "bad",
      },
    })
    expect(got.commitAttribution).toEqual(DEFAULT_SETTINGS.commitAttribution)
  })
})
