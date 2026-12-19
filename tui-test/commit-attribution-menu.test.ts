import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"

import { resolveMessages } from "../src/i18n/index.ts"
import { DEFAULT_SETTINGS, type Settings } from "../src/shared/settings.ts"
import {
  createChooseCommitAttribution,
  parseRuleKeywords,
} from "../src/tui/settings-commit-attribution-menu.ts"

type SelectCall = {
  readonly title: string
  readonly options: readonly { readonly title: string; readonly value: unknown; readonly footer?: string }[]
}

type PromptCall = {
  readonly title: string
  readonly value?: string
}

type ToastCall = {
  readonly message: string
  readonly variant?: string
}

/** 输入：初始设置；输出：假 TUI 上下文 + 队列控制 + 捕获记录。预期：按顺序消费 picks/prompts。 */
function makeHarness(initial: Settings = DEFAULT_SETTINGS) {
  let current = initial
  const updates: Settings[] = []
  const selects: SelectCall[] = []
  const prompts: PromptCall[] = []
  const toasts: ToastCall[] = []
  let picks: (string | undefined)[] = []
  let promptAnswers: (string | undefined)[] = []

  const context = {
    ui: {
      dialog: {
        select: (call: SelectCall) => {
          selects.push(call)
          return Promise.resolve(picks.shift())
        },
        prompt: (call: PromptCall) => {
          prompts.push(call)
          return Promise.resolve(promptAnswers.shift())
        },
      },
      toast: {
        show: (call: ToastCall) => {
          toasts.push(call)
        },
      },
    },
  } as unknown as Context

  const choose = createChooseCommitAttribution({
    context,
    settings: () => current,
    update: (next) => {
      updates.push(next)
      current = next
      return Promise.resolve()
    },
    copy: () => resolveMessages("zh"),
    onOff: (value) => (value ? "开" : "关"),
  })

  return {
    choose,
    updates,
    selects,
    prompts,
    toasts,
    setPicks(values: readonly (string | undefined)[]) {
      picks = [...values]
    },
    setPrompts(values: readonly (string | undefined)[]) {
      promptAnswers = [...values]
    },
  }
}

describe("parseRuleKeywords", () => {
  test("支持逗号/中文逗号/空白分隔并大小写不敏感去重", () => {
    expect(parseRuleKeywords(" DeepSeek，qwen  QWEN, ,doubao\tseedance ")).toEqual([
      "DeepSeek",
      "qwen",
      "doubao",
      "seedance",
    ])
    expect(parseRuleKeywords("   ")).toEqual([])
  })
})

describe("共同提交作者 TUI 子菜单", () => {
  test("主菜单包含功能开关/主代理开关/子代理开关/邮箱配置/还原默认值", async () => {
    const harness = makeHarness()
    harness.setPicks(["enabled", undefined])
    await harness.choose()

    const text = resolveMessages("zh")
    expect(harness.selects[0]?.title).toBe(text.menu.commitAttribution)
    expect(text.menu.commitAttribution).toBe("共同提交作者")
    expect(harness.selects[0]?.options.map((option) => option.value)).toEqual([
      "enabled",
      "mainEnabled",
      "subagentEnabled",
      "emailConfig",
      "restoreDefaults",
    ])
    expect(harness.selects[0]?.options[0]?.footer).toBe("开")
    expect(harness.selects[0]?.options[1]?.footer).toBe("开")
    expect(harness.selects[0]?.options[2]?.footer).toBe("开")
    expect(harness.selects[0]?.options[1]?.title).toBe("主代理共同提交开关")
    expect(harness.selects[0]?.options[2]?.title).toBe("子代理共同提交开关")
    expect(harness.selects[0]?.options[3]?.title).toBe("提交邮箱配置")
    expect(harness.selects[0]?.options[4]?.title).toBe("还原为默认值")
    expect(harness.updates).toHaveLength(1)
    expect(harness.updates[0]?.commitAttribution.enabled).toBe(false)
  })

  test("主代理开关与子代理开关分别独立切换", async () => {
    const harness = makeHarness()
    harness.setPicks(["mainEnabled", "subagentEnabled", undefined])
    await harness.choose()

    expect(harness.updates).toHaveLength(2)
    expect(harness.updates[0]?.commitAttribution.mainEnabled).toBe(false)
    expect(harness.updates[1]?.commitAttribution.subagentEnabled).toBe(false)
    expect(harness.updates[1]?.commitAttribution.mainEnabled).toBe(false)
  })

  test("提交邮箱配置子菜单包含默认邮箱/主模板/子模板/关键词规则", async () => {
    const harness = makeHarness()
    harness.setPicks(["emailConfig", undefined, undefined])
    await harness.choose()

    expect(harness.selects[1]?.title).toBe("提交邮箱配置")
    expect(harness.selects[1]?.options.map((option) => option.value)).toEqual([
      "defaultEmail",
      "mainTemplate",
      "subagentTemplate",
      "rules",
    ])
    expect(harness.selects[1]?.options[0]?.title).toBe("默认邮箱")
    expect(harness.selects[1]?.options[0]?.footer).toBeUndefined()
    expect(harness.selects[1]?.options[1]?.footer).toBe("opencode-{model}")
    expect(harness.selects[1]?.options[2]?.footer).toBe("opencode-subagent-{model}")
    expect(harness.selects[1]?.options[3]?.footer).toBe(String(DEFAULT_SETTINGS.commitAttribution.rules.length))

    // 点进默认邮箱后才在输入框看到完整邮箱。
    const prompt = makeHarness()
    prompt.setPicks(["emailConfig", "defaultEmail", undefined, undefined])
    await prompt.choose()
    expect(prompt.prompts[0]?.value).toBe(DEFAULT_SETTINGS.commitAttribution.defaultEmail)
  })

  test("编辑主模板、子模板与默认邮箱；空模板忽略，空默认邮箱允许清空", async () => {
    const harness = makeHarness()
    harness.setPicks([
      "emailConfig",
      "mainTemplate",
      "subagentTemplate",
      "defaultEmail",
      "mainTemplate",
      undefined,
      undefined,
      undefined,
    ])
    harness.setPrompts(["  opencode-{model}-meow  ", " sub-{model} ", ""])
    await harness.choose()

    expect(harness.updates).toHaveLength(3)
    expect(harness.updates[0]?.commitAttribution.mainTemplate).toBe("opencode-{model}-meow")
    expect(harness.updates[1]?.commitAttribution.subagentTemplate).toBe("sub-{model}")
    expect(harness.updates[2]?.commitAttribution.defaultEmail).toBe("")
    expect(harness.prompts[0]?.value).toBe("opencode-{model}")
    expect(harness.prompts[1]?.value).toBe("opencode-subagent-{model}")
  })

  test("规则列表展示关键词与邮箱，可新增规则并清洗关键词", async () => {
    const harness = makeHarness()
    harness.setPicks(["emailConfig", "rules", "add", undefined, undefined, undefined])
    harness.setPrompts([" qwen，QWEN  qwen-moe ", " q@example.com "])
    await harness.choose()

    expect(harness.selects[2]?.title).toBe(resolveMessages("zh").menu.commitAttributionRules)
    const ruleOptions = harness.selects[2]?.options ?? []
    expect(ruleOptions.at(-1)?.value).toBe("add")
    expect(harness.updates).toHaveLength(1)
    const rules = harness.updates[0]?.commitAttribution.rules ?? []
    expect(rules.at(-1)).toEqual({ keywords: ["qwen", "qwen-moe"], email: "q@example.com" })
  })

  test("新增规则时空关键词或空邮箱会提示并不保存", async () => {
    const harness = makeHarness()
    harness.setPicks(["emailConfig", "rules", "add", undefined, undefined, undefined])
    harness.setPrompts(["   "])
    await harness.choose()
    expect(harness.updates).toEqual([])
    expect(harness.toasts[0]?.message).toBe(resolveMessages("zh").menu.commitAttributionRuleInvalidKeywords)

    const second = makeHarness()
    second.setPicks(["emailConfig", "rules", "add", undefined, undefined, undefined])
    second.setPrompts(["qwen", "  "])
    await second.choose()
    expect(second.updates).toEqual([])
    expect(second.toasts[0]?.message).toBe(resolveMessages("zh").menu.commitAttributionRuleInvalidEmail)
  })

  test("规则列表只显示关键词不在 footer 显示邮箱，点进去才显示完整邮箱", async () => {
    const base: Settings = {
      ...DEFAULT_SETTINGS,
      commitAttribution: {
        ...DEFAULT_SETTINGS.commitAttribution,
        rules: [
          { keywords: ["hunyuan", "hy"], email: "370988466+hunyuan-moe[bot]@users.noreply.github.com" },
          { keywords: ["custom"], email: "custom@example.com" },
        ],
      },
    }
    const harness = makeHarness(base)
    harness.setPicks(["emailConfig", "rules", undefined, undefined, undefined])
    await harness.choose()
    const options = harness.selects[2]?.options ?? []
    expect(options[0]).toEqual({ title: "1. hunyuan, hy", value: "rule:0" })
    expect(options[0]?.footer).toBeUndefined()
    expect(options[1]).toEqual({ title: "2. custom", value: "rule:1" })
    expect(options[2]?.value).toBe("add")

    const action = makeHarness(base)
    action.setPicks(["emailConfig", "rules", "rule:0", undefined, undefined, undefined])
    await action.choose()
    expect(action.selects[3]?.title).toBe(
      "1. hunyuan, hy → 370988466+hunyuan-moe[bot]@users.noreply.github.com",
    )
  })

  test("编辑规则关键词/邮箱与删除规则都只影响选中项", async () => {
    const base: Settings = {
      ...DEFAULT_SETTINGS,
      commitAttribution: {
        ...DEFAULT_SETTINGS.commitAttribution,
        rules: [
          { keywords: ["deepseek"], email: "d@example.com" },
          { keywords: ["hunyuan", "hy"], email: "h@example.com" },
        ],
      },
    }

    const editKeywords = makeHarness(base)
    editKeywords.setPicks(["emailConfig", "rules", "rule:0", "keywords", undefined, undefined, undefined])
    editKeywords.setPrompts(["new-key other"])
    await editKeywords.choose()
    expect(editKeywords.updates[0]?.commitAttribution.rules).toEqual([
      { keywords: ["new-key", "other"], email: "d@example.com" },
      { keywords: ["hunyuan", "hy"], email: "h@example.com" },
    ])

    const editEmail = makeHarness(base)
    editEmail.setPicks(["emailConfig", "rules", "rule:1", "email", undefined, undefined, undefined])
    editEmail.setPrompts([" new@example.com "])
    await editEmail.choose()
    expect(editEmail.updates[0]?.commitAttribution.rules).toEqual([
      { keywords: ["deepseek"], email: "d@example.com" },
      { keywords: ["hunyuan", "hy"], email: "new@example.com" },
    ])

    const remove = makeHarness(base)
    remove.setPicks(["emailConfig", "rules", "rule:0", "delete", undefined, undefined, undefined])
    await remove.choose()
    expect(remove.updates[0]?.commitAttribution.rules).toEqual([
      { keywords: ["hunyuan", "hy"], email: "h@example.com" },
    ])
  })

  test("规则顺序即优先级，可上移/下移调整并禁用边界项", async () => {
    const base: Settings = {
      ...DEFAULT_SETTINGS,
      commitAttribution: {
        ...DEFAULT_SETTINGS.commitAttribution,
        rules: [
          { keywords: ["first"], email: "first@example.com" },
          { keywords: ["second"], email: "second@example.com" },
          { keywords: ["third"], email: "third@example.com" },
        ],
      },
    }

    const up = makeHarness(base)
    up.setPicks(["emailConfig", "rules", "rule:2", "up", undefined, undefined, undefined])
    await up.choose()
    expect(up.updates[0]?.commitAttribution.rules).toEqual([
      { keywords: ["first"], email: "first@example.com" },
      { keywords: ["third"], email: "third@example.com" },
      { keywords: ["second"], email: "second@example.com" },
    ])

    const down = makeHarness(base)
    down.setPicks(["emailConfig", "rules", "rule:0", "down", undefined, undefined, undefined])
    await down.choose()
    expect(down.updates[0]?.commitAttribution.rules).toEqual([
      { keywords: ["second"], email: "second@example.com" },
      { keywords: ["first"], email: "first@example.com" },
      { keywords: ["third"], email: "third@example.com" },
    ])

    const firstBoundary = makeHarness(base)
    firstBoundary.setPicks(["emailConfig", "rules", "rule:0", undefined, undefined, undefined])
    await firstBoundary.choose()
    const firstAction = firstBoundary.selects[3]?.options ?? []
    expect(firstAction.find((option) => option.value === "up")?.disabled).toBe(true)
    expect(firstAction.find((option) => option.value === "down")?.disabled).toBe(false)

    const lastBoundary = makeHarness(base)
    lastBoundary.setPicks(["emailConfig", "rules", "rule:2", undefined, undefined, undefined])
    await lastBoundary.choose()
    const lastAction = lastBoundary.selects[3]?.options ?? []
    expect(lastAction.find((option) => option.value === "up")?.disabled).toBe(false)
    expect(lastAction.find((option) => option.value === "down")?.disabled).toBe(true)
  })

  test("编辑规则时非法输入提示且不保存；取消操作不修改", async () => {
    const base: Settings = {
      ...DEFAULT_SETTINGS,
      commitAttribution: {
        ...DEFAULT_SETTINGS.commitAttribution,
        rules: [{ keywords: ["deepseek"], email: "d@example.com" }],
      },
    }
    const invalid = makeHarness(base)
    invalid.setPicks(["emailConfig", "rules", "rule:0", "keywords", undefined, undefined, undefined])
    invalid.setPrompts(["  "])
    await invalid.choose()
    expect(invalid.updates).toEqual([])
    expect(invalid.toasts[0]?.message).toBe(resolveMessages("zh").menu.commitAttributionRuleInvalidKeywords)

    const cancel = makeHarness(base)
    cancel.setPicks(["emailConfig", "rules", "rule:0", "email", undefined, undefined, undefined])
    cancel.setPrompts([undefined])
    await cancel.choose()
    expect(cancel.updates).toEqual([])
  })

  test("还原为默认值需要确认，确认后恢复全部默认配置并提示", async () => {
    const custom: Settings = {
      ...DEFAULT_SETTINGS,
      commitAttribution: {
        ...DEFAULT_SETTINGS.commitAttribution,
        enabled: false,
        mainEnabled: false,
        subagentEnabled: false,
        mainTemplate: "custom-{model}",
        subagentTemplate: "custom-sub-{model}",
        defaultEmail: "custom@example.com",
        rules: [{ keywords: ["deepseek"], email: "d@example.com" }],
      },
    }
    const harness = makeHarness(custom)
    harness.setPicks(["restoreDefaults", "restore", undefined])
    await harness.choose()

    expect(harness.selects[1]?.title).toBe("确认将共同提交作者配置还原为默认值？")
    expect(harness.updates).toHaveLength(1)
    expect(harness.updates[0]?.commitAttribution).toEqual(DEFAULT_SETTINGS.commitAttribution)
    expect(harness.toasts[0]?.message).toBe("已还原为默认值")

    const cancelled = makeHarness(custom)
    cancelled.setPicks(["restoreDefaults", "cancel", undefined])
    await cancelled.choose()
    expect(cancelled.updates).toEqual([])
    expect(cancelled.toasts).toEqual([])
  })
})
