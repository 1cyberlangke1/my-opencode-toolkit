#!/usr/bin/env bun
/**
 * 真实端到端测试：验证会话查询、单会话删除与按保留天数批量清理在真实 OpenCode 服务端上完全生效。
 *
 * 链路：
 * 1. 启动隔离的真实 `opencode serve --stdio --port 0 --print-logs` 进程并加载本插件。
 * 2. 通过 OpenCode 原生 HTTP API 创建 3 条真实会话：`e2e-keep-fresh`、`e2e-delete-single`、`e2e-prune-old`。
 * 3. 调用插件真实 RPC `sessionsList`，断言 3 条会话全部被查出且元数据完整。
 * 4. 调用插件真实 RPC `sessionDelete` 删除 `e2e-delete-single`，通过插件 RPC 与原生 `GET /api/session` 双重断言它已从 OpenCode 永久消失。
 * 5. 在隔离 `opencode.db` 中将 `e2e-prune-old` 的更新时间回拨 45 天，调用 `sessionsPrune({ retentionDays: 30, dryRun: true })`
 *    断言精确匹配 1 条，再调用 `sessionsPrune({ retentionDays: 30, dryRun: false })` 断言真实删除 `e2e-prune-old` 且完整保留 `e2e-keep-fresh`。
 * 6. 验证 `sessionCleanup` 设置项通过 `settingsSet` / `settingsGet` RPC 持久化读写正常。
 *
 * 用法：bun scripts/e2e-sessions.mjs
 */

import { strict as assert } from "node:assert"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomBytes } from "node:crypto"
import { Database } from "bun:sqlite"

const DAY_MS = 24 * 60 * 60 * 1000
const repo = process.cwd()
const root = await mkdtemp(join(tmpdir(), "opencode-tk-e2e-sessions-"))
const configDir = join(root, "config")
const dataDir = join(root, "data")
const projectDir = join(root, "workspace")
for (const dir of [configDir, dataDir, projectDir, join(root, "xdg-config"), join(root, "state"), join(root, "cache")]) {
  await mkdir(dir, { recursive: true })
}

const password = randomBytes(24).toString("base64url")
const basic = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`

const fake = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request) => {
    const url = new URL(request.url)
    if (url.pathname === "/v1/models") {
      return Response.json({ object: "list", data: [{ id: "fake", object: "model" }] })
    }
    return Response.json({
      id: "chatcmpl-sessions",
      object: "chat.completion",
      created: 0,
      model: "fake",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    })
  },
})

const config = {
  plugins: [{ package: repo }],
  provider: {
    fake: {
      name: "Fake",
      npm: "@ai-sdk/openai-compatible",
      options: { baseURL: `http://127.0.0.1:${String(fake.port)}/v1`, apiKey: "test" },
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

await writeFile(
  join(configDir, "my-opencode-toolkit.json"),
  JSON.stringify({ lang: "en", sessionCleanup: { enabled: false, retentionDays: 30 } }, null, 2),
  "utf8",
)

const dbPath = join(root, "opencode.db")
const env = {
  ...process.env,
  HOME: root,
  OPENCODE_CONFIG_DIR: configDir,
  OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
  OPENCODE_DB: dbPath,
  OPENCODE_DISABLE_FILEWATCHER: "true",
  OPENCODE_DISABLE_MODELS_FETCH: "true",
  OPENCODE_PASSWORD: password,
  XDG_CACHE_HOME: join(root, "cache"),
  XDG_CONFIG_HOME: join(root, "xdg-config"),
  XDG_DATA_HOME: dataDir,
  XDG_STATE_HOME: join(root, "state"),
}

const isWindows = process.platform === "win32"
const opencode = process.env.OPENCODE_BIN ?? (isWindows ? "opencode.cmd" : "opencode")
const server = Bun.spawn(
  isWindows
    ? ["cmd.exe", "/d", "/s", "/c", `${opencode} serve --stdio --port 0 --print-logs`]
    : [opencode, "serve", "--stdio", "--port", "0", "--print-logs"],
  {
    cwd: projectDir,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  },
)

/** 在隔离的 opencode.db 中把指定会话的更新时间戳回拨到过去，用来真实验证 30 天过期清理。 */
function backdateSessionInDb(sessionID, targetMs) {
  const db = new Database(dbPath)
  try {
    const tables = db
      .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%session%'")
      .all()
      .map((row) => String(row.name))
    let updatedRows = 0
    for (const table of tables) {
      const cols = db
        .query(`PRAGMA table_info("${table}")`)
        .all()
        .map((row) => String(row.name))
      if (!cols.includes("id")) continue
      const timeCols = cols.filter((col) => col === "time_updated" || col === "time_created")
      if (timeCols.length === 0) continue
      const setClause = timeCols.map((col) => `"${col}" = ?`).join(", ")
      const stmt = db.query(`UPDATE "${table}" SET ${setClause} WHERE id = ?`)
      const res = stmt.run(...timeCols.map(() => targetMs), sessionID)
      updatedRows += Number(res.changes ?? 0)
    }
    assert.ok(updatedRows > 0, `expected to backdate session ${sessionID} in opencode.db, got 0 rows`)
  } finally {
    db.close()
  }
}

try {
  const reader = server.stdout.getReader()
  const decoder = new TextDecoder()
  let line = ""
  while (!line.includes("\n")) {
    const { value, done } = await reader.read()
    if (done) break
    line += decoder.decode(value)
  }
  const ready = JSON.parse(line.split("\n")[0])
  const port = new URL(ready.url).port
  console.log("isolated server online:", ready.url)

  const api = async (method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        authorization: basic,
        "content-type": "application/json",
        "x-opencode-directory": projectDir,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!response.ok) {
      throw new Error(`${method} ${path} failed: ${String(response.status)} ${await response.text()}`)
    }
    const text = await response.text()
    const json = text.length === 0 ? undefined : JSON.parse(text)
    return json?.output ?? json?.data ?? json
  }

  const rpc = (method, input = {}) => api("POST", `/api/rpc/my-opencode-toolkit/${method}`, { input })

  // 等待插件 RPC 注册完成
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await fetch(`http://127.0.0.1:${port}/api/rpc/my-opencode-toolkit/sessionsList`, {
      method: "POST",
      headers: {
        authorization: basic,
        "content-type": "application/json",
        "x-opencode-directory": projectDir,
      },
      body: JSON.stringify({ input: {} }),
    })
    if (response.ok) break
    const text = await response.text()
    if (!text.includes("rpc.unavailable")) {
      throw new Error(`sessionsList wait failed: ${String(response.status)} ${text}`)
    }
    await Bun.sleep(100)
  }

  // 1. 创建 3 条真实 OpenCode 会话
  const createSession = async (title) => {
    const created = await api("POST", "/api/session", {
      title,
      model: { providerID: "fake", id: "fake" },
    })
    const id = created.id ?? created.sessionID
    assert.ok(typeof id === "string" && id.length > 0, `session id missing for ${title}`)
    return id
  }

  const keepID = await createSession("e2e-keep-fresh")
  const deleteID = await createSession("e2e-delete-single")
  const pruneID = await createSession("e2e-prune-old")

  // 2. 通过插件 sessionsList RPC 查出 3 条真实会话
  const initialList = await rpc("sessionsList", { includeArchived: true })
  assert.equal(initialList.ok, true, "sessionsList must succeed")
  const initialIDs = initialList.sessions.map((s) => s.id)
  assert.ok(initialIDs.includes(keepID), "sessionsList must include keepID")
  assert.ok(initialIDs.includes(deleteID), "sessionsList must include deleteID")
  assert.ok(initialIDs.includes(pruneID), "sessionsList must include pruneID")
  console.log("case 1 passed: sessionsList returned all 3 real sessions")

  // 3. 通过插件 sessionDelete RPC 删除 e2e-delete-single，并用原生 API 双重验证
  const delRes = await rpc("sessionDelete", { sessionID: deleteID })
  assert.equal(delRes.ok, true, `sessionDelete failed: ${JSON.stringify(delRes)}`)

  const afterSingleDelete = await rpc("sessionsList", { includeArchived: true })
  assert.ok(!afterSingleDelete.sessions.some((s) => s.id === deleteID), "deleted session must disappear from sessionsList")
  assert.ok(afterSingleDelete.sessions.some((s) => s.id === keepID), "keepID must remain after single delete")
  assert.ok(afterSingleDelete.sessions.some((s) => s.id === pruneID), "pruneID must remain after single delete")

  const nativeAfterDelete = await api("GET", "/api/session")
  const nativeDeleteList = Array.isArray(nativeAfterDelete) ? nativeAfterDelete : []
  assert.ok(!nativeDeleteList.some((s) => s.id === deleteID), "deleted session must disappear from native GET /api/session")
  console.log("case 2 passed: sessionDelete permanently removed target session from OpenCode")

  // 4. 回拨 e2e-prune-old 时间戳至 45 天前，验证 dryRun 预演与真实 30 天清理
  backdateSessionInDb(pruneID, Date.now() - 45 * DAY_MS)

  const dryRun = await rpc("sessionsPrune", { retentionDays: 30, dryRun: true })
  assert.equal(dryRun.ok, true, "dryRun sessionsPrune must succeed")
  assert.equal(dryRun.matchedCount, 1, `expected dryRun to match 1 expired session, got ${JSON.stringify(dryRun)}`)
  assert.deepEqual(dryRun.deletedIDs, [], "dryRun must not delete any session")

  const pruned = await rpc("sessionsPrune", { retentionDays: 30, dryRun: false })
  assert.equal(pruned.ok, true, `sessionsPrune failed: ${JSON.stringify(pruned)}`)
  assert.equal(pruned.matchedCount, 1)
  assert.deepEqual(pruned.deletedIDs, [pruneID], `expected only pruneID to be deleted, got ${JSON.stringify(pruned)}`)

  const finalList = await rpc("sessionsList", { includeArchived: true })
  assert.ok(!finalList.sessions.some((s) => s.id === pruneID), "pruned session must be gone from sessionsList")
  assert.ok(finalList.sessions.some((s) => s.id === keepID), "fresh session must survive 30d prune")

  const nativeFinal = await api("GET", "/api/session")
  const nativeFinalList = Array.isArray(nativeFinal) ? nativeFinal : []
  assert.ok(!nativeFinalList.some((s) => s.id === pruneID), "pruned session must be gone from native GET /api/session")
  assert.ok(nativeFinalList.some((s) => s.id === keepID), "fresh session must remain in native GET /api/session")
  console.log("case 3 passed: 30-day sessionsPrune removed 45d-old session and preserved fresh session")

  // 5. 验证 sessionCleanup 配置项持久化读写
  const currentSettings = await rpc("settingsGet", {})
  assert.deepEqual(currentSettings.sessionCleanup, {
    enabled: false,
    retentionDays: 30,
    showInSidebar: false,
  })
  const savedSettings = await rpc("settingsSet", {
    ...currentSettings,
    sessionCleanup: { enabled: true, retentionDays: 14, showInSidebar: true },
  })
  assert.deepEqual(savedSettings.sessionCleanup, {
    enabled: true,
    retentionDays: 14,
    showInSidebar: true,
  })
  console.log("case 4 passed: sessionCleanup settings round-trip via RPC")
} finally {
  fake.stop()
  try {
    if (isWindows) {
      Bun.spawnSync(["taskkill", "/PID", String(server.pid), "/T", "/F"], {
        stdout: "ignore",
        stderr: "ignore",
      })
    } else {
      server.kill()
    }
  } catch {}
  await Bun.sleep(400)
  await rm(root, { recursive: true, force: true }).catch(() => undefined)
}
