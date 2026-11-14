// debts.ts —— 债务字段解析与债务相关写入
//
// 提供三层能力：
//   解析债务字段：把请求对象转换为统一的债务字段；
//   写入债务：单独插入 debts，可供补录或外层事务复用；
//   执行借入：在一个事务内创建债务并记录到账流水。
//
// POST /debts 和 POST /borrow 共用一份解析规则，不写两套校验。
// 本模块不处理 HTTP；数据库异常由 server 层捕获并映射响应。
import { db, NOW } from './db.js'
import { 取元, 取整数, 取文本, 取日期, type 结果 } from './validation.js'

/**
 * 已通过基础解析的债务字段。
 *
 * 金额单位全部是“分”：本金、义务总额、每期还款额都不能再次乘 100。
 * 本金表示实际到手金额；义务总额表示含费用等口径的总还款义务，两者不能混用。
 * 年化利率使用整数基点，例如 550 表示 5.5%，不是元，也不是分。
 * 建账前已还期数只描述建账前历史；系统内新增还款由 entries 记录，不再回写此字段。
 */
export type 债务字段 = {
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

/**
 * 解析债务的公共字段，不执行写库。
 *
 * 主要规则：
 * - 类型缺省为“分期”，只允许“分期/到期”；
 * - 名目和义务总额必填，义务总额必须大于 0；
 * - 金额字段经取元统一从元转换为分；
 * - 期数、还款日、利率和关联资产使用各自的整数范围；
 * - 建账前已还期数缺省为 0，年化利率缺省为 0；
 * - 计息方式缺省为 flat，状态缺省为“在还”；
 * - 分期债务必须提供正的每期还款额和分期总笔数。
 *
 * 这里完成的是请求字段及跨字段校验；关联资产是否存在由数据库外键负责。
 * 返回值可直接交给写入债务或执行借入，不需要再次换算金额。
 */
export function 解析债务字段(b: Record<string, unknown>): 结果<债务字段> {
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

  // 分期类必须交代期数和月供，否则视图算不出剩余。
  if (类型值 === '分期') {
    if (每期还款额.v === null || (每期还款额.v as number) <= 0) {
      return { ok: false, error: '分期类必须给 每期还款额（> 0，单位：元）' }
    }
    if (分期总笔数.v === null) {
      return { ok: false, error: '分期类必须给 分期总笔数' }
    }
  }

  // 集中应用默认值，确保 /debts 与 /borrow 得到完全相同的数据形状。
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

// 所有用户字段都通过 ? 绑定；NOW 是模块内部的固定 SQL 表达式，不含用户输入。
const 建债务SQL = `INSERT INTO debts
  (类型, 名目, 本金, 义务总额, 每期还款额, 分期总笔数, 建账前已还期数,
   首期应还日, 每月还款日, 年化利率, 计息方式, 债权人, 状态, 关联资产, 备注,
   created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${NOW}, ${NOW})`

/**
 * 向 debts 插入一行并返回新 ID。
 *
 * 每期还款额和分期总笔数为空时按数据库现有口径写 0。
 * 本函数自身不开启事务：
 * - 单独补录债务时，一次 INSERT 本身就是单条原子操作；
 * - 借入时由执行借入的外层事务包住本函数和到账流水。
 *
 * 如果未来在本函数前后增加其他写入，必须重新审核事务边界。
 */
export function 写入债务(v: 债务字段): number {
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

/**
 * 执行“借入”业务：新建债务，同时记录一笔资产到账流水。
 *
 * 参数单位与类型：
 * - 债务：已经解析完成的债务字段；
 * - 到账_分：实际到账金额，单位为分；
 * - 资产id：接收资产的 ID；
 * - 日期：业务发生日 occurred_on。
 *
 * 事务必须覆盖 debts 和 entries 两次写入，否则会出现“有债务没到账”
 * 或“有到账没债务”的半状态。任一写入失败，整个事务回滚，异常继续抛出。
 *
 * 到账流水使用 类型='借入'、接收者='asset'，并通过 debts_id 指向新债务。
 * 覆盖期数固定为 1；本金默认值在 server 组装“债务”参数时决定，不在这里隐式修改。
 * 返回值是新债务 ID，到账金额由调用方保留用于响应。
 */
export function 执行借入(债务: 债务字段, 到账_分: number, 资产id: number, 日期: string): number {
  return db.transaction(() => {
    const 债务id = 写入债务(债务)
    db.prepare(
      `INSERT INTO entries
         (类型, 金额, 覆盖期数, 发出者, 接收者, 对手方, 备注, occurred_on,
          updated_at, assets_id, debts_id)
       VALUES ('借入', ?, 1, NULL, 'asset', ?, ?, ?, ${NOW}, ?, ?)`,
    ).run(
      到账_分,
      债务.债权人,
      债务.备注,
      日期,
      资产id,
      债务id,
    )
    return 债务id
  })()
}
