import { describe, expect, it } from "vitest"

import { hideSchedulingTools } from "../src/scheduling/filter.ts"

const SCHEDULING_NAMES = ["cron_create", "cron_list", "cron_delete", "schedule_wakeup"]

describe("hideSchedulingTools", () => {
  it("只删 scheduling 工具，保留其他工具", () => {
    const tools: Record<string, unknown> = {
      read: {},
      create_goal: {},
      cron_create: {},
      cron_list: {},
      cron_delete: {},
      schedule_wakeup: {},
    }

    const removed = hideSchedulingTools(tools)

    expect(removed.sort()).toEqual([...SCHEDULING_NAMES].sort())
    expect(Object.keys(tools).sort()).toEqual(["create_goal", "read"])
  })

  it("工具表里没有 scheduling 工具时不报错", () => {
    const tools: Record<string, unknown> = { read: {} }
    expect(hideSchedulingTools(tools)).toEqual([])
  })
})
