// db.ts —— 全项目共享的数据库入口与基础口径
//
// 这个模块承担四项基础设施职责：
//   1. 创建并导出唯一的 better-sqlite3 连接；
//   2. 开启外键、初始化 schema、灌入本地演示数据；
//   3. 提供统一的 SQL 时间戳表达式 NOW；
//   4. 提供唯一的元/分换算入口 toCents / formatCents。
//
// 三条规矩都收在这里，别处不许再写：
//   ① 库里只存整数「分」，人只填「元」，换算只走 toCents / formatCents；
//   ② 时间戳只走 NOW 这一个字符串（UTC + ISO8601，带 Z）；
//   ③ 建表只走 ensureSchema（表已存在就跳过），别在路由里 exec DDL。
//
// 审核顺序建议：先看本文件的单位和时间口径，再看业务模块，最后看 HTTP 路由。
import Database from 'better-sqlite3'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 打开数据库连接。
 *
 * 路径规则：
 * - 默认使用进程当前工作目录下的 ledger.db；
 * - LEDGER_DB 存在时优先使用它，测试借此指向独立数据库；
 * - better-sqlite3 在文件不存在时会创建文件。
 *
 * 注意：process.cwd() 是“启动命令时所在目录”，不一定是源码所在目录。
 * 因此启动和测试都应从项目根目录运行，避免读到另一份数据库或 SQL 文件。
 */
export const db = new Database(process.env.LEDGER_DB ?? 'ledger.db')

/**
 * 为当前连接开启外键。
 *
 * SQLite 的外键检查不是全局开关，而是每个连接各自设置。
 * 如果漏掉这一句，entries/assets/debts 之间的 REFERENCES 不会按预期拦截坏数据。
 */
db.pragma('foreign_keys = ON')

/**
 * 从项目根目录的 db/ 目录读取 SQL 文件。
 * 这里只处理可信的本地文件名，不接收请求参数，因此不构成用户输入拼 SQL 的入口。
 */
const sqlFile = (name: string) => readFileSync(join(process.cwd(), 'db', name), 'utf8')

/**
 * 初始化数据库结构。
 *
 * 当前策略是“存在 assets 表就视为 schema 已初始化”：直接返回；
 * 否则完整执行 db/schema.c.sql。
 *
 * 审核边界：这里不是迁移器，不会逐列比较旧表，也不会升级已有 schema。
 * 修改表结构时不能依赖它自动修补旧数据库，需要单独的迁移方案。
 */
export function ensureSchema(): void {
  const r = db
    .prepare(`SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'assets'`)
    .get() as { c: number }
  if (r.c > 0) return ;
  db.exec(sqlFile('schema.c.sql')) ;
  console.log('[db] 已按 db/schema.c.sql 建表') ;
}

/**
 * 仅在 assets 表为空时执行 seed.c.sql。
 *
 * 目的：本地演示和测试能立即得到一组可查询的数据。
 * 它不是业务记账逻辑，也不会在已有资产时重复灌数。
 * 审核数据问题时，应先区分记录来自 seed 还是来自真实请求。
 */
export function seedIfEmpty(): void {
  const r = db.prepare('SELECT COUNT(*) AS c FROM assets').get() as { c: number }
  if (r.c > 0) return
  db.exec(sqlFile('seed.c.sql'))
  console.log('[db] 已灌入期初数据（db/seed.c.sql）')
}

/**
 * 统一的 SQL 时间戳表达式，而不是已经求值的 JavaScript 时间字符串。
 *
 * 使用方式：把它嵌入 SQL 的赋值位置，由 SQLite 在执行 INSERT/UPDATE 时求值。
 * 输出格式为 UTC ISO8601，例如 2026-11-14T07:00:00Z。
 * 业务模块不应再各自写 datetime('now')，避免时区和格式出现分叉。
 */
export const NOW = `strftime('%Y-%m-%dT%H:%M:%SZ','now')`

/**
 * 元 → 分：20.5 元变成 2050 分，Math.round 负责四舍五入到整数分。
 *
 * 这是项目唯一的元转分入口，业务模块不应再自行写“×100”。
 * 返回值仍是 JavaScript number；调用方负责输入合法性及业务允许的范围。
 * 本函数只负责换算，不负责决定某字段是否必填、是否允许为 0。
 */
export function toCents(元: number): number {
  return Math.round(元 * 100)
}

/**
 * 分 → 元字符串：2050 分变成 "20.50"。
 *
 * 只用于日志或给人看的文本，不参与数据库计算，也不作为 API 的分数值字段。
 * 账务计算继续保留整数分，避免在计算途中重新引入浮点误差。
 */
export function formatCents(分: number): string {
  return (分 / 100).toFixed(2)
}
