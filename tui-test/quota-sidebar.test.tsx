import { testRender } from "@opentui/solid"
import { afterEach, describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { createSignal } from "solid-js"

import { resolveMessages } from "../src/i18n/index.ts"
import type { NativeUsageLimitsLike, QuotaSnapshotResponse } from "../src/shared/quota.ts"
import type { PanelData } from "../src/shared/rpc.ts"
import { DEFAULT_SETTINGS, type Settings } from "../src/shared/settings.ts"
import { Sidebar } from "../src/tui/main.tsx"
import {
  getSidebarHub,
  registerSidebarItem,
  resetSidebarHubForTest,
  SIDEBAR_PRIORITY,
  SidebarHubHost,
} from "../src/tui/sidebar-hub.tsx"
import { fakeTheme } from "./helpers.ts"

const EMPTY_PANEL: PanelData = {
  loops: [],
  jobs: [],
  stats: {
    steps: 0,
    input: 0,
    output: 0,
    cached: 0,
    hitRate: 0,
    subagents: 0,
    lastTool: null,
    tools: [],
  },
  subagents: [],
}

const SERVER_QUOTA: QuotaSnapshotResponse = {
  ok: true,
  fetchedAt: Date.now(),
  plans: [
    {
      id: "anthropic-oauth",
      providerIDs: ["anthropic"],
      label: "Claude",
      source: "oauth",
      fetchedAt: Date.now(),
      windows: [
        { id: "five_hour", label: "5h", percent: 70, limited: false, resetsAt: Date.now() + 3_600_000 },
      ],
    },
  ],
}

type ListenHandler = (event: { readonly details: { readonly type: string; readonly data: unknown } }) => void

function makeQuotaContext(input: {
  readonly activeModel?: () => { readonly providerID: string; readonly modelID: string } | undefined
  readonly nativeLimits?: () => NativeUsageLimitsLike | null | undefined
  readonly readPanel?: () => Promise<PanelData>
  readonly quota?: QuotaSnapshotResponse
  readonly onListen?: (handler: ListenHandler) => void
}): Context {
  return {
    client: {
      rpc: () => ({
        panelGet: () => (input.readPanel ? input.readPanel() : Promise.resolve(EMPTY_PANEL)),
        subagentGet: () =>
          Promise.resolve({ steps: 0, input: 0, output: 0, cached: 0, hitRate: 0, tools: [] }),
        quotaGet: () => Promise.resolve(input.quota ?? SERVER_QUOTA),
        events: { on: () => () => {} },
      }),
    },
    data: {
      listen: (handler: ListenHandler) => {
        input.onListen?.(handler)
        return () => {}
      },
      location: {
        usage: {
          limits: () => (input.nativeLimits ? input.nativeLimits() : null),
          sync: () => Promise.resolve(null),
        },
      },
    },
    ui: {
      model: {
        current: () => (input.activeModel ? input.activeModel() : undefined),
      },
      slot: () => () => {},
    },
    theme: fakeTheme(),
  } as unknown as Context
}

afterEach(() => {
  resetSidebarHubForTest()
})

describe("quota sidebar section", () => {
  test("侧边栏优先级最高：SIDEBAR_PRIORITY.QUOTA 排在 CONTEXT 之前", async () => {
    expect(SIDEBAR_PRIORITY.QUOTA).toBeLessThan(SIDEBAR_PRIORITY.CONTEXT)

    const ctx = makeQuotaContext({})
    const dContext = registerSidebarItem(ctx, {
      id: "cc:context",
      priority: SIDEBAR_PRIORITY.CONTEXT,
      render: () => <text>[CONTEXT] 50%</text>,
    })
    const dQuota = registerSidebarItem(ctx, {
      id: "my-opencode-toolkit:quota",
      priority: SIDEBAR_PRIORITY.QUOTA,
      render: () => <text>[QUOTA] ███████░░░ 70%</text>,
    })

    const hub = getSidebarHub()
    const { captureCharFrame, renderOnce, renderer } = await testRender(
      () => <SidebarHubHost hub={hub} sessionID="ses_prio" />,
      { width: 50, height: 10 },
    )
    await renderOnce()
    const frame = captureCharFrame()
    expect(frame.indexOf("[QUOTA]")).toBeGreaterThanOrEqual(0)
    expect(frame.indexOf("[CONTEXT]")).toBeGreaterThan(frame.indexOf("[QUOTA]"))

    dQuota()
    dContext()
    renderer.destroy()
  })

  test("默认 plan-only：仅子代理使用套餐模型时显示进度条，子代理全部清理后立即隐藏", async () => {
    let currentPanel: PanelData = {
      ...EMPTY_PANEL,
      subagents: [
        {
          id: "sub_claude",
          title: "review",
          providerID: "anthropic",
          modelID: "claude-sonnet-4",
          updatedAt: Date.now(),
          input: 100,
          output: 20,
          cached: 0,
        },
      ],
    }
    const listenHandlers: ListenHandler[] = []
    const ctx = makeQuotaContext({
      activeModel: () => ({ providerID: "deepseek", modelID: "deepseek-chat" }),
      readPanel: () => Promise.resolve(currentPanel),
      onListen: (handler) => {
        listenHandlers.push(handler)
      },
    })

    const [settings] = createSignal<Settings>({ ...DEFAULT_SETTINGS, lang: "zh" })
    const app = await testRender(
      () => (
        <Sidebar
          context={ctx}
          sessionID="ses_main"
          settings={settings}
          copy={() => resolveMessages("zh")}
          section="quota"
          readQuota={() => Promise.resolve(SERVER_QUOTA)}
        />
      ),
      { width: 60, height: 12 },
    )

    const visibleFrame = await app.waitForFrame((text) => text.includes("Claude") && text.includes("████░░"))
    expect(visibleFrame).toContain("▼")
    expect(visibleFrame).toContain("套餐配额 · Claude")
    expect(visibleFrame).toContain("70%")
    expect(visibleFrame).toContain("1h")

    // 清掉所有子代理并派发 session.deleted：配额栏应立即消失
    currentPanel = EMPTY_PANEL
    for (const handler of listenHandlers) {
      handler({
        details: {
          type: "session.deleted",
          data: { sessionID: "sub_claude", parentID: "ses_main" },
        },
      })
    }
    await Bun.sleep(80)

    const hiddenFrame = await app.waitForFrame((text) => !text.includes("Claude"))
    expect(hiddenFrame).not.toContain("套餐配额")

    await app.dispose()
  })

  test("支持点击标题折叠与展开，并兼容 always 与 disabledPlans 配置", async () => {
    const [settings, setSettings] = createSignal<Settings>({
      ...DEFAULT_SETTINGS,
      lang: "en",
      quota: { displayMode: "always", disabledPlans: [] },
    })
    const ctx = makeQuotaContext({
      activeModel: () => ({ providerID: "deepseek", modelID: "deepseek-chat" }),
      nativeLimits: () => ({
        go: {
          rolling: { percent: 40, limited: false, resetsAt: Date.now() + 1_800_000 },
          weekly: { percent: 20, limited: false, resetsAt: Date.now() + 86_400_000 },
          monthly: { percent: 10, limited: false, resetsAt: Date.now() + 86_400_000 * 10 },
        },
      }),
    })

    const app = await testRender(
      () => (
        <Sidebar
          context={ctx}
          sessionID="ses_toggle"
          settings={settings}
          copy={() => resolveMessages("en")}
          section="quota"
          readQuota={() => Promise.resolve(SERVER_QUOTA)}
        />
      ),
      { width: 60, height: 14 },
    )

    const expanded = await app.waitForFrame(
      (text) => text.includes("OpenCode Go") && text.includes("Claude") && text.includes("██░░░░"),
    )
    expect(expanded).toContain("▼")
    expect(expanded).toContain("Plan quota")
    expect(expanded).toContain("(70%)")

    // 点击标题行折叠
    await app.mockMouse.click(1, 0)
    const collapsed = await app.waitForFrame((text) => text.includes("▶") && !text.includes("██░░░░"))
    expect(collapsed).toContain("Plan quota")
    expect(collapsed).toContain("(70%)")

    // 再次点击展开
    await app.mockMouse.click(1, 0)
    await app.waitForFrame((text) => text.includes("▼") && text.includes("OpenCode Go"))

    // 禁用 anthropic-oauth 后仅保留 OpenCode Go
    setSettings({
      ...DEFAULT_SETTINGS,
      lang: "en",
      quota: { displayMode: "always", disabledPlans: ["anthropic-oauth"] },
    })
    const filtered = await app.waitForFrame((text) => text.includes("OpenCode Go") && !text.includes("Claude"))
    expect(filtered).toContain("OpenCode Go")

    // 切换为 off 后全部隐藏
    setSettings({
      ...DEFAULT_SETTINGS,
      lang: "en",
      quota: { displayMode: "off", disabledPlans: [] },
    })
    const offFrame = await app.waitForFrame((text) => !text.includes("Plan quota"))
    expect(offFrame).not.toContain("OpenCode Go")

    await app.dispose()
  })

  test("中英文 i18n 本地化套餐名与窗口标签（预算 / 高级 / Claude 套餐）", async () => {
    const [lang, setLang] = createSignal<"zh" | "en">("zh")
    const [settings] = createSignal<Settings>({
      ...DEFAULT_SETTINGS,
      quota: { displayMode: "always", disabledPlans: [] },
    })
    const quota: QuotaSnapshotResponse = {
      ok: true,
      fetchedAt: Date.now(),
      plans: [
        {
          id: "anthropic-oauth",
          providerIDs: ["anthropic"],
          label: "Claude Plan",
          source: "oauth",
          fetchedAt: Date.now(),
          windows: [{ id: "five_hour", label: "5h", percent: 50, limited: false }],
        },
        {
          id: "github-copilot",
          providerIDs: ["github-copilot"],
          label: "GitHub Copilot",
          source: "oauth",
          fetchedAt: Date.now(),
          windows: [
            { id: "premium", label: "Prem", percent: 40, limited: false },
            { id: "b1", label: "budget", percent: 25, limited: false },
          ],
        },
      ],
    }
    const ctx = makeQuotaContext({ quota })
    const app = await testRender(
      () => (
        <Sidebar
          context={ctx}
          sessionID="ses_i18n"
          settings={settings}
          copy={() => resolveMessages(lang())}
          section="quota"
          readQuota={() => Promise.resolve(quota)}
        />
      ),
      { width: 60, height: 12 },
    )

    const zhFrame = await app.waitForFrame(
      (text) => text.includes("Claude 套餐") && text.includes("高级") && text.includes("预算"),
    )
    expect(zhFrame).toContain("套餐配额")

    setLang("en")
    const enFrame = await app.waitForFrame(
      (text) => text.includes("Claude Plan") && text.includes("Prem") && text.includes("budget"),
    )
    expect(enFrame).toContain("Plan quota")

    await app.dispose()
  })

  test("二波子代理回归：老子代理全部注销后，新子代理创建时无 model、执行首步后带回 providerID 应重新显示配额", async () => {
    const goQuota: QuotaSnapshotResponse = {
      ok: true,
      fetchedAt: Date.now(),
      plans: [
        {
          id: "opencode-go",
          providerIDs: ["opencode-go"],
          label: "OpenCode Go",
          source: "api",
          fetchedAt: Date.now(),
          windows: [
            { id: "rolling", label: "5h", percent: 32, limited: false, resetsAt: Date.now() + 7_200_000 },
          ],
        },
      ],
    }
    let currentPanel: PanelData = {
      ...EMPTY_PANEL,
      subagents: [
        {
          id: "sub_wave1",
          title: "wave1",
          providerID: "opencode-go",
          modelID: "deepseek-v4.1-flash",
          updatedAt: Date.now(),
          input: 100,
          output: 20,
          cached: 0,
        },
      ],
    }
    const listenHandlers: ListenHandler[] = []
    const ctx = makeQuotaContext({
      activeModel: () => ({ providerID: "magpie", modelID: "anyrouter/gemini-4-neon-cc-format" }),
      readPanel: () => Promise.resolve(currentPanel),
      quota: goQuota,
      onListen: (handler) => {
        listenHandlers.push(handler)
      },
    })

    const [settings] = createSignal<Settings>({ ...DEFAULT_SETTINGS, lang: "zh" })
    const app = await testRender(
      () => (
        <Sidebar
          context={ctx}
          sessionID="ses_main_waves"
          settings={settings}
          copy={() => resolveMessages("zh")}
          section="quota"
          readQuota={() => Promise.resolve(goQuota)}
        />
      ),
      { width: 60, height: 12 },
    )

    // 第一波子代理正常显示
    await app.waitForFrame((text) => text.includes("OpenCode Go") && text.includes("32%"))

    // 老子代理全部注销（真实 OpenCode session.deleted 不带 parentID）
    currentPanel = EMPTY_PANEL
    for (const handler of listenHandlers) {
      handler({ details: { type: "session.deleted", data: { sessionID: "sub_wave1" } } })
    }
    await Bun.sleep(90)
    await app.waitForFrame((text) => !text.includes("OpenCode Go"))

    // 第二波子代理刚创建时 model 尚未落库（providerID 为 undefined）
    currentPanel = {
      ...EMPTY_PANEL,
      subagents: [
        {
          id: "sub_wave2",
          title: "wave2",
          updatedAt: Date.now(),
          input: 0,
          output: 0,
          cached: 0,
        },
      ],
    }
    for (const handler of listenHandlers) {
      handler({
        details: { type: "session.created", data: { sessionID: "sub_wave2", parentID: "ses_main_waves" } },
      })
    }
    await Bun.sleep(90)

    // 子代理启动执行（带出 providerID: "opencode-go"），但主会话尚未结束本轮，只收到子代理事件
    currentPanel = {
      ...EMPTY_PANEL,
      subagents: [
        {
          id: "sub_wave2",
          title: "wave2",
          providerID: "opencode-go",
          modelID: "deepseek-v4.1-flash",
          updatedAt: Date.now(),
          input: 50,
          output: 10,
          cached: 0,
        },
      ],
    }
    for (const handler of listenHandlers) {
      handler({
        details: {
          type: "session.status",
          data: { sessionID: "sub_wave2", status: { type: "busy" } },
        },
      })
    }
    await Bun.sleep(90)

    const wave2Frame = await app.waitForFrame((text) => text.includes("OpenCode Go") && text.includes("32%"), {
      timeoutMs: 800,
    })
    expect(wave2Frame).toContain("套餐配额 · OpenCode Go")

    await app.dispose()
  })

  test("热重载或首帧 quotaGet 瞬时报错时自动短退避重试，不必苦等 60 秒", async () => {
    let calls = 0
    const goQuota: QuotaSnapshotResponse = {
      ok: true,
      fetchedAt: Date.now(),
      plans: [
        {
          id: "opencode-go",
          providerIDs: ["opencode-go"],
          label: "OpenCode Go",
          source: "api",
          fetchedAt: Date.now(),
          windows: [{ id: "rolling", label: "5h", percent: 28, limited: false }],
        },
      ],
    }
    const ctx = makeQuotaContext({
      activeModel: () => ({ providerID: "opencode-go", modelID: "deepseek-v4.1-flash" }),
    })
    const [settings] = createSignal<Settings>({ ...DEFAULT_SETTINGS, lang: "zh" })
    const app = await testRender(
      () => (
        <Sidebar
          context={ctx}
          sessionID="ses_retry"
          settings={settings}
          copy={() => resolveMessages("zh")}
          section="quota"
          readQuota={() => {
            calls += 1
            if (calls === 1) return Promise.reject(new Error("400 rpc.unavailable"))
            return Promise.resolve(goQuota)
          }}
        />
      ),
      { width: 60, height: 12 },
    )

    await Bun.sleep(600)
    const recovered = await app.waitForFrame((text) => text.includes("OpenCode Go") && text.includes("28%"), {
      timeoutMs: 3000,
    })
    expect(recovered).toContain("套餐配额 · OpenCode Go")
    expect(calls).toBeGreaterThanOrEqual(2)

    await app.dispose()
  })
})
