/**
 * 进程级崩溃恢复验证（S1 质量门）。
 *
 * 不是进程内模拟：真的起两个独立的 Node 进程——
 * 1. `owner` 建会话 + running run 后挂住，父进程用 SIGKILL 杀掉（等价进程崩溃，不走任何清理钩子）；
 * 2. `boot` 是"重启后的进程"，跑真实的 `AgentRecoveryService` 启动清理；
 * 3. 断言：遗留 run 被标 `interrupted`、时间线留 system 状态、同一会话可立即插入新 run
 *    （`uk_run_active_conversation` 不再挡住下一轮）。
 *
 * 隔离：每次跑建一个一次性数据库 `crash_test_*`，结束删掉，**绝不碰开发库**。
 */
import 'dotenv/config'
import { spawn, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Db } from '@repo/kits'
import { RunStatus, TimelineKind, TimelineRole } from '@repo/shared'
import { ConversationEntity, RunEntity, TimelineEntity } from '@repo/db'
import { DEFAULT_AGENT_KEY } from '../src/modules/ai/domain/agents/index.js'
import { RunRepository } from '../src/modules/ai/runtime/run/run.repository.js'

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url))

const silentLogger = {
  info: () => undefined,
  log: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
} as never

const baseUrl = new URL(process.env.DB_URL!)
const ADMIN_URL = (() => {
  const url = new URL(baseUrl.toString())
  url.pathname = '/postgres'
  return url.toString()
})()
const DB_NAME = `crash_test_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
const TEST_URL = (() => {
  const url = new URL(baseUrl.toString())
  url.pathname = `/${DB_NAME}`
  return url.toString()
})()

const children: ChildProcess[] = []
let db: Db | null = null

const spawnChild = (
  mode: 'owner' | 'boot',
): Promise<{ child: ChildProcess; conversationId?: string; runId?: string }> =>
  new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx/esm', 'test/helpers/crash-recovery-child.ts'],
      {
        cwd: PACKAGE_ROOT,
        env: {
          ...process.env,
          DB_URL: TEST_URL,
          NODE_ENV: 'development',
          CRASH_MODE: mode,
          // 只有 owner 建表：boot 直接连现成的表，避免重启时再动 schema
          CRASH_SYNC: mode === 'owner' ? '1' : '0',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    children.push(child)

    let out = ''
    let err = ''
    let settled = false
    const finish = (fn: () => void) => {
      settled = true
      clearTimeout(timer)
      fn()
    }
    const timer = setTimeout(() => {
      if (settled) return
      finish(() =>
        reject(new Error(`子进程 ${mode} 启动超时（30s）\nstdout:\n${out}\nstderr:\n${err}`)),
      )
    }, 30_000)

    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString()
      if (settled || !out.includes('READY')) return
      finish(() => {
        const [, conversationId, runId] = out.match(/READY(?: (\S+) (\S+))?/) ?? []
        resolve({ child, conversationId, runId })
      })
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      err += chunk.toString()
    })
    child.on('error', (error) => {
      if (!settled) finish(() => reject(error))
    })
    child.on('exit', (code) => {
      if (!settled) {
        finish(() =>
          reject(
            new Error(`子进程 ${mode} 提前退出（code=${code}）\nstdout:\n${out}\nstderr:\n${err}`),
          ),
        )
      }
    })
  })

const killChild = (child: ChildProcess): Promise<void> =>
  new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve()
      return
    }
    child.once('exit', () => resolve())
    child.kill('SIGKILL')
  })

const waitForRunStatus = async (
  runId: string,
  expected: string,
  timeoutMs = 15_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  let last: string | undefined
  while (Date.now() < deadline) {
    const rows = (await db!.dataSource.query('SELECT status FROM runs WHERE id = $1', [
      runId,
    ])) as Array<{ status: string }>
    last = rows[0]?.status
    if (last === expected) return
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error(
    `run ${runId} 在 ${timeoutMs}ms 内没有变成 ${expected}（最后状态：${last ?? '查无'}）`,
  )
}

beforeAll(async () => {
  // 建库用 admin 连接；Db 关闭时会释放 typeorm-transactional 注册，之后才能再建测试库连接
  const admin = new Db({ url: ADMIN_URL, sync: false, entities: [] } as never, silentLogger)
  await admin.onApplicationBootstrap()
  await admin.dataSource.query(`CREATE DATABASE "${DB_NAME}"`)
  await admin.onApplicationShutdown()
})

afterAll(async () => {
  for (const child of children) {
    if (child.exitCode === null) child.kill('SIGKILL')
  }
  await db?.onApplicationShutdown()
  db = null

  const admin = new Db({ url: ADMIN_URL, sync: false, entities: [] } as never, silentLogger)
  await admin.onApplicationBootstrap()
  await admin.dataSource.query(
    'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
    [DB_NAME],
  )
  await admin.dataSource.query(`DROP DATABASE IF EXISTS "${DB_NAME}"`)
  await admin.onApplicationShutdown()
})

describe('进程级崩溃恢复', () => {
  it('进程被 kill -9 后，新进程把遗留 run 标 interrupted，同一会话可立即重发', async () => {
    expect(process.env.DB_URL, '需要 DB_URL：本用例连真实 PostgreSQL').toBeTruthy()

    // 1. 跑到一半的进程：建会话 + running run，然后挂住
    const owner = await spawnChild('owner')
    expect(owner.conversationId).toBeTruthy()
    expect(owner.runId).toBeTruthy()

    db = new Db(
      {
        url: TEST_URL,
        sync: false,
        entities: [ConversationEntity, RunEntity, TimelineEntity],
      } as never,
      silentLogger,
    )
    await db.onApplicationBootstrap()

    const before = (await db.dataSource.query('SELECT status FROM runs WHERE id = $1', [
      owner.runId,
    ])) as Array<{ status: string }>
    expect(before[0]?.status).toBe(RunStatus.Running)

    // 2. 真杀：SIGKILL 不触发任何清理钩子，与进程崩溃一致
    await killChild(owner.child)

    // 3. 重启后的进程：只跑启动清理
    const boot = await spawnChild('boot')
    await waitForRunStatus(owner.runId!, RunStatus.Interrupted)

    // 4. 时间线留下可解释的状态，不是静默消失
    const timelineRows = (await db.dataSource.query(
      'SELECT role, kind, payload FROM timelines WHERE run_id = $1',
      [owner.runId],
    )) as Array<{ role: string; kind: string; payload: Record<string, unknown> }>
    const statusRow = timelineRows.find(
      (row) => row.role === TimelineRole.System && row.kind === TimelineKind.Status,
    )
    expect(statusRow?.payload.status).toBe(RunStatus.Interrupted)
    expect(statusRow?.payload.reason).toBe('process_restarted')

    // 5. 会话解锁：uk_run_active_conversation 不再挡住下一轮
    const runs = new RunRepository(db, { changed: async () => undefined })
    const next = await runs.create({
      conversationId: owner.conversationId!,
      agentKey: DEFAULT_AGENT_KEY,
      status: RunStatus.Running,
      engineRunId: `engine_${Date.now().toString(36)}`,
    })
    expect(next.id).toBeTruthy()

    await killChild(boot.child)
  }, 90_000)
})
