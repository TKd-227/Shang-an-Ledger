
//2期 : 261017·始
import { serve } from '@hono/node-server'
import { Hono } from 'hono'

// 一笔账的形状
type TxRecord = {
  id: number
  amount: number   // 金额：正数=收，负数=出
  note: string     // 备注
}

const app = new Hono()

// 内存账本：存在变量里，服务器一关就清零（下一步换 SQLite 就是解决这个）
const records: TxRecord[] = []
let nextId = 1

app.get('/ping', (c) => c.json({ ok: true, msg: '上岸账本活着', time: new Date().toISOString() }))


// 记一笔：客人带着货（请求体）来
app.post('/records', async (c) => {  // "/records"只是一个"路径名"，哪怕用"/abc"也行 ;
  const body = await c.req.json()      //这个c是哪来的？: 这个"c"用于接收Hono里自带的形式参数 ;
  // 接货：把请求体里的 JSON 拆开
  const record: TxRecord = {
    id: nextId,
    amount: body.amount,
    note: body.note,
  }
  records.push(record) 
  nextId++
  return c.json({ ok: true, saved: record })
})

// 查流水：把账本翻给人看
app.get('/records', (c) => c.json({ ok: true, records }))

serve({ fetch: app.fetch, port: 3000 }, (info) => {  //开启服务器, //这里fetch的是{app.fetch:https://localhost},port是":3000" ,正式上线时需换回正式地址和端口 ; 布狄评价.这理解错了一半 ;
  /* 打算 : 这个留到要上线时再理清，那时问题多可以更看清本质 ;
  - “上线配置”是典型的‘用的时候才学得会’的知识。
  - 环境变量、DNS、反向代理、https 证书——脱离真实部署场景，它们就是一堆名词；
  - 真到了部署那天，云平台会亲自把它们一个个怼到你脸上，那时候每个概念都带着真实报错和真实动机
  */
  console.log(`Server is running at http://localhost:3000`)
})
