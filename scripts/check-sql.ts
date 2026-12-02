/**
 * SQL 查询守卫（`database` 的 `references/query.md` §7「拆查询」的可执行版本）。
 *
 * 三条能静态判定的规则：
 *
 *  A. **一条语句里连表 ≥3 张** → 失败。按「一条语句」数，不是按文件数：
 *     `gateway-usage.service.ts` 里 3 次 join 分在两条查询里，按文件数会误报。
 *  B. **仓储 API 的隐式连表**：`find({ relations })` / `setFindOptions({ relations })` 里挂 ≥3 个关联，
 *     或关系装饰器开 `eager: true`（每次 find 都隐式 join）→ 失败。这类写法不出现 `.leftJoin(`，
 *     只看 join 调用会漏。
 *  C. **请求路径里的大块原生 SQL**（≥2 段 CTE 且聚合 ≥5 处）→ 失败。
 *     定时汇总本来就要写这种 SQL（`ai-usage.rollup.service.ts` 的 `DAILY_SQL` 就是），
 *     登记进白名单，只减不增 —— 想新增必须显式改清单，改动留痕。
 *
 * 用真实 AST 判：仓库的 `typescript@7` 是 Go 版、没有解析 API，所以用 `oxc-parser`
 * （与 oxlint 同源的 Rust 解析器）。注释、字符串、跨行链式调用都由 AST 天然处理，
 * 不用再靠抹字符与按行切分的启发式。
 *
 * 判不了的第三条（聚合该不该走汇总表）留在评审清单里，脚本只管能机械判定的。
 *
 * 用法：`pnpm check:sql`（已挂进 `pnpm verify`）。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { parseSync } from 'oxc-parser'

/** 连表调用（TypeORM queryBuilder） */
const JOIN_METHODS = new Set([
  'leftJoin',
  'innerJoin',
  'leftJoinAndSelect',
  'innerJoinAndSelect',
  'rightJoin',
  'rightJoinAndSelect',
])

/** 一条语句里达到这个连表数就要拆 */
const MAX_JOINS_PER_STATEMENT = 3

/** 关系装饰器（TypeORM）：配上 `eager: true` 等于每次 find 都隐式 join */
const RELATION_DECORATORS = new Set(['ManyToOne', 'OneToMany', 'ManyToMany', 'OneToOne'])

/** find 的 relations 里挂到几个关联就要拆 */
const MAX_RELATIONS = 3

/** 大块原生 SQL 的判据：CTE 段数 / 聚合函数个数 */
const MIN_CTES = 2
const MIN_AGGREGATES = 5

/** 扫描范围（相对仓库根） */
const SCAN_ROOTS = ['apps', 'packages']

/** 跳过的目录：构建产物 / 依赖 / 测试与迁移 */
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  '.next',
  'coverage',
  'test',
  'tests',
  '__tests__',
  'migrations',
])

/** 跳过的文件后缀 */
const SKIP_SUFFIXES = ['.d.ts', '.test.ts', '.spec.ts']

/**
 * 白名单：允许写大块原生 SQL 的文件 → 允许的块数。
 *
 * 只减不增。定时汇总 / 一次性回填放在这里；请求路径上的查询不许进。
 */
export const BIG_SQL_ALLOWLIST: Record<string, number> = {
  'packages/ai-data/src/usage/ai-usage.rollup.service.ts': 2,
}

export interface SqlViolation {
  file: string
  line: number
  kind: 'too-many-joins' | 'too-many-relations' | 'eager-relation' | 'big-raw-sql' | 'parse-error'
  detail: string
}

/** ESTree 节点（只取用到的字段，避免把 oxc 的完整类型拖进来） */
interface EstreeNode {
  type: string
  start: number
  end: number
  [key: string]: unknown
}

const isNode = (value: unknown): value is EstreeNode =>
  typeof value === 'object' && value !== null && 'type' in value && 'start' in value

/** 深度优先遍历（AST 没有 parent 指针，所以从根往下走） */
const walk = (node: EstreeNode, visit: (node: EstreeNode) => void): void => {
  visit(node)
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) if (isNode(child)) walk(child, visit)
      continue
    }
    if (isNode(value)) walk(value, visit)
  }
}

/** 嵌套函数体里的语句属于另一条语句，计数时跳过 */
const isFunctionNode = (node: EstreeNode): boolean =>
  node.type === 'FunctionDeclaration' ||
  node.type === 'FunctionExpression' ||
  node.type === 'ArrowFunctionExpression'

/** 数一条语句里的 join 调用（不进入嵌套函数体） */
const countJoins = (statement: EstreeNode): number => {
  let count = 0
  const scan = (node: EstreeNode, isRoot: boolean): void => {
    if (!isRoot && isFunctionNode(node)) return
    if (node.type === 'CallExpression') {
      const callee = node.callee
      if (isNode(callee) && callee.type === 'MemberExpression') {
        const property = callee.property
        if (isNode(property) && property.type === 'Identifier') {
          if (JOIN_METHODS.has(String(property.name))) count += 1
        }
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (isNode(child)) scan(child, false)
        continue
      }
      if (isNode(value)) scan(value, false)
    }
  }
  scan(statement, true)
  return count
}

/** 一段 SQL 文本里的 CTE 段数与聚合函数个数 */
const countBigSql = (text: string): { ctes: number; aggregates: number } => ({
  ctes: (text.match(/\bAS\s*\(/gi) ?? []).length,
  aggregates: (text.match(/\b(COUNT|SUM|AVG|MIN|MAX)\s*\(/gi) ?? []).length,
})

/** `relations` 里挂了几张表：数组数元素，对象数键（嵌套对象继续往下数） */
const countRelations = (node: EstreeNode): number => {
  if (node.type === 'ArrayExpression') {
    const elements = node.elements
    return Array.isArray(elements) ? elements.filter((element) => element !== null).length : 0
  }
  if (node.type === 'ObjectExpression') {
    const properties = node.properties
    if (!Array.isArray(properties)) return 0
    let count = 0
    for (const property of properties) {
      if (!isNode(property) || property.type !== 'Property') continue
      count += 1
      const value = property.value
      if (isNode(value) && value.type === 'ObjectExpression') count += countRelations(value)
    }
    return count
  }
  return 0
}

/** 属性名（Identifier 或字符串字面量） */
const propertyName = (node: EstreeNode): string => {
  const key = node.key
  if (!isNode(key)) return ''
  if (key.type === 'Identifier') return String(key.name)
  if (key.type === 'Literal') return String(key.value)
  return ''
}

/** 关系装饰器是否带 `eager: true`（每次 find 都会隐式 join） */
const isEagerRelation = (expression: EstreeNode): boolean => {
  const callee = expression.callee
  if (!isNode(callee) || callee.type !== 'Identifier') return false
  if (!RELATION_DECORATORS.has(String(callee.name))) return false
  const args = expression.arguments
  if (!Array.isArray(args) || args.length === 0) return false
  const options = args[args.length - 1]
  if (!isNode(options) || options.type !== 'ObjectExpression') return false
  const properties = options.properties
  if (!Array.isArray(properties)) return false
  return properties.some((property) => {
    if (!isNode(property) || property.type !== 'Property') return false
    if (propertyName(property) !== 'eager') return false
    const value = property.value
    return isNode(value) && value.type === 'Literal' && value.value === true
  })
}

/** 取模板 / 字符串字面量的 SQL 文本；其他节点返回 null */
const sqlTextOf = (node: EstreeNode): string | null => {
  if (node.type === 'TemplateLiteral') {
    const quasis = node.quasis
    if (!Array.isArray(quasis)) return null
    return quasis
      .map((quasi) => {
        const value = (quasi as { value?: { raw?: unknown; cooked?: unknown } }).value
        if (!value) return ''
        // 含转义时 cooked 是 null，退回原文
        return typeof value.cooked === 'string'
          ? value.cooked
          : typeof value.raw === 'string'
            ? value.raw
            : ''
      })
      .join(' ')
  }
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value
  return null
}

/** 纯函数：给定「文件 → 内容」，给出违规清单（便于单测直接喂内存数据） */
export const findSqlViolations = (
  files: Record<string, string>,
  allowlist: Record<string, number> = BIG_SQL_ALLOWLIST,
): SqlViolation[] => {
  const violations: SqlViolation[] = []
  for (const [file, source] of Object.entries(files)) {
    const parsed = parseSync(file, source)
    const lineAt = (start: number): number => source.slice(0, start).split('\n').length
    if (parsed.errors.length > 0) {
      violations.push({
        file,
        line: 0,
        kind: 'parse-error',
        detail: `解析失败（${parsed.errors[0]?.message ?? '未知原因'}）—— 守卫需要能解析的 TS 源码`,
      })
      continue
    }
    const program = parsed.program as unknown as EstreeNode

    // A. 单条语句连表数
    walk(program, (node) => {
      if (node.type !== 'ExpressionStatement' && node.type !== 'VariableDeclaration') return
      const joins = countJoins(node)
      if (joins < MAX_JOINS_PER_STATEMENT) return
      violations.push({
        file,
        line: lineAt(node.start),
        kind: 'too-many-joins',
        detail: `一条语句里连表 ${joins} 张 —— 连表 ≥3 张就拆开，自己排先后（query.md §7）`,
      })
    })

    // B. find 的 relations / eager 关系：一样是连表，只是没写 join
    walk(program, (node) => {
      if (node.type === 'Property' && propertyName(node) === 'relations') {
        const value = node.value
        const relations = isNode(value) ? countRelations(value) : 0
        if (relations < MAX_RELATIONS) return
        violations.push({
          file,
          line: lineAt(node.start),
          kind: 'too-many-relations',
          detail: `relations 里挂了 ${relations} 个关联 —— 和 join 一样按表数，≥3 个就拆开：先查主表，再按 id 批量补（query.md §7）`,
        })
      }
      if (node.type === 'Decorator') {
        const expression = node.expression
        if (!isNode(expression) || expression.type !== 'CallExpression') return
        if (!isEagerRelation(expression)) return
        violations.push({
          file,
          line: lineAt(node.start),
          kind: 'eager-relation',
          detail: `关系装饰器开了 eager: true —— 每次 find 都会隐式 join，改为显式指定 relations`,
        })
      }
    })

    // C. 大块原生 SQL
    let bigBlocks = 0
    walk(program, (node) => {
      const text = sqlTextOf(node)
      if (text === null) return
      const { ctes, aggregates } = countBigSql(text)
      if (ctes < MIN_CTES || aggregates < MIN_AGGREGATES) return
      bigBlocks += 1
      const expected = allowlist[file]
      if (expected === undefined) {
        violations.push({
          file,
          line: lineAt(node.start),
          kind: 'big-raw-sql',
          detail: `${ctes} 段 CTE、${aggregates} 处聚合 —— 这种 SQL 只许放在定时任务里，请求路径要拆或走汇总表；该文件不在白名单里`,
        })
      }
    })
    const expected = allowlist[file]
    if (expected !== undefined && bigBlocks > expected) {
      violations.push({
        file,
        line: 0,
        kind: 'big-raw-sql',
        detail: `大块原生 SQL 从 ${expected} 块涨到 ${bigBlocks} 块 —— 白名单只减不增`,
      })
    }
  }
  return violations
}

const walkFiles = (dir: string): string[] => {
  const files: string[] = []
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue
    const full = join(dir, name)
    if (statSync(full).isDirectory()) {
      files.push(...walkFiles(full))
      continue
    }
    if (!name.endsWith('.ts')) continue
    if (SKIP_SUFFIXES.some((suffix) => name.endsWith(suffix))) continue
    files.push(full)
  }
  return files
}

/** 读盘并跑检查（CLI 入口） */
export const runCheck = (root = process.cwd()): SqlViolation[] => {
  const files: Record<string, string> = {}
  for (const scanRoot of SCAN_ROOTS) {
    for (const full of walkFiles(join(root, scanRoot))) {
      files[relative(root, full).split('\\').join('/')] = readFileSync(full, 'utf8')
    }
  }
  return findSqlViolations(files)
}

if (process.argv[1]?.endsWith('check-sql.ts')) {
  const violations = runCheck()
  if (violations.length === 0) {
    console.log('SQL 守卫通过：没有连表 ≥3 张的语句，请求路径没有大块原生 SQL')
  } else {
    for (const violation of violations) {
      const at = violation.line > 0 ? `${violation.file}:${violation.line}` : violation.file
      console.error(`  ${at}  ${violation.detail}`)
    }
    console.error(`SQL 守卫失败：${violations.length} 处。规则见 database/references/query.md §7`)
    process.exitCode = 1
  }
}
