// inspect-db.ts —— 只读查看 ledger.db，不写任何数据
import Database from 'better-sqlite3'

const db = new Database('test.db') 

// 全部流水
const rows = db.prepare('SELECT * FROM records ORDER BY id').all()
console.table(rows)   // console.table：按表格打印，比 console.log 好看

// 统计条数
const count : any  = db.prepare('SELECT COUNT(*) AS total FROM records').get()
console.log('总条数:', count.total)

const rows2 = db.prepare(`
  select amount,
         case when amount > 0 then amount end as case_out
  from records
`).all()
console.table(rows2)
