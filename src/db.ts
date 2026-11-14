// db.ts —— 数据库入口：开库、建表、钱换算
//
// 三条规矩都收在这里，别处不许再写：
//   ① 库里只存整数「分」，人只填「元」，换算只走 toCents / formatCents
//   ② 时间戳只走 NOW 这一个字符串（UTC + ISO8601，带 Z）
//   ③ 建表只走 ensureSchema（表已存在就跳过），别在路由里 exec DDL
import Database from 'better-sqlite3'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// 库文件路径可以用环境变量覆盖：测试时指向独立的库，绝不碰你的真账
export const db = new Database(process.env.LEDGER_DB ?? 'ledger.db')

// SQLite 的外键检查是每个连接各自的开关，必须手动打开
db.pragma('foreign_keys = ON')

const sqlFile = (name: string) => readFileSync(join(process.cwd(), 'db', name), 'utf8')

/** 表不存在才建。存在就跳过——不去猜「缺哪张」，那种聪明反而是坑。 */
export function ensureSchema(): void {
  const r = db
    .prepare(`SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'assets'`)
    .get() as { c: number }
  if (r.c > 0) return ;
  db.exec(sqlFile('schema.c.sql')) ;
  console.log('[db] 已按 db/schema.c.sql 建表') ;
}

/** 资产表空着才灌期初数据（只为本地演示方便，不是业务逻辑） */
export function seedIfEmpty(): void {
  const r = db.prepare('SELECT COUNT(*) AS c FROM assets').get() as { c: number }
  if (r.c > 0) return
  db.exec(sqlFile('seed.c.sql'))
  console.log('[db] 已灌入期初数据（db/seed.c.sql）')
}

/** 统一的时间戳写法：UTC、ISO8601、带 Z。别处别再写 datetime('now')。 */
export const NOW = `strftime('%Y-%m-%dT%H:%M:%SZ','now')`

/**
 * 元 → 分。人填 20.5，库里存 2050。
 * 唯一收费站在这里：别处不许出现 *100。
 */
export function toCents(元: number): number {
  return Math.round(元 * 100)
}

/** 分 → 元，只用于打日志和人看的字符串，不参与计算 */
export function formatCents(分: number): string {
  return (分 / 100).toFixed(2)
}

