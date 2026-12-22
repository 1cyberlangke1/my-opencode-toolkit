import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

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

function readAccountId(record: Record<string, unknown>): string | undefined {
  for (const key of ["accountId", "account_id", "chatgptAccountId"]) {
    const value = record[key]
    if (typeof value === "string" && value.trim().length > 0) return value.trim()
  }
  return undefined
}

function normalizeCredType(raw: unknown): StoredProviderCredential["type"] {
  if (raw === "oauth" || raw === "api" || raw === "wellknown") return raw
  return "unknown"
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
 * 输入：可选自定义路径列表。
 * 输出：合并后的已登录凭证表（靠前路径优先）。
 */
export async function readLocalAuthStore(
  paths: readonly string[] = defaultAuthFilePaths(),
): Promise<ReadonlyMap<string, StoredProviderCredential>> {
  const merged = new Map<string, StoredProviderCredential>()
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
