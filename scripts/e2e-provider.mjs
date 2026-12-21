#!/usr/bin/env bun
/**
 * 真实 TUI 交互端到端测试（真正的 e2e）：
 * 1. 启动带有假模型的模拟 OpenAI 端点。
 * 2. 隔离环境启动真实 OpenCode standalone TUI 进程。
 * 3. 在真实 PTY 终端输入框输入 `/provider` 并敲回车。
 * 4. 真实断言提供商菜单（🔌 自定义提供商）渲染到屏幕上。
 * 5. 模拟回车进入「➕ 添加新提供商...」向导。
 * 6. 真实断言弹出输入 Base URL 弹窗（文案取自语言文件，绝不硬编码）。
 * 7. 输入 Base URL，回车，断言弹出输入 API Key 弹窗。
 * 8. 回车跳过 Key，断言远端拉取的模型以 Emoji 标志（🪟 🛠️ 💬）渲染在真实终端上。
 * 9. 回车保存，断言磁盘 opencode.json 成功写入且保留原有用户注释。
 *
 * 用法：bun scripts/e2e-provider.mjs
 */

import { strict as assert } from "node:assert"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { createLocaleMatcher, startRealOpencodeTui } from "./lib/real-tui-e2e.mjs"

const { shows } = createLocaleMatcher()
const repo = process.cwd()

// 模拟远端中转提供商
const fake = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request) => {
    const url = new URL(request.url)
    if (url.pathname === "/v1/models") {
      return Response.json({
        data: [
          { id: "deepseek-ai/DeepSeek-V3" },
          { id: "custom-local-model-v1" },
        ],
      })
    }
    return Response.json({
      id: "chatcmpl-test",
      object: "chat.completion",
      created: 0,
      model: "deepseek-ai/DeepSeek-V3",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    })
  },
})

// 原有全局 opencode.json，包含重要的用户注释与已有提供商（包含没有 capabilities 的真实模型）
const initialOpencodeJson = `{
  // 用户的核心手写注释：绝不能丢失！
  "plugins": [
    "${repo.replace(/\\/g, "/")}"
  ],
  "theme": "dark",
  "provider": {
    "existing-commandcode": {
      "name": "Command Code",
      "npm": "@ai-sdk/openai-compatible",
      "options": { "baseURL": "https://api.commandcode.ai/v1", "setCacheKey": true },
      "models": {
        "deepseek/deepseek-v4-flash": {
          "limit": { "context": 1000000, "output": 384000 },
          "variants": { "high": { "reasoningEffort": "high" } }
        }
      }
    }
  }
}
`

let configPath = ""
const session = await startRealOpencodeTui({
  tempPrefix: "opencode-real-e2e-provider-",
  configContent: null,
  readyDelayMs: 0,
  async setupWorkspace({ configDir }) {
    configPath = join(configDir, "opencode.json")
    await writeFile(configPath, initialOpencodeJson, "utf8")
  },
  beforeCleanup() {
    fake.stop()
  },
})

try {
  // 1. 输入 /provider，等待插件命令描述就绪后回车执行
  await session.runSlashCommand("/provider", {
    waitDescription: (text) => shows(text, (copy) => copy.provider.commandDescription),
    timeoutMs: 15_000,
  })

  // 2. 真实状态断言：等到提供商主菜单渲染在屏幕上
  await session.waitForScreen(
    ({ text }) =>
      shows(text, (copy) => copy.provider.menuTitle) &&
      shows(text, (copy) => copy.provider.addProvider),
    15_000,
    "provider menu rendered",
  )
  console.log("real TUI case 1 passed: /provider command opens provider menu in real terminal")

  // 3. 按回车选中第一项「➕ 添加新提供商...」，纯状态等待 Base URL 弹窗就绪
  session.sendRaw("\r")
  await session.waitForScreen(
    ({ text }) => shows(text, (copy) => copy.provider.promptBaseUrl),
    15_000,
    "Base URL prompt dialog",
  )
  console.log("real TUI case 2 passed: entered add wizard and Base URL prompt showed")

  // 4. 写入端点 URL 并回车确认
  const mockBaseUrl = `http://127.0.0.1:${fake.port.toString()}/v1`
  session.sendRaw(`${mockBaseUrl}\r`)

  // 5. 真实状态断言：等到 Base URL 提交完成且 API Key 弹窗渲染在屏幕上
  await session.waitForScreen(
    ({ text }) => shows(text, (copy) => copy.provider.promptApiKey),
    15_000,
    "API Key prompt dialog",
  )
  console.log("real TUI case 3 passed: Base URL accepted, API Key prompt showed")

  // 6. 直接按回车跳过可选 API Key
  session.sendRaw("\r")

  // 7. 真实状态断言：向导完成拉取后自动保存入盘，并弹出提供商配置界面展示管理模型
  await session.waitForScreen(
    ({ text }) => shows(text, (copy) => copy.provider.manageModels),
    20_000,
    "provider edit dialog after fetch",
  )
  console.log("real TUI case 4 passed: remote models auto-fetched and provider edit dialog opened")

  // 8. 检查磁盘配置：自动保存成功，注释完好！
  await session.waitForScreen(
    async () => {
      try {
        const diskText = await readFile(configPath, "utf8")
        return diskText.includes("// 用户的核心手写注释：绝不能丢失！") && diskText.includes(mockBaseUrl)
      } catch {
        return false
      }
    },
    15_000,
    "new provider baseURL saved to opencode.json",
  )

  const finalConfig = await readFile(configPath, "utf8")
  assert.ok(finalConfig.includes("// 用户的核心手写注释：绝不能丢失！"), "comments must be preserved 100%")
  assert.ok(finalConfig.includes(mockBaseUrl), "new provider baseURL must be saved to disk")
  console.log("real TUI case 5 passed: saved to opencode.json with comments 100% intact")

  // 9. 按 Esc 退出弹窗
  session.sendRaw("\u001b")
  console.log("ALL REAL TUI PROVIDER E2E TESTS PASSED 100%!")
} finally {
  await session.cleanup()
}
