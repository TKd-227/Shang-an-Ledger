// entries.ts —— 流水的输入解析、写入及联动估值
//
// 本模块负责一条流水从“未确认的请求数据”到“完整落库”的过程：
//   解析流水：unknown → 新流水，完成字段校验和元转分；
//   记录流水：在一个事务里插入 entries，并按需同步非现金资产估值。
//
// 不写 HTTP 响应，也不 import Hono。错误继续抛给 server 层映射状态码。
// 算账仍由 SQL 视图负责，本模块只维护写入时必须同时成立的状态。
import { db, NOW, toCents } from './db.js'
import { 是真日期 } from './validation.js'

// 类型白名单同时用于运行时校验和 TypeScript 字面量类型推导。
// 新增类型时还要同步检查 schema CHECK、视图及各业务分支，不是只改这里就够。
const 类型表 = ['期初', '收入', '支出', '借入', '借出', '冲正', '转换', '转账', '还款'] as const
type 类型值 = (typeof 类型表)[number]

/**
 * 已完成基础解析、准备写入数据库的一条流水。
 *
 * 金额_分已经转换为分，下游禁止再次乘 100。
 * 金额恒为正数；方向由发出者/接收者及对应 ID 表达，不靠金额正负号。
 * assets_id 是本笔主资产，debts_id 是关联债务，counter_assets_id 是资产对端。
 * occurred_on 是业务发生日期，不是服务器写入时间；写入时间由 NOW 单独维护。
 */
export type 新流水 = {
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

// 与通用“结果”结构相同，但成功值使用“值”字段，以保留现有流水解析接口。
type 解析结果 = { ok: true; 值: 新流水 } | { ok: false; error: string }

/**
 * 把任意请求体解析成新流水。
 *
 * 审核顺序：
 * 1. 请求体必须是对象；
 * 2. 类型必须属于白名单；
 * 3. 金额必须是大于 0 的有限数字，单位为元；
 * 4. 发出者/接收者只能取 asset、debt 或空；
 * 5. occurred_on 必须是真实日期；
 * 6. 三个关联 ID 必须是正整数或空；
 * 7. 覆盖期数缺省为 1，提供时必须是 ≥1 的整数。
 *
 * 本函数不访问数据库：ID 是否存在、外键及更完整的表约束由写入阶段保证。
 * 成功返回前只调用一次 toCents，之后的所有数据库和估值计算都使用分。
 */
export function 解析流水(raw: unknown): 解析结果 {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, error: '请求体必须是 JSON 对象' }
  }
  const b = raw as Record<string, unknown>

  // 类型：先确认 string，再查白名单，避免把对象等值传给 includes。
  if (typeof b.类型 !== 'string' || !(类型表 as readonly string[]).includes(b.类型)) {
    return { ok: false, error: `类型必须是：${类型表.join(' / ')}` }
  }

  // 金额：人填元；NaN / Infinity 都要挡掉。小于等于 0 在这里拒绝。
  if (typeof b.金额 !== 'number' || !Number.isFinite(b.金额) || b.金额 <= 0) {
    return { ok: false, error: '金额必须是大于 0 的数字（单位：元），例如 20.5' }
  }

  /**
   * 解析一个资金端点。
   * null/undefined 统一为 null；合法字符串原样保留；其他值返回错误文本。
   * 因为合法值和错误文本同为 string，下面还要再排除 asset/debt 才能完成收窄。
   */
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

  // 业务日期只存 YYYY-MM-DD，不转换为时间戳。
  if (typeof b.occurred_on !== 'string' || !是真日期(b.occurred_on)) {
    return { ok: false, error: 'occurred_on 必须是真实日期，格式 2026-11-06' }
  }

  /**
   * 解析可空外键 ID。
   * 这里只确认正整数形状；目标行是否存在由 SQLite 外键在事务写入时检查。
   */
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

  // 覆盖期数：一笔还款抵几期。平时不传 = 1；提前结清填实际期数。
  const 期数 = b.覆盖期数 === undefined || b.覆盖期数 === null ? 1 : b.覆盖期数
  if (typeof 期数 !== 'number' || !Number.isInteger(期数) || 期数 < 1) {
    return { ok: false, error: '覆盖期数 必须是大于等于 1 的整数（不传默认 1）' }
  }

  // 到这里才进行元转分；返回对象的金额字段明确命名为金额_分，防止二次换算。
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

/**
 * 流水触及非现金资产时，同步它存于 assets.当前估值 的余额来源。
 *
 * 为什么必须自动：买入 1000 的基金，“它现在值 1000”这件事系统是知道的
 * （金额就在流水上）。让人手动补，就是把已知的事当未知。
 * 市价涨跌才是系统不知道的——那才需要手动 PATCH。
 *
 * 正负号必须与 v_资产余额 完全对称：
 * - 主资产 assets_id：发出者='asset' 时减，否则加；
 * - 对端资产 counter_assets_id：与主资产相反。
 *
 * 现金/预算账户不修改当前估值，因为它们的余额完全由流水视图计算。
 * 金额参数单位是分；日期参数来自流水 occurred_on。
 *
 * 重要边界：本函数自身不开启事务，必须由记录流水在事务内调用。
 * 任一条 UPDATE 失败都应让外层事务回滚，不能留下“流水已写、估值未动”的半状态。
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
    // 查不到时先按现金处理、跳过估值更新；真正的无效 ID 由 entries 外键拒绝。
    if (!r) return true
    return r.种类 === '现金' || r.种类 === '预算账户'
  }
  const 调 = db.prepare(
    `UPDATE assets
        SET 当前估值 = COALESCE(当前估值, 0) + ?, 估值日 = ?, updated_at = ${NOW}
      WHERE id = ?`,
  )

  // 主资产与对端资产的符号相反；两段更新都使用参数化 SQL。
  if (assets_id !== null && !是现金(assets_id)) {
    调.run(发出者 === 'asset' ? -金额 : 金额, 日期, assets_id)
  }
  if (counter_assets_id !== null && !是现金(counter_assets_id)) {
    调.run(发出者 === 'asset' ? 金额 : -金额, 日期, counter_assets_id)
  }
}

/**
 * 原子地记录一条流水，并返回新 entries.id。
 *
 * 事务覆盖：
 * 1. 向 entries 插入流水；
 * 2. 非“期初”流水调用同步非现金估值。
 *
 * better-sqlite3 的 transaction 在回调抛错时回滚，本函数不吞异常。
 * 因此外键、CHECK 或估值 UPDATE 失败都会交回调用方，不能返回假成功。
 *
 * “期初”不同步估值：它是资产自己的起点，非现金资产的初始估值由建资产流程确定。
 * 本函数只返回新 ID；重新 SELECT 和组装 HTTP 响应由 server 路由负责。
 */
export function 记录流水(v: 新流水): number {
  return db.transaction(() => {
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
  })()
}
