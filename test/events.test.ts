import { describe, expect, it } from "vitest"

import {
  HANDLED_EVENT_TYPES,
  dispatchEvent,
  isHandledEventType,
  isIdleEvent,
  readEventData,
  readEventSessionID,
  type PluginEvent,
} from "../src/shared/events.ts"

const EVENT: PluginEvent = { type: "session.idle", data: { sessionID: "ses_a" } }

describe("HANDLED_EVENT_TYPES", () => {
  it("包含所有 handler 会分支处理的事件", () => {
    const required = [
      "session.deleted",
      "session.idle",
      "session.status",
      "session.execution.succeeded",
      "session.execution.failed",
      "session.execution.interrupted",
      "session.step.ended",
      "session.step.failed",
      "session.usage.updated",
      "session.compaction.ended",
      "session.moved",
      "permission.asked",
      "model.updated",
      "provider.updated",
    ]
    for (const type of required) {
      expect(isHandledEventType(type)).toBe(true)
    }
    expect(HANDLED_EVENT_TYPES).toHaveLength(required.length)
  })

  it("流式 delta / 无关事件在宿主侧被丢弃", () => {
    for (const type of [
      "session.text.delta",
      "session.reasoning.delta",
      "session.tool.input.delta",
      "session.step.streamed",
      "filesystem.changed",
      "session.created",
    ]) {
      expect(isHandledEventType(type)).toBe(false)
    }
  })
})

describe("readEventSessionID", () => {
  it("读取 data.sessionID", () => {
    expect(readEventSessionID(EVENT)).toBe("ses_a")
  })

  it("缺失或类型错误返回 undefined", () => {
    expect(readEventSessionID({ type: "x", data: {} })).toBeUndefined()
    expect(readEventSessionID({ type: "x", data: { sessionID: 42 } })).toBeUndefined()
    expect(readEventSessionID({ type: "x", data: null })).toBeUndefined()
    expect(readEventSessionID({ type: "x", data: "text" })).toBeUndefined()
  })
})

describe("readEventData", () => {
  it("对象返回自身，非对象返回 undefined", () => {
    expect(readEventData(EVENT)).toEqual({ sessionID: "ses_a" })
    expect(readEventData({ type: "x", data: [1] })).toBeUndefined()
  })
})

describe("isIdleEvent", () => {
  it("兼容旧 session.idle", () => {
    expect(isIdleEvent({ type: "session.idle", data: { sessionID: "ses_a" } })).toBe(true)
  })

  it("durable session.execution.succeeded 视为一轮结束", () => {
    expect(isIdleEvent({ type: "session.execution.succeeded", data: { sessionID: "ses_a" } })).toBe(true)
  })

  it("session.status 只有 idle 才算", () => {
    expect(isIdleEvent({ type: "session.status", data: { sessionID: "ses_a", status: { type: "idle" } } })).toBe(true)
    expect(isIdleEvent({ type: "session.status", data: { sessionID: "ses_a", status: { type: "busy" } } })).toBe(false)
    expect(isIdleEvent({ type: "session.status", data: { sessionID: "ses_a", status: { type: "retry" } } })).toBe(false)
  })

  it("其他事件不算 idle", () => {
    expect(isIdleEvent({ type: "session.step.ended", data: { sessionID: "ses_a" } })).toBe(false)
  })
})

describe("dispatchEvent", () => {
  it("单个 handler 抛错不影响后续 handler", async () => {
    const called: string[] = []
    await dispatchEvent(
      [
        () => Promise.reject(new Error("boom")),
        () => {
          called.push("second")
          return Promise.resolve()
        },
      ],
      EVENT,
    )
    expect(called).toEqual(["second"])
  })

  it("抛错后仍能处理下一条事件", async () => {
    const called: string[] = []
    const handlers = [
      (event: PluginEvent) => {
        if (event.type === "session.idle") throw new Error("boom")
        called.push(event.type)
        return Promise.resolve()
      },
    ]

    await dispatchEvent(handlers, EVENT)
    await dispatchEvent(handlers, { type: "session.step.ended", data: {} })
    expect(called).toEqual(["session.step.ended"])
  })
})
