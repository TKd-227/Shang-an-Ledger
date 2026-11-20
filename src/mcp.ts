// mcp.ts —— shangan-ledger 的 MCP 服务器（stdio 入口）
//
// stdio 传输：AI 客户端（CodeBuddy / Claude / Cursor 等）把本文件当子进程启动，
// 通过标准输入/输出交换 JSON-RPC。进程由客户端负责启动和关闭。
// 工具注册等共享逻辑在 mcp-core.ts，本文件只负责接线。
//
// 与 server.ts 的关系：
//   server.ts   面向"人 + 浏览器"，走 HTTP；
//   mcp.ts      面向"AI 客户端"，走 stdio；
//   mcp-http.ts 面向"AI 客户端"，走 Streamable HTTP。
//   三者共享同一批业务模块（db / entries），互不依赖。
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { 建Mcp服务器 } from './mcp-core.js'

const server = 建Mcp服务器()

// stdio 传输会一直等待客户端消息；就绪日志走 stderr（core 已把 console.log 改道）。
await server.connect(new StdioServerTransport())
console.error('[mcp] shangan-ledger MCP 服务器已就绪（stdio）')
