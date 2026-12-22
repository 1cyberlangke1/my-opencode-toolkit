import type { Plugin } from "@opencode/plugin"

import { setBounded } from "./bounded.ts"

/** 会话角色缓存上限；超限时按插入顺序淘汰最旧会话，防止长生命周期进程遗漏 forget 时无限增长。 */
const SESSION_ROLE_CACHE_MAX = 1024

/** 会话角色查询。 */
export type SessionRoles = {
  /** 输入：会话 ID；输出：是否子代理会话。预期：结果缓存，父会话 ID 不会变。 */
  isSubagent(sessionID: string): Promise<boolean>
  /** 输入：会话 ID；输出：无。预期：会话删除后清掉缓存。 */
  forget(sessionID: string): void
}

/**
 * 输入：插件上下文。
 * 输出：带缓存的会话角色查询。
 * 预期：查询失败时按子代理处理（fail-closed）：宁可少给一次工具，也不让子代理拿到主会话能力。
 *       失败不缓存，下次请求重新查。
 */
export function createSessionRoles(ctx: Plugin.Context): SessionRoles {
  const cache = new Map<string, boolean>()
  const epochs = new Map<string, number>()

  return {
    async isSubagent(sessionID) {
      const cached = cache.get(sessionID)
      if (cached !== undefined) return cached

      const startEpoch = epochs.get(sessionID) ?? 0
      const session = await ctx.session.get({ sessionID }).catch(() => undefined)
      if (session === undefined) return true

      const parentID = session.parentID
      const value = typeof parentID === "string" && parentID.length > 0
      if ((epochs.get(sessionID) ?? 0) === startEpoch) {
        setBounded(cache, sessionID, value, SESSION_ROLE_CACHE_MAX)
      }
      return value
    },

    forget(sessionID) {
      cache.delete(sessionID)
      setBounded(epochs, sessionID, (epochs.get(sessionID) ?? 0) + 1, SESSION_ROLE_CACHE_MAX)
    },
  }
}
