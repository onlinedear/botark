import { afterEach, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ACP_ROOM_TOOLS } from '@shared/ipc'
import { isRoomToolPermission, RoomMcpServer, type RoomToolCaller } from './roomMcpServer'

const servers: RoomMcpServer[] = []
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close()
})

function start(answer?: (callId: string, caller: RoomToolCaller, tool: string, args: Record<string, unknown>) => void) {
  const calls: Array<{ caller: RoomToolCaller; tool: string; args: Record<string, unknown> }> = []
  const server: RoomMcpServer = new RoomMcpServer((callId, caller, tool, args) => {
    calls.push({ caller, tool, args })
    if (answer) answer(callId, caller, tool, args)
    else server.settle(callId, true, { echoed: tool, room: caller.roomId })
  })
  servers.push(server)
  return { server, calls }
}

async function connect(entry: { url: string; headers: Array<{ name: string; value: string }> }) {
  const headers = Object.fromEntries(entry.headers.map((h) => [h.name, h.value]))
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers } }))
  return client
}

describe('RoomMcpServer', () => {
  it('lists the room tools and forwards a call attributed to its token', async () => {
    const { server, calls } = start()
    const entry = await server.serverFor({ accountId: 'acc', roomId: 'room_1', botId: 'bot_a' })
    expect(entry.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    const client = await connect(entry)
    const tools = await client.listTools()
    expect(tools.tools.map((t) => t.name)).toEqual([...ACP_ROOM_TOOLS])
    const result = await client.callTool({ name: 'room_handoff', arguments: { to: ['B'], request: 'go' } })
    expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text)).toEqual({ echoed: 'room_handoff', room: 'room_1' })
    expect(calls).toEqual([{ caller: { accountId: 'acc', roomId: 'room_1', botId: 'bot_a' }, tool: 'room_handoff', args: { to: ['B'], request: 'go' } }])
    await client.close()
  })

  it('gives a 1-on-1 chat only the schedule tools, without the member field', async () => {
    const { server, calls } = start()
    const chat = await server.serverFor({ accountId: 'acc', roomId: '', botId: 'bot_a', scope: 'chat' })
    const room = await server.serverFor({ accountId: 'acc', roomId: '', botId: 'bot_a' })
    expect(chat.headers[0]!.value).not.toBe(room.headers[0]!.value)
    const client = await connect(chat)
    const tools = await client.listTools()
    expect(tools.tools.map((t) => t.name)).toEqual(['room_schedules', 'room_schedule_create', 'room_schedule_cancel'])
    const create = tools.tools.find((t) => t.name === 'room_schedule_create')!
    expect(Object.keys(create.inputSchema.properties ?? {})).not.toContain('member')
    expect(create.description).not.toMatch(/room/i)
    const refused = await client.callTool({ name: 'room_handoff', arguments: { to: ['B'], request: 'go' } })
    expect(refused.isError).toBe(true)
    await client.callTool({ name: 'room_schedules', arguments: {} })
    expect(calls).toEqual([{ caller: { accountId: 'acc', roomId: '', botId: 'bot_a', scope: 'chat' }, tool: 'room_schedules', args: {} }])
    await client.close()
  })

  it('reuses one token per member and separates members', async () => {
    const { server } = start()
    const a1 = await server.serverFor({ accountId: 'acc', roomId: 'r', botId: 'a' })
    const a2 = await server.serverFor({ accountId: 'acc', roomId: 'r', botId: 'a' })
    const b = await server.serverFor({ accountId: 'acc', roomId: 'r', botId: 'b' })
    expect(a1.headers[0]!.value).toBe(a2.headers[0]!.value)
    expect(b.headers[0]!.value).not.toBe(a1.headers[0]!.value)
  })

  it('rejects missing or revoked tokens and browser origins', async () => {
    const { server } = start()
    const entry = await server.serverFor({ accountId: 'acc', roomId: 'r', botId: 'a' })
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    const post = (headers: Record<string, string>) =>
      fetch(entry.url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers }, body })
    expect((await post({})).status).toBe(401)
    expect((await post({ Authorization: entry.headers[0]!.value, Origin: 'https://evil.example' })).status).toBe(403)
    expect((await post({ Authorization: entry.headers[0]!.value })).status).toBe(200)
    server.revokeAccount('acc')
    expect((await post({ Authorization: entry.headers[0]!.value })).status).toBe(401)
  })

  it('reports a renderer error as a tool error', async () => {
    let server!: RoomMcpServer
    ;({ server } = start((callId) => server.settle(callId, false, undefined, 'not your turn')))
    const client = await connect(await server.serverFor({ accountId: 'acc', roomId: 'r', botId: 'a' }))
    const result = await client.callTool({ name: 'room_finish', arguments: { answer: 'x' } })
    expect(result.isError).toBe(true)
    expect((result.content as Array<{ text: string }>)[0]!.text).toContain('not your turn')
    await client.close()
  })
})

describe('isRoomToolPermission', () => {
  it('trusts only the structured tool identity', () => {
    expect(isRoomToolPermission({ _meta: { kiro: { mcpTool: { identity: { serverName: 'botark-room', toolName: 'room_handoff' } } } } })).toBe(true)
    expect(isRoomToolPermission({ _meta: { kiro: { mcpTool: { identity: { serverName: 'other', toolName: 'room_handoff' } } } } })).toBe(false)
    expect(isRoomToolPermission({ toolCall: { _meta: { claudeCode: { toolName: 'mcp__botark-room__room_finish' } } } })).toBe(true)
    expect(isRoomToolPermission({ toolCall: { _meta: { claudeCode: { toolName: 'mcp__botark-room__room_finish; rm -rf ~' } } } })).toBe(false)
    expect(isRoomToolPermission({ toolCall: { _meta: { claudeCode: { toolName: 'Bash' } } } })).toBe(false)
    expect(isRoomToolPermission({})).toBe(false)
  })
})
