import { access, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

import { asRecord } from "../shared/json.ts"

/** 单个已登录提供商的脱敏凭证视图（仅限服务端内存使用，绝不通过 RPC 发出）。 */
export type StoredProviderCredential = {
  readonly providerID: string
  readonly type: "oauth" | "api" | "wellknown" | "unknown"
  readonly token: string
  readonly accountId?: string
}

/** 输入：环境变量（可选）；输出：OpenCode 本地 `auth.json` 候选路径（高优先在前）。 */
export function defaultAuthFilePaths(env: Readonly<Record<string, string | undefined>> = process.env): readonly string[] {
  const candidates: string[] = []
  const xdgData = env["XDG_DATA_HOME"]?.trim()
  if (xdgData !== undefined && xdgData.length > 0) {
    candidates.push(join(xdgData, "opencode", "auth.json"))
  }
  const rawHome = env["HOME"]?.trim() ?? ""
  const rawProfile = env["USERPROFILE"]?.trim() ?? ""
  const home = rawHome.length > 0 ? rawHome : rawProfile.length > 0 ? rawProfile : homedir()
  if (home.length > 0) {
    candidates.push(join(home, ".local", "share", "opencode", "auth.json"))
  }
  const localAppData = env["LOCALAPPDATA"]?.trim()
  if (localAppData !== undefined && localAppData.length > 0) {
    candidates.push(join(localAppData, "opencode", "auth.json"))
  }
  return [...new Set(candidates)]
}

function readToken(record: Record<string, unknown>): string {
  for (const key of ["access", "accessToken", "access_token", "token", "key", "apiKey"]) {
    const value = record[key]
    if (typeof value === "string" && value.trim().length > 0) return value.trim()
  }
  return ""
}

/** OpenCode v2 `opencode.db` `credential` 表的最小行投影。 */
export type CredentialRow = {
  readonly integration_id: string
  readonly value: string
  readonly active: number | null
  readonly time_updated?: number | null
}

function readAccountId(record: Record<string, unknown>): string | undefined {
  for (const key of ["accountId", "account_id", "chatgptAccountId"]) {
    const value = record[key]
    if (typeof value === "string" && value.trim().length > 0) return value.trim()
  }
  const metadata = asRecord(record["metadata"])
  if (metadata !== undefined) {
    for (const key of ["accountId", "account_id", "chatgptAccountId"]) {
      const value = metadata[key]
      if (typeof value === "string" && value.trim().length > 0) return value.trim()
    }
  }
  return undefined
}

function normalizeCredType(raw: unknown): StoredProviderCredential["type"] {
  if (raw === "key" || raw === "api") return "api"
  if (raw === "oauth" || raw === "wellknown") return raw
  return "unknown"
}

/**
 * 输入：OpenCode v2 `opencode.db` `credential` 表查询行。
 * 输出：按 `integration_id` 归一化后的活跃凭证映射。
 * 预期：跳过 `active === 0` 的停用凭证；同一提供商优先取 `active === 1`，其次 `active === null`，同级按 `time_updated` 降序。
 */
export function parseCredentialRows(
  rows: readonly CredentialRow[],
): ReadonlyMap<string, StoredProviderCredential> {
  const best = new Map<
    string,
    { readonly cred: StoredProviderCredential; readonly priority: number; readonly updatedAt: number }
  >()

  for (const row of rows) {
    if (row.active === 0) continue
    const providerID = row.integration_id.trim().toLowerCase()
    if (providerID.length === 0) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(row.value)
    } catch {
      continue
    }
    const rec = asRecord(parsed)
    if (rec === undefined) continue
    const token = readToken(rec)
    if (token.length === 0) continue
    const priority = row.active === 1 ? 2 : 1
    const updatedAt = typeof row.time_updated === "number" && Number.isFinite(row.time_updated) ? row.time_updated : 0
    const prev = best.get(providerID)
    if (prev !== undefined && (prev.priority > priority || (prev.priority === priority && prev.updatedAt >= updatedAt))) {
      continue
    }
    const accountId = readAccountId(rec)
    best.set(providerID, {
      priority,
      updatedAt,
      cred: {
        providerID,
        type: normalizeCredType(rec["type"]),
        token,
        ...(accountId === undefined ? {} : { accountId }),
      },
    })
  }

  const map = new Map<string, StoredProviderCredential>()
  for (const [key, entry] of best) {
    map.set(key, entry.cred)
  }
  return map
}

type BunSqliteLike = {
  readonly Database: new (
    path: string,
    options?: { readonly readonly?: boolean },
  ) => {
    query(sql: string): { all(): unknown[] }
    close(): void
  }
}

async function readSqliteCredentials(dbPath: string): Promise<ReadonlyMap<string, StoredProviderCredential>> {
  try {
    await access(dbPath)
  } catch {
    return new Map()
  }
  let mod: BunSqliteLike
  try {
    const specifier = "bun:sqlite"
    mod = (await import(specifier)) as BunSqliteLike
  } catch {
    return new Map()
  }
  let db: InstanceType<BunSqliteLike["Database"]> | undefined
  try {
    db = new mod.Database(dbPath, { readonly: true })
    const rawRows = db
      .query("SELECT integration_id, value, active, time_updated FROM credential")
      .all()
    const rows: CredentialRow[] = []
    for (const item of rawRows) {
      const rec = asRecord(item)
      if (rec === undefined) continue
      const integrationId = rec["integration_id"]
      const value = rec["value"]
      const active = rec["active"]
      const timeUpdated = rec["time_updated"]
      if (typeof integrationId !== "string" || typeof value !== "string") continue
      rows.push({
        integration_id: integrationId,
        value,
        active: typeof active === "number" ? active : null,
        time_updated: typeof timeUpdated === "number" ? timeUpdated : null,
      })
    }
    return parseCredentialRows(rows)
  } catch {
    return new Map()
  } finally {
    try {
      db?.close()
    } catch {
      // 忽略关闭异常
    }
  }
}

/**
 * 输入：`auth.json` 文本内容。
 * 输出：解析出的凭证映射（key 为小写 providerID）。
 * 预期：兼容 OpenCode v1/v2 `auth.json` 结构；非法 JSON 或缺失 token 的项静默跳过。
 */
export function parseAuthJson(content: string): ReadonlyMap<string, StoredProviderCredential> {
  const map = new Map<string, StoredProviderCredential>()
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    return map
  }
  const root = asRecord(parsed)
  if (root === undefined) return map

  for (const [rawKey, rawValue] of Object.entries(root)) {
    const providerID = rawKey.trim().toLowerCase()
    if (providerID.length === 0) continue
    const rec = asRecord(rawValue)
    if (rec === undefined) continue
    const token = readToken(rec)
    if (token.length === 0) continue
    const accountId = readAccountId(rec)
    map.set(providerID, {
      providerID,
      type: normalizeCredType(rec["type"]),
      token,
      ...(accountId === undefined ? {} : { accountId }),
    })
  }
  return map
}

/**
 * 输入：可选自定义 `auth.json` 路径列表。
 * 输出：合并后的已登录凭证表（同目录 `opencode.db` 活跃凭证优先，`auth.json` 兜底，靠前路径优先）。
 */
export async function readLocalAuthStore(
  paths: readonly string[] = defaultAuthFilePaths(),
): Promise<ReadonlyMap<string, StoredProviderCredential>> {
  const merged = new Map<string, StoredProviderCredential>()
  const dbPaths = [...new Set(paths.map((filePath) => join(dirname(filePath), "opencode.db")))]
  for (const dbPath of dbPaths) {
    for (const [key, cred] of await readSqliteCredentials(dbPath)) {
      if (!merged.has(key)) merged.set(key, cred)
    }
  }
  for (const filePath of paths) {
    let text: string
    try {
      text = await readFile(filePath, "utf8")
    } catch {
      continue
    }
    for (const [key, cred] of parseAuthJson(text)) {
      if (!merged.has(key)) merged.set(key, cred)
    }
  }
  return merged
}
