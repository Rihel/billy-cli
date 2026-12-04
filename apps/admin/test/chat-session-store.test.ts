import { describe, expect, it, vi } from 'vitest'
import type { UIMessage } from 'ai'
import type { AgentRunModel } from '@repo/shared'
import {
  ChatSessionStore,
  toMessageState,
} from '../src/app/(app)/(standalone)/main/ai/chat/chat-session.ts'
import { markTransientChunks } from '../src/app/(app)/(standalone)/main/ai/chat/chat-transport.ts'
import type { ChatUnit } from '../src/app/(app)/(standalone)/main/ai/chat/chat-session.ts'

/**
 * 会话渲染状态：**按 part 的 type 增量归约**。
 *
 * 要钉住的就三条：
 * 1. 一条消息的渲染单元数只跟"可见块"有关，跟流有多长无关（子助手增量折叠进正文，不产生单元）；
 * 2. 归约是幂等的 —— 流式 part 原位更新时"从尾部重放一遍"不会重复追加内容；
 * 3. 委派 / 计划 / 问答这几个"同一件事只画一张卡"的去重规则仍然成立。
 */

const message = (parts: unknown[]): UIMessage =>
  ({ id: 'm1', role: 'assistant', parts }) as unknown as UIMessage

const unitsOf = (store: ChatSessionStore): ChatUnit[] =>
  store.getSnapshot().messages[0]?.units ?? []

const textOf = (store: ChatSessionStore): string =>
  unitsOf(store)
    .filter((unit) => unit.kind === 'text')
    .map((unit) => (unit as { text: string }).text)
    .join('')

describe('ChatSessionStore：按 type 归约', () => {
  it('流式文本在原位更新时覆盖同一个单元，不会每帧多出一个块', () => {
    const store = new ChatSessionStore()
    store.sync([message([{ type: 'text', text: '你', state: 'streaming' }])])
    expect(unitsOf(store)).toHaveLength(1)

    store.sync([message([{ type: 'text', text: '你好呀', state: 'streaming' }])])
    expect(unitsOf(store)).toHaveLength(1)
    expect(textOf(store)).toBe('你好呀')
  })

  it('子助手增量折叠进聚合正文：一万块增量仍然只有一个单元', () => {
    const store = new ChatSessionStore()
    const parts: unknown[] = [
      {
        type: 'data-sub-agent',
        id: 'sub1',
        data: { runId: 'sub1', name: '调研', status: 'running' },
      },
    ]
    for (let index = 0; index < 500; index += 1) {
      parts.push({
        type: 'data-sub-agent-delta',
        data: { runId: 'sub1', kind: 'text', text: '字' },
      })
    }
    store.sync([message(parts)])

    const units = unitsOf(store)
    expect(units).toHaveLength(1)
    expect(units[0]).toMatchObject({ kind: 'sub-agent', runId: 'sub1' })
    expect((units[0] as { snapshot: { text: string } }).snapshot.text).toHaveLength(500)
  })

  it('尾部重放幂等：同样的 parts 再同步一遍，文本与子助手正文都不会翻倍', () => {
    const store = new ChatSessionStore()
    const parts = [
      { type: 'text', text: '答案', state: 'done' },
      { type: 'data-sub-agent', id: 'sub1', data: { runId: 'sub1', name: '调研' } },
      { type: 'data-sub-agent-delta', data: { runId: 'sub1', kind: 'text', text: '正文' } },
    ]
    store.sync([message(parts)])
    store.sync([message(parts)])

    expect(textOf(store)).toBe('答案')
    const subAgent = unitsOf(store).find((unit) => unit.kind === 'sub-agent')
    expect((subAgent as { snapshot: { text: string } }).snapshot.text).toBe('正文')
  })

  it('委派类工具卡被标记 delegated（同一件事只画一张卡），工具事件仍留在卡上', () => {
    const store = new ChatSessionStore()
    store.sync([
      message([
        {
          type: 'dynamic-tool',
          toolName: 'run-sub-agent',
          toolCallId: 'call_1',
          state: 'output-available',
          input: { task: '调研' },
        },
        {
          type: 'data-sub-agent',
          id: 'sub1',
          data: { runId: 'sub1', toolCallId: 'call_1', name: '调研' },
        },
      ]),
    ])

    const tool = unitsOf(store).find((unit) => unit.kind === 'tool')
    expect(tool).toMatchObject({ kind: 'tool', delegated: true })
    expect(unitsOf(store).some((unit) => unit.kind === 'sub-agent')).toBe(true)
  })

  it('问题工具默认隐藏；报错时露出原始卡', () => {
    const store = new ChatSessionStore()
    store.sync([
      message([
        {
          type: 'dynamic-tool',
          toolName: 'ask-user-questions',
          toolCallId: 'q1',
          state: 'input-available',
        },
      ]),
    ])
    expect(unitsOf(store).find((unit) => unit.kind === 'tool')).toMatchObject({ hidden: true })

    const failed = new ChatSessionStore()
    failed.sync([
      message([
        {
          type: 'dynamic-tool',
          toolName: 'ask-user-questions',
          toolCallId: 'q2',
          state: 'output-error',
          errorText: '炸了',
        },
      ]),
    ])
    expect(unitsOf(failed).find((unit) => unit.kind === 'tool')).toMatchObject({ hidden: false })
  })

  it('工具事件：能对上工具卡的并进卡里，对不上的独立成卡', () => {
    const store = new ChatSessionStore()
    store.sync([
      message([
        {
          type: 'dynamic-tool',
          toolName: 'web-search',
          toolCallId: 'c1',
          state: 'input-available',
        },
        {
          type: 'data-tool-event',
          data: {
            toolKey: 'web-search',
            toolCallId: 'c1',
            event: 'progress',
            eventTitle: '进度',
            mode: 'stream',
            seq: 0,
            payload: { step: 0 },
            agentKey: null,
          },
        },
        {
          type: 'data-tool-event',
          data: {
            toolKey: 'web-search',
            toolCallId: 'c-missing',
            event: 'progress',
            eventTitle: '进度',
            mode: 'stream',
            seq: 1,
            payload: { step: 1 },
            agentKey: null,
          },
        },
      ]),
    ])

    const units = unitsOf(store)
    expect(units.find((unit) => unit.kind === 'tool')).toMatchObject({
      kind: 'tool',
      events: [{ data: { toolCallId: 'c1', event: 'progress', seq: 0 } }],
    })
    expect(units.filter((unit) => unit.kind === 'event')).toHaveLength(1)
  })

  it('问题卡与用量各自成一个单元 / 字段', () => {
    const store = new ChatSessionStore()
    store.sync([
      message([
        {
          type: 'data-tool-call-suspended',
          data: {
            toolCallId: 'q1',
            toolName: 'ask-user-questions',
            suspendPayload: { questions: [] },
          },
        },
        { type: 'data-run-usage', data: { runId: 'r1', usage: { inputTokens: 1 }, stepCount: 2 } },
        // 轮内实时块（每步一条）：与收尾块同一个形状，只更新用量，**不能**多出"未识别片段"单元
        { type: 'data-step-usage', data: { runId: 'r1', usage: { inputTokens: 5 }, stepCount: 3 } },
      ]),
    ])

    expect(unitsOf(store).find((unit) => unit.kind === 'question')).toBeTruthy()
    // 只有问题卡一个单元（用量块不占位）
    expect(unitsOf(store)).toHaveLength(1)
    expect(store.getSnapshot().messages[0]?.usage).toMatchObject({ inputTokens: 5 })
  })

  it('续传重放（parts 变短）时整条重建，不残留旧内容', () => {
    const store = new ChatSessionStore()
    store.sync([
      message([
        { type: 'text', text: '旧内容' },
        { type: 'text', text: '旧尾' },
      ]),
    ])
    store.sync([message([{ type: 'text', text: '重放的第一段' }])])

    expect(textOf(store)).toBe('重放的第一段')
  })

  it('内容没变时同步不换状态对象（行级 memo 才不会每帧失效）', () => {
    const store = new ChatSessionStore()
    const parts = [{ type: 'text', text: '答案', state: 'done' }]
    store.sync([message(parts)])
    const first = store.getSnapshot().messages[0]!
    // 新的 messages 数组 / 新的消息对象，但 parts 内容没变
    store.sync([message(parts)])
    expect(store.getSnapshot().messages[0]).toBe(first)
  })

  it('用户消息的发送时间从 metadata.sentAt 读（历史用 metadata.createdAt）', () => {
    const live = toMessageState({
      ...message([{ type: 'text', text: '问一句' }]),
      role: 'user',
      metadata: { sentAt: '2026-12-04T02:50:00.000Z' },
    })
    expect(live.createdAt).toBe('2026-12-04T02:50:00.000Z')

    const history = toMessageState({
      ...message([{ type: 'text', text: '历史里的问句' }]),
      role: 'user',
      metadata: { createdAt: '2026-12-04T02:40:00.000Z' },
    })
    expect(history.createdAt).toBe('2026-12-04T02:40:00.000Z')
  })

  it('没有 metadata 时时间为 null（不编造时间）', () => {
    expect(toMessageState(message([{ type: 'text', text: '没时间' }])).createdAt).toBeNull()
  })

  it('收尾用量块同时落下收尾时间与模型（消息底部的时间与「提供方 / 模型」靠它）', () => {
    const state = toMessageState(
      message([
        {
          type: 'data-run-usage',
          data: {
            runId: 'r1',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            modelRef: 'deepseek-account/deepseek-flash',
            finishedAt: '2026-12-04T02:52:00.000Z',
          },
        },
      ]),
    )
    expect(state.finishedAt).toBe('2026-12-04T02:52:00.000Z')
    expect(state.modelRef).toBe('deepseek-account/deepseek-flash')
  })

  it('终态块（usage 为 null，失败 / 取消轮）也把收尾时间落下来，且不把用量覆盖成 null', () => {
    const state = toMessageState(
      message([
        {
          type: 'data-run-usage',
          data: { runId: 'r1', usage: { inputTokens: 10, totalTokens: 10 } },
        },
        {
          type: 'data-run-usage',
          data: { runId: 'r1', usage: null, finishedAt: '2026-12-04T03:00:00.000Z' },
        },
      ]),
    )
    expect(state.finishedAt).toBe('2026-12-04T03:00:00.000Z')
    // usage 为 null 时不覆盖上一步的用量（否则气泡里的数会凭空消失）
    expect(state.usage).toMatchObject({ inputTokens: 10, totalTokens: 10 })
  })

  it('历史块只有 usage 里的 modelRef 时也认（收尾把模型写进了 usage）', () => {
    const state = toMessageState(
      message([
        {
          type: 'data-run-usage',
          data: {
            runId: 'r1',
            usage: { totalTokens: 15, modelRef: 'openai-account/gpt-5' },
            finishedAt: null,
          },
        },
      ]),
    )
    expect(state.modelRef).toBe('openai-account/gpt-5')
    expect(state.finishedAt).toBeNull()
  })

  it('toMessageState 与 store 归约出同一份单元（右栏历史视图复用同一套映射）', () => {
    const state = toMessageState(message([{ type: 'text', text: '历史正文', state: 'done' }]))
    expect(state.units).toHaveLength(1)
    expect(state.units[0]).toMatchObject({ kind: 'text', text: '历史正文' })
  })
})

describe('ChatSessionStore：实时数据（onData）', () => {
  it('状态块与增量块聚合成一份当前值；新一轮开始时清空', () => {
    vi.useFakeTimers()
    const store = new ChatSessionStore()
    store.applyChunk({
      type: 'data-sub-agent',
      data: { runId: 's1', name: '调研线', status: 'running' },
    })
    store.applyChunk({
      type: 'data-sub-agent-delta',
      data: { runId: 's1', kind: 'reasoning', text: '想' },
    })
    store.applyChunk({
      type: 'data-sub-agent-delta',
      data: { runId: 's1', kind: 'text', text: '正文' },
    })
    vi.advanceTimersByTime(150)

    const live = store.getSnapshot().live[0]!
    expect(live).toMatchObject({
      runId: 's1',
      name: '调研线',
      status: 'running',
      text: '正文',
      reasoning: '想',
    })
    expect(store.hasActiveSubAgent()).toBe(true)

    store.applyChunk({ type: 'data-run', data: { runId: 'r2' } })
    vi.advanceTimersByTime(150)
    expect(store.getSnapshot().live).toHaveLength(0)
    expect(store.hasActiveSubAgent()).toBe(false)
    vi.useRealTimers()
  })
})

describe('消息中间的 part 被改写（答案提交 / 问题卡转只读）', () => {
  it('从第一个引用变了的 part 起重放：中间的挂起块改动同步得到', () => {
    const store = new ChatSessionStore()
    const suspended = {
      type: 'data-tool-call-suspended',
      data: {
        toolCallId: 'call_1',
        runId: 'run_1',
        resumed: false,
        suspendPayload: { questions: [{ id: 'q1', type: 'single', title: '多久了' }] },
      },
    }
    store.sync([
      message([
        { type: 'text', text: '先问几个问题' },
        suspended,
        { type: 'text', text: '然后继续' },
      ]),
    ])
    expect(unitsOf(store).map((unit) => unit.kind)).toEqual(['text', 'question', 'text'])

    // 提交答案：同一位置换成 resumed: true（part 引用变了、parts 长度不变）
    store.sync([
      message([
        { type: 'text', text: '先问几个问题' },
        {
          ...suspended,
          data: { ...suspended.data, resumed: true, answers: [{ id: 'q1', value: '一周内' }] },
        },
        { type: 'text', text: '然后继续' },
      ]),
    ])

    const question = unitsOf(store).find((unit) => unit.kind === 'question') as {
      data: { resumed?: boolean; answers?: unknown }
    }
    expect(question.data.resumed).toBe(true)
    expect(question.data.answers).toEqual([{ id: 'q1', value: '一周内' }])
    // 相邻的两个文本单元不受影响
    expect(textOf(store)).toBe('先问几个问题然后继续')
  })

  it('parts 没变的重复同步不换状态对象（行级 memo 的前提）', () => {
    const store = new ChatSessionStore()
    const parts = [{ type: 'text', text: '答案' }]
    store.sync([message(parts)])
    const before = store.getSnapshot().messages[0]
    store.sync([message(parts)])
    expect(store.getSnapshot().messages[0]).toBe(before)
  })
})

describe('markTransientChunks（逐帧增量不落 part）', () => {
  const collect = async (chunks: unknown[]): Promise<unknown[]> => {
    const input = new ReadableStream<unknown>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk)
        controller.close()
      },
    })
    const output = markTransientChunks(input as never)
    const result: unknown[] = []
    const reader = output.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      result.push(value)
    }
    return result
  }

  it('只给逐帧增量 / 排队应答打 transient，其余块原样通过', async () => {
    const out = await collect([
      { type: 'data-sub-agent-delta', data: { runId: 's1', text: '字' } },
      { type: 'data-sub-agent', id: 's1', data: { runId: 's1' } },
      { type: 'data-queue', data: { queued: true } },
      { type: 'text-delta', id: 't1', delta: '正文' },
    ])

    expect(out[0]).toMatchObject({ type: 'data-sub-agent-delta', transient: true })
    expect((out[1] as { transient?: boolean }).transient).toBeUndefined()
    // 排队应答必须 transient：否则会多出一条"（空消息）"气泡
    expect(out[2]).toMatchObject({ type: 'data-queue', transient: true })
    expect((out[3] as { transient?: boolean }).transient).toBeUndefined()
  })

  it('子 agent 完成系统卡按 subRunId 归并成一个单元；排队应答不产生未知片段', () => {
    const store = new ChatSessionStore()
    store.sync([
      message([
        {
          type: 'data-subagent-completed',
          id: 'sub_run_1',
          data: {
            status: 'subagent_completed',
            subAgentId: 'sub_conv_1',
            subRunId: 'sub_run_1',
            name: '待办统计',
            childStatus: 'succeeded',
            summary: '共 3 条待办',
            error: null,
          },
        },
        { type: 'data-queue', data: { queued: true, message: '已排队' } },
      ]),
    ])

    const units = unitsOf(store)
    expect(units).toHaveLength(1)
    expect(units[0]).toMatchObject({
      kind: 'notice',
      key: 'notice-sub_run_1',
      data: { name: '待办统计', childStatus: 'succeeded' },
    })
  })
})

describe('ChatSessionStore：子 run 的库内终态', () => {
  const runOf = (partial: Record<string, unknown>): AgentRunModel =>
    ({
      id: 's1',
      conversationId: 'sub_conv',
      parentRunId: 'r1',
      depth: 1,
      toolCallId: 'call_1',
      agentKey: 'sub:商业化',
      triggeredBy: 'user_1',
      requestId: null,
      status: 'succeeded',
      recoveryCount: 0,
      errorCode: null,
      errorStage: null,
      errorMessage: null,
      durationMs: 84_800,
      firstTokenMs: 100,
      stepCount: 6,
      toolCallCount: 4,
      usage: { totalTokens: 1234 },
      ...partial,
    }) as unknown as AgentRunModel

  /**
   * 用户报障（2026-11-15）：子助手都跑完了，卡片还是「进行中 0 步 / 0 次工具」。
   * 终态以库里的子 run 为准，且**跨轮成立**（唤醒轮清空实时数据后不能退回起跑快照）。
   */
  it('实时清空（新一轮）后仍按库内终态显示，且不再算"在跑"', () => {
    vi.useFakeTimers()
    const store = new ChatSessionStore()
    store.applyChunk({
      type: 'data-sub-agent',
      data: { runId: 's1', name: '商业化', status: 'running' },
    })
    vi.advanceTimersByTime(150)
    expect(store.getSnapshot().liveById.get('s1')?.status).toBe('running')

    store.applyRunStates([runOf({})])
    expect(store.getSnapshot().liveById.get('s1')).toMatchObject({
      name: '商业化',
      status: 'succeeded',
      stepCount: 6,
      toolCallCount: 4,
      durationMs: 84_800,
    })

    // 子助手完成触发唤醒轮：新一轮清空实时数据，但终态是跨轮成立的事实
    store.applyChunk({ type: 'data-run', data: { runId: 'r2' } })
    vi.advanceTimersByTime(150)
    expect(store.getSnapshot().liveById.get('s1')).toMatchObject({
      status: 'succeeded',
      stepCount: 6,
    })
    expect(store.hasActiveSubAgent()).toBe(false)
    vi.useRealTimers()
  })

  it('已终态子 run id 跨轮保留，集合引用只在终态成员变化时换', () => {
    vi.useFakeTimers()
    const store = new ChatSessionStore()
    expect(store.settledSubAgentRunIds().size).toBe(0)

    store.applyChunk({
      type: 'data-sub-agent',
      data: { runId: 's1', name: '商业化', status: 'running' },
    })
    vi.advanceTimersByTime(150)
    store.applyRunStates([runOf({})])
    const settled = store.settledSubAgentRunIds()
    expect([...settled]).toEqual(['s1'])

    // 唤醒轮清空实时数据：已终态集合是跨轮成立的事实，引用也不该换
    store.applyChunk({ type: 'data-run', data: { runId: 'r2' } })
    vi.advanceTimersByTime(150)
    expect(store.settledSubAgentRunIds()).toBe(settled)

    // 实时窗里来了别的子助手增量：终态成员没变 → 引用不换（会话页不跟着 100ms 重渲染）
    store.applyChunk({
      type: 'data-sub-agent',
      data: { runId: 's2', name: '另一个', status: 'running' },
    })
    vi.advanceTimersByTime(150)
    expect(store.settledSubAgentRunIds()).toBe(settled)

    // 新子 run 也终态之后才换新集合
    store.applyRunStates([runOf({}), runOf({ id: 's2', agentKey: 'sub:另一个' })])
    const next = store.settledSubAgentRunIds()
    expect(next).not.toBe(settled)
    expect([...next]).toEqual(['s1', 's2'])
    vi.useRealTimers()
  })

  it('运行中的 run 不覆盖实时步数（库里的 stepCount 收尾才落，覆盖会倒退成 0）', () => {
    vi.useFakeTimers()
    const store = new ChatSessionStore()
    store.applyChunk({
      type: 'data-sub-agent',
      data: { runId: 's1', name: '商业化', status: 'running', stepCount: 3, toolCallCount: 2 },
    })
    vi.advanceTimersByTime(150)

    store.applyRunStates([runOf({ status: 'running', stepCount: 0, toolCallCount: 0 })])

    expect(store.getSnapshot().liveById.get('s1')).toMatchObject({ stepCount: 3, toolCallCount: 2 })
    vi.useRealTimers()
  })

  it('刷新首屏（没有任何实时块）也能从子 run 合成视图，不再是"进行中 0 步"', () => {
    const store = new ChatSessionStore()
    store.applyRunStates([runOf({ id: 's2', agentKey: 'sub:技术现状', status: 'succeeded' })])

    expect(store.getSnapshot().liveById.get('s2')).toMatchObject({
      runId: 's2',
      name: '技术现状',
      status: 'succeeded',
      stepCount: 6,
    })
  })
})
