// verify.ts —— 工序 8 验收器
//
// 判据不是「表建出来了」，而是：schema 能不能复现《资源面板》上的数字。
// 跑法：npm run db:verify
// 全部 PASS 才算工序 8 完成；任何一条 FAIL 都不许合并到 main。
import Database from 'better-sqlite3'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

type Db = InstanceType<typeof Database>
type Check = { ok: boolean; label: string; got: string; want: string }

/** 建一个干净的库：schema + seed，全在内存里，跑完即弃（不碰 ledger.db） */
function freshDb(): Db {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(readFileSync(join(process.cwd(), 'db', 'schema.sql'), 'utf8'))
  db.exec(readFileSync(join(process.cwd(), 'db', 'seed.sql'), 'utf8'))
  return db
}

/** 取一个标量数字（SUM 无匹配行时是 NULL，这里统一当 0） */
function num(db: Db, sql: string): number {
  const r = db.prepare(sql).get() as Record<string, unknown> | undefined
  return r ? Number(Object.values(r)[0] ?? 0) : 0
}

const checks: Check[] = []

function check(label: string, got: number, want: number, digits?: number): void {
  const ok = Math.abs(got - want) < 0.005
  const fmt = (n: number) => (digits === undefined ? n.toFixed(2) : String(Math.round(n)))
  checks.push({ ok, label, got: fmt(got), want: fmt(want) })
}

function checkBool(label: string, ok: boolean): void {
  checks.push({ ok, label, got: ok ? 'blocked' : 'oops', want: 'blocked' })
}

const db = freshDb()

// ① 负债总额 39834.00
check(
  '负债总额',
  num(db, `SELECT SUM(remaining_obligation_cents)/100.0 FROM v_debt_state WHERE status='active'`),
  39834.0,
)

// ② 月预算：固定 550 / 弹性 1665 / 还款 2848 / 预扣 3398 / 私库 1665 / 合计 5063
const budget = db.prepare('SELECT * FROM v_monthly_budget').get() as Record<string, number> ;
check('固定额度', budget.fixed_cents / 100, 550)
check('弹性额度', budget.flex_cents / 100, 1665)
check('还款(派生)', budget.debt_cents / 100, 2848)
check('预扣(不可挪)', budget.withheld_cents / 100, 3398)
check('私库(可挪)', budget.personal_cents / 100, 1665)
check('预算合计', budget.budget_cents / 100, 5063)

// ③ 未分配资产 6989.26（口径B：只算 reserve，排除信用卡）
check(
  '未分配资产',
  num(
    db,
    `SELECT SUM(balance_cents)/100.0 FROM v_account_balance
      WHERE role='reserve' AND account_id <> 3`,
  ),
  6989.26,
)

// ④ 现金跑道 ≈ 1.38 月
check(
  '现金跑道(月)',
  num(
    db,
    `SELECT (SELECT SUM(balance_cents) FROM v_account_balance
              WHERE role='reserve' AND account_id <> 3) * 1.0
          / (SELECT budget_cents FROM v_monthly_budget)`,
  ),
  1.38,
)

// ⑤ 两笔分期的剩余量
check(
  '单笔分期·剩余量',
  num(db, `SELECT remaining_obligation_cents/100.0 FROM v_debt_state WHERE id=1`),
  22506,
)
check(
  '现金分期·剩余量',
  num(db, `SELECT remaining_obligation_cents/100.0 FROM v_debt_state WHERE id=2`),
  17328,
)

// ---------- 动态 A：记一笔还款，剩余周期与负债必须自己动 ----------
db.prepare(
  `INSERT INTO entries (entry_kind, account_id, debt_id, direction, amount_cents,
                       occurred_on, source, idempotency_key, note)
   VALUES ('debt_payment', 1, 1, 'out', 68200, '2026-11-28', 'manual',
           'pay-2026-11-d1', '11月单笔分期')`,
).run()
check('还款后·剩余期数', num(db, `SELECT remaining_periods FROM v_debt_state WHERE id=1`), 32, 0)
check(
  '还款后·负债总额',
  num(db, `SELECT SUM(remaining_obligation_cents)/100.0 FROM v_debt_state WHERE status='active'`),
  39152,
)

// ---------- 动态 B：同一个幂等键重放，必须被库挡住 ----------
let dupBlocked = false
try {
  db.prepare(
    `INSERT INTO entries (entry_kind, account_id, debt_id, direction, amount_cents,
                         occurred_on, source, idempotency_key)
     VALUES ('debt_payment', 1, 1, 'out', 68200, '2026-11-28', 'mcp', 'pay-2026-11-d1')`,
  ).run()
} catch {
  dupBlocked = true
}
checkBool('重放保护(幂等键)', dupBlocked)

// ---------- 动态 C：记一笔餐费，额度剩余必须自己减 ----------
db.prepare(
  `INSERT INTO entries (entry_kind, account_id, envelope_id, direction, amount_cents,
                       occurred_on, source, idempotency_key)
   VALUES ('expense', 1, 4, 'out', 5000, '2026-11-03', 'manual', 'exp-1')`,
).run()
check(
  '餐费·本月剩余',
  num(
    db,
    `SELECT remaining_cents/100.0 FROM v_envelope_month
      WHERE month='2026-11' AND envelope_id=4`,
  ),
  1000,
)

// ---------- 输出 ----------
const width = Math.max(...checks.map((c) => c.label.length)) + 2
console.log('\n工序8 · schema 验收')
console.log('-'.repeat(width + 30))
for (const c of checks) {
  const mark = c.ok ? 'PASS' : 'FAIL'
  console.log(`  ${mark}  ${c.label.padEnd(width)} ${c.got.padStart(12)}  (期望 ${c.want})`)
}
console.log('-'.repeat(width + 30))
const failed = checks.filter((c) => !c.ok)
console.log(`  ${checks.length - failed.length}/${checks.length} 通过\n`)

if (failed.length > 0) process.exitCode = 1
