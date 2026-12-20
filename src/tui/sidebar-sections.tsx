import { For, Show, createSignal, type Accessor, type JSX } from "solid-js"
import type { RGBA } from "@opentui/core"

import type { Messages } from "../i18n/index.ts"
import type { Settings } from "../shared/settings.ts"
import type { PanelData, PanelJob, PanelSubagent, PanelSubagentDetail } from "../shared/rpc.ts"
import { countdownColor, hitRateColor } from "./color.ts"
import { formatAgo, formatCountdown, formatTokens, truncate } from "./format.ts"
import { MAX_VISIBLE_DETAIL_TOOLS, MAX_VISIBLE_SCHEDULES, MAX_VISIBLE_SUBAGENTS, MAX_VISIBLE_TOOLS, capList, moreLabel } from "./layout.ts"

/** 侧栏分区；每个分区注册成独立 slot，由宿主 gap 产生空行。 */
export type SidebarSection = "scheduling" | "tools" | "subagents"

/**
 * 输入：侧栏主体算好的状态与格式化函数。
 * 输出：四个分区共用的视图对象。
 * 预期：分区组件只负责渲染，不持有状态；所有信号仍由 Sidebar 持有。
 */
export type SidebarSectionView = {
  readonly settings: () => Settings
  readonly copy: () => Messages
  readonly now: () => number
  readonly panel: Accessor<PanelData | null>
  readonly schedulingOpen: () => boolean
  readonly toggleScheduling: () => void
  readonly toolsOpen: () => boolean
  readonly toggleTools: () => void
  readonly subagentsOpen: () => boolean
  readonly toggleSubagents: () => void
  readonly expanded: () => ReadonlySet<string>
  readonly details: () => Readonly<Record<string, PanelSubagentDetail | "loading" | "error">>
  readonly jobSchedule: (job: PanelJob) => string
  readonly subagents: () => readonly PanelSubagent[]
  readonly visibleTools: () => readonly { readonly name: string; readonly count: number }[]
  readonly lastTool: () => string | null
  readonly subagentLamps: () => readonly { readonly color: RGBA; readonly breathing: boolean; readonly count: number }[]
  readonly base: () => RGBA
  readonly muted: () => RGBA
  readonly success: () => RGBA
  readonly error: () => RGBA
  readonly lampColor: (color: RGBA, breathing: boolean) => string | RGBA
  readonly subagentStatusColor: (outcome: PanelSubagent["outcome"]) => RGBA
  readonly labelRow: (label: string, value: string, color?: string | RGBA) => JSX.Element
  readonly sectionHeader: (label: string, open: boolean, toggle: () => void, trailing?: JSX.Element) => JSX.Element
  readonly toggleSubagent: (subagent: PanelSubagent) => void
}

/** 输入：侧栏视图；输出：定时任务分区。预期：仅在有定时任务/循环或开启侧栏自动清理倒计时时渲染。 */
export function SchedulingSection(props: { readonly view: SidebarSectionView }) {
  const { settings, copy, panel, schedulingOpen, toggleScheduling, sectionHeader, jobSchedule, muted, base, now } = props.view
  const showJobsOrLoops = () =>
    settings().scheduling.enabled &&
    settings().scheduling.showInSidebar &&
    ((panel()?.jobs.length ?? 0) > 0 || (panel()?.loops.length ?? 0) > 0)
  const showSessionCleanup = () =>
    settings().sessionCleanup.enabled &&
    settings().sessionCleanup.showInSidebar &&
    panel()?.sessionPruneNextAt !== undefined
  return (
          <Show when={showJobsOrLoops() || showSessionCleanup()}>
            <box flexDirection="column" gap={0}>
              {sectionHeader(copy().panel.scheduling, schedulingOpen(), () => {
                toggleScheduling()
              })}
              <Show when={schedulingOpen()}>
                <box paddingLeft={2} flexDirection="column" gap={0}>
                  <Show when={showJobsOrLoops()}>
                    <For each={capList(panel()?.jobs ?? [], MAX_VISIBLE_SCHEDULES).visible}>
                      {(job) => (
                        <box flexDirection="column" gap={0}>
                          <text>
                            <span style={{ fg: muted() }}>⏰ </span>
                            <span style={{ fg: base() }}>{jobSchedule(job)}</span>
                            <span style={{ fg: muted() }}> · {copy().panel.next} </span>
                            <span style={{ fg: countdownColor((job.nextRunAt ?? now()) - now()) }}>
                              {formatCountdown((job.nextRunAt ?? now()) - now())}
                            </span>
                          </text>
                          <text fg={muted()}>{`  ${truncate(job.prompt, 18)}`}</text>
                        </box>
                      )}
                    </For>
                    <Show when={capList(panel()?.jobs ?? [], MAX_VISIBLE_SCHEDULES).hidden > 0}>
                      <text fg={muted()}>{moreLabel(capList(panel()?.jobs ?? [], MAX_VISIBLE_SCHEDULES).hidden, copy().panel.more)}</text>
                    </Show>
                    <For each={capList(panel()?.loops ?? [], MAX_VISIBLE_SCHEDULES).visible}>
                      {(loop) => (
                        <box flexDirection="column" gap={0}>
                          <text>
                            <span style={{ fg: muted() }}>🔁 </span>
                            <span style={{ fg: muted() }}>{copy().panel.next} </span>
                            <span style={{ fg: countdownColor((loop.nextFireAt ?? now()) - now()) }}>
                              {formatCountdown((loop.nextFireAt ?? now()) - now())}
                            </span>
                          </text>
                          <text fg={muted()}>{`  ${truncate(loop.prompt, 18)}`}</text>
                        </box>
                      )}
                    </For>
                    <Show when={capList(panel()?.loops ?? [], MAX_VISIBLE_SCHEDULES).hidden > 0}>
                      <text fg={muted()}>{moreLabel(capList(panel()?.loops ?? [], MAX_VISIBLE_SCHEDULES).hidden, copy().panel.more)}</text>
                    </Show>
                  </Show>
                  <Show when={showSessionCleanup()}>
                    <text>
                      <span style={{ fg: muted() }}>🧹 </span>
                      <span style={{ fg: base() }}>{copy().panel.sessionCleanup}</span>
                      <span style={{ fg: muted() }}> · {copy().panel.next} </span>
                      <span style={{ fg: countdownColor((panel()?.sessionPruneNextAt ?? now()) - now()) }}>
                        {formatCountdown((panel()?.sessionPruneNextAt ?? now()) - now())}
                      </span>
                    </text>
                  </Show>
                </box>
              </Show>
            </box>
          </Show>
  )
}

/** 输入：侧栏视图；输出：工具分区。预期：仅 section 为 tools 且开关开启且有调用记录时渲染。 */
export function ToolsSection(props: { readonly view: SidebarSectionView }) {
  const { settings, copy, toolsOpen, toggleTools, sectionHeader, visibleTools, lastTool, muted, base, success } = props.view
  return (
          <Show
            when={
              settings().sidebar.showTools &&
              visibleTools().length > 0
            }
          >
            <box flexDirection="column" gap={0}>
              {sectionHeader(
                copy().panel.tools,
                toolsOpen(),
                () => {
                  toggleTools()
                },
                <text fg={muted()}>{`(${String(visibleTools().length)})`}</text>,
              )}
              <Show when={toolsOpen()}>
                <box paddingLeft={2} flexDirection="row" flexWrap="wrap" columnGap={1} rowGap={0}>
                  <For each={capList(visibleTools(), MAX_VISIBLE_TOOLS).visible}>
                    {(tool) => (
                      <text flexShrink={0}>
                        <span style={{ fg: base() }}>[{tool.name}]</span>
                        {/* 最近一次被调用的工具，计数用成功绿；其余保持 muted。 */}
                        <span style={{ fg: tool.name === lastTool() ? success() : muted() }}>
                          ({String(tool.count)})
                        </span>
                      </text>
                    )}
                  </For>
                  <Show when={capList(visibleTools(), MAX_VISIBLE_TOOLS).hidden > 0}>
                    <text fg={muted()}>{moreLabel(capList(visibleTools(), MAX_VISIBLE_TOOLS).hidden, copy().panel.more)}</text>
                  </Show>
                </box>
              </Show>
            </box>
          </Show>
  )
}

/** 输入：侧栏视图；输出：子代理分区。预期：仅 section 为 subagents 且开关开启且有子代理时渲染。 */
export function SubagentsSection(props: { readonly view: SidebarSectionView }) {
  const { settings, copy, subagentsOpen, toggleSubagents, sectionHeader, subagents, subagentLamps, lampColor, subagentStatusColor, expanded, details, toggleSubagent, labelRow, base, muted, error, now } = props.view
  return (
          <Show
            when={
              settings().sidebar.showSubagents &&
              subagents().length > 0
            }
          >
            <box flexDirection="column" gap={0}>
              {sectionHeader(
                copy().panel.subagents,
                subagentsOpen(),
                () => {
                  toggleSubagents()
                },
                <box flexDirection="row" gap={0}>
                  <text fg={muted()}>(</text>
                  <For each={subagentLamps()}>
                    {(lamp, index) => (
                      <box flexDirection="row" gap={0}>
                        <Show when={index() > 0}>
                          <text fg={muted()}> </text>
                        </Show>
                        <text fg={lampColor(lamp.color, lamp.breathing)}>●</text>
                        <text fg={muted()}>{` ${String(lamp.count)}`}</text>
                      </box>
                    )}
                  </For>
                  <text fg={muted()}>)</text>
                </box>,
              )}
              <Show when={subagentsOpen()}>
                <box paddingLeft={2} flexDirection="column" gap={0}>
                  <For each={capList(subagents(), MAX_VISIBLE_SUBAGENTS).visible}>
                    {(subagent) => {
                      const open = (): boolean => expanded().has(subagent.id)
                      // 悬停时箭头由主题 muted 提亮为 base，与分区标题同款语义色喵。
                      const [hovered, setHovered] = createSignal(false)
                      return (
                        <box flexDirection="column" gap={0}>
                          <text
                            onMouseUp={() => {
                              toggleSubagent(subagent)
                            }}
                            onMouseOver={() => {
                              setHovered(true)
                            }}
                            onMouseOut={() => {
                              setHovered(false)
                            }}
                          >
                            <span style={{ fg: hovered() ? base() : muted() }}>{open() ? "▼ " : "▶ "}</span>
                            <span
                        style={{
                          fg: lampColor(
                            subagentStatusColor(subagent.outcome),
                            subagent.outcome === undefined,
                          ),
                        }}
                      >
                        ●{" "}
                      </span>
                            <span style={{ fg: base() }}>{truncate(subagent.title, 16)}</span>
                            <span style={{ fg: muted() }}>
                              {" "}
                              · {formatAgo(subagent.updatedAt, now())} {copy().panel.ago}
                            </span>
                          </text>
                          <Show when={open()}>
                            <box paddingLeft={2} flexDirection="column" gap={0}>
                              {labelRow(copy().panel.input, formatTokens(subagent.input))}
                              {labelRow(copy().panel.output, formatTokens(subagent.output))}
                              {labelRow(copy().panel.cached, formatTokens(subagent.cached))}
                              {(() => {
                                const detail = details()[subagent.id]
                                if (detail === undefined || detail === "loading") {
                                  return <text fg={muted()}>{copy().panel.loading}</text>
                                }
                                if (detail === "error") {
                                  return <text fg={error()}>{copy().panel.error}</text>
                                }
                                return (
                                  <box flexDirection="column" gap={0}>
                                    {labelRow(copy().panel.hitRate, `${detail.hitRate.toFixed(2)}%`, hitRateColor(detail.hitRate))}
                                    <Show
                                      when={detail.tools.length > 0}
                                      fallback={<text fg={muted()}>{copy().panel.noTools}</text>}
                                    >
                                      <For each={capList(detail.tools.filter((tool) => tool.count > 0), MAX_VISIBLE_DETAIL_TOOLS).visible}>
                                        {(tool) => labelRow(tool.name, String(tool.count))}
                                      </For>
                                      <Show when={capList(detail.tools.filter((tool) => tool.count > 0), MAX_VISIBLE_DETAIL_TOOLS).hidden > 0}>
                                        <text fg={muted()}>
                                          {moreLabel(capList(detail.tools.filter((tool) => tool.count > 0), MAX_VISIBLE_DETAIL_TOOLS).hidden, copy().panel.more)}
                                        </text>
                                      </Show>
                                    </Show>
                                  </box>
                                )
                              })()}
                            </box>
                          </Show>
                        </box>
                      )
                    }}
                  </For>
                  <Show when={capList(subagents(), MAX_VISIBLE_SUBAGENTS).hidden > 0}>
                    <text fg={muted()}>{moreLabel(capList(subagents(), MAX_VISIBLE_SUBAGENTS).hidden, copy().panel.more)}</text>
                  </Show>
                </box>
              </Show>
            </box>
          </Show>
  )
}
