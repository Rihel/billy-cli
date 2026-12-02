/**
 * 交付提示：按本次改动的文件，打印该对照哪些 skill 的检查清单。
 *
 * 为什么要有它：检查清单写在 SKILL.md 里，但模型改完代码往往想不起来去翻。
 * 与其再写一遍「请自查」，不如在 `pnpm verify` 跑完的那一刻，把「该看哪几份清单」
 * 直接打到它眼前 —— 提示出现在动作发生的时刻，而不是埋在文档里等人想起来。
 *
 * 只提示、不拦截：任何情况下退出码都是 0（拿不到 git 信息就安静退出）。
 *
 * 用法：`pnpm check:hints`（已挂进 `pnpm verify`）；也可 `pnpm check:hints <文件...>` 手动指定。
 */
import { execFileSync } from 'node:child_process'

export interface ChecklistHint {
  title: string
  files: string[]
  detail: string
}

interface Rule {
  test: (file: string) => boolean
  title: string
  detail: string
}

const RULES: Rule[] = [
  {
    test: (file) => file.startsWith('packages/db/src/entities/') || file.includes('/migrations/'),
    title: '数据结构与迁移',
    detail:
      'define-data-structure：实体已导出并登记进 DB_ENTITIES；迁移 SQL 人工检查过；database 的 model-design.md（字段类型 / 软删唯一键）',
  },
  {
    test: (file) => file.endsWith('.repository.ts'),
    title: '数据库查询',
    detail:
      'database 的 references/query.md §7：连表 ≥3 张拆开、聚合先缩小范围、大表聚合走汇总表；再对一遍 database/SKILL.md 的完成检查清单',
  },
  {
    test: (file) => /apps\/main\/src\/modules\/.*\.(service|controller)\.ts$/.test(file),
    title: '接口质量',
    detail:
      'develop-backend-api 的完成检查清单：幂等 / 入参校验 / 越权 / 事务 / 错误码 / 日志事件；涉及查询的再看 references/performance.md',
  },
  {
    test: (file) => file.startsWith('packages/shared/') || file.startsWith('packages/sdk/'),
    title: '数据结构与 SDK 兼容',
    detail:
      'define-data-structure + develop-backend-api 的「接口变更与兼容」：schema / DTO / SDK / 调用方全链路同步，删改字段先查引用',
  },
  {
    test: (file) => file.startsWith('apps/admin/') || file.startsWith('packages/ui/'),
    title: '前端页面',
    detail:
      'develop-frontend-page：组件走 @repo/ui、不新增硬编码调色板类；跑 pnpm check:ui 与 admin typecheck',
  },
  {
    test: (file) => file.startsWith('apps/agent-runtime/src/modules/ai/'),
    title: 'AI 能力',
    detail:
      'develop-ai-agent（怎么写）+ ai-agent-engineering（怎么验收）：工具面 / 权限 / token 预算 / 落库字段，两边的检查清单都过一遍',
  },
  {
    test: (file) => file.startsWith('.agents/skills/'),
    title: 'skill 维护',
    detail:
      'manage-skills：改动是否需要在 catalog.md 与 .agents/skills/README.md 登记、其他 skill 是否要同步',
  },
  {
    test: (file) =>
      file.startsWith('scripts/') || file === 'lefthook.yml' || file === 'package.json',
    title: '工程化工具链',
    detail: 'code-quality：守卫脚本与钩子的行为、Windows 兼容（run 单行无引号）、verify 链顺序',
  },
]

/** 纯函数：给定改动文件清单，给出要对照的清单（同一领域只出一次） */
export const hintsFor = (files: string[]): ChecklistHint[] => {
  const hints: ChecklistHint[] = []
  for (const rule of RULES) {
    const matched = files.filter((file) => rule.test(file))
    if (matched.length === 0) continue
    hints.push({ title: rule.title, files: matched.slice(0, 3), detail: rule.detail })
  }
  return hints
}

const readGit = (args: string[]): string[] => {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\n')
      .filter(Boolean)
  } catch {
    return []
  }
}

const changedFiles = (): string[] => {
  const explicit = process.argv.slice(2)
  if (explicit.length > 0) return explicit
  return [
    ...readGit(['diff', '--name-only', 'HEAD']),
    ...readGit(['ls-files', '--others', '--exclude-standard']),
  ]
}

if (process.argv[1]?.endsWith('check-hints.ts')) {
  const hints = hintsFor(changedFiles())
  if (hints.length === 0) {
    console.log('交付提示：本次改动没匹配到要对照的清单（或不在 git 仓库里）')
  } else {
    console.log(`交付提示：本次改动涉及 ${hints.length} 个领域，交付前逐条对照：`)
    for (const hint of hints) {
      console.log(`- ${hint.title}（${hint.files.join('、')}）`)
      console.log(`  → ${hint.detail}`)
    }
    console.log(
      '最终答复请贴检查表：每项写「过 / 不适用 + 理由 / 没做 + 理由」，写「已自查」不算。',
    )
  }
}
