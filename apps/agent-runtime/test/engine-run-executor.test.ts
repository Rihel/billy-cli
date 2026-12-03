import { describe, expect, it, vi } from 'vitest'
import type { RunEntity } from '@repo/db'
import { RunExecutor } from '../src/modules/ai/engine/run-executor.js'
import { createTaskId } from '../src/modules/ai/engine/task-id.js'
import type { StreamResponseLike } from '../src/modules/ai/runtime/stream/stream-response.js'

const caller = { id: 'user_1', isAdmin: false }
const input = { message: '你好', conversationId: 'conv_1' } as never
const frame = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`

/** 收集响应体的一帧一帧（与 SSE 泵测试同一套最小响应） */
const makeResponse = () => {
  const chunks: string[] = []
  let headed = false
  const response: StreamResponseLike & { chunks: string[]; headed: () => boolean } = {
    chunks,
    headed: () => headed,
    writeHead: () => {
      headed = true
      return response
    },
    flushHeaders: () => undefined,
    write: (chunk: string) => {
      chunks.push(chunk)
      return true
    },
    end: () => undefined,
    on: () => undefined,
  }
  return response
}

const makeChat = () => {
  const stream = vi.fn(
    async (
      _userId: string,
      _input: unknown,
      sink: StreamResponseLike,
      _isAdmin: boolean,
      _clientId: string | undefined,
      onRunCreated?: (run: { id: string; conversationId: string; taskId: string | null }) => void,
    ) => {
      onRunCreated?.({ id: 'run_1', conversationId: 'conv_1', taskId: 'task_1' })
      sink.writeHead(200, {})
      sink.write(frame({ type: 'RUN_STARTED', threadId: 'conv_1', runId: 'run_1' }))
      sink.write(frame({ type: 'RUN_FINISHED', threadId: 'conv_1', runId: 'run_1' }))
      sink.end()
    },
  )
  return {
    chat: vi.fn(async () => ({ runId: 'run_1', content: 'ok' })),
    chatStream: stream,
    resumeChat: stream,
    stopRun: vi.fn(async () => ({ stopped: true })),
    snapshotRun: vi.fn(async () => null),
    snapshotCurrentRun: vi.fn(async () => null),
    resumeCurrentRun: vi.fn(async () => true),
    resumeRun: vi.fn(async () => true),
  } as never
}

const makeRuns = () =>
  ({
    findEntity: vi.fn(
      async () =>
        ({
          id: 'run_1',
          conversationId: 'conv_1',
          status: 'succeeded',
          usage: null,
          errorCode: null,
          errorMessage: null,
        }) as unknown as RunEntity,
    ),
  }) as never

describe('RunExecutor', () => {
  it('非流式：把命令里的输入与调用方身份透传给执行服务', async () => {
    const chat = makeChat()
    const executor = new RunExecutor(
      chat,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      chat as never,
    )
    await executor.startOnce(caller, { type: 'start', input })
    expect((chat as never as { chat: ReturnType<typeof vi.fn> }).chat).toHaveBeenCalledWith(
      'user_1',
      input,
      false,
    )
  })

  it('流式：经执行句柄把 clientId 传给执行体，事件泵回响应', async () => {
    const chat = makeChat()
    const executor = new RunExecutor(chat, makeRuns(), undefined, undefined, chat as never)
    const response = makeResponse()
    await executor.startStream(caller, { type: 'start', input, clientId: 'client_1' }, response)
    expect(
      (chat as never as { chatStream: ReturnType<typeof vi.fn> }).chatStream,
    ).toHaveBeenCalledWith(
      'user_1',
      input,
      expect.anything(),
      false,
      'client_1',
      expect.any(Function),
    )
    expect(response.headed()).toBe(true)
    expect(response.chunks.filter((chunk) => chunk.startsWith('data:'))).toHaveLength(2)
  })

  it('续跑：同样经执行句柄与事件泵，clientId 透传', async () => {
    const chat = makeChat()
    const executor = new RunExecutor(
      chat,
      makeRuns(),
      undefined,
      undefined,
      undefined,
      chat as never,
    )
    const resume = { runId: 'run_1' } as never
    const response = makeResponse()
    await executor.resumeStream(
      caller,
      { type: 'resume', input: resume, clientId: 'client_1' },
      response,
    )
    expect(
      (chat as never as { resumeChat: ReturnType<typeof vi.fn> }).resumeChat,
    ).toHaveBeenCalledWith(
      'user_1',
      resume,
      expect.anything(),
      false,
      'client_1',
      expect.any(Function),
    )
    expect(response.headed()).toBe(true)
  })

  it('停止、快照、重连都走同一条命令入口', async () => {
    const chat = makeChat()
    const executor = new RunExecutor(chat)
    const response = makeResponse()
    await executor.stop(caller, { type: 'stop', input: { runId: 'run_1' } as never })
    await executor.snapshot(caller, { type: 'snapshot', runId: 'run_1' })
    await executor.snapshot(caller, { type: 'snapshot', conversationId: 'conv_1' })
    await executor.attach(caller, { type: 'attach', runId: 'run_1', sinceRev: 3 }, response)
    await executor.attach(
      caller,
      { type: 'attach', conversationId: 'conv_1', sinceRev: 4, clientId: 'client_1' },
      response,
    )
    expect((chat as never as { stopRun: ReturnType<typeof vi.fn> }).stopRun).toHaveBeenCalledWith(
      'user_1',
      { runId: 'run_1' },
    )
    expect(
      (chat as never as { snapshotRun: ReturnType<typeof vi.fn> }).snapshotRun,
    ).toHaveBeenCalledWith('user_1', 'run_1')
    expect(
      (chat as never as { snapshotCurrentRun: ReturnType<typeof vi.fn> }).snapshotCurrentRun,
    ).toHaveBeenCalledWith('user_1', 'conv_1')
    expect(
      (chat as never as { resumeRun: ReturnType<typeof vi.fn> }).resumeRun,
    ).toHaveBeenCalledWith('user_1', 'run_1', 3, response, undefined)
    expect(
      (chat as never as { resumeCurrentRun: ReturnType<typeof vi.fn> }).resumeCurrentRun,
    ).toHaveBeenCalledWith('user_1', 4, response, 'conv_1', 'client_1')
  })
})

describe('createTaskId', () => {
  it('生成 task_ 前缀、长度稳定、互不重复', () => {
    const a = createTaskId()
    const b = createTaskId()
    expect(a).toMatch(/^task_[A-Za-z0-9_-]{16}$/)
    expect(a).toHaveLength(21)
    expect(a).not.toBe(b)
  })
})
