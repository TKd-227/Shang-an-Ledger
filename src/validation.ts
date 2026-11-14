// validation.ts —— 把请求体里的 unknown 解析成带类型的值
//
// 职责边界：
// - 只负责输入形状、基础类型、范围和格式校验；
// - 不连接业务表，不判断某个 ID 是否真实存在；
// - 不认识 Hono，不读取 Request，也不直接决定 HTTP 状态码；
// - 通过统一的“结果”联合类型把错误交回调用方。
//
// 通用约定：校验失败返回 { ok:false, error }；成功返回 { ok:true, v }。
// 调用方必须先检查 ok，再读取 v，不能跳过错误分支。
import { toCents } from './db.js'

/**
 * 检查字符串是否同时满足 YYYY-MM-DD 格式和真实日历日期。
 *
 * 实现分两步：
 * 1. 正则限定长度、数字和连字符位置；
 * 2. Date.UTC 构造日期，再逐项比较年/月/日。
 *
 * 第二步用于识别 2026-02-30 这类会被 Date 自动进位的假日期。
 * 全程使用 UTC，避免服务器本地时区让日期在构造时发生偏移。
 */
export function 是真日期(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const [y, m, d] = s.split('-').map(Number) as [number, number, number]
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

/**
 * 所有字段解析器共用的返回形状。
 *
 * 成功时 v 的类型由泛型 T 决定；失败时只有供客户端理解的 error。
 * 它只是一次解析结果，不代表数据库写入结果。
 */
export type 结果<T> = { ok: true; v: T } | { ok: false; error: string }

/**
 * 要求请求体是非 null、非数组的 JSON 对象。
 *
 * 成功后仅完成对象形状确认，内部字段仍需分别校验。
 * null、数组、字符串和数字都会在这里被拒绝。
 */
export function 要求对象(raw: unknown): 结果<Record<string, unknown>> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, error: '请求体必须是 JSON 对象' }
  }
  return { ok: true, v: raw as Record<string, unknown> }
}

/**
 * 解析一个以“元”为单位的金额，并立即通过 toCents 转成整数分。
 *
 * 空值口径：null 和 undefined 都表示“没有提供”。
 * - 必填时返回错误；
 * - 非必填时统一归一为 null，方便直接写入数据库。
 *
 * 数值口径：只接受有限的 number，且必须 ≥ 0；字符串数字和空字符串不接受。
 * 本函数允许 0。如果具体业务要求“必须大于 0”，由该业务解析器继续检查。
 * 成功返回值单位已经是分，不是元。
 */
export function 取元(v: unknown, 名: string, 必填: boolean): 结果<number | null> {
  if (v === null || v === undefined) {
    return 必填 ? { ok: false, error: `${名} 必填（单位：元）` } : { ok: true, v: null }
  }
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
    return { ok: false, error: `${名} 必须是 ≥ 0 的数字（单位：元）` }
  }
  return { ok: true, v: toCents(v) }
}

/**
 * 解析闭区间 [最小, 最大] 内的整数。
 *
 * null/undefined 的处理与取元一致：必填时报错，非必填时返回 null。
 * Number.isInteger 会拒绝小数、NaN 和 Infinity；字符串数字不会隐式转换。
 * 本函数不做数据库存在性检查，也不决定该整数在业务上代表 ID、期数还是利率。
 */
export function 取整数(v: unknown, 名: string, 必填: boolean, 最小: number, 最大: number): 结果<number | null> {
  if (v === null || v === undefined) {
    return 必填 ? { ok: false, error: `${名} 必填` } : { ok: true, v: null }
  }
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 最小 || v > 最大) {
    return { ok: false, error: `${名} 必须是 ${最小}~${最大} 的整数` }
  }
  return { ok: true, v }
}

/**
 * 解析文本字段。
 *
 * null、undefined 和精确空字符串 '' 都按“未提供”处理：
 * 必填时拒绝，非必填时归一为 null。
 * 其他非字符串值一律拒绝，不会自动调用 String()。
 * 当前不会 trim，也不会把纯空白字符串视为空值；审核备注口径时不要自行假设会清理。
 */
export function 取文本(v: unknown, 名: string, 必填: boolean): 结果<string | null> {
  if (v === null || v === undefined || v === '') {
    return 必填 ? { ok: false, error: `${名} 必填` } : { ok: true, v: null }
  }
  if (typeof v !== 'string') return { ok: false, error: `${名} 必须是字符串` }
  return { ok: true, v }
}

/**
 * 解析真实日历日期，成功时保留原始 YYYY-MM-DD 字符串。
 *
 * 空值规则与取文本一致；非空值必须通过是真日期。
 * 这里只处理日期，不接受日期时间，也不做时区转换。
 */
export function 取日期(v: unknown, 名: string, 必填: boolean): 结果<string | null> {
  if (v === null || v === undefined || v === '') {
    return 必填 ? { ok: false, error: `${名} 必填，格式 2026-11-10` } : { ok: true, v: null }
  }
  if (typeof v !== 'string' || !是真日期(v)) {
    return { ok: false, error: `${名} 必须是真实日期，格式 2026-11-10` }
  }
  return { ok: true, v }
}
