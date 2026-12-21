#!/usr/bin/env bun
/**
 * 并发运行仓库内全部真实 OpenCode E2E 脚本，并输出清晰的逐项耗时与 PASS/FAIL 汇总。
 * 用法：
 *   OPENCODE_BIN=/path/to/opencode bun scripts/run-e2e-all.mjs
 *   E2E_CONCURRENCY=1 OPENCODE_BIN=/path/to/opencode bun scripts/run-e2e-all.mjs
 */

import { readdirSync } from "node:fs"
import { join } from "node:path"

const scriptsDir = join(process.cwd(), "scripts")
const scripts = readdirSync(scriptsDir)
  .filter((name) => name.startsWith("e2e-") && name.endsWith(".mjs"))
  .sort()

const rawConcurrency = Number(process.env["E2E_CONCURRENCY"] ?? "4")
const concurrency = Math.max(
  1,
  Math.min(scripts.length, Number.isFinite(rawConcurrency) && rawConcurrency >= 1 ? Math.floor(rawConcurrency) : 4),
)
const verbose = process.env["E2E_VERBOSE"] === "1"

const wallStart = Date.now()
const results = new Array(scripts.length)
let nextIndex = 0

async function runOne(index) {
  const name = scripts[index]
  const start = Date.now()
  if (concurrency === 1) {
    process.stdout.write(`==> ${name}\n`)
    const proc = Bun.spawn(["bun", join("scripts", name)], {
      cwd: process.cwd(),
      env: process.env,
      stdout: "inherit",
      stderr: "inherit",
    })
    const code = await proc.exited
    const ms = Date.now() - start
    const ok = code === 0
    results[index] = { name, ok, code, ms }
    process.stdout.write(`${ok ? "PASS" : "FAIL"} ${name} (${(ms / 1000).toFixed(1)}s)\n\n`)
    return
  }

  const proc = Bun.spawn(["bun", join("scripts", name)], {
    cwd: process.cwd(),
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  const ms = Date.now() - start
  const ok = code === 0
  results[index] = { name, ok, code, ms }
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name.padEnd(32)} ${(ms / 1000).toFixed(1)}s\n`)
  if (!ok || verbose) {
    if (stdout.trim().length > 0) process.stdout.write(stdout)
    if (stderr.trim().length > 0) process.stderr.write(stderr)
  }
}

process.stdout.write(`Running ${String(scripts.length)} E2E scripts (concurrency=${String(concurrency)})...\n`)
await Promise.all(
  Array.from({ length: concurrency }, async () => {
    while (nextIndex < scripts.length) {
      const idx = nextIndex
      nextIndex += 1
      await runOne(idx)
    }
  }),
)

const wallMs = Date.now() - wallStart
console.log("\n=== E2E SUMMARY ===")
let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? "PASS" : "FAIL"}  ${item.name.padEnd(32)} ${(item.ms / 1000).toFixed(1)}s`)
}
console.log(
  `Total: ${results.length}, Passed: ${results.length - failed}, Failed: ${failed}, Wall: ${(wallMs / 1000).toFixed(1)}s`,
)
process.exit(failed > 0 ? 1 : 0)
