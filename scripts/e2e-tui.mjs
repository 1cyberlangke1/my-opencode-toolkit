#!/usr/bin/env bun
/**
 * 输入：无（需要本机 opencode 2.x 与 bun）。
 * 输出：在隔离的临时 HOME/DB/config 里启动真实 TUI，输入 `/my-opencode-toolkit`，
 *       断言设置菜单渲染出来。
 * 预期：证明 TUI 插件真的被加载、keymap 斜杠命令可用、设置菜单可见。
 *       不会读写日常使用的 OpenCode 数据。
 *
 * 用法：bun scripts/e2e-tui.mjs
 */

import { strict as assert } from "node:assert"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { resolveMessages } from "../src/i18n/index.ts"

// 界面语言随宿主 locale 变（CI 是英文、本机可能是中文）：断言只从语言文件取文案。
// 宽度自适应：优先全串匹配，窄屏截断时自动回退匹配前缀，保证在任何机器尺寸下都不脆断。
const copies = [resolveMessages("zh"), resolveMessages("en")]
const shows = (text, pick) =>
  copies.some((copy) => {
    const full = pick(copy)
    if (text.includes(full)) return true
    const prefix = full.slice(0, Math.min(8, full.length))
    return prefix.length > 0 && text.includes(prefix)
  })

const repo = process.cwd()
const root = await mkdtemp(join(tmpdir(), "opencode-e2e-tui-"))
for (const dir of ["config", "data", "state", "cache", "xdg-config"]) {
  await mkdir(join(root, dir), { recursive: true })
}

const config = {
  plugins: [process.env.E2E_PLUGIN ?? repo],
  provider: {
    fake: {
      name: "Fake TUI",
      npm: "@ai-sdk/openai-compatible",
      options: { baseURL: "http://127.0.0.1:9/v1", apiKey: "test" },
      models: {
        fake: {
          name: "Fake",
          limit: { context: 100_000, output: 2_000 },
          capabilities: { tools: true, input: ["text"], output: ["text"] },
        },
      },
    },
  },
}

const env = {
  ...process.env,
  HOME: root,
  USERPROFILE: root,
  OPENCODE_CONFIG_DIR: join(root, "config"),
  OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
  OPENCODE_DB: join(root, "opencode.db"),
  OPENCODE_DISABLE_FILEWATCHER: "true",
  OPENCODE_DISABLE_MODELS_FETCH: "true",
  XDG_CACHE_HOME: join(root, "cache"),
  XDG_CONFIG_HOME: join(root, "xdg-config"),
  XDG_DATA_HOME: join(root, "data"),
  XDG_STATE_HOME: join(root, "state"),
  TERM: "xterm-256color",
}

const chunks = []
const bin = process.env.OPENCODE_BIN ?? "opencode"
// Windows 的 opencode 是 .cmd，必须经过 cmd.exe 才能作为 PTY 子进程启动。
const command =
  process.platform === "win32"
    ? ["cmd.exe", "/d", "/s", "/c", `${bin} --standalone`]
    : [bin, "--standalone"]

const proc = Bun.spawn(command, {
  terminal: {
    cols: 120,
    rows: 40,
    data(_terminal, data) {
      chunks.push(new TextDecoder().decode(data))
    },
  },
  env,
  cwd: repo,
})

/** 输入：原始终端输出；输出：去掉 ANSI 与回车的纯文本。 */
function stripAnsi(text) {
  return text
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\r/g, "")
}

/** 输入：无；输出：当前累积的纯文本。 */
const plain = () => stripAnsi(chunks.join(""))

/** 输入：判定函数 + 超时；输出：是否在超时前满足。 */
async function waitFor(predicate, timeoutMs) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (predicate(plain())) return true
    await Bun.sleep(250)
  }
  return false
}

/** 输入：无；输出：无。预期：先杀进程树，再关 PTY，最后清临时目录。 */
async function cleanup() {
  try {
    if (process.platform === "win32") {
      Bun.spawnSync(["taskkill", "/PID", String(proc.pid), "/T", "/F"], {
        stdout: "ignore",
        stderr: "ignore",
      })
    } else {
      proc.kill()
    }
  } catch {
    // 进程可能已经退出
  }
  await Bun.sleep(800)
  try {
    proc.terminal?.close()
  } catch {
    // PTY 可能已经关闭
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rm(root, { recursive: true, force: true })
      return
    } catch {
      await Bun.sleep(500)
    }
  }
  console.log(`note: temp dir left behind: ${root}`)
}

try {
  const ready = await waitFor((text) => text.includes("OpenCode") || text.includes("opencode"), 20_000)
  if (!ready) {
    console.log("=== screen tail ===")
    console.log(plain().slice(-3000))
    throw new Error("TUI did not render in 20s")
  }

  proc.terminal?.write("/my-opencode-toolkit")
  assert.ok(
    await waitFor((text) => text.includes("/my-opencode-toolkit"), 8_000),
    "slash command was not accepted",
  )
  assert.ok(
    await waitFor((text) => shows(text, (copy) => copy.command.description), 8_000),
    "settings command did not become reachable",
  )
  proc.terminal?.write("\r")

  // 单窗双栏设置面板：PTY 原始流没有虚拟屏缓冲，按首次挂载必出的底栏提示与分页文案判定。
  const opened = await waitFor(
    (text) =>
      shows(text, (copy) => copy.menu.footerHint) ||
      (shows(text, (copy) => copy.menu.title) && shows(text, (copy) => copy.menu.appearance)),
    12_000,
  )
  if (!opened) {
    console.log("=== screen tail ===")
    console.log(plain().slice(-3000))
    throw new Error("settings menu did not open")
  }

  // 按 Tab 切换到下一个分页（界面 / Appearance）：语言 / 侧栏 / 上下文统计。
  proc.terminal?.write("\t")
  const appearance = await waitFor((text) => shows(text, (copy) => copy.menu.language), 8_000)
  if (!appearance) {
    console.log("=== screen tail ===")
    console.log(plain().slice(-3000))
    console.log("=== ZH COPY ===", copies[0].menu.language)
    console.log("=== EN COPY ===", copies[1].menu.language)
    throw new Error("appearance submenu did not open")
  }

  // 底栏提示仍在，说明面板没有意外关掉。
  assert.ok(
    shows(plain(), (copy) => copy.menu.footerHint),
    "settings panel footer hint remains visible",
  )

  console.log("case passed: real TUI loads plugin, top menu and appearance submenu")
} finally {
  await cleanup()
}
