// mcp-http.ts —— shangan-ledger 的 MCP 服务器（Streamable HTTP 入口）
//
// 与 stdio 入口（mcp.ts）的区别：
//   stdio：AI 客户端把服务器当子进程启动，一问一答走标准输入/输出；
//   HTTP ：服务器自己是常驻进程，AI 客户端通过 POST /mcp 发送 JSON-RPC。
//          优点——服务器可以独立部署、可被多个客户端同时访问、可跨机器调用。
//
// 本文件采用「无状态模式」（sessionIdGenerator: undefined）：
//   每个请求创建新的 transport + server 实例，处理完即销毁。
//   不需要管理会话状态，最适合本地单机场景；代价是不支持服务端主动推送。
//
// 端点约定（MCP Streamable HTTP 规范）：
//   POST   /mcp  —— 客户端到服务器的 JSON-RPC 请求（唯一支持的动词）
//   GET    /mcp  —— 无状态模式下不支持，返回 405
//   DELETE /mcp  —— 无状态模式下不支持，返回 405
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { 建Mcp服务器 } from './mcp-core.js'

/** 读取请求体并解析 JSON；MCP 的 handleRequest 接收已解析的对象而非流。 */
function 读取JSON体(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw) return resolve(undefined)
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new Error('请求体不是合法 JSON'))
      }
    })
    req.on('error', reject)
  })
}

/** 统一的 405 响应：无状态模式没有会话，GET / DELETE 无意义。 */
function 回405(res: ServerResponse): void {
  res.writeHead(405, { 'content-type': 'application/json', allow: 'POST' })
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed（仅支持 POST）' }, id: null }))
}

const httpServer = createServer(async (req, res) => {
  const url = (req.url ?? '').split('?')[0]

  // 只在 /mcp 端点上提供 MCP 服务，其他路径一律 404。
  if (url !== '/mcp') {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'Not Found，MCP 端点是 POST /mcp' }))
    return
  }

  if (req.method !== 'POST') {
    回405(res)
    return
  }

  // ---- POST /mcp：无状态处理一个 JSON-RPC 请求 ----
  try {
    const body = await 读取JSON体(req)

    // 每个请求一套全新实例：transport 负责收发，server 负责业务。
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // 无状态：不生成会话 ID
      enableJsonResponse: true, // 用普通 JSON 响应而非 SSE 流
    })
    const server = 建Mcp服务器()

    // 响应结束（或连接断开）后清理，避免句柄泄漏。
    res.on('close', () => {
      void transport.close()
      void server.close()
    })

    await server.connect(transport)
    await transport.handleRequest(req, res, body)
  } catch (e) {
    const msg = e instanceof Error ? e.message : '请求处理失败'
    if (!res.headersSent) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: msg }, id: null }))
    }
  }
})

// 端口约定：MCP_PORT 优先，默认 3001（3000 已留给 dev 服务器）。
const port = Number(process.env.MCP_PORT ?? 3001)

httpServer.listen(port, '127.0.0.1', () => {
  console.log(`[mcp-http] shangan-ledger MCP 已就绪：http://127.0.0.1:${port}/mcp`)
})
