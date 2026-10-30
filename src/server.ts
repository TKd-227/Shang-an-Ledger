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
    return { ok: false, error: 'amount 必须是有限数字（浮点数），例如 12.5' }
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
  let raw: unknown
  try {
    raw = await c.req.json() // JSON 语法错误时这里会 throw，不能让它变成 500
  } catch {
    return c.json({ ok: false, error: '请求体不是合法的 JSON' }, 400)
  }

  const parsed = parseTxBody(raw)
  if (!parsed.ok) {
    return c.json({ ok: false, error: parsed.error }, 400)
  }

  const info = db.prepare('INSERT INTO records (amount, note) VALUES (?, ?)').run(parsed.amount, parsed.note)
  const saved = db.prepare('SELECT * FROM records WHERE id = ?').get(info.lastInsertRowid) as TxRecord
  return c.json({ ok: true, saved })
})

// 查流水：从数据库读
app.get('/records', (c) => {
  const records = db.prepare('SELECT * FROM records ORDER BY id').all()
  return c.json({ ok: true, records })
})

serve({ fetch: app.fetch, port: Number(process.env.PORT ?? 3000) }, () => { //这个process.env.PORT是啥，前面也没声明过process，是备用以后的正式服务器端口？
  console.log('Server is running at http://localhost:3000')
})
