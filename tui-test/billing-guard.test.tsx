/**
 * 计费守护底栏 TUI 测试：宽屏/窄屏底栏纯符号行、超窄截断、
 * 开关关闭、未知模型不显示虚构 TTL、模型切换警告；侧栏不再显示计费守护。
 */

import { testRender } from "@opentui/solid"
import { afterAll, describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSignal, type Accessor } from "solid-js"

const prevConfigDir = process.env["OPENCODE_CONFIG_DIR"]
const testConfigDir = mkdtempSync(join(tmpdir(), "toolkit-billing-tui-"))
process.env["OPENCODE_CONFIG_DIR"] = testConfigDir
afterAll(() => {
  if (prevConfigDir === undefined) delete process.env["OPENCODE_CONFIG_DIR"]
  else process.env["OPENCODE_CONFIG_DIR"] = prevConfigDir
  rmSync(testConfigDir, { recursive: true, force: true })
})

import { resolveMessages } from "../src/i18n/index.ts"
import { displayWidth, truncateDisplayWidth } from "../src/shared/display-width.ts"
import type { PanelData } from "../src/shared/rpc.ts"
import { DEFAULT_SETTINGS, type Settings } from "../src/shared/settings.ts"
import { BillingFooter } from "../src/tui/billing.tsx"
import { ContextStats } from "../src/tui/context-stats.tsx"
import type { TuiRuntime } from "../src/tui/panel-cache.ts"
import { fakeTheme } from "./helpers.ts"

const copy = resolveMessages("zh")
const icons = copy.billing.icons
const approaching = `${icons.cliff} 190K/200K`

type FakeModel = { readonly providerID: string; readonly modelID: string }

function fakeContext(input: {
  readonly width: number
  readonly model: Accessor<FakeModel | undefined>
}): Context {
  return {
    theme: fakeTheme(),
    renderer: { height: 40, width: input.width },
    location: { directory: "/work" },
    ui: {
      model: { current: () => input.model() },
    },
    data: {
      listen: () => () => {},
    },
    client: {},
  } as unknown as Context
}

function fakeRuntime(input: {
  readonly lastInput?: number
  readonly lastCachedAt?: number
  readonly now?: number
}): TuiRuntime {
  const [panel] = createSignal<PanelData | null>({
    loops: [],
    jobs: [],
    stats: {
      steps: 1,
      input: input.lastInput ?? 0,
      output: 100,
      cached: input.lastCachedAt === undefined ? 0 : 5_000,
      ...(input.lastInput === undefined ? {} : { lastInput: input.lastInput }),
      ...(input.lastCachedAt === undefined ? {} : { lastCachedAt: input.lastCachedAt }),
      hitRate: 50,
      subagents: 0,
      lastTool: null,
      tools: [],
    },
    subagents: [],
  })
  const [now] = createSignal(input.now ?? Date.now())
  const [pulse] = createSignal(0)
  return { panel, now, pulse, dispose: () => {} }
}

function occurrences(frame: string, text: string): number {
  return frame.split(text).length - 1
}

function Fixture(props: {
  readonly width: number
  readonly lastInput?: number
  readonly lastCachedAt?: number
  readonly now?: number
  readonly model: Accessor<FakeModel | undefined>
  readonly billingGuard?: Partial<Settings["billingGuard"]>
  readonly runtime?: TuiRuntime
}) {
  const settings = (): Settings => ({
    ...DEFAULT_SETTINGS,
    lang: "zh",
    billingGuard: { ...DEFAULT_SETTINGS.billingGuard, ...props.billingGuard },
  })
  const context = fakeContext({ width: props.width, model: props.model })
  const runtime =
    props.runtime ??
    fakeRuntime({
      ...(props.lastInput === undefined ? {} : { lastInput: props.lastInput }),
      ...(props.lastCachedAt === undefined ? {} : { lastCachedAt: props.lastCachedAt }),
      ...(props.now === undefined ? {} : { now: props.now }),
    })
  return (
    <box flexDirection="column">
      <BillingFooter context={context} sessionID="ses_a" settings={settings} copy={() => copy} runtime={runtime} />
    </box>
  )
}

describe("BillingGuard", () => {
  test("宽屏底栏：跨渠道 Claude 显示最严重状态符号且只显示一次", async () => {
    const [model] = createSignal<FakeModel | undefined>({
      providerID: "openrouter",
      modelID: "anthropic/claude-sonnet-4",
    })
    const app = await testRender(
      () => (
        <Fixture
          width={120}
          lastInput={190_000}
          lastCachedAt={Date.now() - 100_000}
          model={model}
        />
      ),
      { width: 120, height: 24 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes(approaching))
      expect(occurrences(frame, approaching)).toBe(1)
    } finally {
      app.renderer.destroy()
    }
  })

  test("50 列：底栏显示最严重状态符号", async () => {
    const [model] = createSignal<FakeModel | undefined>({ providerID: "anthropic", modelID: "claude-test" })
    const app = await testRender(
      () => <Fixture width={50} lastInput={190_000} model={model} />,
      { width: 50, height: 24 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes(approaching))
      expect(occurrences(frame, approaching)).toBe(1)
      for (const line of frame.split("\n")) {
        expect(displayWidth(line)).toBeLessThanOrEqual(50)
      }
    } finally {
      app.renderer.destroy()
    }
  })

  test("默认只显示底栏：DeepSeek V4.1 Flash 周末显示低谷月亮与倒计时一次，V3 不显示", async () => {
    const [model, setModel] = createSignal<FakeModel | undefined>({
      providerID: "workbuddy2api",
      modelID: "deepseek-v4.1-flash",
    })
    const sundayNow = Date.UTC(2026, 11, 13, 6, 48)
    const app = await testRender(
      () => <Fixture width={120} now={sundayNow} model={model} />,
      { width: 120, height: 24 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((value) => value.includes(`${icons.offPeak} 18h12m`))
      expect(occurrences(frame, `${icons.offPeak} 18h12m`)).toBe(1)

      setModel({ providerID: "deepseek", modelID: "deepseek-v3" })
      const next = await app.waitForFrame((value) => !value.includes(icons.offPeak))
      expect(next).not.toContain(icons.offPeak)
      expect(next).not.toContain(icons.peak)
    } finally {
      app.renderer.destroy()
    }
  })

  test("底栏一体化：ContextStats 与计费守护共用同一文本流与单空格间距", async () => {
    const [model] = createSignal<FakeModel | undefined>({
      providerID: "workbuddy2api",
      modelID: "deepseek-v4.1-flash",
    })
    const sundayNow = Date.UTC(2026, 11, 13, 6, 48)
    const settings = (): Settings => ({
      ...DEFAULT_SETTINGS,
      lang: "zh",
      contextStats: { ...DEFAULT_SETTINGS.contextStats, showCache: false, showHitRate: true },
    })
    const context = fakeContext({ width: 120, model })
    const runtime = fakeRuntime({ lastInput: 32_800_000, now: sundayNow })
    const app = await testRender(
      () => (
        <ContextStats
          context={context}
          sessionID="ses_a"
          settings={settings}
          copy={() => copy}
          runtime={runtime}
          includeBilling
        />
      ),
      { width: 120, height: 10 },
    )
    app.renderer.start()
    try {
      const expected = `🎯 50.00% ${icons.offPeak} 18h12m`
      const frame = await app.waitForFrame((value) => value.includes(expected))
      expect(frame).toContain(expected)
    } finally {
      app.renderer.destroy()
    }
  })

  test("10 列 micro：超窄宽度按显示列宽截断、每行不超宽", async () => {
    const [model] = createSignal<FakeModel | undefined>({ providerID: "anthropic", modelID: "claude-test" })
    const app = await testRender(
      () => <Fixture width={10} lastInput={190_000} model={model} />,
      { width: 10, height: 24 },
    )
    app.renderer.start()
    try {
      const expected = truncateDisplayWidth(approaching, 8)
      const frame = await app.waitForFrame((value) => value.includes(expected))
      expect(frame).not.toContain(approaching)
      for (const line of frame.split("\n")) {
        expect(displayWidth(line)).toBeLessThanOrEqual(10)
      }
    } finally {
      app.renderer.destroy()
    }
  })

  test("关闭计费守护开关后底栏完全不显示", async () => {
    const [model] = createSignal<FakeModel | undefined>({ providerID: "anthropic", modelID: "claude-test" })
    const app = await testRender(
      () => <Fixture width={120} lastInput={190_000} model={model} billingGuard={{ enabled: false }} />,
      { width: 120, height: 24 },
    )
    app.renderer.start()
    try {
      await new Promise((resolve) => setTimeout(resolve, 250))
      const frame = app.captureCharFrame()
      expect(frame).not.toContain(icons.cliff)
      expect(frame).not.toContain(approaching)
    } finally {
      app.renderer.destroy()
    }
  })

  test("未命中任何官方规则的模型（如未知渠道）不显示虚构的 5 分钟 TTL 或空行", async () => {
    const [model] = createSignal<FakeModel | undefined>({ providerID: "acme", modelID: "custom-llm" })
    const app = await testRender(
      () => <Fixture width={120} lastInput={10_000} lastCachedAt={Date.now() - 60_000} model={model} />,
      { width: 120, height: 24 },
    )
    app.renderer.start()
    try {
      await new Promise((resolve) => setTimeout(resolve, 250))
      const frame = app.captureCharFrame()
      expect(frame).not.toContain(icons.cache)
      expect(frame).not.toContain(icons.cliff)
    } finally {
      app.renderer.destroy()
    }
  })

  test("切换模型后出现缓存丢失符号警告", async () => {
    const [model, setModel] = createSignal<FakeModel | undefined>({
      providerID: "anthropic",
      modelID: "claude-test",
    })
    const app = await testRender(
      () => <Fixture width={120} lastInput={10_000} lastCachedAt={Date.now() - 60_000} model={model} />,
      { width: 120, height: 24 },
    )
    app.renderer.start()
    try {
      await app.waitForFrame((value) => value.includes(`${icons.cliff} 10K/200K`))
      setModel({ providerID: "openai", modelID: "gpt-5" })
      const frame = await app.waitForFrame((value) => value.includes(icons.modelSwitched))
      expect(frame).toContain(icons.modelSwitched)
    } finally {
      app.renderer.destroy()
    }
  })

  test("切换模型后新一步完成即清除缓存丢失警告", async () => {
    const [model, setModel] = createSignal<FakeModel | undefined>({
      providerID: "anthropic",
      modelID: "claude-test",
    })
    const [panel, setPanel] = createSignal<PanelData | null>({
      loops: [],
      jobs: [],
      stats: {
        steps: 1,
        input: 10_000,
        output: 100,
        cached: 5_000,
        lastInput: 10_000,
        lastCachedAt: Date.now() - 60_000,
        hitRate: 50,
        subagents: 0,
        lastTool: null,
        tools: [],
      },
      subagents: [],
    })
    const [now] = createSignal(Date.now())
    const [pulse] = createSignal(0)
    const runtime: TuiRuntime = { panel, now, pulse, dispose: () => {} }
    const app = await testRender(
      () => <Fixture width={120} model={model} runtime={runtime} />,
      { width: 120, height: 24 },
    )
    app.renderer.start()
    try {
      setModel({ providerID: "openai", modelID: "gpt-5" })
      const warned = await app.waitForFrame((value) => value.includes(icons.modelSwitched))
      expect(warned).toContain(icons.modelSwitched)

      const current = panel()
      expect(current).not.toBeNull()
      if (current === null) throw new Error("expected panel data")
      setPanel({ ...current, stats: { ...current.stats, steps: current.stats.steps + 1 } })
      const cleared = await app.waitForFrame((value) => !value.includes(icons.modelSwitched))
      expect(cleared).not.toContain(icons.modelSwitched)
    } finally {
      app.renderer.destroy()
    }
  })

  test("切回原模型即清除缓存丢失警告", async () => {
    const [model, setModel] = createSignal<FakeModel | undefined>({
      providerID: "anthropic",
      modelID: "claude-test",
    })
    const app = await testRender(
      () => <Fixture width={120} lastInput={10_000} lastCachedAt={Date.now() - 60_000} model={model} />,
      { width: 120, height: 24 },
    )
    app.renderer.start()
    try {
      await app.waitForFrame((value) => value.includes(`${icons.cliff} 10K/200K`))
      setModel({ providerID: "openai", modelID: "gpt-5" })
      await app.waitForFrame((value) => value.includes(icons.modelSwitched))
      setModel({ providerID: "anthropic", modelID: "claude-test" })
      const cleared = await app.waitForFrame((value) => !value.includes(icons.modelSwitched))
      expect(cleared).not.toContain(icons.modelSwitched)
    } finally {
      app.renderer.destroy()
    }
  })
})
