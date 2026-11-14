// api-test.ts —— HTTP 层的回归检查
//
// db:v3 测的是 SQL（视图算得对不对），测不到「接口会不会 400 / 会不会写错表」。
// 这个文件补那一层。
//
// 做法：不启服务器、不占端口。直接调 app.fetch()，等价于发一次真实请求。
// 库用独立的 ledger.test.db，跑完删掉——绝不碰 ledger.db。
//
// 跑法：npm run api:test
import { rmSync } from 'node:fs'

const 测试库 = 'ledger.test.db'
process.env.LEDGER_DB = 测试库
rmSync(测试库, { force: true })

const { app } = await import('./server.js')
const { db } = await import('./db.js')

type 断言 = { ok: boolean; label: string; got: string; want: string }
const 断言表: 断言[] = []

const 元 = (分: number) => (分 / 100).toFixed(2)

function 等(label: string, got: number, want: number): void {
  断言表.push({ ok: Math.abs(got - want) < 0.005, label, got: 元(got), want: 元(want) })
}
function 等于(label: string, got: unknown, want: unknown): void {
  断言表.push({
    ok: JSON.stringify(got) === JSON.stringify(want),
    label,
    got: String(got),
    want: String(want),
  })
}

async function 调(方法: string, 路径: string, 体?: unknown) {
  const r = await app.fetch(
    new Request('http://test' + 路径, {
      method: 方法,
      headers: 体 ? { 'content-type': 'application/json' } : undefined,
      body: 体 ? JSON.stringify(体) : undefined,
    }),
  )
  return { status: r.status, body: (await r.json()) as Record<string, unknown> }
}

const 总览 = async () => (await 调('GET', '/summary')).body as Record<string, number>

// ============================================================
// 一、基线
// ============================================================
const 初 = await 总览()
等('初始·资产合计', 初.资产合计_分, 1211453)
等('初始·负债合计', 初.负债合计_分, 3983400)

// ============================================================
// 二、缺陷 B：转换到非现金资产，钱不能消失
// ============================================================
const 建基金 = await 调('POST', '/assets', {
  种类: '理财',
  名目: '某货币基金',
  取得成本: 0,
  取得日期: '2026-11-09',
  当前估值: 0,
  估值日: '2026-11-09',
})
等于('新建基金·状态', 建基金.status, 200)
const 基金id = (建基金.body.saved as Record<string, number>).id

const 转换 = await 调('POST', '/entries', {
  类型: '转换',
  金额: 1000,
  发出者: 'asset',
  接收者: 'asset',
  assets_id: 1,
  counter_assets_id: 基金id,
  occurred_on: '2026-11-10',
})
等于('转换·状态', 转换.status, 200)

const 转后 = await 总览()
等('转换后·资产合计（应不变）', 转后.资产合计_分, 1211453)
等('转换后·可动用（应 −1000）', 转后.可动用_分, 605153)

const 资产列表 = (await 调('GET', '/assets')).body.资产 as { id: number; 余额_分: number }[]
等('转换后·基金余额', 资产列表.find((a) => a.id === 基金id)!.余额_分, 100000)

// ============================================================
// 三、手动改估值（市价变化），净资产跟着动、流水不动
// ============================================================
const 改估 = await 调('PATCH', `/assets/${基金id}`, { 当前估值: 1100, 估值日: '2026-11-30' })
等于('改估值·状态', 改估.status, 200)
const 涨后 = await 总览()
等('改估值后·资产合计（应 +100）', 涨后.资产合计_分, 1221453)

const 流水数 = ((await 调('GET', '/entries?limit=200')).body.流水 as unknown[]).length
等于('改估值·不产生流水', 流水数, 4) // 3 条期初/转账 + 1 条转换

// ============================================================
// 四、不该被改的东西
// ============================================================
const 改种类 = await 调('PATCH', `/assets/${基金id}`, { 种类: '现金' })
等于('改种类·被拒绝', 改种类.status, 400)
const 改不存在 = await 调('PATCH', '/assets/9999', { 名目: 'x' })
等于('改不存在的资产·404', 改不存在.status, 404)

// ============================================================
// 五、借入：两张表都要变，且金额各走各的
// ============================================================
const 借前 = await 总览()
const 借 = await 调('POST', '/borrow', {
  类型: '分期',
  名目: '测试借款',
  金额: 10000,
  义务总额: 10500,
  每期还款额: 262.5,
  分期总笔数: 40,
  债权人: '某银行',
  首期应还日: '2026-12-28',
  每月还款日: 28,
  assets_id: 1,
  occurred_on: '2026-11-10',
})
等于('借入·状态', 借.status, 200)
const 借后 = await 总览()
等('借入后·可动用 +10000', 借后.可动用_分 - 借前.可动用_分, 1000000)
等('借入后·负债 +10500', 借后.负债合计_分 - 借前.负债合计_分, 1050000)

// ============================================================
// 出报告
// ============================================================
const 宽 = Math.max(...断言表.map((a) => a.label.length)) + 2
console.log('\nAPI 回归测试')
console.log('-'.repeat(宽 + 22))
for (const a of 断言表) {
  console.log(`  ${a.ok ? 'PASS' : 'FAIL'}  ${a.label.padEnd(宽)} ${a.got.padStart(12)}  (期望 ${a.want})`)
}
console.log('-'.repeat(宽 + 22))
const 失败 = 断言表.filter((a) => !a.ok)
console.log(`  ${断言表.length - 失败.length}/${断言表.length} 通过\n`)

// 先关连接再删库：文件句柄还开着时 rmSync 会 EPERM
db.close()
rmSync(测试库, { force: true })

if (失败.length > 0) process.exitCode = 1
