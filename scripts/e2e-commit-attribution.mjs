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
import { writeFile } from "node:fs/promises"
import { join } from "node:path"

import {
  createIsolatedEnv,
  openAiTextResponse,
  openAiToolCallResponse,
  startIsolatedOpencodeServer,
  waitFor,
} from "./lib/real-server-e2e.mjs"

const repo = process.cwd()
const dirs = await createIsolatedEnv("opencode-e2e-coauthor-")
const { projectDir } = dirs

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
  join(dirs.configDir, "my-opencode-toolkit.json"),
  `${JSON.stringify({ lang: "en", notification: { enabled: false }, scheduling: { enabled: false }, time: { enabled: false } }, null, 2)}\n`,
  "utf8",
)

const calls = { deepseek: 0, hunyuan: 0, doubao: 0 }
const toolCall = (stream, name, args, callID) =>
  openAiToolCallResponse({ stream, id: "chatcmpl-coauthor", name, args, callID, trailingStopChunk: true })
const textReply = (stream, content) => openAiTextResponse({ stream, id: "chatcmpl-coauthor", content })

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
        return toolCall(stream, "subagent", {
          agent: "general",
          description: "helper task",
          prompt: "reply done",
          model: "fake/HUNYUAN-T1",
        }, "call_subagent")
      }
      if (calls.deepseek === 2) return textReply(stream, "waiting for helper")
      if (calls.deepseek === 3) {
        return toolCall(stream, "shell", { command: `cd "${projectDir}" && git commit -F msg.txt`, workdir: projectDir }, "call_commit_a")
      }
      if (calls.deepseek === 4) {
        return toolCall(stream, "shell", { command: `cd "${projectDir}" && git commit --allow-empty -F msg3.txt`, workdir: projectDir }, "call_commit_a2")
      }
      return textReply(stream, "done")
    }
    if (model === "HUNYUAN-T1") {
      calls.hunyuan += 1
      return textReply(stream, "helper done")
    }
    if (model === "Doubao-Seed-1.6") {
      calls.doubao += 1
      if (calls.doubao === 1) {
        return toolCall(stream, "shell", { command: `cd "${projectDir}" && git commit -F msg2.txt`, workdir: projectDir }, "call_commit_b")
      }
      return textReply(stream, "done")
    }
    return textReply(stream, "unknown model")
  },
})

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

const { port, apiJson, getLogs, cleanup } = await startIsolatedOpencodeServer({
  dirs,
  config,
  cwd: projectDir,
  fakeServer: fake,
})
console.log("isolated server:", port)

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

/** 输入：0-based 提交序号（按时间从旧到新）；输出：对应提交信息（统一换行并去首尾空白）。 */
function commitMessageAt(index) {
  const all = git(["log", "--reverse", "--format=%B%x00"]).split("\0").filter((item) => item.trim().length > 0)
  return (all[index] ?? "").replaceAll("\r\n", "\n").trim()
}

let exitCode = 0
try {
  const sessionA = await apiJson("POST", "/api/session", {
    title: "coauthor-a",
    model: { providerID: "fake", id: "DeepSeek-V4.1-Flash" },
  })
  const sessionAID = sessionA.id ?? sessionA.sessionID
  assert.ok(sessionAID, "session A id missing")
  await apiJson("POST", `/api/session/${sessionAID}/prompt`, { text: "dispatch helper then commit" })
  await waitForCommitCount(1)
  const messageA = commitMessageAt(0)
  const expectedA = [
    "feat: file message",
    "",
    "Co-authored-by: opencode-DeepSeek-V4.1-Flash <370757360+deepseek-moe[bot]@users.noreply.github.com>",
    "Co-authored-by: opencode-subagent-HUNYUAN-T1 <370988466+hunyuan-moe[bot]@users.noreply.github.com>",
    "AI-Tokens: opencode-DeepSeek-V4.1-Flash | 22 tokens (in 20, out 2)",
    "AI-Tokens: opencode-subagent-HUNYUAN-T1 | 11 tokens (in 10, out 1)",
  ].join("\n")
  assert.equal(messageA, expectedA, "session A commit trailers must be main then subagent with per-AI token trailers")

  // 同一会话第二次提交：上次成功提交已清空子代理与已归属用量，只应保留主代理与本次增量 token。
  await waitForCommitCount(2)
  const messageA2 = commitMessageAt(1)
  const expectedA2 = [
    "feat: second message",
    "",
    "Co-authored-by: opencode-DeepSeek-V4.1-Flash <370757360+deepseek-moe[bot]@users.noreply.github.com>",
    "AI-Tokens: opencode-DeepSeek-V4.1-Flash | 11 tokens (in 10, out 1)",
  ].join("\n")
  assert.equal(messageA2, expectedA2, "second commit in session A must not repeat the already-cleared subagent or prior usage")

  // 会话 B：不派发子代理，且模型 ID 用 doubao 别名（大小写混合）验证别名与大小写不敏感，同时验证不继承会话 A 的子代理。
  git(["add", "b.txt"])
  const sessionB = await apiJson("POST", "/api/session", {
    title: "coauthor-b",
    model: { providerID: "fake", id: "Doubao-Seed-1.6" },
  })
  const sessionBID = sessionB.id ?? sessionB.sessionID
  assert.ok(sessionBID, "session B id missing")
  await apiJson("POST", `/api/session/${sessionBID}/prompt`, { text: "commit b" })
  await waitForCommitCount(3)
  const messageB = commitMessageAt(2)
  const expectedB = [
    "feat: b message",
    "",
    "Co-authored-by: opencode-Doubao-Seed-1.6 <370793921+seedance-moe[bot]@users.noreply.github.com>",
  ].join("\n")
  assert.equal(messageB, expectedB, "session B must only carry its own main co-author (no cross-session leak)")
  assert.ok(!messageB.includes("deepseek") && !messageB.includes("hunyuan"), "session B must not inherit session A state")
  await waitFor(() => calls.doubao >= 2, 10_000, "session B follow-up model request")

  const { stderr } = getLogs()
  assert.equal(calls.hunyuan, 1, "subagent model must be called once")
  assert.equal(calls.doubao, 2, "session B model must be called twice")
  assert.ok(!stderr.includes("plugin operation failed"), `plugin errors in logs: ${stderr.slice(-2000)}`)

  console.log("session A commit 1:\n" + messageA)
  console.log("session A commit 2:\n" + messageA2)
  console.log("session B commit:\n" + messageB)
  console.log("calls:", JSON.stringify(calls))
  console.log("case passed: auto co-author trailers with subagent model and per-session isolation")
} catch (error) {
  const logs = getLogs()
  console.error("E2E FAILED:", error)
  console.error("=== stdout tail ===\n" + logs.stdout.slice(-3000))
  console.error("=== stderr tail ===\n" + logs.stderr.slice(-3000))
  exitCode = 1
} finally {
  await cleanup()
}
process.exit(exitCode)
