// verify-c.ts —— schema.c 的验收器
//
// 验的不是「表建起来了」，而是三件事：
//   ① 三个数字对不对（负债 39834 / 预算 5063 / 跑道 1.39）
//   ② 写错会不会被拦住（6 条约束）
//   ③ 写对之后派生数字会不会跟着动
//
// 跑法：npm run db:v3
// 全绿才说明这套表能用。
import Database from 'better-sqlite3'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

type Db = InstanceType<typeof Database>
type Check = { ok: boolean; label: string; got: string; want: string }

/** 内存库 + 直接吃 schema.c.sql / seed.c.sql，不碰 ledger.db */
function freshDb(): Db {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(readFileSync(join(process.cwd(), 'db', 'schema.c.sql'), 'utf8'))
  db.exec(readFileSync(join(process.cwd(), 'db', 'seed.c.sql'), 'utf8'))
  return db
}

const db = freshDb()
const checks: Check[] = []

const money = (n: number) => (n / 100).toFixed(2)

/**
 * 一条期望相等的断言（金额用分，比较前折成元）
 * digits 不传 = 按分→元显示；传 0 = 按整数显示
 */
function check(label: string, got: number, want: number, digits?: number): void {
  const ok = Math.abs(got - want) < 0.005
  const fmt = (n: number) => (digits === undefined ? money(n) : String(Math.round(n)))
  checks.push({ ok, label, got: fmt(got), want: fmt(want) })
}

/**
 * 一条「不是金额」的断言（比值、天数这类）
 * 不能走 check()，否则 1.39 个月会被当成 139 分、显示成 0.01
 */
function checkRatio(label: string, got: number, want: number): void {
  const ok = Math.abs(got - want) < 0.005
  checks.push({ ok, label, got: got.toFixed(2), want: want.toFixed(2) })
}

/** 一条「必须被数据库拒绝」的断言 */
function rejected(label: string, fn: () => void): void {
  try {
    fn()
    checks.push({ ok: false, label, got: '插进去了', want: '被拦住' })
  } catch {
    checks.push({ ok: true, label, got: '被拦住', want: '被拦住' })
  }
}

const one = (sql: string): Record<string, number> =>
  db.prepare(sql).get() as Record<string, number>

// ============================================================
// 一、三个数字
// ============================================================
const nw = one('SELECT * FROM v_净资产')
check('资产合计', nw.资产合计, 1211453)
check('负债合计', nw.负债合计, 3983400)
check('净资产', nw.净资产, -2771947)

const run = one('SELECT * FROM v_跑道')
check('可动用现金', run.可动用现金, 705153)
check('本月预算', run.预算额, 506300)
checkRatio('跑道月数', run.跑道月数, 1.39)

const d1 = db.prepare('SELECT * FROM v_债务实况 WHERE id = 1').get() as Record<string, number>
check('单笔分期·剩余期数', d1.剩余期数, 33, 0)
check('单笔分期·剩余义务', d1.剩余义务, 2250600)
const d2 = db.prepare('SELECT * FROM v_债务实况 WHERE id = 2').get() as Record<string, number>
check('现金分期·剩余期数', d2.剩余期数, 8, 0)
check('现金分期·剩余义务', d2.剩余义务, 1732800)

// ============================================================
// 二、写错必须插不进去
// ============================================================
const ins = `INSERT INTO entries (类型, 金额, 发出者, 接收者, occurred_on, assets_id, debts_id)
             VALUES (?, ?, ?, ?, ?, ?, ?)`

rejected('拦住·发出者拼成 assets（复数）', () =>
  db.prepare(ins).run('支出', 100, 'assets', null, '2026-11-10', 1, null),
)
rejected('拦住·说 asset 却没给 assets_id', () =>
  db.prepare(ins).run('支出', 100, 'asset', null, '2026-11-10', null, null),
)
rejected('拦住·两端都空', () =>
  db.prepare(ins).run('支出', 100, null, null, '2026-11-10', 1, null),
)
rejected('拦住·金额为 0', () =>
  db.prepare(ins).run('支出', 0, 'asset', null, '2026-11-10', 1, null),
)
rejected('拦住·日期写成 2026/11/10', () =>
  db.prepare(ins).run('支出', 100, 'asset', null, '2026/11/10', 1, null),
)
rejected('拦住·日期写成 2026-02-30', () =>
  db.prepare(ins).run('支出', 100, 'asset', null, '2026-02-30', 1, null),
)

// ============================================================
// 三、写对之后，派生数字要自己动
// ============================================================
db.prepare(ins).run('还款', 68200, 'asset', 'debt', '2026-11-28', 1, 1)
check(
  '还款 682 后·负债合计',
  (db.prepare("SELECT SUM(剩余义务) s FROM v_债务实况 WHERE 状态 = '在还'").get() as { s: number }).s,
  3915200,
)
const d1b = db.prepare('SELECT * FROM v_债务实况 WHERE id = 1').get() as Record<string, number>
check('还款 682 后·剩余期数', d1b.剩余期数, 32, 0)

// ============================================================
// 四、提前结清：一笔还 8 期，剩余期数必须归 0
// 这是「覆盖期数」这一列存在的唯一理由。
// 只按还款笔数减的话，这里会剩 7 期（历史缺陷）。
// ============================================================
// 注意：这条 INSERT 必须显式带 覆盖期数=8。
// 漏了它就取默认值 1 —— 静默丢掉"一笔抵多期"的信息，正好复现历史缺陷。
const insCover = `INSERT INTO entries (类型, 金额, 覆盖期数, 发出者, 接收者, occurred_on, assets_id, debts_id)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
db.prepare(insCover).run('还款', 1732800, 8, 'asset', 'debt', '2026-11-30', 1, 2)
const d2b = db.prepare('SELECT * FROM v_债务实况 WHERE id = 2').get() as Record<string, number>
check('提前结清后·剩余期数', d2b.剩余期数, 0, 0)
check('提前结清后·月供', d2b.月供, 0)
check(
  '提前结清后·负债合计',
  (db.prepare("SELECT SUM(剩余义务) s FROM v_债务实况 WHERE 状态 = '在还'").get() as { s: number }).s,
  2182400,
)

// ============================================================
// 出报告
// ============================================================
const width = Math.max(...checks.map((c) => c.label.length)) + 2
console.log('\n工序8 · schema.c 验收')
console.log('-'.repeat(width + 24))
for (const c of checks) {
  console.log(`  ${c.ok ? 'PASS' : 'FAIL'}  ${c.label.padEnd(width)} ${c.got.padStart(12)}  (期望 ${c.want})`)
}
console.log('-'.repeat(width + 24))
const failed = checks.filter((c) => !c.ok)
console.log(`  ${checks.length - failed.length}/${checks.length} 通过\n`)

if (failed.length > 0) process.exitCode = 1
