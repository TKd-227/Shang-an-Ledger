// mcp.ts —— shangan-ledger 的 MCP 服务器（stdio 传输）
//
// MCP（Model Context Protocol）是让 AI 客户端（CodeBuddy / Claude / Cursor 等）
// 调用外部工具的标准协议。本文件把账本的核心能力包装成 MCP 工具：
//   AI 不再走 HTTP，而是直接调用本进程里的业务函数。
//
// 与 server.ts 的关系：
//   server.ts 面向"人 + 浏览器"，走 HTTP；
//   mcp.ts    面向"AI 客户端"，走 stdio 上的 JSON-RPC。
//   两者共享同一批业务模块（db / entries），互不依赖。
//
// 学习要点（stdio MCP 服务器的三条铁律）：
//   ① stdout 只能输出 MCP 协议报文，任何 console.log 都会破坏会话；
//      因此本文件把 console.log 改道 stderr。
//   ② db.ts 用 process.cwd() 定位 ledger.db 和 db/*.sql，
//      所以必须先把工作目录固定到项目根，再动态加载业务模块。
//   ③ stdio 服务器由客户端（AI 应用）负责启动和关闭，自己不要当常驻服务跑。
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'


// 铁律①：普通日志全部改道 stderr，保证 stdout 干净。
console.log = (...args: unknown[]) => console.error(...args)

// 铁律②：先切到项目根，再加载依赖 cwd 的业务模块（ESM 下 import 会提升，
// 所以这里必须用动态 import，保证 chdir 先执行）。
const 这里 = dirname(fileURLToPath(import.meta.url))
process.chdir(resolve(这里, '..'))

const { db, ensureSchema, seedIfEmpty } = await import('./db.js')
const { 解析流水, 记录流水 } = await import('./entries.js')

ensureSchema()
seedIfEmpty()

// ------------------------------------------------------------------
// 工具响应的统一组装：MCP 规定结果放在 content 数组里，这里只发文本。
// ------------------------------------------------------------------
type 工具结果 = {
  content: { type: 'text'; text: string }[]
  isError?: boolean
}
const 文本 = (data: unknown): 工具结果 => ({
  content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
})
const 失败 = (msg: string): 工具结果 => ({
  content: [{ type: 'text', text: msg }],
  isError: true,
})

// ------------------------------------------------------------------
// 注册 MCP 服务器与工具
// ------------------------------------------------------------------
// ① server 级说明：握手时自动送达宿主
const server = new McpServer(
  { name: 'shangan-ledger', version: '0.1.0' },
  {
    instructions: `上岸账本是"预算制"账本：先设月预算，支出对照预算，债务为一等公民。
金额一律以分存储（字段带 _分 后缀）。适合"个人考公､考研等的争取上岸期间"做"生活预算管理"，不是复式记账工具。`
  }
)

// ② 每个 tool 的 description 写业务语义，不只写参数
//  可动用现金 = 现金余额 − 本月剩余预算 —— 这种口径必须写进 description

/** GET /summary 的 MCP 版：总览数据来自 SQL 视图，金额单位为分。 */
server.registerTool(
  'get_summary',
  {
    title: '总览',
    description:
      '查账本总览（预算制）：返回资产合计、负债合计、净资产、可动用现金、本月预算、跑道月数。' +
      '可动用现金 = 现金余额 − 本月剩余预算。金额字段以 _分 结尾，单位为分。',
  },
  async () => {
    const 净 = db.prepare('SELECT * FROM v_净资产').get() as Record<string, number>
    const 流 = db.prepare('SELECT * FROM v_跑道').get() as Record<string, number | null>
    return 文本({
      ok: true,
      资产合计_分: 净.资产合计,
      负债合计_分: 净.负债合计,
      净资产_分: 净.净资产,
      可动用_分: 流.可动用现金,
      本月预算_分: 流.预算额,
      跑道月数: 流.跑道月数,
    })
  },
)

/** GET /assets 的 MCP 版：列出资产余额。 */
server.registerTool(
  'list_assets',
  { title: '资产列表', description: '按 ID 顺序列出所有资产及其余额（分）。' },
  async () => {
    const rows = db
      .prepare('SELECT id, 名目, 种类, 余额 FROM v_资产余额 ORDER BY id')
      .all() as Record<string, number | string>[]
    return 文本({
      ok: true,
      资产: rows.map((r) => ({ id: r.id, 名目: r.名目, 种类: r.种类, 余额_分: r.余额 })),
    })
  },
)

/** GET /debts 的 MCP 版：债务台账。 */
server.registerTool(
  'list_debts',
  { title: '债务列表', description: '列出债务台账：剩余期数、剩余义务（分）、月供（分）。' },
  async () => {
    const rows = db
      .prepare(
        `SELECT id, 名目, 类型, 状态, 债权人, 剩余期数, 剩余义务, 月供
           FROM v_债务实况 ORDER BY id`,
      )
      .all() as Record<string, number | string>[]
    return 文本({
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
  },
)

/** GET /entries 的 MCP 版：查询最近的流水。 */
server.registerTool(
  'list_entries',
  {
    title: '流水查询',
    description: '按发生日期倒序返回最近的流水，金额单位为分。',
    inputSchema: { limit: z.number().int().min(1).max(200).default(50) },
  },
  async ({ limit }) => {
    const rows = db
      .prepare(
        `SELECT id, 类型, 金额, occurred_on, 对手方, 备注, assets_id, debts_id
           FROM entries ORDER BY occurred_on DESC, id DESC LIMIT ?`,
      )
      .all(limit) as Record<string, number | string | null>[]
    return 文本({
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
  },
)

/**
 * POST /entries 的 MCP 版：让 AI 直接记一笔流水。
 *
 * 金额参数是"元"（人话单位），内部交给 解析流水 完成校验和元转分，
 * 再由 记录流水 在事务里落库——与 HTTP 路由完全同一套业务代码。
 * 校验失败或数据库拒绝时返回 isError: true，AI 能看到具体原因。
 */
server.registerTool(
  'add_entry',
  {
    title: '记流水',
    description:
      '记录一笔流水。金额单位是元（如 20.5）。方向用 发出者/接收者（"asset" 或 "debt"）表达，至少填一个；' +
      'assets_id 是本笔主资产，counter_assets_id 是资产对端，debts_id 是关联债务。日期格式 YYYY-MM-DD。',
    inputSchema: {
      类型: z.enum(['期初', '收入', '支出', '借入', '借出', '冲正', '转换', '转账', '还款']),
      金额: z.number().positive().describe('金额，单位：元，例如 20.5'),
      occurred_on: z.string().describe('业务发生日期，格式 2026-11-06'),
      发出者: z.enum(['asset', 'debt']).optional(),
      接收者: z.enum(['asset', 'debt']).optional(),
      assets_id: z.number().int().positive().optional(),
      counter_assets_id: z.number().int().positive().optional(),
      debts_id: z.number().int().positive().optional(),
      覆盖期数: z.number().int().min(1).optional().describe('一笔还款抵几期，默认 1'),
      对手方: z.string().optional(),
      备注: z.string().optional(),
    },
  },
  async (args) => {
    const parsed = 解析流水(args)
    if (!parsed.ok) return 失败(`校验失败：${parsed.error}`)
    try {
      const id = 记录流水(parsed.值)
      const saved = db.prepare('SELECT * FROM entries WHERE id = ?').get(id)
      return 文本({ ok: true, saved })
    } catch (e) {
      const msg = e instanceof Error ? e.message : '写入失败'
      return 失败(`数据库拒绝：${msg}`)
    }
  },
)

// ------------------------------------------------------------------
// 启动：stdio 传输会一直等待客户端消息，进程由客户端管理。
// ------------------------------------------------------------------
await server.connect(new StdioServerTransport())
console.error('[mcp] shangan-ledger MCP 服务器已就绪（stdio）')



