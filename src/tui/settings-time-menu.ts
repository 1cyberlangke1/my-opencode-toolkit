import type { Context } from "@opencode/plugin/tui/context"

import type { Messages } from "../i18n/index.ts"
import type { Settings } from "../shared/settings.ts"
import { formatIntervalSeconds, parseIntervalSeconds } from "./format.ts"

/** 时间感知子菜单条目。 */
type TimeChoice = "enabled" | "mode" | "interval" | "format" | "timezone"

/** 时间子菜单依赖。 */
export type TimeMenuDeps = {
  readonly context: Context
  readonly settings: () => Settings
  readonly update: (next: Settings) => Promise<void>
  readonly copy: () => Messages
  readonly onOff: (value: boolean) => string
}

/**
 * 输入：菜单依赖。
 * 输出：时间感知子菜单函数。
 * 预期：开关 / 间隔步数 / 格式模板 / 时区四项循环编辑，取消即返回。
 */
export function createChooseTime(deps: TimeMenuDeps): () => Promise<void> {
  const { context, settings, update, copy, onOff } = deps

    /** 时间感知子菜单：开关 / 间隔步数 / 格式模板 / 时区。 */
    const chooseTime = async (): Promise<void> => {
      for (;;) {
        const current = settings()
        const text = copy()
        const modeLabel =
          current.time.mode === "interval" ? text.menu.timeModeInterval : text.menu.timeModeSteps
        const intervalFooter =
          current.time.mode === "interval"
            ? formatIntervalSeconds(current.time.intervalSeconds)
            : text.menu.timeStepsSuffix(current.time.intervalSteps)

        const choice = await context.ui.dialog.select<TimeChoice>({
          title: text.menu.time,
          options: [
            { title: text.menu.timeEnabled, value: "enabled", footer: onOff(current.time.enabled) },
            { title: text.menu.timeMode, value: "mode", footer: modeLabel },
            { title: text.menu.timeInterval, value: "interval", footer: intervalFooter },
            { title: text.menu.timeFormat, value: "format", footer: current.time.format },
            {
              title: text.menu.timeTimezone,
              value: "timezone",
              footer: current.time.timezone.length > 0 ? current.time.timezone : text.menu.auto,
            },
          ],
        })
        if (choice === undefined) return
        if (choice === "enabled") {
          await update({
            ...current,
            time: { ...current.time, enabled: !current.time.enabled },
          })
          continue
        }
        if (choice === "mode") {
          const nextMode = await context.ui.dialog.select<"interval" | "steps">({
            title: text.menu.timeMode,
            options: [
              { title: text.menu.timeModeInterval, value: "interval" },
              { title: text.menu.timeModeSteps, value: "steps" },
            ],
          })
          if (nextMode === undefined) continue
          await update({ ...current, time: { ...current.time, mode: nextMode } })
          continue
        }
        if (choice === "interval") {
          if (current.time.mode === "interval") {
            const raw = await context.ui.dialog.prompt({
              title: text.menu.timeIntervalPromptSeconds,
              value: formatIntervalSeconds(current.time.intervalSeconds),
            })
            if (raw === undefined) continue
            const parsed = parseIntervalSeconds(raw)
            if (parsed === undefined) {
              context.ui.toast.show({
                message: text.menu.timeInvalidIntervalSeconds,
                variant: "warning",
              })
              continue
            }
            await update({ ...current, time: { ...current.time, intervalSeconds: parsed } })
            continue
          }

          const raw = await context.ui.dialog.prompt({
            title: text.menu.timeIntervalPromptSteps,
            value: String(current.time.intervalSteps),
          })
          if (raw === undefined) continue
          const parsed = Number.parseInt(raw, 10)
          if (!Number.isFinite(parsed) || parsed < 1 || String(parsed) !== raw.trim()) {
            context.ui.toast.show({ message: text.menu.timeInvalidInterval, variant: "warning" })
            continue
          }
          await update({ ...current, time: { ...current.time, intervalSteps: parsed } })
          continue
        }
        if (choice === "format") {
          const raw = await context.ui.dialog.prompt({
            title: text.menu.timeFormatPrompt,
            value: current.time.format,
          })
          if (raw === undefined || raw.trim().length === 0) continue
          await update({ ...current, time: { ...current.time, format: raw.trim() } })
          continue
        }
        const raw = await context.ui.dialog.prompt({
          title: text.menu.timeTimezonePrompt,
          value: current.time.timezone,
        })
        if (raw === undefined) continue
        const trimmed = raw.trim()
        if (trimmed.length === 0) {
          await update({ ...current, time: { ...current.time, timezone: "" } })
          continue
        }
        try {
          new Intl.DateTimeFormat("en-US", { timeZone: trimmed })
        } catch {
          context.ui.toast.show({ message: text.menu.timeInvalidTimezone, variant: "warning" })
          continue
        }
        await update({ ...current, time: { ...current.time, timezone: trimmed } })
      }
    }
  return chooseTime
}
