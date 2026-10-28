import Database from 'better-sqlite3'

// 打开数据库文件：没有就自动创建，有就接着用
const db = new Database('test.db')

// 建表：IF NOT EXISTS = 已经建过就不重复建
db.exec(`
  CREATE TABLE IF NOT EXISTS records (
    id     INTEGER PRIMARY KEY AUTOINCREMENT,
    amount REAL NOT NULL,
    note   TEXT
  )
`)

// 插两笔账：问号 = 安全填空，run() 时按顺序填进去
db.prepare('INSERT INTO records (amount, note) VALUES (?, ?)').run(-25.5, '晚饭烧鸡')
db.prepare('INSERT INTO records (amount, note) VALUES (?, ?)').run(5700, '工资到账')

// 查出来打印
const rows = db.prepare('SELECT * FROM records ORDER BY id').all()
console.log(rows)



