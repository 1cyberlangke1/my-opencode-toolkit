import type { Context, DialogSelectOption } from "@opencode/plugin/tui/context"

import type { Messages } from "../i18n/index.ts"
import { DEFAULT_COMMIT_ATTRIBUTION_SETTINGS, type CoauthorRule } from "../shared/coauthor.ts"
import type { Settings } from "../shared/settings.ts"

/** 共同提交作者主菜单条目。 */
type CommitAttributionChoice = "enabled" | "mainEnabled" | "subagentEnabled" | "emailConfig" | "restoreDefaults"

/** 提交邮箱配置子菜单条目。 */
type EmailConfigChoice = "defaultEmail" | "mainTemplate" | "subagentTemplate" | "rules"

/** 单条规则的操作。 */
type RuleAction = "up" | "down" | "keywords" | "email" | "delete"

/** 还原默认值确认。 */
type RestoreChoice = "restore" | "cancel"

/** 共同提交作者子菜单依赖。 */
export type CommitAttributionMenuDeps = {
  readonly context: Context
  readonly settings: () => Settings
  readonly update: (next: Settings) => Promise<void>
  readonly copy: () => Messages
  readonly onOff: (value: boolean) => string
}

/**
 * 输入：用户输入的原始关键词字符串。
 * 输出：去空白、去空项、大小写不敏感去重后的关键词列表。
 * 预期：支持逗号、中文逗号与空白分隔；保留首次出现的大小写。
 */
export function parseRuleKeywords(raw: string): readonly string[] {
  const keywords: string[] = []
  const seen = new Set<string>()
  for (const part of raw.split(/[,，\s]+/)) {
    const keyword = part.trim()
    if (keyword.length === 0) continue
    const lower = keyword.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    keywords.push(keyword)
  }
  return keywords
}

/** 输入：规则；输出：用于菜单显示的关键词串。 */
function formatRuleKeywords(rule: CoauthorRule): string {
  return rule.keywords.join(", ")
}

/** 输入：规则 + 从 0 开始的索引；输出：带优先级序号的规则标题。 */
function formatRuleLabel(rule: CoauthorRule, index: number): string {
  return `${String(index + 1)}. ${formatRuleKeywords(rule)}`
}

/**
 * 输入：菜单依赖。
 * 输出：共同提交作者子菜单函数。
 * 预期：功能开关 / 主代理开关 / 子代理开关 / 提交邮箱配置 / 还原默认值循环编辑，取消逐层返回。
 */
export function createChooseCommitAttribution(deps: CommitAttributionMenuDeps): () => Promise<void> {
  const { context, settings, update, copy, onOff } = deps

  /** 规则管理子菜单：按优先级列出规则，支持上移/下移、添加、编辑关键词/邮箱、删除。 */
  const chooseRules = async (): Promise<void> => {
    for (;;) {
      const current = settings()
      const text = copy()
      const rules = current.commitAttribution.rules
      const options: DialogSelectOption<string>[] = rules.map((rule, index) => ({
        title: formatRuleLabel(rule, index),
        value: `rule:${String(index)}`,
      }))
      options.push({ title: text.menu.commitAttributionRuleAdd, value: "add" })

      const choice = await context.ui.dialog.select<string>({
        title: text.menu.commitAttributionRules,
        options,
      })
      if (choice === undefined) return

      if (choice === "add") {
        const rawKeywords = await context.ui.dialog.prompt({
          title: text.menu.commitAttributionRulePromptKeywords,
        })
        if (rawKeywords === undefined) continue
        const keywords = parseRuleKeywords(rawKeywords)
        if (keywords.length === 0) {
          context.ui.toast.show({ message: text.menu.commitAttributionRuleInvalidKeywords, variant: "warning" })
          continue
        }
        const rawEmail = await context.ui.dialog.prompt({
          title: text.menu.commitAttributionRulePromptEmail,
        })
        if (rawEmail === undefined) continue
        const email = rawEmail.trim()
        if (email.length === 0) {
          context.ui.toast.show({ message: text.menu.commitAttributionRuleInvalidEmail, variant: "warning" })
          continue
        }
        await update({
          ...current,
          commitAttribution: {
            ...current.commitAttribution,
            rules: [...current.commitAttribution.rules, { keywords, email }],
          },
        })
        continue
      }

      const index = Number.parseInt(choice.slice("rule:".length), 10)
      const rule = rules[index]
      if (rule === undefined) continue

      const action = await context.ui.dialog.select<RuleAction>({
        title: `${formatRuleLabel(rule, index)} → ${rule.email}`,
        options: [
          {
            title: text.menu.commitAttributionRuleMoveUp,
            value: "up",
            disabled: index === 0,
          },
          {
            title: text.menu.commitAttributionRuleMoveDown,
            value: "down",
            disabled: index === rules.length - 1,
          },
          { title: text.menu.commitAttributionRuleEditKeywords, value: "keywords" },
          { title: text.menu.commitAttributionRuleEditEmail, value: "email" },
          { title: text.menu.commitAttributionRuleDelete, value: "delete" },
        ],
      })
      if (action === undefined) continue

      if (action === "up" || action === "down") {
        const target = action === "up" ? index - 1 : index + 1
        if (target < 0 || target >= rules.length) continue
        const reordered = [...rules]
        const targetRule = reordered[target]
        if (targetRule === undefined) continue
        reordered[index] = targetRule
        reordered[target] = rule
        await update({
          ...current,
          commitAttribution: {
            ...current.commitAttribution,
            rules: reordered,
          },
        })
        continue
      }

      if (action === "delete") {
        await update({
          ...current,
          commitAttribution: {
            ...current.commitAttribution,
            rules: rules.filter((_, ruleIndex) => ruleIndex !== index),
          },
        })
        continue
      }

      if (action === "keywords") {
        const raw = await context.ui.dialog.prompt({
          title: text.menu.commitAttributionRulePromptKeywords,
          value: formatRuleKeywords(rule),
        })
        if (raw === undefined) continue
        const keywords = parseRuleKeywords(raw)
        if (keywords.length === 0) {
          context.ui.toast.show({ message: text.menu.commitAttributionRuleInvalidKeywords, variant: "warning" })
          continue
        }
        await update({
          ...current,
          commitAttribution: {
            ...current.commitAttribution,
            rules: current.commitAttribution.rules.map((item, ruleIndex) =>
              ruleIndex === index ? { keywords, email: item.email } : item,
            ),
          },
        })
        continue
      }

      const raw = await context.ui.dialog.prompt({
        title: text.menu.commitAttributionRulePromptEmail,
        value: rule.email,
      })
      if (raw === undefined) continue
      const email = raw.trim()
      if (email.length === 0) {
        context.ui.toast.show({ message: text.menu.commitAttributionRuleInvalidEmail, variant: "warning" })
        continue
      }
      await update({
        ...current,
        commitAttribution: {
          ...current.commitAttribution,
          rules: current.commitAttribution.rules.map((item, ruleIndex) =>
            ruleIndex === index ? { keywords: item.keywords, email } : item,
          ),
        },
      })
    }
  }

  /** 提交邮箱配置子菜单：默认邮箱 / 主代理模板 / 子代理模板 / 关键词邮箱规则。 */
  const chooseEmailConfig = async (): Promise<void> => {
    for (;;) {
      const current = settings()
      const text = copy()
      const attribution = current.commitAttribution
      const choice = await context.ui.dialog.select<EmailConfigChoice>({
        title: text.menu.commitAttributionEmailConfig,
        options: [
          {
            title: text.menu.commitAttributionDefaultEmail,
            value: "defaultEmail",
          },
          {
            title: text.menu.commitAttributionMainTemplate,
            value: "mainTemplate",
            footer: attribution.mainTemplate,
          },
          {
            title: text.menu.commitAttributionSubagentTemplate,
            value: "subagentTemplate",
            footer: attribution.subagentTemplate,
          },
          {
            title: text.menu.commitAttributionRules,
            value: "rules",
            footer: String(attribution.rules.length),
          },
        ],
      })
      if (choice === undefined) return

      if (choice === "rules") {
        await chooseRules()
        continue
      }
      if (choice === "defaultEmail") {
        const raw = await context.ui.dialog.prompt({
          title: text.menu.commitAttributionDefaultEmailPrompt,
          value: attribution.defaultEmail,
        })
        if (raw === undefined) continue
        await update({
          ...current,
          commitAttribution: { ...attribution, defaultEmail: raw.trim() },
        })
        continue
      }

      const raw = await context.ui.dialog.prompt({
        title:
          choice === "mainTemplate"
            ? text.menu.commitAttributionMainTemplatePrompt
            : text.menu.commitAttributionSubagentTemplatePrompt,
        value: choice === "mainTemplate" ? attribution.mainTemplate : attribution.subagentTemplate,
      })
      if (raw === undefined) continue
      const trimmed = raw.trim()
      if (trimmed.length === 0) continue
      await update({
        ...current,
        commitAttribution: {
          ...attribution,
          [choice]: trimmed,
        },
      })
    }
  }

  /** 共同提交作者子菜单：功能开关 / 主代理开关 / 子代理开关 / 提交邮箱配置 / 还原默认值。 */
  const chooseCommitAttribution = async (): Promise<void> => {
    for (;;) {
      const current = settings()
      const text = copy()
      const attribution = current.commitAttribution
      const choice = await context.ui.dialog.select<CommitAttributionChoice>({
        title: text.menu.commitAttribution,
        options: [
          {
            title: text.menu.commitAttributionEnabled,
            value: "enabled",
            footer: onOff(attribution.enabled),
          },
          {
            title: text.menu.commitAttributionMainEnabled,
            value: "mainEnabled",
            footer: onOff(attribution.mainEnabled),
          },
          {
            title: text.menu.commitAttributionSubagentEnabled,
            value: "subagentEnabled",
            footer: onOff(attribution.subagentEnabled),
          },
          {
            title: text.menu.commitAttributionEmailConfig,
            value: "emailConfig",
          },
          {
            title: text.menu.commitAttributionRestoreDefaults,
            value: "restoreDefaults",
          },
        ],
      })
      if (choice === undefined) return

      if (choice === "enabled" || choice === "mainEnabled" || choice === "subagentEnabled") {
        await update({
          ...current,
          commitAttribution: { ...attribution, [choice]: !attribution[choice] },
        })
        continue
      }
      if (choice === "emailConfig") {
        await chooseEmailConfig()
        continue
      }

      const confirm = await context.ui.dialog.select<RestoreChoice>({
        title: text.menu.commitAttributionRestoreConfirm,
        options: [
          { title: text.menu.commitAttributionRestoreYes, value: "restore" },
          { title: text.menu.commitAttributionRestoreCancel, value: "cancel" },
        ],
      })
      if (confirm !== "restore") continue
      await update({
        ...current,
        commitAttribution: DEFAULT_COMMIT_ATTRIBUTION_SETTINGS,
      })
      context.ui.toast.show({ message: text.menu.commitAttributionRestored })
    }
  }

  return chooseCommitAttribution
}
