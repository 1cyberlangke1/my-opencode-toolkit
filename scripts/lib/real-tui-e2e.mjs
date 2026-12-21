/**
 * 输入：真实 OpenCode PTY 会话配置（终端尺寸、工作目录、隔离环境种子钩子等）。
 * 输出：基于 Bun.spawn PTY + @xterm/headless 2D 虚拟屏的真实 TUI E2E 测试框架。
 * 预期：直接拉起真实 `opencode --standalone`，通过真实 ANSI 键序列驱动交互，
 *       读取当前可见的 2D 虚拟终端屏幕做对齐、防碰撞、焦点与纯键盘闭环断言。
 */

import { strict as assert } from "node:assert"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import xterm from "@xterm/headless"

import { resolveMessages } from "../../src/i18n/index.ts"

const { Terminal } = xterm

/** 常用逻辑按键名到标准 xterm/VT ANSI 字节序列的映射。 */
const KEY_SEQUENCES = {
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  enter: "\r",
  return: "\r",
  esc: "\x1b",
  escape: "\x1b",
  tab: "\t",
  "shift+tab": "\x1b[Z",
  backspace: "\x7f",
  delete: "\x1b[3~",
  home: "\x1b[H",
  end: "\x1b[F",
  pageup: "\x1b[5~",
  pagedown: "\x1b[6~",
  space: " ",
  "ctrl+a": "\x01",
  "ctrl+c": "\x03",
  "ctrl+d": "\x04",
  "ctrl+e": "\x05",
  "ctrl+k": "\x0b",
  "ctrl+s": "\x13",
  "ctrl+u": "\x15",
  "ctrl+w": "\x17",
}

/** 输入：终端文本 + 期望文案；输出：忽略换行/空格后是否包含。 */
export function hasText(text, expected) {
  return text.replace(/\s+/g, "").includes(expected.replace(/\s+/g, ""))
}

/**
 * 输入：无。
 * 输出：兼容中英文宿主 locale 的文案匹配工具 `{ copies, shows }`。
 * 预期：优先全串匹配，窄屏截断时回退 8 字符前缀，CI 英文环境与本机中文环境都能稳定断言。
 */
export function createLocaleMatcher() {
  const copies = [resolveMessages("zh"), resolveMessages("en")]
  const shows = (text, pick) =>
    copies.some((copy) => {
      const full = pick(copy)
      if (!full) return false
      if (text.includes(full)) return true
      const prefix = full.slice(0, Math.min(8, full.length))
      return prefix.length > 0 && text.includes(prefix)
    })
  return { copies, shows }
}

/**
 * 输入：单行文本与子串。
 * 输出：该子串在终端中的 0-based 视觉列号（已计入 CJK 双宽字符），找不到返回 -1。
 * 预期：与真实终端渲染列号严格一致，可用于精确断言垂直对齐与防碰撞。
 */
function visualColumnOf(line, substring) {
  const index = line.indexOf(substring)
  if (index < 0) return -1
  return Bun.stringWidth(line.slice(0, index))
}

/**
 * 输入：当前 2D 屏幕各行、左段标记、右段标记、最小间隔列数与断言标签。
 * 输出：无（失败时抛 AssertionError）。
 * 预期：证明同一行内左右两段文案之间存在至少 `minGap` 列空白，不会粘连或重叠。
 */
export function assertNoCollision(lines, leftToken, rightToken, minGap = 1, label = "no collision") {
  const row = lines.find((line) => line.includes(leftToken) && line.includes(rightToken))
  assert.ok(row, `${label}: expected a line containing both ${JSON.stringify(leftToken)} and ${JSON.stringify(rightToken)}`)
  const leftCol = visualColumnOf(row, leftToken)
  const rightCol = visualColumnOf(row, rightToken)
  const leftEnd = leftCol + Bun.stringWidth(leftToken)
  assert.ok(
    leftEnd + minGap <= rightCol,
    `${label}: collision detected on line ${JSON.stringify(row)} (leftEnd=${leftEnd}, rightCol=${rightCol}, minGap=${minGap})`,
  )
}

/**
 * 输入：当前 2D 屏幕各行、提取每行目标子串的函数（返回 string | null）、断言标签。
 * 输出：匹配到的列号（至少 2 行）。
 * 预期：所有匹配行的目标子串必须严格落在同一视觉终端列号，防止跨行错位。
 */
export function assertColumnsAligned(lines, pickToken, label = "columns aligned") {
  const hits = []
  for (let rowIndex = 0; rowIndex < lines.length; rowIndex += 1) {
    const line = lines[rowIndex]
    const token = pickToken(line, rowIndex)
    if (!token) continue
    const col = visualColumnOf(line, token)
    if (col >= 0) {
      hits.push({ rowIndex, col, token, line })
    }
  }
  assert.ok(hits.length >= 2, `${label}: expected at least 2 rows to compare alignment, got ${hits.length}`)
  const expectedCol = hits[0].col
  for (const hit of hits.slice(1)) {
    assert.equal(
      hit.col,
      expectedCol,
      `${label}: row ${hit.rowIndex} (${JSON.stringify(hit.token)}) starts at visual col ${hit.col}, expected ${expectedCol}\n` +
        hits.map((item) => `  row ${String(item.rowIndex).padStart(2, "0")} [col ${item.col}]: ${item.line}`).join("\n"),
    )
  }
  return expectedCol
}

/**
 * 输入：真实 OpenCode TUI 会话参数。
 * 输出：封装了 PTY、@xterm/headless 虚拟屏、键盘输入与清理方法的会话句柄。
 * 预期：在完全隔离的临时 HOME/DB/config 中运行真实 `opencode --standalone`，不污染宿主数据。
 */
export async function startRealOpencodeTui(options = {}) {
  const {
    cols = 120,
    rows = 40,
    plugin = process.env.E2E_PLUGIN ?? process.cwd(),
    bin: binOverride,
    cwd: initialCwd,
    setupWorkspace,
    configContent,
    extraEnv = {},
    readyPredicate = ({ text }) => text.includes("OpenCode") || text.includes("opencode"),
    readyTimeoutMs = 25_000,
    readyDelayMs = 300,
    beforeCleanup: optionBeforeCleanup,
    tempPrefix = "opencode-e2e-real-tui-",
  } = options

  const root = await mkdtemp(join(tmpdir(), tempPrefix))
  const configDir = join(root, "config")
  const xdgConfigDir = join(root, "xdg-config")
  for (const dir of ["config", "data", "state", "cache", "xdg-config"]) {
    await mkdir(join(root, dir), { recursive: true })
  }

  let workspaceDir = initialCwd ?? process.cwd()
  let workspaceEnv = {}
  let workspaceBeforeCleanup
  if (typeof setupWorkspace === "function") {
    const seeded = await setupWorkspace({ root, homeDir: root, configDir, xdgConfigDir })
    if (typeof seeded === "string" && seeded.length > 0) {
      workspaceDir = seeded
    } else if (seeded && typeof seeded === "object") {
      if (typeof seeded.workspaceDir === "string" && seeded.workspaceDir.length > 0) {
        workspaceDir = seeded.workspaceDir
      }
      if (seeded.extraEnv && typeof seeded.extraEnv === "object") {
        workspaceEnv = seeded.extraEnv
      }
      if (typeof seeded.beforeCleanup === "function") {
        workspaceBeforeCleanup = seeded.beforeCleanup
      }
    }
  }

  const defaultConfig = {
    plugins: [plugin],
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
    OPENCODE_CONFIG_DIR: configDir,
    ...(configContent === null
      ? {}
      : {
          OPENCODE_CONFIG_CONTENT:
            typeof configContent === "string"
              ? configContent
              : JSON.stringify(configContent ?? defaultConfig),
        }),
    OPENCODE_DB: join(root, "opencode.db"),
    OPENCODE_DISABLE_FILEWATCHER: "true",
    OPENCODE_DISABLE_MODELS_FETCH: "true",
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_CONFIG_HOME: xdgConfigDir,
    XDG_DATA_HOME: join(root, "data"),
    XDG_STATE_HOME: join(root, "state"),
    TERM: "xterm-256color",
    ...workspaceEnv,
    ...extraEnv,
  }

  const term = new Terminal({
    cols,
    rows,
    convertEol: false,
    allowProposedApi: true,
  })
  const decoder = new TextDecoder()

  const bin = binOverride ?? process.env.OPENCODE_BIN ?? "opencode"
  // Windows 的 opencode 是 .cmd，必须经过 cmd.exe 才能作为 PTY 子进程启动。
  const command =
    process.platform === "win32"
      ? ["cmd.exe", "/d", "/s", "/c", `"${bin}" --standalone`]
      : [bin, "--standalone"]

  const proc = Bun.spawn(command, {
    terminal: {
      cols,
      rows,
      data(_terminal, data) {
        const chunk = decoder.decode(data, { stream: true })
        if (chunk.length === 0) return
        term.write(chunk)
      },
    },
    env,
    cwd: workspaceDir,
  })

  /** 输入：无；输出：Promise<void>。预期：等待 @xterm/headless 解析完当前队列中的所有 ANSI 字节。 */
  async function flush() {
    await new Promise((resolve) => {
      term.write("", resolve)
    })
  }

  /** 输入：无；输出：当前 2D 虚拟屏的每一行文本（右侧去尾随空格）。 */
  async function screenLines() {
    await flush()
    const lines = []
    const buffer = term.buffer.active
    for (let y = 0; y < rows; y += 1) {
      const line = buffer.getLine(y)
      lines.push(line ? line.translateToString(true) : "")
    }
    return lines
  }

  /** 输入：无；输出：当前 2D 虚拟屏拼接后的多行文本。 */
  async function screenText() {
    return (await screenLines()).join("\n")
  }

  /** 输入：标题；输出：带行号的 2D 虚拟屏诊断文本。 */
  async function dumpScreen(title = "virtual screen") {
    const lines = await screenLines()
    const header = `=== ${title} (${cols}x${rows}) ===`
    const body = lines.map((line, idx) => `${String(idx).padStart(2, "0")} | ${line}`).join("\n")
    return `${header}\n${body}\n=== end ${title} ===`
  }

  /**
   * 输入：判定函数 `({ text, lines }) => boolean | Promise<boolean>`、超时毫秒、失败提示标签。
   * 输出：`{ text, lines }`（满足条件时的屏幕快照）。
   * 预期：轮询真实 2D 虚拟屏直到条件成立；超时则打印完整 2D 屏并抛错。
   */
  async function waitForScreen(predicate, timeoutMs = 10_000, label = "screen condition") {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      const lines = await screenLines()
      const text = lines.join("\n")
      if (await predicate({ text, lines })) {
        return { text, lines }
      }
      await Bun.sleep(150)
    }
    console.error(await dumpScreen(`TIMEOUT: ${label}`))
    throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`)
  }

  /** 输入：原始字节串；输出：无。 */
  function sendRaw(data) {
    proc.terminal?.write(data)
  }

  /** 输入：逻辑键名、重复次数与按键间隔；输出：Promise<void>。 */
  async function sendKey(keyName, repeat = 1, delayMs = 80) {
    const seq = KEY_SEQUENCES[keyName.toLowerCase()] ?? keyName
    for (let i = 0; i < repeat; i += 1) {
      sendRaw(seq)
      if (delayMs > 0) await Bun.sleep(delayMs)
    }
  }

  /** 输入：纯文本与逐字间隔；输出：Promise<void>。 */
  async function type(text, delayMs = 20) {
    if (delayMs <= 0) {
      sendRaw(text)
      return
    }
    for (const ch of text) {
      sendRaw(ch)
      await Bun.sleep(delayMs)
    }
  }

  /**
   * 输入：斜杠命令（如 `"/rules"`）与可选等待配置。
   * 输出：Promise<void>。
   * 预期：通过纯键盘输入斜杠命令并回车执行。
   */
  async function runSlashCommand(commandText, { waitDescription, timeoutMs = 10_000 } = {}) {
    await type(commandText, 15)
    await waitForScreen(
      ({ text }) => text.includes(commandText),
      timeoutMs,
      `slash command input ${commandText}`,
    )
    if (typeof waitDescription === "function") {
      await waitForScreen(({ text }) => waitDescription(text), timeoutMs, `slash command autocomplete ${commandText}`)
    }
    await sendKey("enter", 1, 150)
  }

  /** 输入：无；输出：Promise<void>。预期：先执行清理钩子、杀进程树、关 PTY 与虚拟屏，再清理临时目录。 */
  async function cleanup() {
    for (const hook of [workspaceBeforeCleanup, optionBeforeCleanup]) {
      if (typeof hook !== "function") continue
      try {
        await hook({ root, configDir })
      } catch {
        // 清理钩子失败不阻塞进程与临时目录回收
      }
    }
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
    await Promise.race([proc.exited.catch(() => undefined), Bun.sleep(1500)])
    try {
      proc.terminal?.close()
    } catch {
      // PTY 可能已经关闭
    }
    try {
      term.dispose()
    } catch {
      // 虚拟终端可能已销毁
    }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await rm(root, { recursive: true, force: true })
        return
      } catch {
        await Bun.sleep(400)
      }
    }
    console.log(`note: temp dir left behind: ${root}`)
  }

  try {
    await waitForScreen(readyPredicate, readyTimeoutMs, "OpenCode TUI initial render")
    if (readyDelayMs > 0) {
      // 稍微给插件异步注册斜杠命令留一点落地时间
      await Bun.sleep(readyDelayMs)
    }
  } catch (error) {
    await cleanup()
    throw error
  }

  return {
    root,
    configDir,
    xdgConfigDir,
    workspaceDir,
    proc,
    term,
    flush,
    screenLines,
    screenText,
    dumpScreen,
    waitForScreen,
    sendRaw,
    sendKey,
    type,
    runSlashCommand,
    cleanup,
  }
}
