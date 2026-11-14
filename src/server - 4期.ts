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
import { pathToFileURL } from 'node:url'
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
  覆盖期数: number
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

  // 覆盖期数：一笔还款抵几期。平时不传 = 1；提前结清填实际期数
  const 期数 = b.覆盖期数 === undefined || b.覆盖期数 === null ? 1 : b.覆盖期数
  if (typeof 期数 !== 'number' || !Number.isInteger(期数) || 期数 < 1) {
    return { ok: false, error: '覆盖期数 必须是大于等于 1 的整数（不传默认 1）' }
  }

  return {
    ok: true,
    值: {
      类型: b.类型 as 类型值,
      金额_分: toCents(b.金额),
      覆盖期数: 期数,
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
// 字段解析小工具：把「请求体里的 unknown」变成带类型的值
// 统一风格：返回 { ok, v } 或 { ok, error }，调用方拼成 400
// ------------------------------------------------------------------
type 结果<T> = { ok: true; v: T } | { ok: false; error: string }

function 要求对象(raw: unknown): 结果<Record<string, unknown>> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, error: '请求体必须是 JSON 对象' }
  }
  return { ok: true, v: raw as Record<string, unknown> }
}

/** 元 → 分。人填 20.5，库里存 2050 */
function 取元(v: unknown, 名: string, 必填: boolean): 结果<number | null> {
  if (v === null || v === undefined) {
    return 必填 ? { ok: false, error: `${名} 必填（单位：元）` } : { ok: true, v: null }
  }
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
    return { ok: false, error: `${名} 必须是 ≥ 0 的数字（单位：元）` }
  }
  return { ok: true, v: toCents(v) }
}

function 取整数(v: unknown, 名: string, 必填: boolean, 最小: number, 最大: number): 结果<number | null> {
  if (v === null || v === undefined) {
    return 必填 ? { ok: false, error: `${名} 必填` } : { ok: true, v: null }
  }
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 最小 || v > 最大) {
    return { ok: false, error: `${名} 必须是 ${最小}~${最大} 的整数` }
  }
  return { ok: true, v }
}

function 取文本(v: unknown, 名: string, 必填: boolean): 结果<string | null> {
  if (v === null || v === undefined || v === '') {
    return 必填 ? { ok: false, error: `${名} 必填` } : { ok: true, v: null }
  }
  if (typeof v !== 'string') return { ok: false, error: `${名} 必须是字符串` }
  return { ok: true, v }
}

function 取日期(v: unknown, 名: string, 必填: boolean): 结果<string | null> {
  if (v === null || v === undefined || v === '') {
    return 必填 ? { ok: false, error: `${名} 必填，格式 2026-11-10` } : { ok: true, v: null }
  }
  if (typeof v !== 'string' || !是真日期(v)) {
    return { ok: false, error: `${名} 必须是真实日期，格式 2026-11-10` }
  }
  return { ok: true, v }
}

/** 把数据库约束错误变成 400，而不是 500 */
function 数据库拒绝(e: unknown): Response {
  const msg = e instanceof Error ? e.message : '写入失败'
  return Response.json({ ok: false, error: `数据库拒绝：${msg}` }, { status: 400 })
}

/**
 * 流水触及的非现金资产，估值要跟着动。
 *
 * 为什么必须自动：买入 1000 的基金，"它现在值 1000"这件事系统是知道的
 * （金额就在流水上）。让人手动补，就是把已知的事当未知。
 * 市价涨跌才是系统不知道的——那才需要手动 PATCH。
 *
 * 正负号与 v_资产余额 完全对称：
 *   assets_id     ：发出者='asset' → 减，否则加
 *   counter_assets：反过来
 */
function 同步非现金估值(
  assets_id: number | null,
  counter_assets_id: number | null,
  发出者: 'asset' | 'debt' | null,
  金额: number,
  日期: string,
): void {
  const 取种类 = db.prepare('SELECT 种类 FROM assets WHERE id = ?')
  const 是现金 = (id: number): boolean => {
    const r = 取种类.get(id) as { 种类: string } | undefined
    if (!r) return true // 不存在就交给外键去报错
    return r.种类 === '现金' || r.种类 === '预算账户'
  }
  const 调 = db.prepare(
    `UPDATE assets
        SET 当前估值 = COALESCE(当前估值, 0) + ?, 估值日 = ?, updated_at = ${NOW}
      WHERE id = ?`,
  )

  if (assets_id !== null && !是现金(assets_id)) {
    调.run(发出者 === 'asset' ? -金额 : 金额, 日期, assets_id)
  }
  if (counter_assets_id !== null && !是现金(counter_assets_id)) {
    调.run(发出者 === 'asset' ? 金额 : -金额, 日期, counter_assets_id)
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

// 新建资产
//   现金/预算账户：余额靠流水算，建它时可以顺手记一笔「期初」流水
//   实物/理财等  ：靠 当前估值，不记流水
//   建资产和记期初必须同一个事务，否则会出现「账户建好了、期初没记上」
app.post('/assets', async (c) => {
  let raw: unknown
  try {
    raw = await c.req.json()
  } catch {
    return c.json({ ok: false, error: '请求体不是合法的 JSON' }, 400)
  }
  const 体 = 要求对象(raw)
  if (!体.ok) return c.json({ ok: false, error: 体.error }, 400)
  const b = 体.v

  const 种类表 = ['实物', '理财', '保险', '现金', '债权', '预算账户'] as const

  const 种类 = 取文本(b.种类, '种类', true)
  if (!种类.ok) return c.json({ ok: false, error: 种类.error }, 400)
  if (!(种类表 as readonly string[]).includes(种类.v as string)) {
    return c.json({ ok: false, error: `种类必须是：${种类表.join(' / ')}` }, 400)
  }
  const 名目 = 取文本(b.名目, '名目', true)
  if (!名目.ok) return c.json({ ok: false, error: 名目.error }, 400)

  const 取得成本 = 取元(b.取得成本, '取得成本', false)
  if (!取得成本.ok) return c.json({ ok: false, error: 取得成本.error }, 400)
  const 取得日期 = 取日期(b.取得日期, '取得日期', false)
  if (!取得日期.ok) return c.json({ ok: false, error: 取得日期.error }, 400)
  const 当前估值 = 取元(b.当前估值, '当前估值', false)
  if (!当前估值.ok) return c.json({ ok: false, error: 当前估值.error }, 400)
  const 估值日 = 取日期(b.估值日, '估值日', false)
  if (!估值日.ok) return c.json({ ok: false, error: 估值日.error }, 400)
  const 期初金额 = 取元(b.期初金额, '期初金额', false)
  if (!期初金额.ok) return c.json({ ok: false, error: 期初金额.error }, 400)
  const 期初日期 = 取日期(b.期初日期, '期初日期', false)
  if (!期初日期.ok) return c.json({ ok: false, error: 期初日期.error }, 400)
  const 用途 = 取文本(b.用途, '用途', false)
  if (!用途.ok) return c.json({ ok: false, error: 用途.error }, 400)
  const 状态 = 取文本(b.状态, '状态', false)
  if (!状态.ok) return c.json({ ok: false, error: 状态.error }, 400)
  const 备注 = 取文本(b.备注, '备注', false)
  if (!备注.ok) return c.json({ ok: false, error: 备注.error }, 400)

  const 是现金类 = 种类.v === '现金' || 种类.v === '预算账户'
  if (期初金额.v !== null && !是现金类) {
    return c.json(
      { ok: false, error: '只有 现金 / 预算账户 能带 期初金额；其他种类请用 当前估值' },
      400,
    )
  }
  if (期初金额.v !== null && 期初日期.v === null) {
    return c.json({ ok: false, error: '给了 期初金额 就必须给 期初日期' }, 400)
  }

  try {
    const 建资产 = db.transaction(() => {
      const info = db
        .prepare(
          `INSERT INTO assets
             (种类, 名目, 取得成本, 取得日期, 当前估值, 估值日, 用途, 状态, 备注, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ${NOW}, ${NOW})`,
        )
        .run(
          种类.v,
          名目.v,
          取得成本.v,
          取得日期.v,
          当前估值.v,
          估值日.v,
          用途.v,
          状态.v ?? '待确认',
          备注.v,
        )
      const 新id = Number(info.lastInsertRowid)
      if (期初金额.v !== null) {
        db.prepare(
          `INSERT INTO entries
             (类型, 金额, 覆盖期数, 发出者, 接收者, 备注, occurred_on, assets_id, updated_at)
           VALUES ('期初', ?, 1, NULL, 'asset', '建账户期初', ?, ?, ${NOW})`,
        ).run(期初金额.v, 期初日期.v, 新id)
      }
      return 新id
    })
    const id = 建资产()
    const saved = db.prepare('SELECT * FROM assets WHERE id = ?').get(id)
    return c.json({ ok: true, saved })
  } catch (e) {
    return 数据库拒绝(e)
  }
})

// 改资产（只改传了的字段）
//   不能改：id（身份）、created_at（审计）、种类（改了余额口径会变）
//   改估值只影响「资产合计」，不产生流水——房子涨价本来就没有现金流
app.patch('/assets/:id', async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isInteger(id) || id <= 0) {
    return c.json({ ok: false, error: 'id 必须是正整数' }, 400)
  }

  let raw: unknown
  try {
    raw = await c.req.json()
  } catch {
    return c.json({ ok: false, error: '请求体不是合法的 JSON' }, 400)
  }
  const 体 = 要求对象(raw)
  if (!体.ok) return c.json({ ok: false, error: 体.error }, 400)
  const b = 体.v

  if (Object.prototype.hasOwnProperty.call(b, '种类')) {
    return c.json(
      { ok: false, error: '种类 不能改（改了余额口径会变）。要换种类就新建一个，旧的标成 已处置' },
      400,
    )
  }

  const 旧 = db.prepare('SELECT * FROM assets WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined
  if (!旧) return c.json({ ok: false, error: `没有 id=${id} 的资产` }, 404)

  const 传了 = (键: string) => Object.prototype.hasOwnProperty.call(b, 键)
  /** 传了就用新值，没传就保留旧值 */
  const 取或旧 = <T>(键: string, 解析: () => 结果<T>, 旧值: T): 结果<T> =>
    传了(键) ? 解析() : { ok: true, v: 旧值 }

  const 名目 = 取或旧('名目', () => 取文本(b.名目, '名目', true), 旧.名目 as string | null)
  if (!名目.ok) return c.json({ ok: false, error: 名目.error }, 400)
  const 取得成本 = 取或旧('取得成本', () => 取元(b.取得成本, '取得成本', false), 旧.取得成本 as number | null)
  if (!取得成本.ok) return c.json({ ok: false, error: 取得成本.error }, 400)
  const 取得日期 = 取或旧('取得日期', () => 取日期(b.取得日期, '取得日期', false), 旧.取得日期 as string | null)
  if (!取得日期.ok) return c.json({ ok: false, error: 取得日期.error }, 400)
  const 当前估值 = 取或旧('当前估值', () => 取元(b.当前估值, '当前估值', false), 旧.当前估值 as number | null)
  if (!当前估值.ok) return c.json({ ok: false, error: 当前估值.error }, 400)
  const 估值日 = 取或旧('估值日', () => 取日期(b.估值日, '估值日', false), 旧.估值日 as string | null)
  if (!估值日.ok) return c.json({ ok: false, error: 估值日.error }, 400)
  const 用途 = 取或旧('用途', () => 取文本(b.用途, '用途', false), 旧.用途 as string | null)
  if (!用途.ok) return c.json({ ok: false, error: 用途.error }, 400)
  const 状态 = 取或旧('状态', () => 取文本(b.状态, '状态', false), 旧.状态 as string | null)
  if (!状态.ok) return c.json({ ok: false, error: 状态.error }, 400)
  const 备注 = 取或旧('备注', () => 取文本(b.备注, '备注', false), 旧.备注 as string | null)
  if (!备注.ok) return c.json({ ok: false, error: 备注.error }, 400)

  try {
    db.prepare(
      `UPDATE assets
          SET 名目 = ?, 取得成本 = ?, 取得日期 = ?, 当前估值 = ?, 估值日 = ?,
              用途 = ?, 状态 = ?, 备注 = ?, updated_at = ${NOW}, updated_by = 'manual'
        WHERE id = ?`,
    ).run(
      名目.v,
      取得成本.v,
      取得日期.v,
      当前估值.v,
      估值日.v,
      用途.v,
      状态.v,
      备注.v,
      id,
    )
    const saved = db.prepare('SELECT * FROM assets WHERE id = ?').get(id)
    return c.json({ ok: true, saved })
  } catch (e) {
    return 数据库拒绝(e)
  }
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

// 债务字段解析：POST /debts 和 POST /borrow 共用一份规则
// （两个接口都建债务，校验绝不能写两套）
type 债务字段 = {
  类型: string
  名目: string
  本金: number | null
  义务总额: number
  每期还款额: number | null
  分期总笔数: number | null
  建账前已还期数: number
  首期应还日: string | null
  每月还款日: number | null
  年化利率: number
  计息方式: string
  债权人: string | null
  状态: string
  关联资产: number | null
  备注: string | null
}

function 解析债务字段(b: Record<string, unknown>): 结果<债务字段> {
  const 类型 = 取文本(b.类型, '类型', false)
  if (!类型.ok) return 类型
  const 类型值 = 类型.v ?? '分期'
  if (类型值 !== '分期' && 类型值 !== '到期') {
    return { ok: false, error: '类型 只能是 分期 或 到期' }
  }

  const 名目 = 取文本(b.名目, '名目', true)
  if (!名目.ok) return 名目
  const 义务总额 = 取元(b.义务总额, '义务总额', true)
  if (!义务总额.ok) return 义务总额
  if ((义务总额.v as number) <= 0) {
    return { ok: false, error: '义务总额 必须大于 0' }
  }
  const 本金 = 取元(b.本金, '本金', false)
  if (!本金.ok) return 本金
  const 每期还款额 = 取元(b.每期还款额, '每期还款额', false)
  if (!每期还款额.ok) return 每期还款额
  const 分期总笔数 = 取整数(b.分期总笔数, '分期总笔数', false, 1, 600)
  if (!分期总笔数.ok) return 分期总笔数
  const 建账前已还期数 = 取整数(b.建账前已还期数, '建账前已还期数', false, 0, 600)
  if (!建账前已还期数.ok) return 建账前已还期数
  const 首期应还日 = 取日期(b.首期应还日, '首期应还日', false)
  if (!首期应还日.ok) return 首期应还日
  const 每月还款日 = 取整数(b.每月还款日, '每月还款日', false, 1, 31)
  if (!每月还款日.ok) return 每月还款日
  const 年化利率 = 取整数(b.年化利率, '年化利率', false, 0, 10000)
  if (!年化利率.ok) return 年化利率
  const 计息方式 = 取文本(b.计息方式, '计息方式', false)
  if (!计息方式.ok) return 计息方式
  const 债权人 = 取文本(b.债权人, '债权人', false)
  if (!债权人.ok) return 债权人
  const 状态 = 取文本(b.状态, '状态', false)
  if (!状态.ok) return 状态
  const 关联资产 = 取整数(b.关联资产, '关联资产', false, 1, Number.MAX_SAFE_INTEGER)
  if (!关联资产.ok) return 关联资产
  const 备注 = 取文本(b.备注, '备注', false)
  if (!备注.ok) return 备注

  // 分期类必须交代期数和月供，否则视图算不出剩余
  if (类型值 === '分期') {
    if (每期还款额.v === null || (每期还款额.v as number) <= 0) {
      return { ok: false, error: '分期类必须给 每期还款额（> 0，单位：元）' }
    }
    if (分期总笔数.v === null) {
      return { ok: false, error: '分期类必须给 分期总笔数' }
    }
  }

  return {
    ok: true,
    v: {
      类型: 类型值,
      名目: 名目.v as string,
      本金: 本金.v,
      义务总额: 义务总额.v as number,
      每期还款额: 每期还款额.v,
      分期总笔数: 分期总笔数.v,
      建账前已还期数: (建账前已还期数.v ?? 0) as number,
      首期应还日: 首期应还日.v,
      每月还款日: 每月还款日.v,
      年化利率: (年化利率.v ?? 0) as number,
      计息方式: 计息方式.v ?? 'flat',
      债权人: 债权人.v,
      状态: 状态.v ?? '在还',
      关联资产: 关联资产.v,
      备注: 备注.v,
    },
  }
}

const 建债务SQL = `INSERT INTO debts
  (类型, 名目, 本金, 义务总额, 每期还款额, 分期总笔数, 建账前已还期数,
   首期应还日, 每月还款日, 年化利率, 计息方式, 债权人, 状态, 关联资产, 备注,
   created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${NOW}, ${NOW})`

function 写入债务(v: 债务字段): number {
  const info = db
    .prepare(建债务SQL)
    .run(
      v.类型,
      v.名目,
      v.本金,
      v.义务总额,
      v.每期还款额 ?? 0,
      v.分期总笔数 ?? 0,
      v.建账前已还期数,
      v.首期应还日,
      v.每月还款日,
      v.年化利率,
      v.计息方式,
      v.债权人,
      v.状态,
      v.关联资产,
      v.备注,
    )
  return Number(info.lastInsertRowid)
}

// 新建一笔债务（补录用，不产生流水）
app.post('/debts', async (c) => {
  let raw: unknown
  try {
    raw = await c.req.json()
  } catch {
    return c.json({ ok: false, error: '请求体不是合法的 JSON' }, 400)
  }
  const 体 = 要求对象(raw)
  if (!体.ok) return c.json({ ok: false, error: 体.error }, 400)
  const 字段 = 解析债务字段(体.v)
  if (!字段.ok) return c.json({ ok: false, error: 字段.error }, 400)

  try {
    const id = 写入债务(字段.v)
    const saved = db.prepare('SELECT * FROM debts WHERE id = ?').get(id)
    return c.json({ ok: true, saved })
  } catch (e) {
    return 数据库拒绝(e)
  }
})

// 借入：建债务 + 记一笔到账流水
// 两张表必须原子——否则会出现「有债务、没钱进来」的账
app.post('/borrow', async (c) => {
  let raw: unknown
  try {
    raw = await c.req.json()
  } catch {
    return c.json({ ok: false, error: '请求体不是合法的 JSON' }, 400)
  }
  const 体 = 要求对象(raw)
  if (!体.ok) return c.json({ ok: false, error: 体.error }, 400)
  const b = 体.v

  const 字段 = 解析债务字段(b)
  if (!字段.ok) return c.json({ ok: false, error: 字段.error }, 400)

  const 到账 = 取元(b.金额, '金额（到账）', true)
  if (!到账.ok) return c.json({ ok: false, error: 到账.error }, 400)
  if ((到账.v as number) <= 0) {
    return c.json({ ok: false, error: '金额（到账）必须大于 0' }, 400)
  }
  const 资产id = 取整数(b.assets_id, 'assets_id', true, 1, Number.MAX_SAFE_INTEGER)
  if (!资产id.ok) return c.json({ ok: false, error: 资产id.error }, 400)
  const 日期 = 取日期(b.occurred_on, 'occurred_on', true)
  if (!日期.ok) return c.json({ ok: false, error: 日期.error }, 400)

  // 本金 = 实际到手。没单独给就用到账金额
  const 债务 = { ...字段.v, 本金: 字段.v.本金 ?? (到账.v as number) }

  try {
    const 借入 = db.transaction(() => {
      const 债务id = 写入债务(债务)
      db.prepare(
        `INSERT INTO entries
           (类型, 金额, 覆盖期数, 发出者, 接收者, 对手方, 备注, occurred_on,
            updated_at, assets_id, debts_id)
         VALUES ('借入', ?, 1, NULL, 'asset', ?, ?, ?, ${NOW}, ?, ?)`,
      ).run(
        到账.v,
        债务.债权人,
        债务.备注,
        日期.v,
        资产id.v,
        债务id,
      )
      return 债务id
    })
    const 债务id = 借入()
    const saved = db.prepare('SELECT * FROM debts WHERE id = ?').get(债务id)
    return c.json({ ok: true, saved, 到账_分: 到账.v })
  } catch (e) {
    return 数据库拒绝(e)
  }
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
    // 插流水 + 同步估值必须原子：一个改了一个没改，账就散了。
    // 「期初」不同步——它是资产自己的起点，估值在建资产时就定了。
    const 写入 = db.transaction(() => {
      const info = db
        .prepare(
          `INSERT INTO entries
             (类型, 金额, 覆盖期数, 发出者, 接收者, 对手方, 备注, occurred_on,
              updated_at, assets_id, debts_id, counter_assets_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${NOW}, ?, ?, ?)`,
        )
        .run(
          v.类型,
          v.金额_分,
          v.覆盖期数,
          v.发出者,
          v.接收者,
          v.对手方,
          v.备注,
          v.occurred_on,
          v.assets_id,
          v.debts_id,
          v.counter_assets_id,
        )
      const 新id = Number(info.lastInsertRowid)
      if (v.类型 !== '期初') {
        同步非现金估值(v.assets_id, v.counter_assets_id, v.发出者, v.金额_分, v.occurred_on)
      }
      return 新id
    })
    const id = 写入()
    const saved = db.prepare('SELECT * FROM entries WHERE id = ?').get(id) as Record<string, unknown>
    return c.json({ ok: true, saved })
  } catch (e) {
    // 数据库的 CHECK / 外键没通过 → 是请求的问题，回 400 而不是 500
    const msg = e instanceof Error ? e.message : '写入失败'
    return c.json({ ok: false, error: `数据库拒绝：${msg}` }, 400)
  }
})

export { app }

// 端口：部署平台会注入 PORT，本地默认 3000
const port = Number(process.env.PORT ?? 3000)

// 只有「直接运行这个文件」才监听端口。
// 被 import 时（比如 api-test）不监听——测试直接调 app.fetch，不占端口、不用联网。
const 是直接运行 =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href

if (是直接运行) {
  serve({ fetch: app.fetch, port }, () => {
    console.log(`Server is running at http://localhost:${port}`)
  })
}
