import { describe, expect, it } from "vitest"

import { createCoalescedPanelEmitter } from "../src/shared/panel-emitter.ts"
import { captureTimers } from "./helpers.ts"

describe("createCoalescedPanelEmitter", () => {
  it("同一会话的连续刷新只发一次", () => {
    const captured = captureTimers()
    try {
      const sent: string[] = []
      const emitter = createCoalescedPanelEmitter((sessionID) => sent.push(sessionID), { delayMs: 50 })
      for (let index = 0; index < 20; index += 1) emitter.emit("ses_a")
      expect(captured.timers).toHaveLength(1)
      expect(sent).toEqual([])
      captured.timers[0]?.run()
      expect(sent).toEqual(["ses_a"])
      emitter.dispose()
    } finally {
      captured.restore()
    }
  })

  it("不同会话各自合并，forget 取消待发事件", () => {
    const captured = captureTimers()
    try {
      const sent: string[] = []
      const emitter = createCoalescedPanelEmitter((sessionID) => sent.push(sessionID), { delayMs: 50 })
      emitter.emit("ses_a")
      emitter.emit("ses_b")
      expect(captured.timers).toHaveLength(2)
      emitter.forget("ses_b")
      for (const timer of [...captured.timers]) timer.run()
      expect(sent).toEqual(["ses_a"])
      emitter.dispose()
    } finally {
      captured.restore()
    }
  })

  it("超过会话上限时立即发出最旧会话，避免定时器无限增长", () => {
    const captured = captureTimers()
    try {
      const sent: string[] = []
      const emitter = createCoalescedPanelEmitter((sessionID) => sent.push(sessionID), {
        delayMs: 50,
        maxSessions: 2,
      })
      emitter.emit("ses_a")
      emitter.emit("ses_b")
      expect(captured.timers).toHaveLength(2)
      emitter.emit("ses_c")
      // 最旧的 ses_a 立即发出，新的 ses_c 进入等待。
      expect(sent).toEqual(["ses_a"])
      expect(captured.timers).toHaveLength(2)
      emitter.dispose()
    } finally {
      captured.restore()
    }
  })

  it("dispose 清掉全部待发定时器", () => {
    const captured = captureTimers()
    try {
      const sent: string[] = []
      const emitter = createCoalescedPanelEmitter((sessionID) => sent.push(sessionID))
      emitter.emit("ses_a")
      emitter.emit("ses_b")
      emitter.dispose()
      expect(captured.timers).toHaveLength(0)
      expect(sent).toEqual([])
    } finally {
      captured.restore()
    }
  })
})
