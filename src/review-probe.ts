// ============================================================
// review-probe.ts —— 对抗性自查（故意把系统往错里用）
//
// 【为什么不能只靠 verify.ts】
//   verify.ts 证明"正常路径算得对"，它走的是种子数据：
//   该还的还了、该花的花了、数据干干净净。
//
//   但真实事故从来不在正常路径上，而在边界：
//   提前结清、多还 18 块、月底手抖点了两次"还款"、记错了要冲正。
//   这些分支 verify.ts 一次都走不到——不是它写得差，是它不负责这一块。
//
//   所以两个脚本的分工是：
//     verify.ts       正向：证明"能对"
//     review-probe.ts 反向：证明"错不了"
//
// 【每条 probe 的固定套路】
//   ① freshDb()  拿一个干净起点（probe 之间互不污染，顺序无关）
//   ② 造场景     插一条"真实但不常见"的记录
//   ③ 断言       问一个数字，和"理论上该是多少"比
//   ④ 出结论     OK / 缺陷
//
// 【它的战绩】
//   这 9 条第一次跑时抓出 4 个真缺陷，改完 DDL 才全绿：
//     - 冲正后账户回补了、额度没回补
//     - 提前结清后负债虚高 15162
//     - 多还 18 元凭空蒸发
//     - 月底误点两次还款，多减一期
//   这四个错，肉眼读 SQL 一个都看不出来——必须让数字自己跑一遍。
//
// 【跑法】
//   npm run db:probe     退出码 0 = 无缺陷；1 = 有缺陷，不许合并
// ============================================================

import Database from 'better-sqlite3'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

type Db = InstanceType<typeof Database>

/** 和 verify.ts 同款：内存库 + 直接吃 schema.sql / seed.sql（细节见 verify.ts 注释） */
function freshDb(): Db {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(readFileSync(join(process.cwd(), 'db', 'schema.sql'), 'utf8'))
  db.exec(readFileSync(join(process.cwd(), 'db', 'seed.sql'), 'utf8'))
  return db
}

/** 取单列标量，空结果折成 0（细节见 verify.ts 注释） */
function num(db: Db, sql: string): number {
  const r = db.prepare(sql).get() as Record<string, unknown> | undefined
  return r ? Number(Object.values(r)[0] ?? 0) : 0
}

// 结论表。和 verify.ts 的区别在语义：
// verify 的 FAIL 是"实现没达成标准"，
// probe 的"缺陷"是"设计本身有洞"——后者更严重，必须改 DDL 而不是改代码。
type Probe = { ok: boolean; title: string; expect: string; got: string }
const probes: Probe[] = []

function probe(title: string, got: number, want: number, digits = 2): void {
  probes.push({
    ok: Math.abs(got - want) < 0.005,
    title,
    expect: digits === 0 ? String(Math.round(want)) : want.toFixed(2),
    got: digits === 0 ? String(Math.round(got)) : got.toFixed(2),
  })
}

// 每一段都新查一次"活跃债务总额"，避免手抄数字抄错。
const ACTIVE_TOTAL = `SELECT SUM(remaining_obligation_cents)/100.0
                        FROM v_debt_state WHERE status='active'`

// ============================================================
// P1 · 冲正：账户余额和额度必须一起回来
//
// 场景：记错了 50 块，写一条 correction 冲掉。
//   花括号里只有 {} —— 每段 probe 用自己的 db，跑完就丢，
//   所以 P1 里插的数据不会影响 P2/P3。
//
// 关键点：冲正这条记录是 direction='in'（钱退回账户），
//   视图算额度时必须把它当"减号"，而不是当一笔新支出。
//   如果 v_envelope_month 只认 entry_kind='expense'，
//   就会出现"账户回了 50、额度还是 1000"的分裂——这就是最初的缺陷。
// ============================================================
{
  const db = freshDb()

  // ① 先花 50 块（餐费额度 1050 → 1000）
  const info = db
    .prepare(
      `INSERT INTO entries (entry_kind, account_id, envelope_id, direction, amount_cents,
                           occurred_on, idempotency_key)
       VALUES ('expense', 1, 4, 'out', 5000, '2026-11-03', 'p1')`,
    )
    .run()

  // ② 冲正上一笔：金额相同、方向相反，并用 corrects_entry_id 指回原件。
  //    lastInsertRowid 就是刚插入那笔的 id，用它建立"谁冲谁"的关系。
  db.prepare(
    `INSERT INTO entries (entry_kind, account_id, envelope_id, direction, amount_cents,
                         occurred_on, corrects_entry_id, idempotency_key, note)
     VALUES ('correction', 1, 4, 'in', 5000, '2026-11-03', ?, 'p1-rev', '冲正')`,
  ).run(info.lastInsertRowid)

  // ③ 两处账必须同时回到原点
  probe(
    'P1 冲正后·账户余额',
    num(db, `SELECT balance_cents/100.0 FROM v_account_balance WHERE account_id=1`),
    5125.27, // 建行期初，一分没动
  )
  probe(
    'P1 冲正后·餐费剩余',
    num(
      db,
      `SELECT remaining_cents/100.0 FROM v_envelope_month
        WHERE month='2026-11' AND envelope_id=4`,
    ),
    1050.0, // 额度也得回满
  )
}

// ============================================================
// P2 · 提前结清：一笔还款覆盖多期
//
// 场景：现金分期还剩 8 期（8×2166 = 17328），一次性还清。
//   这里的关键是 17328 一笔进账，但覆盖了 8 期。
//   如果实现用 COUNT(*) 数还款笔数，这笔只会减 1 期 → 剩 7 期、负债虚高 15162。
//   正确做法：covered_periods 记录"这笔覆盖几期"，视图用 SUM 而不是 COUNT。
// ============================================================
{
  const db = freshDb()
  db.prepare(
    `INSERT INTO entries (entry_kind, account_id, debt_id, direction, amount_cents,
                         covered_periods, occurred_on, idempotency_key, note)
     VALUES ('debt_payment', 1, 2, 'out', 1732800, 8, '2026-11-28', 'p2', '提前结清现金分期')`,
  ).run()

  probe('P2 提前结清后·负债总额', num(db, ACTIVE_TOTAL), 22506.0) // 只剩单笔分期
  probe(
    'P2 提前结清后·剩余期数',
    num(db, `SELECT remaining_periods FROM v_debt_state WHERE id=2`),
    0,
    0,
  )
}

// ============================================================
// P3 · 实付 ≠ 期供：差额必须落地，不能蒸发
//
// 场景：这期该还 682，实际还了 700（多 18）。
//   如果剩余量用「剩余期数 × 月供」估算，那 18 块就既没抵债也没记账，
//   凭空消失。正确做法是「义务总额 − 已还基准 − 实付」，
//   并且把"按原月供继续还会多付多少"暴露成 drift_cents。
//   drift = 32×682 − 21806 = 18 → 提示你末期少还 18。
// ============================================================
{
  const db = freshDb()
  db.prepare(
    `INSERT INTO entries (entry_kind, account_id, debt_id, direction, amount_cents,
                         occurred_on, idempotency_key, note)
     VALUES ('debt_payment', 1, 1, 'out', 70000, '2026-11-28', 'p3', '实还 700，期供 682')`,
  ).run()

  probe('P3 多还 18 元后·负债总额', num(db, ACTIVE_TOTAL), 39134.0) // 39834 − 700
  probe('P3 多还 18 元后·漂移可见', num(db, `SELECT drift_cents/100.0 FROM v_debt_state WHERE id=1`), 18.0)
}

// ============================================================
// P4 · 同月误点两次还款：必须被库挡住
//
// 场景：同一个 SQL 连跑两次，模拟"手抖 / 网络重试"。
//   这里故意不传 idempotency_key —— 因为幂等键可空，
//   而 SQL 的 UNIQUE 约束对 NULL 是放行的（NULL ≠ NULL）。
//   所以光有 UNIQUE 拦不住，必须再加「债务 × 月份」的部分唯一索引。
//
// 为什么不是"插入前先查一下有没有"？
//   因为"先查再插"在并发下仍有窗口：两个请求同时查、都没查到、然后都插。
//   把约束交给数据库，才是唯一的原子保证。
// ============================================================
{
  const db = freshDb()
  const sql = `INSERT INTO entries (entry_kind, account_id, debt_id, direction,
                                    amount_cents, occurred_on, source)
               VALUES ('debt_payment', 1, 1, 'out', 68200, '2026-11-28', 'mcp')`
  db.prepare(sql).run()

  let blocked = false
  try {
    db.prepare(sql).run()
  } catch {
    blocked = true // 抛异常 = 索引生效 = 挡住了
  }

  // 用 1/0 表示"挡没挡住"，好和别的 probe 共用同一套输出
  probe('P4 同月重复还款被挡', blocked ? 1 : 0, 1, 0)
  probe('P4 同月重复后·剩余期数', num(db, `SELECT remaining_periods FROM v_debt_state WHERE id=1`), 32, 0)
}

// ============================================================
// P5 · 还满最后一期：月供必须自己从预算里掉出去
//
// 场景：现金分期 8 期全部还完（每个月一笔，日期各不相同）。
//   还完以后，v_debt_state.monthly_cents 应该归 0，
//   于是 v_monthly_budget.debt_cents 从 2848 自动降到 682。
//   这一步对应你规划里「270607 之后月还款降为 682」——
//   系统不该靠人手改预算，应该自己降。
//
// 注意 8 笔的日期必须分散在 8 个不同月份：
//   「债务 × 月份」唯一索引不允许同月两笔。
// ============================================================
{
  const db = freshDb()
  for (let i = 0; i < 8; i++) {
    const month = String(i + 1).padStart(2, '0') // 01..08
    db.prepare(
      `INSERT INTO entries (entry_kind, account_id, debt_id, direction, amount_cents,
                           occurred_on, idempotency_key)
       VALUES ('debt_payment', 1, 2, 'out', 216600, ?, ?)`,
    ).run(`2026-${month}-28`, `p5-${i}`)
  }

  // 现金分期已还满 → 月供 0 → 预算里只剩单笔分期的 682
  probe(
    'P5 还满 8 期后·月供预算',
    num(db, `SELECT debt_cents/100.0 FROM v_monthly_budget`),
    682.0,
  )
}

// ============================================================
// 出报告
// ============================================================
console.log('\nschema v1 · 对抗性自查')
console.log('='.repeat(78))
for (const p of probes) {
  console.log(`  [${p.ok ? 'OK  ' : '缺陷'}] ${p.title}`)
  if (!p.ok) console.log(`          期望 ${p.expect}   实得 ${p.got}`)
}
console.log('='.repeat(78))
const bad = probes.filter((p) => !p.ok).length
console.log(`  ${probes.length - bad}/${probes.length} 正常，${bad} 处需在 merge 前处理\n`)

// 有缺陷就非 0 退出，让 CI / pre-commit 拦住合并
if (bad > 0) process.exitCode = 1

// ============================================================
// 附：怎么自己加一条 probe
//
//   {
//     const db = freshDb()                       // ① 干净起点
//     db.prepare(`INSERT INTO entries (...) VALUES (...)`).run()   // ② 造场景
//     probe('P6 · 你在防的那件事', num(db, `SELECT ...`), 期望值)   // ③ 断言
//   }
//
// 好的 probe 都长这样："我这样做，系统本该 ____，但它实际 ____"。
// 写不出期望值时，往往说明你还不知道这块该怎么算——
// 那就先想清楚口径，再写代码。
// ============================================================
