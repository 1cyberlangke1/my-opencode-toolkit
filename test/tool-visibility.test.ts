import { describe, expect, it } from "vitest"

import { DEFAULT_SETTINGS, type Settings } from "../src/shared/settings.ts"
import { createToolVisibility } from "../src/tool-visibility.ts"

/** 输入：设置覆盖项 + 是否子代理；输出：策略。预期：设置与角色都可控。 */
function policyWith(overrides: Partial<Settings>, subagent = false) {
  const settings: Settings = { ...DEFAULT_SETTINGS, ...overrides }
  return createToolVisibility({
    readSettings: () => Promise.resolve(settings),
    isSubagent: () => Promise.resolve(subagent),
  })
}

/** 输入：无；输出：包含 goal / scheduling / 普通工具的可变工具表。 */
function tools(): Record<string, unknown> {
  return {
    create_goal: {},
    get_goal: {},
    update_goal: {},
    cron_create: {},
    cron_list: {},
    cron_delete: {},
    schedule_wakeup: {},
    read: {},
    bash: {},
  }
}

describe("createToolVisibility", () => {
  it("功能开启的主会话保留全部工具", async () => {
    const table = tools()
    await policyWith({ goal: { ...DEFAULT_SETTINGS.goal, enabled: true } })("ses", table)
    expect(Object.keys(table).sort()).toEqual(Object.keys(tools()).sort())
  })

  it("总开关关闭时同时隐藏 goal 与 scheduling 工具", async () => {
    const table = tools()
    await policyWith({ enabled: false })("ses", table)
    expect(table).toEqual({ read: {}, bash: {} })
  })

  it("只关闭 goal 时只隐藏 goal 工具", async () => {
    const table = tools()
    await policyWith({ goal: { ...DEFAULT_SETTINGS.goal, enabled: false } })("ses", table)
    expect(Object.keys(table).sort()).toEqual(
      ["bash", "cron_create", "cron_delete", "cron_list", "read", "schedule_wakeup"].sort(),
    )
  })

  it("只关闭 scheduling 时只隐藏 scheduling 工具", async () => {
    const table = tools()
    await policyWith({
      goal: { ...DEFAULT_SETTINGS.goal, enabled: true },
      scheduling: { ...DEFAULT_SETTINGS.scheduling, enabled: false },
    })("ses", table)
    expect(Object.keys(table).sort()).toEqual(["bash", "create_goal", "get_goal", "read", "update_goal"].sort())
  })

  it("子代理会话隐藏 goal 与 scheduling 工具", async () => {
    const table = tools()
    await policyWith({ goal: { ...DEFAULT_SETTINGS.goal, enabled: true } }, true)("ses", table)
    expect(table).toEqual({ read: {}, bash: {} })
  })

  it("context / compaction / generate 三类请求得到完全一致的工具表", async () => {
    const policy = policyWith({ goal: { ...DEFAULT_SETTINGS.goal, enabled: true } }, true)
    const tables = [tools(), tools(), tools()]
    await Promise.all(tables.map((table) => policy("ses", table)))
    const keys = tables.map((table) => Object.keys(table).sort().join(","))
    expect(new Set(keys).size).toBe(1)
  })
})
