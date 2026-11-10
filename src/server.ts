// server.ts —— 上岸账本 HTTP 层（接 schema.c）
//
// 分工：
//   算账全交给 SQL 视图（v_净资产 / v_可动用 / v_跑道 / v_债务实况 / v_资产余额）
//   这个文件只做三件事：接请求、验参数、把视图结果吐出去
//
// 金额约定：
//   请求里人填「元」（20.5），响应里只给「分」（2050 整数）
//   字段名带单位后缀，看名字就知道要不要除以 100 —— 别靠记
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { db, ensureSchema, seedIfEmpty, toCents, NOW } from './db.js'

ensureSchema()
seedIfEmpty()

// ------------------------------------------------------------------
// 参数校验：不合格就 400，别让 SQLite 的约束错误直接变成 500
// ------------------------------------------------------------------

const 类型表 = ['期初', '收入', '支出', '借入', '借出', '冲正', '转换', '转账', '还款'] as const
type 类型值 = (typeof 类型表)[number]

type 新流水 = {
  类型: 类型值
  金额_分: number
  发出者: 'asset' | 'debt' | null
  接收者: 'asset' | 'debt' | null
  assets_id: number | null
  debts_id: number | null
  counter_assets_id: number | null
  occurred_on: string
  对手方: string | null
  备注: string | null
}

/** 日期必须是真日期：2026-02-30 要拒绝，不能靠正则糊过去 */
function 是真日期(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const [y, m, d] = s.split('-').map(Number) as [number, number, number]
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

type 解析结果 = { ok: true; 值: 新流水 } | { ok: false; error: string }

function 解析流水(raw: unknown): 解析结果 {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, error: '请求体必须是 JSON 对象' }
  }
  const b = raw as Record<string, unknown>

  // 类型
  if (typeof b.类型 !== 'string' || !(类型表 as readonly string[]).includes(b.类型)) {
    return { ok: false, error: `类型必须是：${类型表.join(' / ')}` }
  }

  // 金额：人填元，允许两位小数；NaN / Infinity 都要挡掉
  if (typeof b.金额 !== 'number' || !Number.isFinite(b.金额) || b.金额 <= 0) {
    return { ok: false, error: '金额必须是大于 0 的数字（单位：元），例如 20.5' }
  }

  // 发出者 / 接收者：只能是 asset / debt / null
  const 端 = (v: unknown, 名: string): 'asset' | 'debt' | null | string => {
    if (v === null || v === undefined) return null
    if (v === 'asset' || v === 'debt') return v
    return `${名} 只能是 "asset" / "debt" / null`
  }
  const 发出 = 端(b.发出者, '发出者')
  if (typeof 发出 === 'string' && 发出 !== 'asset' && 发出 !== 'debt') return { ok: false, error: 发出 }
  const 接收 = 端(b.接收者, '接收者')
  if (typeof 接收 === 'string' && 接收 !== 'asset' && 接收 !== 'debt') return { ok: false, error: 接收 }
  if (发出 === null && 接收 === null) {
    return { ok: false, error: '发出者和接收者至少要填一个（钱从哪来、到哪去）' }
  }

  // 日期
  if (typeof b.occurred_on !== 'string' || !是真日期(b.occurred_on)) {
    return { ok: false, error: 'occurred_on 必须是真实日期，格式 2026-11-06' }
  }

  const idOrNull = (v: unknown): number | null | string => {
    if (v === null || v === undefined) return null
    if (typeof v === 'number' && Number.isInteger(v) && v > 0) return v
    return 'id 必须是正整数或 null'
  }
  const 资产id = idOrNull(b.assets_id)
  if (typeof 资产id === 'string') return { ok: false, error: `assets_id：${资产id}` }
  const 债务id = idOrNull(b.debts_id)
  if (typeof 债务id === 'string') return { ok: false, error: `debts_id：${债务id}` }
  const 对端id = idOrNull(b.counter_assets_id)
  if (typeof 对端id === 'string') return { ok: false, error: `counter_assets_id：${对端id}` }

  return {
    ok: true,
    值: {
      类型: b.类型 as 类型值,
      金额_分: toCents(b.金额),
      发出者: 发出,
      接收者: 接收,
      assets_id: 资产id,
      debts_id: 债务id,
      counter_assets_id: 对端id,
      occurred_on: b.occurred_on,
      对手方: typeof b.对手方 === 'string' ? b.对手方 : null,
      备注: typeof b.备注 === 'string' ? b.备注 : null,
    },
  }
}

// ------------------------------------------------------------------
// 路由
// ------------------------------------------------------------------
const app = new Hono()

// 首页：直接读 public/index.html
// 每次请求重新读 → 改完 HTML 刷新浏览器就生效，不用重启服务
app.get('/', (c) => c.html(readFileSync(join(process.cwd(), 'public', 'index.html'), 'utf8')))

app.get('/ping', (c) => c.json({ ok: true, msg: '上岸账本活着', time: new Date().toISOString() }))

// 总览：四个数讲完处境
app.get('/summary', (c) => {
  const 净 = db.prepare('SELECT * FROM v_净资产').get() as Record<string, number>
  const 流 = db.prepare('SELECT * FROM v_跑道').get() as Record<string, number | null>
  return c.json({
    ok: true,
    资产合计_分: 净.资产合计,
    负债合计_分: 净.负债合计,
    净资产_分: 净.净资产,
    可动用_分: 流.可动用现金,
    本月预算_分: 流.预算额,
    跑道月数: 流.跑道月数,
  })
})

// 资产余额
app.get('/assets', (c) => {
  const rows = db
    .prepare('SELECT id, 名目, 种类, 余额 FROM v_资产余额 ORDER BY id')
    .all() as Record<string, number | string>[]
  return c.json({
    ok: true,
    资产: rows.map((r) => ({
      id: r.id,
      名目: r.名目,
      种类: r.种类,
      余额_分: r.余额,
    })),
  })
})

// 债务台账
app.get('/debts', (c) => {
  const rows = db
    .prepare(
      `SELECT id, 名目, 类型, 状态, 债权人, 剩余期数, 剩余义务, 月供
         FROM v_债务实况 ORDER BY id`,
    )
    .all() as Record<string, number | string>[]
  return c.json({
    ok: true,
    债务: rows.map((r) => ({
      id: r.id,
      名目: r.名目,
      类型: r.类型,
      状态: r.状态,
      债权人: r.债权人,
      剩余期数: r.剩余期数,
      剩余义务_分: r.剩余义务,
      月供_分: r.月供,
    })),
  })
})

// 流水列表
app.get('/entries', (c) => {
  const limit = Math.min(Number(c.req.query('limit') ?? 50) || 50, 200)
  const rows = db
    .prepare(
      `SELECT id, 类型, 金额, occurred_on, 对手方, 备注, assets_id, debts_id
         FROM entries ORDER BY occurred_on DESC, id DESC LIMIT ?`,
    )
    .all(limit) as Record<string, number | string | null>[]
  return c.json({
    ok: true,
    流水: rows.map((r) => ({
      id: r.id,
      类型: r.类型,
      金额_分: r.金额,
      occurred_on: r.occurred_on,
      对手方: r.对手方,
      备注: r.备注,
      assets_id: r.assets_id,
      debts_id: r.debts_id,
    })),
  })
})

// 记一笔
app.post('/entries', async (c) => {
  let raw: unknown
  try {
    raw = await c.req.json()
  } catch {
    return c.json({ ok: false, error: '请求体不是合法的 JSON' }, 400)
  }

  const parsed = 解析流水(raw)
  if (!parsed.ok) return c.json({ ok: false, error: parsed.error }, 400)

  const v = parsed.值
  try {
    const info = db
      .prepare(
        `INSERT INTO entries
           (类型, 金额, 发出者, 接收者, 对手方, 备注, occurred_on,
            updated_at, assets_id, debts_id, counter_assets_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ${NOW}, ?, ?, ?)`,
      )
      .run(
        v.类型,
        v.金额_分,
        v.发出者,
        v.接收者,
        v.对手方,
        v.备注,
        v.occurred_on,
        v.assets_id,
        v.debts_id,
        v.counter_assets_id,
      )
    const saved = db
      .prepare('SELECT * FROM entries WHERE id = ?')
      .get(info.lastInsertRowid) as Record<string, unknown>
    return c.json({ ok: true, saved })
  } catch (e) {
    // 数据库的 CHECK / 外键没通过 → 是请求的问题，回 400 而不是 500
    const msg = e instanceof Error ? e.message : '写入失败'
    return c.json({ ok: false, error: `数据库拒绝：${msg}` }, 400)
  }
})

// 端口：部署平台会注入 PORT，本地默认 3000
const port = Number(process.env.PORT ?? 3000)

serve({ fetch: app.fetch, port }, () => {
  console.log(`Server is running at http://localhost:${port}`)
})
