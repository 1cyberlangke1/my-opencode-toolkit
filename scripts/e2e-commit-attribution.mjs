#!/usr/bin/env bun
/**
 * 输入：无（需要本机 opencode 2.x 与 bun）。
 * 输出：在隔离的临时 HOME/DB/config 与临时 git 仓库里启动 opencode，用假 provider 驱动：
 *       1) 主会话派发子代理（不同模型）后由主代理执行 `git commit -F msg.txt`；
 *       2) 另一个会话单独执行 `git commit -F msg2.txt`。
 * 预期：提交信息主代理在上、子代理在下，邮箱按 modelID 关键词（含 doubao 别名、大小写不敏感）正确选择，
 *       且两个会话之间绝不串线。不会读写日常使用的 OpenCode 数据。
 *
 * 用法：bun scripts/e2e-commit-attribution.mjs
 */

import { strict as assert } from "node:assert"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomBytes } from "node:crypto"

const repo = process.cwd()
const root = await mkdtemp(join(tmpdir(), "opencode-e2e-coauthor-"))
const configDir = join(root, "config")
const dataDir = join(root, "data")
const projectDir = join(root, "project")
for (const dir of [configDir, dataDir, projectDir, join(root, "xdg-config"), join(root, "state"), join(root, "cache")]) {
  await mkdir(dir, { recursive: true })
}

/** 输入：无；输出：运行 git 的同步结果。预期：失败时抛错便于定位。 */
function git(args) {
  const result = Bun.spawnSync(["git", ...args], { cwd: projectDir, stdout: "pipe", stderr: "pipe" })
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`)
  }
  return result.stdout.toString().trim()
}

// 准备临时 git 仓库：a.txt 给会话 A，b.txt 给会话 B；提交信息写在文件里验证 -F。
git(["init", "-q"])
git(["config", "user.name", "E2E User"])
git(["config", "user.email", "e2e@example.com"])
await writeFile(join(projectDir, "a.txt"), "a\n", "utf8")
await writeFile(join(projectDir, "msg.txt"), "feat: file message\n", "utf8")
await writeFile(join(projectDir, "msg3.txt"), "feat: second message\n", "utf8")
await writeFile(join(projectDir, "b.txt"), "b\n", "utf8")
await writeFile(join(projectDir, "msg2.txt"), "feat: b message\n", "utf8")
git(["add", "a.txt"])

await writeFile(
  join(configDir, "my-opencode-toolkit.json"),
  `${JSON.stringify({ notification: { enabled: false }, scheduling: { enabled: false }, time: { enabled: false } }, null, 2)}\n`,
  "utf8",
)

const calls = { deepseek: 0, hunyuan: 0, doubao: 0 }

/** 输入：无；输出：SSE 分片构造器。 */
function chunker() {
  return (delta, finish) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-coauthor",
      object: "chat.completion.chunk",
      created: 0,
      model: "fake",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`
}

/** 输入：是否流式 + 工具名 + 参数 + 调用 id；输出：工具调用响应。 */
function toolCallResponse(stream, name, args, callID) {
  const usage = { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 }
  if (!stream) {
    return Response.json({
      id: "chatcmpl-coauthor",
      object: "chat.completion",
      created: 0,
      model: "fake",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{ id: callID, type: "function", function: { name, arguments: JSON.stringify(args) } }],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage,
    })
  }
  const chunk = chunker()
  const sse =
    chunk({ role: "assistant", tool_calls: [{ index: 0, id: callID, function: { name, arguments: "" } }] }, null) +
    chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] }, null) +
    chunk({}, "tool_calls") +
    chunk({}, "stop") +
    "data: [DONE]\n\n"
  return new Response(sse, { headers: { "content-type": "text/event-stream" }, status: 200 })
}

/** 输入：是否流式 + 文本；输出：普通文本响应。 */
function textResponse(stream, text) {
  const usage = { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 }
  if (!stream) {
    return Response.json({
      id: "chatcmpl-coauthor",
      object: "chat.completion",
      created: 0,
      model: "fake",
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage,
    })
  }
  const chunk = chunker()
  return new Response(`${chunk({ role: "assistant", content: text }, null)}${chunk({}, "stop")}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
    status: 200,
  })
}

const fake = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: async (request) => {
    const url = new URL(request.url)
    if (url.pathname === "/v1/models") {
      return Response.json({
        object: "list",
        data: [
          { id: "DeepSeek-V4.1-Flash", object: "model" },
          { id: "HUNYUAN-T1", object: "model" },
          { id: "Doubao-Seed-1.6", object: "model" },
        ],
      })
    }
    if (url.pathname !== "/v1/chat/completions" || request.method !== "POST") {
      return new Response("not found", { status: 404 })
    }
    const body = await request.json()
    const stream = body?.stream === true
    const model = String(body?.model ?? "")

    if (model === "DeepSeek-V4.1-Flash") {
      calls.deepseek += 1
      if (calls.deepseek === 1) {
        return toolCallResponse(stream, "subagent", {
          agent: "general",
          description: "helper task",
          prompt: "reply done",
          model: "fake/HUNYUAN-T1",
        }, "call_subagent")
      }
      if (calls.deepseek === 2) return textResponse(stream, "waiting for helper")
      if (calls.deepseek === 3) {
        return toolCallResponse(stream, "shell", { command: "git commit -F msg.txt" }, "call_commit_a")
      }
      if (calls.deepseek === 4) {
        return toolCallResponse(stream, "shell", { command: "git commit --allow-empty -F msg3.txt" }, "call_commit_a2")
      }
      return textResponse(stream, "done")
    }
    if (model === "HUNYUAN-T1") {
      calls.hunyuan += 1
      return textResponse(stream, "helper done")
    }
    if (model === "Doubao-Seed-1.6") {
      calls.doubao += 1
      if (calls.doubao === 1) {
        return toolCallResponse(stream, "shell", { command: "git commit -F msg2.txt" }, "call_commit_b")
      }
      return textResponse(stream, "done")
    }
    return textResponse(stream, "unknown model")
  },
})

const password = randomBytes(24).toString("base64url")
const basic = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
const modelConfig = (name) => ({
  name,
  limit: { context: 1_000_000, output: 2_000 },
  capabilities: { tools: true, input: ["text"], output: ["text"] },
})
const config = {
  compaction: { auto: false },
  plugins: [repo],
  provider: {
    fake: {
      name: "Fake Coauthor",
      npm: "@ai-sdk/openai-compatible",
      options: { baseURL: `http://127.0.0.1:${fake.port}/v1`, apiKey: "test" },
      models: {
        "DeepSeek-V4.1-Flash": modelConfig("Fake DeepSeek"),
        "HUNYUAN-T1": modelConfig("Fake Hunyuan"),
        "Doubao-Seed-1.6": modelConfig("Fake Doubao"),
      },
    },
  },
}
const env = {
  ...process.env,
  HOME: root,
  USERPROFILE: root,
  OPENCODE_CONFIG_DIR: configDir,
  OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
  OPENCODE_DB: join(root, "opencode.db"),
  OPENCODE_DISABLE_FILEWATCHER: "true",
  OPENCODE_DISABLE_MODELS_FETCH: "true",
  OPENCODE_PASSWORD: password,
  XDG_CACHE_HOME: join(root, "cache"),
  XDG_CONFIG_HOME: join(root, "xdg-config"),
  XDG_DATA_HOME: dataDir,
  XDG_STATE_HOME: join(root, "state"),
}
const opencode = process.env.OPENCODE_BIN ?? (process.platform === "win32" ? "opencode.cmd" : "opencode")
const server = Bun.spawn(
  process.platform === "win32"
    ? ["cmd.exe", "/d", "/s", "/c", `${opencode} serve --stdio --port 0 --print-logs`]
    : [opencode, "serve", "--stdio", "--port", "0", "--print-logs"],
  { cwd: projectDir, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
)

const stdoutReader = server.stdout.getReader()
const stdoutDecoder = new TextDecoder()
let stdoutText = ""
let stderrText = ""
let port
{
  let line = ""
  while (!line.includes("\n")) {
    const { value, done } = await stdoutReader.read()
    if (done) break
    line += stdoutDecoder.decode(value)
  }
  stdoutText += line
  port = new URL(JSON.parse(line).url).port
  console.log("isolated server:", port)
}
void (async () => {
  for (;;) {
    const { value, done } = await stdoutReader.read()
    if (done) return
    stdoutText += stdoutDecoder.decode(value)
  }
})()
void (async () => {
  const reader = server.stderr.getReader()
  const decoder = new TextDecoder()
  for (;;) {
    const { value, done } = await reader.read()
    if (done) return
    stderrText += decoder.decode(value)
  }
})()

const api = async (method, path, body) => {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { authorization: basic, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status}: ${await response.text()}`)
  const text = await response.text()
  if (text.length === 0) return undefined
  const json = JSON.parse(text)
  return json?.data ?? json
}

/** 输入：条件 + 超时 + 描述；输出：条件成立时返回。预期：轮询直到异步流程完成或超时。 */
async function waitFor(predicate, timeoutMs, label) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${label}`)
    await Bun.sleep(50)
  }
}

/** 输入：预期提交数 + 超时；输出：提交数达标时返回。预期：轮询 git 历史直到真实提交出现。 */
async function waitForCommitCount(expected, timeoutMs = 40_000) {
  const started = Date.now()
  for (;;) {
    const result = Bun.spawnSync(["git", "rev-list", "--count", "HEAD"], {
      cwd: projectDir,
      stdout: "pipe",
      stderr: "pipe",
    })
    const count = result.exitCode === 0 ? Number.parseInt(result.stdout.toString().trim(), 10) : 0
    if (count >= expected) return
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timeout waiting for commit count ${expected}, got ${count}`)
    }
    await Bun.sleep(100)
  }
}

/** 输入：无；输出：最新提交信息（统一换行并去首尾空白）。 */
function lastCommitMessage() {
  return git(["log", "-1", "--format=%B"]).replaceAll("\r\n", "\n").trim()
}

let exitCode = 0
try {
  const sessionA = await api("POST", "/api/session", {
    title: "coauthor-a",
    model: { providerID: "fake", id: "DeepSeek-V4.1-Flash" },
  })
  const sessionAID = sessionA.id ?? sessionA.sessionID
  assert.ok(sessionAID, "session A id missing")
  await api("POST", `/api/session/${sessionAID}/prompt`, { text: "dispatch helper then commit" })
  await waitForCommitCount(1)
  const messageA = lastCommitMessage()
  const expectedA = [
    "feat: file message",
    "",
    "Co-authored-by: opencode-DeepSeek-V4.1-Flash <370757360+deepseek-moe[bot]@users.noreply.github.com>",
    "Co-authored-by: opencode-subagent-HUNYUAN-T1 <370988466+hunyuan-moe[bot]@users.noreply.github.com>",
  ].join("\n")
  assert.equal(messageA, expectedA, "session A commit trailers must be main then subagent with matching emails")

  // 同一会话第二次提交：上次成功提交已清空子代理，只应保留主代理一行。
  await waitForCommitCount(2)
  const messageA2 = lastCommitMessage()
  const expectedA2 = [
    "feat: second message",
    "",
    "Co-authored-by: opencode-DeepSeek-V4.1-Flash <370757360+deepseek-moe[bot]@users.noreply.github.com>",
  ].join("\n")
  assert.equal(messageA2, expectedA2, "second commit in session A must not repeat the already-cleared subagent")

  // 会话 B：不派发子代理，且模型 ID 用 doubao 别名（大小写混合）验证别名与大小写不敏感，同时验证不继承会话 A 的子代理。
  git(["add", "b.txt"])
  const sessionB = await api("POST", "/api/session", {
    title: "coauthor-b",
    model: { providerID: "fake", id: "Doubao-Seed-1.6" },
  })
  const sessionBID = sessionB.id ?? sessionB.sessionID
  assert.ok(sessionBID, "session B id missing")
  await api("POST", `/api/session/${sessionBID}/prompt`, { text: "commit b" })
  await waitForCommitCount(3)
  const messageB = lastCommitMessage()
  const expectedB = [
    "feat: b message",
    "",
    "Co-authored-by: opencode-Doubao-Seed-1.6 <370793921+seedance-moe[bot]@users.noreply.github.com>",
  ].join("\n")
  assert.equal(messageB, expectedB, "session B must only carry its own main co-author (no cross-session leak)")
  assert.ok(!messageB.includes("deepseek") && !messageB.includes("hunyuan"), "session B must not inherit session A state")
  await waitFor(() => calls.doubao >= 2, 10_000, "session B follow-up model request")

  assert.equal(calls.hunyuan, 1, "subagent model must be called once")
  assert.equal(calls.doubao, 2, "session B model must be called twice")
  assert.ok(!stderrText.includes("plugin operation failed"), `plugin errors in logs: ${stderrText.slice(-2000)}`)

  console.log("session A commit 1:\n" + messageA)
  console.log("session A commit 2:\n" + messageA2)
  console.log("session B commit:\n" + messageB)
  console.log("calls:", JSON.stringify(calls))
  console.log("case passed: auto co-author trailers with subagent model and per-session isolation")
} catch (error) {
  console.error("E2E FAILED:", error)
  console.error("=== stdout tail ===\n" + stdoutText.slice(-3000))
  console.error("=== stderr tail ===\n" + stderrText.slice(-3000))
  exitCode = 1
} finally {
  fake.stop(true)
  server.kill()
  await Bun.sleep(200)
  await rm(root, { recursive: true, force: true }).catch(() => undefined)
}
process.exit(exitCode)
