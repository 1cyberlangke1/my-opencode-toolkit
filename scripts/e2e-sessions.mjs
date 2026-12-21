#!/usr/bin/env bun
/**
 * 真实端到端测试：验证会话查询、单会话删除与按保留天数批量清理在真实 OpenCode 服务端上完全生效。
 * 用法：bun scripts/e2e-sessions.mjs
 */

import { strict as assert } from "node:assert"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Database } from "bun:sqlite"

import {
  createApiData,
  createFakeOpenAiServer,
  createIsolatedEnv,
  fakeOpenAiConfig,
  openAiJsonResponse,
  startIsolatedOpencodeServer,
} from "./lib/real-server-e2e.mjs"

const DAY_MS = 24 * 60 * 60 * 1000
const repo = process.cwd()
const dirs = await createIsolatedEnv("opencode-tk-e2e-sessions-")

const fake = createFakeOpenAiServer({
  onChat: () =>
    openAiJsonResponse({
      id: "chatcmpl-sessions",
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
})

const config = {
  plugins: [{ package: repo }],
  provider: fakeOpenAiConfig({ port: fake.port, contextLimit: 100_000 }),
}

await writeFile(
  join(dirs.configDir, "my-opencode-toolkit.json"),
  JSON.stringify({ lang: "en", sessionCleanup: { enabled: false, retentionDays: 30 } }, null, 2),
  "utf8",
)

const dbPath = join(dirs.root, "opencode.db")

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

const srv = await startIsolatedOpencodeServer({ dirs, config, fakeServer: fake })
const apiData = createApiData(srv)
const rpc = (method, input = {}) => srv.rpc("my-opencode-toolkit", method, input)

try {
  console.log("isolated server online:", srv.url)
  await srv.waitForRpc("my-opencode-toolkit", "sessionsList")

  const createSession = async (title) => {
    const created = await apiData("POST", "/api/session", {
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

  const initialList = await rpc("sessionsList", { includeArchived: true })
  assert.equal(initialList.ok, true, "sessionsList must succeed")
  const initialIDs = initialList.sessions.map((s) => s.id)
  assert.ok(initialIDs.includes(keepID), "sessionsList must include keepID")
  assert.ok(initialIDs.includes(deleteID), "sessionsList must include deleteID")
  assert.ok(initialIDs.includes(pruneID), "sessionsList must include pruneID")
  console.log("case 1 passed: sessionsList returned all 3 real sessions")

  const delRes = await rpc("sessionDelete", { sessionID: deleteID })
  assert.equal(delRes.ok, true, `sessionDelete failed: ${JSON.stringify(delRes)}`)

  const afterSingleDelete = await rpc("sessionsList", { includeArchived: true })
  assert.ok(!afterSingleDelete.sessions.some((s) => s.id === deleteID), "deleted session must disappear from sessionsList")
  assert.ok(afterSingleDelete.sessions.some((s) => s.id === keepID), "keepID must remain after single delete")
  assert.ok(afterSingleDelete.sessions.some((s) => s.id === pruneID), "pruneID must remain after single delete")

  const nativeAfterDelete = await apiData("GET", "/api/session")
  const nativeDeleteList = Array.isArray(nativeAfterDelete) ? nativeAfterDelete : []
  assert.ok(!nativeDeleteList.some((s) => s.id === deleteID), "deleted session must disappear from native GET /api/session")
  console.log("case 2 passed: sessionDelete permanently removed target session from OpenCode")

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

  const nativeFinal = await apiData("GET", "/api/session")
  const nativeFinalList = Array.isArray(nativeFinal) ? nativeFinal : []
  assert.ok(!nativeFinalList.some((s) => s.id === pruneID), "pruned session must be gone from native GET /api/session")
  assert.ok(nativeFinalList.some((s) => s.id === keepID), "fresh session must remain in native GET /api/session")
  console.log("case 3 passed: 30-day sessionsPrune removed 45d-old session and preserved fresh session")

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
  await srv.cleanup()
}
