/**
 * 架构契约测试（Batch 2）。
 *
 * 输入：`src/**` 源码与 i18n 字典、设置规范化入口。
 * 输出：三组契约断言（字典键对齐、设置归一化不变式、依赖图无环 + 分层边界）。
 * 预期：任一契约被破坏（漏译键、归一化非幂等、循环依赖、`shared` 反向依赖 `tui`）都在单元测试阶段红灯，
 *       而不是拖到真实 TUI 加载时才爆。`src/shared/**` 被 TUI 经 `packages:"external"` 打包，必须保持零依赖纯 TS。
 */
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import { en } from "../src/i18n/en.ts"
import { zh } from "../src/i18n/zh.ts"
import { DEFAULT_SETTINGS, normalizeSettings, type Settings } from "../src/shared/settings.ts"

/** 仓库根目录（由本测试文件位置反推，与 vitest 的 cwd 无关）。 */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
/** 源码根目录。 */
const SRC_ROOT = join(REPO_ROOT, "src")

/**
 * 输入：任意字典值 + 当前键路径前缀。
 * 输出：全部叶子键路径（数组与函数都算叶子，普通对象递归）。
 * 预期：`panel.status`（Record）与嵌套组按点分路径展开，`cron.days` 数组整体算一个叶子。
 */
function leafKeys(value: unknown, prefix = ""): string[] {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const keys: string[] = []
    for (const [key, child] of Object.entries(value)) {
      keys.push(...leafKeys(child, prefix === "" ? key : `${prefix}.${key}`))
    }
    return keys
  }
  return [prefix]
}

/**
 * 输入：归一化后的设置。
 * 输出：无（不变式不满足时抛断言错误）。
 * 预期：枚举合法、布尔是布尔、字符串是字符串、时间间隔是有限正整数且不低于下限。
 */
function assertSettingsInvariants(settings: Settings): void {
  expect(["auto", "zh", "en"]).toContain(settings.lang)
  expect(typeof settings.enabled).toBe("boolean")
  expect(typeof settings.notification.enabled).toBe("boolean")
  expect(typeof settings.notification.onComplete).toBe("boolean")
  expect(typeof settings.scheduling.showInSidebar).toBe("boolean")
  expect(typeof settings.sidebar.showTools).toBe("boolean")
  expect(typeof settings.contextStats.showHitRate).toBe("boolean")
  expect(["interval", "steps"]).toContain(settings.time.mode)
  expect(Number.isFinite(settings.time.intervalSeconds)).toBe(true)
  expect(Number.isInteger(settings.time.intervalSeconds)).toBe(true)
  expect(settings.time.intervalSeconds).toBeGreaterThanOrEqual(30)
  expect(Number.isInteger(settings.time.intervalSteps)).toBe(true)
  expect(settings.time.intervalSteps).toBeGreaterThanOrEqual(1)
  expect(typeof settings.time.format).toBe("string")
  expect(typeof settings.time.timezone).toBe("string")
  expect(typeof settings.editor.command).toBe("string")
  expect(typeof settings.commitAttribution.enabled).toBe("boolean")
  expect(typeof settings.commitAttribution.mainEnabled).toBe("boolean")
  expect(typeof settings.commitAttribution.subagentEnabled).toBe("boolean")
  expect(typeof settings.commitAttribution.mainTemplate).toBe("string")
  expect(typeof settings.commitAttribution.subagentTemplate).toBe("string")
  expect(typeof settings.commitAttribution.defaultEmail).toBe("string")
  expect(Array.isArray(settings.commitAttribution.rules)).toBe(true)
  expect(typeof settings.sessionCleanup.enabled).toBe("boolean")
  expect(Number.isInteger(settings.sessionCleanup.retentionDays)).toBe(true)
  expect(settings.sessionCleanup.retentionDays).toBeGreaterThanOrEqual(1)
  expect(settings.sessionCleanup.retentionDays).toBeLessThanOrEqual(365)
  expect(typeof settings.subagentModelGuard.enabled).toBe("boolean")
  expect(Array.isArray(settings.subagentModelGuard.allowedModels)).toBe(true)
}

/** 输入：种子整数；输出：[0,1) 伪随机数。预期：确定性序列，保证 fuzz 可复现（mulberry32）。 */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 故意塞坏值的候选池：类型错误、越界值、非有限数、空容器都覆盖。 */
const FUZZ_POOL: readonly unknown[] = [
  null,
  undefined,
  true,
  false,
  0,
  -1,
  1,
  29,
  30,
  300,
  12.7,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  "",
  "zh",
  "en",
  "fr",
  "interval",
  "steps",
  "bogus-mode",
  [],
  ["en"],
  {},
  { nested: 1 },
]

/**
 * 输入：基对象 + 随机源。
 * 输出：深拷贝后随机替换若干叶子的脏对象。
 * 预期：只动值不动结构骨架之外的键名，测的是「任意脏输入归一化后仍合法且幂等」。
 */
function fuzzedSettings(rand: () => number): unknown {
  const base = JSON.parse(JSON.stringify(DEFAULT_SETTINGS)) as Record<string, unknown>
  type Leaf = { readonly owner: Record<string, unknown>; readonly key: string }
  const leaves: Leaf[] = []
  const collect = (owner: Record<string, unknown>): void => {
    for (const [key, child] of Object.entries(owner)) {
      if (child !== null && typeof child === "object" && !Array.isArray(child)) {
        collect(child as Record<string, unknown>)
      } else {
        leaves.push({ owner, key })
      }
    }
  }
  collect(base)
  const mutations = 1 + Math.floor(rand() * 5)
  for (let i = 0; i < mutations; i += 1) {
    const leaf = leaves[Math.floor(rand() * leaves.length)]
    const bad = FUZZ_POOL[Math.floor(rand() * FUZZ_POOL.length)]
    if (leaf !== undefined) leaf.owner[leaf.key] = bad
  }
  // 偶尔整段替换为非对象，测顶层兜底。
  if (rand() < 0.15) return FUZZ_POOL[Math.floor(rand() * FUZZ_POOL.length)]
  return base
}

/** 输入：目录；输出：目录下全部 .ts/.tsx 绝对路径。预期：递归走完 `src/**`。 */
function walkSources(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkSources(full))
    else if (entry.isFile() && (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx"))) out.push(full)
  }
  return out
}

/** import/export 说明符提取正则：覆盖 `from "x"`、`import "x"`、`import("x")`。 */
const SPECIFIER_RE = /(?:from\s+|import\s*\(?\s+|import\s+)["']([^"']+)["']/g

/**
 * 输入：源文件绝对路径；输出：解析到 `src/**` 内的相对依赖绝对路径集合。
 * 预期：只跟相对说明符；裸模块（宿主包、node 内建）不进图，避免把外部包误判成环。
 */
function resolveRelativeDeps(file: string, known: ReadonlySet<string>): Set<string> {
  const text = readFileSync(file, "utf8")
  const deps = new Set<string>()
  for (const match of text.matchAll(SPECIFIER_RE)) {
    const specifier = match[1]
    if (!specifier?.startsWith(".")) continue
    const base = resolve(dirname(file), specifier)
    for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")]) {
      if (known.has(candidate)) {
        deps.add(candidate)
        break
      }
    }
  }
  return deps
}

describe("i18n 字典键对齐", () => {
  it("zh 与 en 的叶子键集合完全一致", () => {
    const zhKeys = leafKeys(zh).sort()
    const enKeys = leafKeys(en).sort()
    expect(enKeys).toEqual(zhKeys)
  })
})

describe("设置归一化不变式", () => {
  it("默认设置往返不变", () => {
    expect(normalizeSettings(DEFAULT_SETTINGS)).toEqual(DEFAULT_SETTINGS)
  })

  it("任意脏输入归一化后幂等且合法", () => {
    const garbage: unknown[] = [
      null,
      undefined,
      42,
      "x",
      [],
      {},
      { lang: "fr" },
      { time: { intervalSeconds: 5, intervalSteps: 0, mode: "bogus" } },
      { time: { intervalSeconds: Number.NaN } },
      { notification: "yes", goal: 1 },
    ]
    for (const input of garbage) {
      const once = normalizeSettings(input)
      assertSettingsInvariants(once)
      expect(normalizeSettings(once)).toEqual(once)
    }
  })

  it("种子 fuzz：随机脏输入归一化后合法且幂等", () => {
    const rand = mulberry32(0x5eed)
    for (let i = 0; i < 250; i += 1) {
      const once = normalizeSettings(fuzzedSettings(rand))
      assertSettingsInvariants(once)
      expect(normalizeSettings(once)).toEqual(once)
    }
  })
})

describe("依赖图与分层边界", () => {
  it("src/** 零循环依赖", () => {
    const files = walkSources(SRC_ROOT)
    const known = new Set(files.map((file) => resolve(file)))
    const graph = new Map<string, Set<string>>()
    for (const file of files) graph.set(resolve(file), resolveRelativeDeps(file, known))

    const WHITE = 0
    const GRAY = 1
    const BLACK = 2
    const color = new Map<string, number>(files.map((file) => [resolve(file), WHITE]))
    const stack: string[] = []
    const cycles: string[] = []

    const visit = (node: string): void => {
      color.set(node, GRAY)
      stack.push(node)
      for (const dep of graph.get(node) ?? []) {
        const depColor = color.get(dep) ?? WHITE
        if (depColor === GRAY) {
          const start = stack.indexOf(dep)
          const cycle = [...stack.slice(start), dep]
            .map((item) => relative(REPO_ROOT, item).replaceAll("\\", "/"))
            .join(" -> ")
          cycles.push(cycle)
        } else if (depColor === WHITE) {
          visit(dep)
        }
      }
      stack.pop()
      color.set(node, BLACK)
    }

    for (const file of files) {
      const key = resolve(file)
      if (color.get(key) === WHITE) visit(key)
    }
    expect(cycles).toEqual([])
  })

  it("src/shared/** 不得 import src/tui/**（分层边界）", () => {
    const files = walkSources(SRC_ROOT)
    const known = new Set(files.map((file) => resolve(file)))
    const sharedDir = resolve(join(SRC_ROOT, "shared"))
    const tuiDir = resolve(join(SRC_ROOT, "tui"))
    const violations: string[] = []
    for (const file of files) {
      const resolvedFile = resolve(file)
      if (!resolvedFile.startsWith(`${sharedDir}\\`) && !resolvedFile.startsWith(`${sharedDir}/`)) continue
      for (const dep of resolveRelativeDeps(file, known)) {
        if (dep.startsWith(`${tuiDir}\\`) || dep.startsWith(`${tuiDir}/`)) {
          violations.push(
            `${relative(REPO_ROOT, resolvedFile).replaceAll("\\", "/")} -> ${relative(REPO_ROOT, dep).replaceAll("\\", "/")}`,
          )
        }
      }
    }
    expect(violations).toEqual([])
  })
})
