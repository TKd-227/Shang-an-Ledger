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


const app = new Hono()

app.get('/ping', (c) => c.json({ ok: true, msg: '上岸账本活着', time: new Date().toISOString() }))

// 记一笔：写进数据库
app.post('/records', async (c) => {
  const body = await c.req.json()
  const info = db.prepare('INSERT INTO records (amount, note) VALUES (?, ?)').run(body.amount, body.note)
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
