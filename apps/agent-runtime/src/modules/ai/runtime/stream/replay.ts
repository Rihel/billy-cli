import { encodeAgUiChunk, isRunFinalEvent, type AgUiChunk } from '@repo/shared'
import type { StreamPublisher } from '../../engine/ports.js'
import type { RunRepository } from '../run/run.repository.js'
import type { TimelineRepository } from '../run/timeline.repository.js'
import type { AgentConversationService } from '../conversation/conversation.service.js'
import { loadSnapshotData } from '../run/run-snapshot.service.js'
import { buildRunSnapshot, decodeRecords, openPartChunks } from '../run/run-snapshot.js'
import { coalesceDeltas, resumeSafeChunks } from './stream-resume.js'
import { endSse, type StreamResponseLike } from './stream-response.js'

/** 断线补发的依赖 */
export interface ReplayDeps {
  runs: RunRepository
  conversations: AgentConversationService
  streams: StreamPublisher
  timelines: TimelineRepository
}

/**
 * 断线重连的补发主体（闸门内执行；只发不订阅）。
 *
 * 两条腿：
 * - 快照：`buildRunSnapshot` 只给"已闭合 part"，合并成少量重放块；
 * - 增量：从 `sinceRev`（含）开始，先按 chunk 口径整形（回退到块开头 / 丢孤立 end /
 *   合并相邻增量），再编回 AG-UI 事件。
 *
 * 补发走**一次 pipeline**（1.5 万帧 ~3s → ~56ms），且与实时事件走同一条定向频道；
 * 本请求只发、不订阅（订阅自己会自激，2026-11-15 OOM 的根因）。
 */
export const replayRun = async (
  deps: ReplayDeps,
  run: { id: string; conversationId: string },
  sinceRev: number | undefined,
  response: StreamResponseLike,
): Promise<boolean> => {
  const [snapshotData, records] = await Promise.all([
    loadSnapshotData(deps, run.id),
    deps.streams.readAllEvents(run.id),
  ])
  /**
   * 未裁剪时优先用**事件记录**归约：它能保留 part 的原始 id，同一页面重连时前端按 id
   * 原地更新；裁剪后才改用时间线快照（原始 id 已经丢了，只能按位置合成）。
   */
  const trimmed = (records[0]?.rev ?? 1) > 1
  const { snapshot, replayChunks } = buildRunSnapshot(run.id, records, {
    ...(snapshotData.messageId ? { messageId: snapshotData.messageId } : {}),
    ...(trimmed && snapshotData.parts ? { parts: snapshotData.parts } : {}),
  })

  /**
   * 客户端没报 `sinceRev`（刷新 / 换设备）→ 先给快照再给增量；
   * 报了（例如浏览器自己接着上次的 rev）→ 只补之后的，避免重复。
   */
  const includeSnapshot = sinceRev === undefined || sinceRev <= 0
  const from = includeSnapshot ? snapshot.sinceRev : Math.max(0, Math.floor(sinceRev))
  const tail = records.filter((record) => record.rev >= from)
  /**
   * 正常情况按 `sinceRev` 切片；被裁剪时 `sinceRev` 已经不可信，只补**仍未闭合 part**
   * 的增量（已闭合内容全部在时间线快照里，不能再发一遍）。
   */
  const tailChunks = trimmed
    ? openPartChunks(records)
    : decodeRecords(tail).map((record) => record.chunk)
  const compacted = coalesceDeltas(resumeSafeChunks(tailChunks, 0))

  const ctx = { threadId: run.conversationId, runId: run.id }
  const events: unknown[] = []
  /**
   * **首帧是 `RUN_STARTED`**（手册 §8 坑 11）：客户端据此建运行、拿 runId。
   *
   * `start`（消息身份）紧随其后。前端恢复链路（`useRunRecovery`）已经用快照的
   * `messageId` 建好种子消息，同 id 的 `start` 不会重置 parts —— 所以这里不必再
   * 为旧版 `useChat({ resume: true })` 把 `start` 放到最前面。
   */
  events.push(
    ...encodeAgUiChunk(
      {
        type: 'data-run',
        data: { runId: run.id, conversationId: run.conversationId },
      },
      ctx,
    ),
  )
  events.push(...encodeAgUiChunk({ type: 'start', messageId: snapshot.messageId }, ctx))
  for (const chunk of includeSnapshot ? replayChunks : []) {
    events.push(...encodeAgUiChunk(chunk as AgUiChunk, ctx))
  }
  for (const chunk of compacted) {
    const encoded = encodeAgUiChunk(chunk as AgUiChunk, ctx)
    events.push(...encoded)
    // 结束帧后面的内容不再补：客户端看到 RUN_FINISHED 就收尾了
    if (encoded.some((event) => isRunFinalEvent(event))) break
  }
  /**
   * 解码后的 `finish` 会被编码成 RAW（它也可能只是"模型这一条消息说完了"），
   * 所以运行边界要看**记录里的事件类型**，单独补一帧 `RUN_FINISHED`。
   */
  const endsHere =
    (records.at(-1)?.event as { type?: string } | null | undefined)?.type === 'RUN_FINISHED'
  const lastType = (events.at(-1) as { type?: string } | undefined)?.type
  if (endsHere && lastType !== 'RUN_FINISHED') {
    events.push(...encodeAgUiChunk({ type: '__run_end__' }, ctx))
  }

  await deps.streams.publishEvents(run.id, events)
  // 实时事件继续由「跑 run 的那一侧」发给**新**绑定的 clientId：重连时 `bindClient` 已经把
  // 地址改成新的（存在 Redis 的进度 Hash 里，跨副本也读得到），所以补发完就能收尾。
  endSse(response)
  return true
}
