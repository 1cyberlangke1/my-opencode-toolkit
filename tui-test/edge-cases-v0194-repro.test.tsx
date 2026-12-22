import { testRender } from "@opentui/solid"
import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { createSignal } from "solid-js"

import { resolveMessages } from "../src/i18n/index.ts"
import type { QuotaSnapshotResponse } from "../src/shared/quota.ts"
import type { PanelData, ToolkitRpcClient } from "../src/shared/rpc.ts"
import { DEFAULT_SETTINGS, type Settings } from "../src/shared/settings.ts"
import { createPanelReader, createTuiRuntime } from "../src/tui/panel-cache.ts"
import { QuotaSection } from "../src/tui/quota-section.tsx"
import type { SidebarSectionView } from "../src/tui/sidebar-sections.tsx"
import { fakeTheme } from "./helpers.ts"

type ListenHandler = (event: { readonly details: { readonly type: string; readonly data: unknown } }) => void

function makePanel(subagents: PanelData["subagents"]): PanelData {
  return {
    loops: [],
    jobs: [],
    stats: {
      steps: 1,
      input: 100,
      output: 20,
      cached: 0,
      hitRate: 0,
      subagents: subagents.length,
      lastTool: null,
      tools: [],
    },
    subagents,
  }
}

describe("v0.19.4 TUI edge-case reproductions", () => {
  test("TUI-EC-01 [P1]: 150ms 窗口内事件驱动的 refresh 必须绕过/失效 createPanelReader 缓存，不能返回旧快照", async () => {
    let calls = 0
    let listenHandler: ListenHandler | undefined
    const rpc = {
      panelGet: () => {
        calls += 1
        return Promise.resolve(
          calls === 1
            ? makePanel([])
            : makePanel([
                {
                  id: "sub_new",
                  title: "sub_new",
                  providerID: "anthropic",
                  modelID: "claude-opus-4-6",
                  updatedAt: Date.now(),
                  input: 10,
                  output: 5,
                  cached: 0,
                },
              ]),
        )
      },
      events: { on: () => () => {} },
    } as unknown as ToolkitRpcClient

    const reader = createPanelReader(rpc)
    const ctx = {
      location: { directory: "/work" },
      client: { rpc: () => rpc },
      data: {
        listen: (handler: ListenHandler) => {
          listenHandler = handler
          return () => {}
        },
      },
    } as unknown as Context

    const runtime = createTuiRuntime({ context: ctx, sessionID: "parent", readPanel: reader })
    try {
      await new Promise((r) => setTimeout(r, 15))
      expect(runtime.panel()?.subagents).toHaveLength(0)

      // 仍在 150ms 缓存窗口内收到 session.created，经 50ms debounce 刷新必须拿到新快照
      listenHandler?.({ details: { type: "session.created", data: { id: "sub_new", parentID: "parent" } } })
      await new Promise((r) => setTimeout(r, 75))
      expect(runtime.panel()?.subagents.map((s) => s.id)).toEqual(["sub_new"])
    } finally {
      runtime.dispose()
    }
  })

  test("TUI-EC-02 [P1]: session.created 50ms debounce 期间到达的第二波子代理事件不得被丢弃", async () => {
    let calls = 0
    let listenHandler: ListenHandler | undefined
    const rpc = {
      panelGet: () => {
        calls += 1
        // 首次初始加载无子代理；第二次（session.created 刷新）子代理无 providerID；第三次才带 providerID
        if (calls === 1) return Promise.resolve(makePanel([]))
        if (calls === 2) {
          return Promise.resolve(
            makePanel([{ id: "sub_w2", title: "sub_w2", updatedAt: Date.now(), input: 0, output: 0, cached: 0 }]),
          )
        }
        return Promise.resolve(
          makePanel([
            {
              id: "sub_w2",
              title: "sub_w2",
              providerID: "anthropic",
              modelID: "claude-opus-4-6",
              outcome: "succeeded",
              updatedAt: Date.now(),
              input: 10,
              output: 5,
              cached: 0,
            },
          ]),
        )
      },
      events: { on: () => () => {} },
    } as unknown as ToolkitRpcClient

    const ctx = {
      location: { directory: "/work" },
      client: { rpc: () => rpc },
      data: {
        listen: (handler: ListenHandler) => {
          listenHandler = handler
          return () => {}
        },
      },
    } as unknown as Context

    const runtime = createTuiRuntime({ context: ctx, sessionID: "parent" })
    try {
      await new Promise((r) => setTimeout(r, 15))
      // 子代理创建后 10ms（远小于 50ms debounce，panel 仍为旧快照）立刻结束
      listenHandler?.({ details: { type: "session.created", data: { id: "sub_w2", parentID: "parent" } } })
      await new Promise((r) => setTimeout(r, 60))
      expect(calls).toBe(2)

      // 若子代理在 panel 尚无 sub_w2 时触发 session.execution.succeeded，也不应被丢弃
      listenHandler?.({ details: { type: "session.created", data: { id: "sub_w3", parentID: "parent" } } })
      // 立刻取消/覆盖前，在 panel 还不认识 sub_w3 时发 terminal 事件
      await new Promise((r) => setTimeout(r, 10))
      listenHandler?.({ details: { type: "session.execution.succeeded", data: { sessionID: "sub_w3" } } })
      await new Promise((r) => setTimeout(r, 70))
      expect(calls).toBeGreaterThanOrEqual(3)
    } finally {
      runtime.dispose()
    }
  })

  test("TUI-EC-03 [P1]: QuotaSection 在 fetchServerQuota 乱序返回时丢弃旧响应，且凭据事件重置重试计数", async () => {
    let listenHandler: ListenHandler | undefined
    const resolvers: ((res: QuotaSnapshotResponse) => void)[] = []
    const now = Date.now()

    const ctx = {
      data: {
        listen: (handler: ListenHandler) => {
          listenHandler = handler
          return () => {}
        },
        location: { usage: { limits: () => null, sync: () => Promise.resolve(null) } },
      },
      ui: { model: { current: () => ({ providerID: "anthropic", modelID: "claude-opus-4-6" }) } },
      theme: fakeTheme(),
    } as unknown as Context

    const [settings] = createSignal<Settings>({ ...DEFAULT_SETTINGS, quota: { displayMode: "always", disabledPlans: [] } })
    const [nowSig] = createSignal(now)
    const view: SidebarSectionView = {
      settings,
      copy: () => resolveMessages("en"),
      quotaOpen: () => true,
      toggleQuota: () => {},
      sectionHeader: (title, _open, _toggle, suffix) => (
        <box flexDirection="row" gap={1}>
          <text>{title}</text>
          {suffix}
        </box>
      ),
      subagents: () => [],
      base: () => "#ffffff",
      muted: () => "#888888",
      success: () => "#00ff00",
      warning: () => "#ffaa00",
      error: () => "#ff4444",
      now: nowSig,
    } as unknown as SidebarSectionView

    const app = await testRender(
      () => (
        <QuotaSection
          context={ctx}
          view={view}
          readQuota={() =>
            new Promise<QuotaSnapshotResponse>((resolve) => {
              resolvers.push(resolve)
            })
          }
        />
      ),
      { width: 60, height: 12 },
    )
    try {
      await new Promise((r) => setTimeout(r, 15))
      expect(resolvers.length).toBe(1)

      // 触发凭据更新，发出第 2 次请求
      listenHandler?.({ details: { type: "credential.updated", data: {} } })
      await new Promise((r) => setTimeout(r, 130))
      expect(resolvers.length).toBe(2)

      // 第 2 次（较新）先返回 25%，第 1 次（较旧）后返回 90%
      resolvers[1]!({
        ok: true,
        fetchedAt: now + 100,
        plans: [
          {
            id: "anthropic-oauth",
            providerIDs: ["anthropic"],
            label: "Claude Plan",
            source: "oauth",
            fetchedAt: now + 100,
            windows: [{ id: "five_hour", label: "5h", percent: 25, limited: false, resetsAt: now + 3_600_000 }],
          },
        ],
      })
      await new Promise((r) => setTimeout(r, 10))
      resolvers[0]!({
        ok: true,
        fetchedAt: now,
        plans: [
          {
            id: "anthropic-oauth",
            providerIDs: ["anthropic"],
            label: "Claude Plan",
            source: "oauth",
            fetchedAt: now,
            windows: [{ id: "five_hour", label: "5h", percent: 90, limited: false, resetsAt: now + 3_600_000 }],
          },
        ],
      })
      await new Promise((r) => setTimeout(r, 15))
      await app.renderOnce()
      const frame = app.captureCharFrame()
      expect(frame).toContain("25%")
      expect(frame).not.toContain("90%")
    } finally {
      app.renderer.destroy()
    }
  })

  test("TUI-EC-04 [P1]: QuotaSection 在缓存窗口 resetsAt 已过期时显示过期提示标记", async () => {
    const now = Date.now()
    const ctx = {
      data: {
        listen: () => () => {},
        location: { usage: { limits: () => null, sync: () => Promise.resolve(null) } },
      },
      ui: { model: { current: () => ({ providerID: "anthropic", modelID: "claude-opus-4-6" }) } },
      theme: fakeTheme(),
    } as unknown as Context

    const [settings] = createSignal<Settings>({ ...DEFAULT_SETTINGS, quota: { displayMode: "always", disabledPlans: [] } })
    const [nowSig] = createSignal(now)
    const view: SidebarSectionView = {
      settings,
      copy: () => resolveMessages("en"),
      quotaOpen: () => true,
      toggleQuota: () => {},
      sectionHeader: (title, _open, _toggle, suffix) => (
        <box flexDirection="row" gap={1}>
          <text>{title}</text>
          {suffix}
        </box>
      ),
      subagents: () => [],
      base: () => "#ffffff",
      muted: () => "#888888",
      success: () => "#00ff00",
      warning: () => "#ffaa00",
      error: () => "#ff4444",
      now: nowSig,
    } as unknown as SidebarSectionView

    const app = await testRender(
      () => (
        <QuotaSection
          context={ctx}
          view={view}
          readQuota={() =>
            Promise.resolve({
              ok: true,
              fetchedAt: now - 600_000,
              plans: [
                {
                  id: "anthropic-oauth",
                  providerIDs: ["anthropic"],
                  label: "Claude Plan",
                  source: "oauth",
                  fetchedAt: now - 600_000,
                  windows: [{ id: "five_hour", label: "5h", percent: 95, limited: true, resetsAt: now - 60_000 }],
                },
              ],
            })
          }
        />
      ),
      { width: 60, height: 12 },
    )
    try {
      await new Promise((r) => setTimeout(r, 20))
      await app.renderOnce()
      const frame = app.captureCharFrame()
      expect(frame).toContain("95%")
      expect(frame).toContain("↻")
    } finally {
      app.renderer.destroy()
    }
  })
})
