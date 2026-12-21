/** @jsxImportSource @opentui/solid */
/**
 * OpenTUI 端到端（E2E）测试框架：模拟真实 OpenCode 宿主环境与终端几何断言。
 *
 * 输入：终端尺寸、待挂载的 Solid TUI 组件与是否启用底层输入框焦点竞争。
 * 输出：可复用的 `mountTuiE2e` / `createHostContext` 测试会话，内置纯键盘分发、焦点窃取检测、
 *       弹窗边框完整性校验、CJK 真实列宽对齐校验与同行文本防碰撞校验。
 * 预期：
 *   - 复现真实宿主的低优先级全局键位层与底层 `<textarea>` 残余焦点，弹窗若未 `blur()` 或未设 `priority` 会直接报错；
 *   - 全程支持零鼠标纯键盘交互验收，防止出现“必须靠鼠标点才能用”的交互死角；
 *   - 精准拦截边框溢出、徽章错位、路径与元信息撞车等渲染回归。
 */

import { expect } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { testRender } from "@opentui/solid"
import type { JSX } from "solid-js"

import { displayWidth } from "../src/shared/display-width.ts"

export type KeyCommand = {
  readonly bind?: string
  readonly title?: string
  readonly group?: string
  readonly run: () => void
}

export type KeyLayerConfig = {
  readonly mode: string
  readonly priority?: number
  readonly commands: readonly KeyCommand[]
}

export function createDarkE2eTheme() {
  return {
    background: {
      base: "#111318",
      raised: { high: "#1e2430", base: "#171c24" },
    },
    border: { base: "#303846" },
    text: {
      base: "#e6edf3",
      muted: "#7d8590",
      formfield: { base: "#f0f6fc" },
      feedback: {
        info: { base: "#58a6ff" },
        success: { base: "#3fb950" },
        warning: { base: "#d29922" },
        error: { base: "#f85149" },
      },
    },
  }
}

export type HostContextOptions = {
  readonly width: number
  readonly height: number
  /** 默认 true：模拟打开弹窗前 OpenCode 底层会话输入框正处于聚焦状态。 */
  readonly withBackgroundFocus?: boolean
}

export function createHostContext(options: HostContextOptions) {
  const layers: (() => KeyLayerConfig)[] = []
  const toasts: { readonly message: string; readonly variant?: string }[] = []
  const backgroundKeyLeaks: string[] = []
  const focusTheftEvents: string[] = []
  let slotMounted = false
  let slotDisposed = false

  // 模拟底层 OpenCode 对话输入框的残余焦点
  const backgroundInput = {
    focused: options.withBackgroundFocus !== false,
    blurCount: 0,
    blur() {
      this.focused = false
      this.blurCount += 1
      if (rendererObj.currentFocusedRenderable === backgroundInput) {
        rendererObj.currentFocusedRenderable = null
      }
    },
  }

  const rendererObj: {
    readonly width: number
    readonly height: number
    currentFocusedRenderable: { blur?: () => void } | null
  } = {
    width: options.width,
    height: options.height,
    currentFocusedRenderable: options.withBackgroundFocus !== false ? backgroundInput : null,
  }

  // 预注册低优先级宿主全局层，用来检测弹窗是否漏写 priority 或 mode="modal"
  const hostGlobalLayer = (): KeyLayerConfig => ({
    mode: "global",
    priority: 0,
    commands: ["up", "down", "return", "escape"].map((bind) => ({
      bind,
      title: `host:${bind}`,
      group: "host",
      run: () => {
        backgroundKeyLeaks.push(bind)
      },
    })),
  })
  layers.push(hostGlobalLayer)

  const context = {
    theme: createDarkE2eTheme(),
    renderer: rendererObj,
    keymap: {
      layer(factory: () => KeyLayerConfig) {
        layers.push(factory)
        return () => {
          const idx = layers.indexOf(factory)
          if (idx >= 0) layers.splice(idx, 1)
        }
      },
    },
    ui: {
      toast: {
        show(payload: { message: string; variant?: string }) {
          toasts.push(payload)
        },
      },
      dialog: {
        show() {},
        clear() {},
        set() {},
      },
      slot(config: { append: string; render: () => unknown }) {
        if (config.append === "app") slotMounted = true
        return () => {
          slotDisposed = true
        }
      },
    },
  } as unknown as Context

  const activeResolvedLayers = (): readonly KeyLayerConfig[] =>
    layers
      .map((factory) => factory())
      .toSorted((a, b) => (b.priority ?? 0) - (a.priority ?? 0))

  /**
   * 按真实宿主优先级派发键盘事件：
   * - 若底层输入焦点未被弹窗 blur 且按键属于方向/回车，记录焦点窃取并返回 false；
   * - 按 priority 从高到低匹配命令；遇到 mode="modal" 层时阻断低层穿透。
   */
  const pressKey = (bind: string): boolean => {
    const stolenKeys = new Set(["up", "down", "return"])
    if (backgroundInput.focused && stolenKeys.has(bind)) {
      focusTheftEvents.push(bind)
      return false
    }
    const sorted = activeResolvedLayers()
    for (const layer of sorted) {
      const cmd = layer.commands.find((item) => item.bind === bind)
      if (cmd !== undefined) {
        cmd.run()
        return true
      }
      if (layer.mode === "modal") {
        // 模态层未绑定该键时拦截，不再穿透给宿主底层
        return false
      }
    }
    return false
  }

  return {
    context,
    toasts,
    backgroundInput,
    backgroundKeyLeaks,
    focusTheftEvents,
    activeResolvedLayers,
    pressKey,
    isSlotMounted: () => slotMounted,
    isSlotDisposed: () => slotDisposed,
  }
}

export type ModalFrameCheckOptions = {
  /** 必须完整出现在弹窗边框内部（不能掉出底框外）的文案列表。 */
  readonly mustContainInside?: readonly string[]
}

/** 校验弹窗边框完整性（顶框/底框对齐、无外溢、指定文案均位于边框内部）。 */
export function assertModalFrameIntegrity(frame: string, options: ModalFrameCheckOptions = {}): void {
  const lines = frame.split("\n")
  const topIdx = lines.findIndex((line) => line.includes("┌") && line.includes("┐"))
  const bottomIdx = lines.findLastIndex((line) => line.includes("└") && line.includes("┘"))
  expect(topIdx).toBeGreaterThanOrEqual(0)
  expect(bottomIdx).toBeGreaterThan(topIdx)

  const topLine = lines[topIdx] ?? ""
  const bottomLine = lines[bottomIdx] ?? ""
  const leftCol = displayWidth(topLine.slice(0, topLine.indexOf("┌")))
  const bottomLeftCol = displayWidth(bottomLine.slice(0, bottomLine.indexOf("└")))
  expect(bottomLeftCol).toBe(leftCol)

  const topRightCol = displayWidth(topLine.slice(0, topLine.indexOf("┐")))
  const bottomRightCol = displayWidth(bottomLine.slice(0, bottomLine.indexOf("┘")))
  expect(bottomRightCol).toBe(topRightCol)

  const insideText = lines.slice(topIdx + 1, bottomIdx).join("\n")
  for (const token of options.mustContainInside ?? []) {
    expect(insideText).toContain(token)
  }
}

/**
 * 校验多行列表在终端中的真实显示列对齐（支持中英文混排 CJK 双宽字符）：
 * 对每个 `rowTokens` 命中的行，计算 `columnToken` 的起始显示列，断言全部严格相等。
 */
export function assertRowsColumnAligned(
  frame: string,
  rowMatchTokens: readonly string[],
  columnTokenOfRow: (row: string) => string,
): void {
  const lines = frame.split("\n")
  const columns: number[] = []
  for (const rowToken of rowMatchTokens) {
    const line = lines.find((l) => l.includes(rowToken))
    expect(line).toBeDefined()
    const target = columnTokenOfRow(line ?? "")
    const idx = (line ?? "").indexOf(target)
    expect(idx).toBeGreaterThanOrEqual(0)
    columns.push(displayWidth((line ?? "").slice(0, idx)))
  }
  const first = columns[0]
  for (const col of columns) {
    expect(col).toBe(first)
  }
}

/** 校验同一行中左右两段文本之间至少保留 `minGap` 列空白，防止路径与统计信息撞车。 */
export function assertNoRowTextCollision(
  frame: string,
  rowMatchToken: string,
  leftToken: string,
  rightToken: string,
  minGap = 1,
): void {
  const line = frame.split("\n").find((l) => l.includes(rowMatchToken))
  expect(line).toBeDefined()
  const text = line ?? ""
  const leftIdx = text.indexOf(leftToken)
  const rightIdx = text.indexOf(rightToken)
  expect(leftIdx).toBeGreaterThanOrEqual(0)
  expect(rightIdx).toBeGreaterThan(leftIdx)
  const leftEndCol = displayWidth(text.slice(0, leftIdx + leftToken.length))
  const rightStartCol = displayWidth(text.slice(0, rightIdx))
  expect(rightStartCol - leftEndCol).toBeGreaterThanOrEqual(minGap)
}

/** 挂载带真实宿主模拟与纯键盘交互断言的 OpenTUI E2E 测试会话。 */
export async function mountTuiE2e(
  render: (context: Context) => JSX.Element,
  options: HostContextOptions,
) {
  const host = createHostContext(options)
  const setup = await testRender(() => render(host.context), {
    width: options.width,
    height: options.height,
  })
  await setup.renderOnce()

  const pressKey = async (bind: string, settleMs = 0): Promise<boolean> => {
    const handled = host.pressKey(bind)
    if (settleMs > 0) await new Promise((r) => setTimeout(r, settleMs))
    await setup.renderOnce()
    return handled
  }

  const assertPureKeyboardContract = (): void => {
    // 1. 弹窗打开后必须主动 blur 底层输入框，不能让底层光标穿透或窃取 ↑/↓
    if (options.withBackgroundFocus !== false) {
      expect(host.backgroundInput.focused).toBe(false)
      expect(host.backgroundInput.blurCount).toBeGreaterThanOrEqual(1)
    }
    expect(host.focusTheftEvents).toEqual([])
    expect(host.backgroundKeyLeaks).toEqual([])

    // 2. 顶部必须是高优先级 modal 层，且不能误用无效键名 "enter"（OpenTUI 回车键名为 "return"）
    const topLayer = host.activeResolvedLayers()[0]
    expect(topLayer?.mode).toBe("modal")
    expect(topLayer?.priority ?? 0).toBeGreaterThan(0)
    const invalidEnter = topLayer?.commands.find((c) => c.bind === "enter")
    expect(invalidEnter).toBeUndefined()
  }

  return {
    host,
    setup,
    pressKey,
    frame: () => setup.captureCharFrame(),
    renderOnce: () => setup.renderOnce(),
    scrollWheel: async (x: number, y: number, direction: "up" | "down") => {
      await setup.mockMouse.scroll(x, y, direction)
      await setup.renderOnce()
    },
    assertPureKeyboardContract,
    assertModalFrame: (opts?: ModalFrameCheckOptions) =>
      assertModalFrameIntegrity(setup.captureCharFrame(), opts),
    assertRowsAligned: (rowTokens: readonly string[], colFn: (row: string) => string) =>
      assertRowsColumnAligned(setup.captureCharFrame(), rowTokens, colFn),
    assertNoCollision: (rowToken: string, left: string, right: string, minGap = 1) =>
      assertNoRowTextCollision(setup.captureCharFrame(), rowToken, left, right, minGap),
    destroy: () => {
      setup.renderer.destroy()
    },
  }
}
