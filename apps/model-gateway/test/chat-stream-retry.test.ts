import { afterEach, describe, expect, it, vi } from 'vitest'
import { HttpTransport } from '@repo/http-client'
import { ChatService } from '../src/chat/chat.service.js'
import { entryOf } from './helpers.js'

/**
 * 首字节前的连接错误重试：上游在 15 秒左右断流（ECONNRESET / 代理掐连接）时，
 * 网关换一次连接再试，而不是把一次抖动直接变成 502 交给 runtime。
 */
const okStream = (): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(
          'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
        ),
      )
      controller.close()
    },
  })

const fakeResponse = () => {
  const chunks: Buffer[] = []
  const res = {
    headersSent: false,
    writableEnded: false,
    writeHead() {
      this.headersSent = true
      return this
    },
    flushHeaders: () => undefined,
    write(chunk: Buffer) {
      chunks.push(Buffer.from(chunk))
      return true
    },
    end() {
      this.writableEnded = true
    },
    status() {
      return this
    },
    type() {
      return this
    },
    json() {
      this.writableEnded = true
    },
    on: () => undefined,
    off: () => undefined,
  }
  return { res, chunks }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('ChatService 首字节前连接错误重试', () => {
  it('第一次 transport 抛错，换一次连接后成功，且两次尝试都进 usage', async () => {
    const streamRaw = vi
      .spyOn(HttpTransport.prototype, 'streamRaw')
      .mockRejectedValueOnce(new Error('connect ECONNRESET'))
      .mockResolvedValueOnce({
        status: 200,
        headers: new Headers(),
        body: okStream(),
      } as never)

    const usage = { record: vi.fn(async () => 0) }
    const keys = {
      pick: vi.fn(async () => ({ secret: 'sk-test', keyId: 'key_1' })),
      recordUsage: vi.fn(async () => undefined),
      penalize: vi.fn(async () => undefined),
    }
    const catalog = {
      resolve: vi.fn(async () => ({
        entry: entryOf({ providerKind: 'deepseek', protocol: 'deepseek' }),
        apiKey: 'sk-test',
        baseUrl: 'http://upstream.test',
      })),
    }
    const adapter = {
      buildRequest: () => ({ url: 'http://upstream.test/v1/chat', headers: {}, body: {} }),
    }
    const registry = { get: () => adapter }
    const service = new ChatService(
      catalog as never,
      registry as never,
      { firstByteTimeoutMs: 120_000, idleTimeoutMs: 60_000 } as never,
      usage as never,
      keys as never,
    )

    const { res, chunks } = fakeResponse()
    await service.handle(
      'model_1',
      { messages: [{ role: 'user', content: 'hi' }], stream: true },
      res as never,
    )

    expect(streamRaw).toHaveBeenCalledTimes(2)
    expect(usage.record).toHaveBeenCalledTimes(2)
    expect(usage.record.mock.calls[0]?.[0]).toMatchObject({ attempt: 1, status: 'error' })
    expect(usage.record.mock.calls[1]?.[0]).toMatchObject({ attempt: 2, status: 'success' })
    expect(res.writableEnded).toBe(true)
    expect(Buffer.concat(chunks).toString('utf8')).toContain('"content":"ok"')
  })
})
