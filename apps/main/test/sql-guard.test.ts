import { describe, expect, it } from 'vitest'
import { findSqlViolations } from '../../../scripts/check-sql.js'

const file = 'apps/main/src/modules/demo/demo.repository.ts'

describe('SQL 守卫（拆查询规则）', () => {
  it('一条语句连表 3 张要报；2 张不报', () => {
    const two = `
      const rows = await repo.createQueryBuilder('a')
        .leftJoin(BEntity, 'b', 'b.id = a.b_id')
        .innerJoin(CEntity, 'c', 'c.id = a.c_id')
        .getMany()
    `
    const three = `
      const rows = await repo.createQueryBuilder('a')
        .leftJoin(BEntity, 'b', 'b.id = a.b_id')
        .innerJoin(CEntity, 'c', 'c.id = a.c_id')
        .leftJoin(DEntity, 'd', 'd.id = a.d_id')
        .getMany()
    `
    expect(findSqlViolations({ [file]: two })).toHaveLength(0)
    expect(findSqlViolations({ [file]: three })[0]?.kind).toBe('too-many-joins')
  })

  it('分在两条语句里各 2 张，不报（按语句数，不按文件数）', () => {
    const source = `
      const byModel = await base.clone()
        .leftJoin(AiModelEntity, 'm', 'm.id = g.model_id')
        .leftJoin(AiProviderEntity, 'p', 'p.id = g.provider_id')
        .getRawMany()

      const byProvider = await base.clone()
        .leftJoin(AiProviderEntity, 'p', 'p.id = g.provider_id')
        .leftJoin(AiModelEntity, 'm', 'm.id = g.model_id')
        .getRawMany()
    `
    expect(findSqlViolations({ [file]: source })).toHaveLength(0)
  })

  it('注释与字符串里的 .leftJoin( 不算连表', () => {
    const source = `
      // 这里提一句 .leftJoin( 不算
      const note = '.leftJoin(A, B, C)'
      const ok = await repo.findOneBy({ id })
    `
    expect(findSqlViolations({ [file]: source })).toHaveLength(0)
  })

  it('大块原生 SQL（≥2 段 CTE、≥5 处聚合）要报；单段 CTE 不报', () => {
    const big = `
      const rows = await this.db.dataSource.query(\`
        WITH base AS (SELECT * FROM runs),
             agg AS (SELECT COUNT(*), SUM(x), AVG(y), MIN(z), MAX(w) FROM base)
        SELECT * FROM agg
      \`)
    `
    const small = `
      const rows = await this.db.dataSource.query(\`
        WITH days AS (SELECT generate_series(1, 7) AS d)
        SELECT d, COUNT(*), SUM(x), SUM(y) FROM days GROUP BY d
      \`)
    `
    expect(findSqlViolations({ [file]: big })[0]?.kind).toBe('big-raw-sql')
    expect(findSqlViolations({ [file]: small })).toHaveLength(0)
  })

  it('白名单只减不增：登记 2 块、写了 3 块要报', () => {
    const block = `
      const rows = await this.db.query(\`
        WITH a AS (SELECT * FROM t), b AS (SELECT * FROM t)
        SELECT COUNT(*), SUM(x), AVG(y), MIN(z), MAX(w) FROM a, b
      \`)
    `
    const allowlist = { [file]: 2 }
    expect(findSqlViolations({ [file]: block + block }, allowlist)).toHaveLength(0)
    expect(findSqlViolations({ [file]: block + block + block }, allowlist)[0]?.detail).toContain(
      '只减不增',
    )
  })

  it('仓储 API 的 relations 也算连表：挂 3 个要报，2 个不报（含嵌套）', () => {
    const three = `const rows = await repo.find({ relations: { model: true, provider: true, agent: true } })`
    const two = `const rows = await repo.find({ relations: ['model', 'provider'] })`
    const nested = `const rows = await repo.findOne({ where: { id }, relations: { model: { provider: true }, agent: true } })`
    expect(findSqlViolations({ [file]: three })[0]?.kind).toBe('too-many-relations')
    expect(findSqlViolations({ [file]: two })).toHaveLength(0)
    expect(findSqlViolations({ [file]: nested })[0]?.detail).toContain('3 个关联')
  })

  it('关系装饰器开 eager: true 要报（每次 find 都隐式 join）', () => {
    const eager = `
      class Demo {
        @ManyToOne(() => OtherEntity, (other) => other.demos, { eager: true })
        other!: OtherEntity
      }
    `
    const lazy = `
      class Demo {
        @ManyToOne(() => OtherEntity, (other) => other.demos)
        other!: OtherEntity
      }
    `
    expect(findSqlViolations({ [file]: eager })[0]?.kind).toBe('eager-relation')
    expect(findSqlViolations({ [file]: lazy })).toHaveLength(0)
  })
})
