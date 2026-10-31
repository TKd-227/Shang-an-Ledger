import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import Database from 'better-sqlite3'

// 一笔账的形状
type TxRecord = {
  id: number
  amount: number
  note: string
}

// 打开账本文件（没有则创建）——内存数组退役
const db = new Database('ledger.db')

db.exec(` 
create table if not exists records (
  id     integer primary key autoincrement,  
  amount real not null,
  note   text
); `) //autoincrement：自增，插入新行时，自动给 id 分配一个递增数字，不用手动赋值 ; real : 浮点数 类型 ; 


// 校验请求体：amount 必须是浮点数（number），note 必须是字符串
// 返回 { ok: true, ... } 或 { ok: false, error }，方便路由里统一回 400
function parseTxBody(raw: unknown): { ok: true; amount: number; note: string } | { ok: false; error: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, error: '请求体必须是 JSON 对象，形如 {"amount": 12.5, "note": "午饭"}' }
  }

  const { amount, note } = raw as Record<string, unknown>

  // typeof NaN / Infinity 结果也是 'number'，所以要再用 Number.isFinite 挡掉它们
  if (typeof amount !== 'number' || !Number.isFinite(amount)) {
    return { ok: false, error: 'amount 必须存在,且为有限数字（浮点数），例如 12.5' }
  }
  if (typeof note !== 'string') {
    return { ok: false, error: 'note 必须是字符串，例如 "午饭"' }
  }
  if (note.trim() === '') {
    return { ok: false, error: 'note 不能是空字符串' }
  }

  return { ok: true, amount, note }
}

const app = new Hono()

app.get('/ping', (c) => c.json({ ok: true, msg: '上岸账本活着', time: new Date().toISOString() }))

// 记一笔：写进数据库（先校验类型，不合格直接 400）
app.post('/records', async (c) => {
  let raw: unknown ;
  try {
    raw = await c.req.json() // JSON 语法错误时这里会 throw，不能让它变成 500
  } catch {
    return c.json({ ok: false, error: '请求体不是合法的 JSON' }, 400)
  }

  const parsed = parseTxBody(raw)
  if (!parsed.ok) {
    return c.json({ ok: false, error: parsed.error }, 400)
  }

  const info = db.prepare('INSERT INTO records (amount, note) VALUES (?, ?)').run(parsed.amount, parsed.note) //run()会返回回执返回回执:`{changes, lastInsertRowid}`
  const saved = db.prepare('SELECT * FROM records WHERE id = ?').get(info.lastInsertRowid) as TxRecord
  return c.json({ ok: true, saved })
})

// 查流水：从数据库读
app.get('/records', (c) => {
  const records = db.prepare('SELECT * FROM records ORDER BY id').all()
  return c.json({ ok: true, records })
})


// 汇总：总资产(total) / 总收入(income) / 总支出(expense)
// 约定（与现有数据一致）：amount > 0 是收入，amount < 0 是支出
// SQL 里原样求和（可为负数，无匹配行时为 null），返回数字，两位小数由前端格式化
type SummaryRow = { total: number | null; income: number | null; expense: number | null }

app.get('/summary', (c) => {
  // 一条 SQL 把三个数算出来，别把全表读进内存再循环
  // 不写 COALESCE：没有数据时 SUM 返回 NULL，这里就是要让 null 透出去
  const row = db.prepare(`
    SELECT
      SUM(amount)                                        AS total,
      SUM(CASE WHEN amount > 0 THEN amount END)          AS income,
      SUM(CASE WHEN amount < 0 THEN amount END)          AS expense
    FROM records
  `).get() as SummaryRow
/* as SummaryRow 不能省，省了就编译不过
  // A. 不写类型也不断言
  const a = db.prepare(sql).get()
  const aTotal = a.total          // ❌ error TS18046: 'a' is of type 'unknown'.

  // B. 用泛型告诉 prepare 行类型
  const b = db.prepare<[], SummaryRow>(sql).get()
  const bTotal = b.total          // ❌ error TS18048: 'b' is possibly 'undefined'.

  // C. 断言
  const c = db.prepare(sql).get() as SummaryRow
  const cTotal = c.total          // ✅ 通过
*/



  // 金额用数字返回，如果要固定两位小数，需要交给前端处理，用：value.toFixed(2)
  // 这里只负责去掉二进制浮点的尾巴（0.1 + 0.2 = 0.30000000000000004 → 0.3）
  // null 要先挡掉：Math.round(null * 100) 会变成 0，把 null 弄丢
  const round2 = (n: number | null) => (n === null ? null : Math.round(n * 100) / 100)

  return c.json({
    ok: true,
    total: round2(row.total),
    income: round2(row.income),
    expense: round2(row.expense),
  })
})





// process.env.PORT：部署平台（Docker、Railway、Vercel 等）会注入这个环境变量；
// 本地没设就回退到 3000。process 是 Node 注入的全局变量，不用声明。
const port = Number(process.env.PORT ?? 3000)

serve({ fetch: app.fetch, port:port }, () => {
  console.log(`Server is running at http://localhost:${port}`)
})
