// server.ts —— 上岸账本 HTTP 层（接 schema.c）
//
// 本文件是 HTTP 编排层，审核时重点看“请求如何进入业务、结果如何返回”：
//   1. 读取 JSON、路径参数和查询参数；
//   2. 调用 validation / entries / debts 模块完成解析和业务写入；
//   3. 把成功结果或异常映射为 HTTP 响应；
//   4. 简单查询直接读取 SQL 视图，不在 TypeScript 中重算余额。
//
// 模块分工：
//   db.ts         数据库连接、schema/seed 初始化、NOW、元分换算；
//   validation.ts 通用字段校验，不依赖 Hono；
//   entries.ts    流水解析、流水事务、非现金估值联动；
//   debts.ts      债务解析、债务写入、借入事务。
//
// 算账全交给 SQL 视图（v_净资产 / v_可动用 / v_跑道 / v_债务实况 / v_资产余额）。
//
// 金额约定：
//   请求里人填「元」（20.5），解析模块通过 toCents 转为「分」（2050）；
//   数据库和业务模块使用分，响应中的显式金额字段以 _分 后缀标出单位。
//   审核时重点检查：同一金额只能换算一次，不能漏转，也不能重复乘 100。
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { db, ensureSchema, seedIfEmpty, NOW } from './db.js'
import { 记录流水, 解析流水 } from './entries.js'
import { 执行借入, 解析债务字段, 写入债务 } from './debts.js'
import {
  取元,
  取整数,
  取文本,
  取日期,
  要求对象,
  type 结果,
} from './validation.js'

// 模块加载时先保证表结构存在，再在空资产库中灌入演示数据。
// 这两个动作发生在路由接收请求之前；初始化失败会阻止应用正常启动。
ensureSchema()
seedIfEmpty()  //沐. 正式环境下可注释掉，避免覆盖真实数据

/**
 * 把写入阶段抛出的异常组装成 400 JSON Response。
 *
 * 供资产、债务和借入路由的 catch 使用，避免每个路由重复拼装响应。
 * 返回的是原生 Response，因此路由可以直接 return，不需要 Hono Context。
 * 审核时应继续核对异常来源和状态码归属；本函数本身不区分具体 SQLite 错误码。
 */
function 数据库拒绝(e: unknown): Response {
  const msg = e instanceof Error ? e.message : '写入失败'
  return Response.json({ ok: false, error: `数据库拒绝：${msg}` }, { status: 400 })
}

// ------------------------------------------------------------------
// 路由
// ------------------------------------------------------------------
const app = new Hono()

/**
 * GET / —— 返回单页前端。
 * 每次请求都从 process.cwd()/public/index_v3.html 重新读取，修改 HTML 后无需重启服务。
 * 此路由不接触数据库；文件路径由服务端固定拼接，不接受用户提供的文件名。
 */
app.get('/', (c) => c.html(readFileSync(join(process.cwd(), 'public', 'index_v3.html'), 'utf8')))

/** GET /ping —— 无数据库依赖的存活检查，时间使用标准 ISO8601 UTC 字符串。 */
app.get('/ping', (c) => c.json({ ok: true, msg: '上岸账本活着', time: new Date().toISOString() }))

/**
 * GET /summary —— 返回总览数据。
 * 资产/负债/净资产来自 v_净资产，可动用现金/预算/跑道来自 v_跑道。
 * 本路由只取视图字段并改名，不另行求和；除跑道月数外，金额响应均使用分。
 */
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

/**
 * GET /assets —— 按 ID 顺序列出资产余额。
 * 余额直接来自 v_资产余额：现金类由流水汇总，非现金类读取当前估值。
 * 响应只做字段映射，将视图的“余额”明确改名为“余额_分”。
 */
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

/**
 * POST /assets —— 新建资产，可选地同时建立现金类期初流水。
 *
 * 请求字段分为三组：
 * - 身份与分类：种类、名目；
 * - 价值与日期：取得成本、取得日期、当前估值、估值日；
 * - 现金类期初及辅助信息：期初金额、期初日期、用途、状态、备注。
 *
 * 金额字段都通过取元从元转分；种类除了文本校验，还必须属于种类表白名单。
 * 现金/预算账户的余额靠流水算，因此允许同时记一笔“期初”；
 * 实物/理财等余额靠当前估值，不接受期初金额。
 * 提供期初金额时必须同时提供期初日期。
 *
 * 事务边界：INSERT assets 与可选的 INSERT entries 必须一起成功或一起回滚。
 * 事务只返回新资产 ID；提交后重新读取完整资产行用于响应。
 */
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

/**
 * PATCH /assets/:id —— 部分更新资产，未提供的字段保留旧值。
 *
 * 处理顺序：校验路径 ID → 解析 JSON 对象 → 拒绝修改种类 → 读取旧行。
 * 旧行不存在返回 404；存在时逐字段执行“传了就解析，没传就沿用旧值”。
 * 显式传 null 与完全不传不同：前者进入字段解析器，可能表示清空可选字段。
 *
 * 不能通过本路由修改 id、created_at 和种类；种类会改变余额口径，必须另建资产。
 * 改估值只改变资产表，不产生流水，因为市价变化本身不是现金流。
 * 最终 UPDATE 同时更新 updated_at，并把 updated_by 标为 manual。
 */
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

  // 使用 hasOwnProperty 判断字段是否出现，不能用 truthiness，否则 0、''、null 会被误判为未传。
  const 传了 = (键: string) => Object.prototype.hasOwnProperty.call(b, 键)
  /** 泛型 T 保证解析器结果与旧值类型一致；任何解析失败都直接交回 400 分支。 */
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

/**
 * GET /debts —— 从 v_债务实况读取债务台账。
 * 剩余期数、剩余义务和月供由视图结合 debts 与还款流水计算。
 * 本路由不自行乘除期数；剩余义务和月供在响应中明确使用 _分 后缀。
 */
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

/**
 * POST /debts —— 单独补录一笔债务，不产生资产到账流水。
 * 字段解析及默认值统一交给 debts.ts，避免与 /borrow 的规则分叉。
 * 写入债务只有一条 INSERT；成功后按返回 ID 重新读取完整债务行。
 * 如果需要“借款同时到账”，应使用 /borrow，而不是调用本接口。
 */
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

/**
 * POST /borrow —— 新建债务并记录一笔到账流水。
 *
 * 请求由两部分组成：
 * - 债务字段：与 POST /debts 共用解析债务字段；
 * - 到账信息：金额（元）、assets_id、occurred_on。
 *
 * 到账金额经取元转换为分且必须大于 0；资产 ID 必须是正整数，日期必须真实。
 * 本金缺省为实际到账金额；如果请求显式提供本金，则尊重请求值。
 *
 * 执行借入在 debts.ts 内用一个事务完成两次写入，本路由不把事务拆散。
 * 成功后返回新债务行，并用 到账_分 单独回显本次实际到账金额。
 */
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
    const 债务id = 执行借入(债务, 到账.v as number, 资产id.v as number, 日期.v as string)
    const saved = db.prepare('SELECT * FROM debts WHERE id = ?').get(债务id)
    return c.json({ ok: true, saved, 到账_分: 到账.v })
  } catch (e) {
    return 数据库拒绝(e)
  }
})

/**
 * GET /entries —— 查询流水列表。
 *
 * limit 的取值规则：
 * - 不传默认 50；
 * - Number() 解析后为假值（0、NaN 等）也回退到 50；
 * - 有值时与 200 取较小者。
 *
 * 排序：occurred_on 倒序，同一天内再按 id 倒序，保证最新流水在前。
 * 响应字段将数据库中的“金额”改名为“金额_分”，不改变单位。
 */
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

/**
 * POST /entries —— 记录一条流水。
 *
 * 流程：
 * 1. JSON 解析失败 → 400；
 * 2. 解析流水完成字段校验和元转分，失败 → 400；
 * 3. 记录流水在一个事务内写 entries 并同步非现金资产估值；
 * 4. 成功后按新 ID 读取完整流水行并返回。
 *
 * 数据库 CHECK、外键或事务失败会由 catch 统一转成 400。
 * 这里保留一段独立 catch 是因为要明确说明错误文案与状态码的映射；
 * 它与 数据库拒绝 的行为相同，未来统一错误处理时可作为合并点。
 */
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
    const id = 记录流水(v)
    const saved = db.prepare('SELECT * FROM entries WHERE id = ?').get(id) as Record<string, unknown>
    return c.json({ ok: true, saved })
  } catch (e) {
    // 数据库的 CHECK / 外键没通过 → 是请求的问题，回 400 而不是 500
    const msg = e instanceof Error ? e.message : '写入失败'
    return c.json({ ok: false, error: `数据库拒绝：${msg}` }, 400)
  }
})

/**
 * 导出 Hono 应用实例。
 * api-test 等 Node 环境直接调用 app.fetch，不需要启动网络服务。
 * 只有直接运行 server.ts 时才会进入下面端口监听分支。
 */
export { app }

/**
 * 服务端口：优先读取部署平台注入的 PORT，本地未设置时使用 3000。
 * 注意这里只读取一次环境变量，运行中修改 PORT 不会影响当前进程。
 */
const port = Number(process.env.PORT ?? 3000)

/**
 * 判断当前模块是否是 Node 的直接入口。
 *
 * process.argv[1] 是实际运行脚本路径；import.meta.url 是当前模块路径。
 * 两者的 file:// URL 一致，说明是“node src/server.ts”直接运行。
 * 被 api-test import 时不一致，因此不监听端口，避免测试进程占用网络。
 */
const 是直接运行 =
  ( process.argv[1] !== undefined ) && ( import.meta.url === pathToFileURL(process.argv[1]).href ) ;

/** 直接运行时启动 HTTP 服务；import 场景保持静默，只提供 app 对象。 */
if (是直接运行) {
  serve({ fetch: app.fetch, port }, () => {
    console.log(`Server is running at http://localhost:${port}`)
  })
}
