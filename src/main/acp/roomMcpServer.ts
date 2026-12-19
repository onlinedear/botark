/**
 * BotArk room tools for ACP members of a collaboration room.
 *
 * One loopback HTTP MCP server (127.0.0.1, random port) for the whole app.
 * Each (account, room, bot) gets its own Bearer token, handed to the agent in
 * `session/new` / `session/load` -> `mcpServers`, so a call is always
 * attributable to one room member. The tools only touch room routing (who
 * speaks next, whether the round is done) and read the room transcript; the
 * renderer owns room state, so main forwards each call there and waits.
 */
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { AcpRoomToolName } from '@shared/ipc'
import { createId } from '@shared/id'

/** MCP server name the agents see; tool names become e.g. `mcp__botark-room__room_handoff`. */
export const ROOM_MCP_NAME = 'botark-room'

const LOOPBACK_HOST = '127.0.0.1'
const MAX_REQUEST_BODY_BYTES = 256 * 1024
const CALL_TIMEOUT_MS = 20_000

export interface RoomToolCaller {
  accountId: string
  roomId: string
  botId: string
}

/** Forwards one call to the renderer; resolves with the tool's JSON result. */
export type RoomToolDispatch = (callId: string, caller: RoomToolCaller, tool: AcpRoomToolName, args: Record<string, unknown>) => void

export const ROOM_TOOL_DEFS: Array<{ name: AcpRoomToolName; description: string; inputSchema: Record<string, unknown> }> = [
  {
    name: 'room_members',
    description: 'List the members of this BotArk collaboration room (name, platform, whether it is you) and the room mode.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'room_read',
    description: 'Read the most recent messages of this room, oldest first. Use it when you need earlier discussion that is not in your prompt.',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1, maximum: 50, description: 'How many recent messages (default 20).' } },
      additionalProperties: false
    }
  },
  {
    name: 'room_handoff',
    description:
      'Ask one or more teammates to speak after your turn. They receive your reply plus `request`. ' +
      'Call it at most once per turn, then end your turn with a short reply. Do not also call room_finish.',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'array', items: { type: 'string' }, minItems: 1, description: 'Teammate names exactly as listed by room_members.' },
        request: { type: 'string', description: 'What you want them to do, in one or two sentences.' }
      },
      required: ['to', 'request'],
      additionalProperties: false
    }
  },
  {
    name: 'room_finish',
    description:
      'End this round with the final answer for the user. Use it only when no teammate needs to speak anymore. ' +
      'Put the complete final answer in `answer`, then end your turn.',
    inputSchema: {
      type: 'object',
      properties: { answer: { type: 'string', description: 'The final answer shown to the user as the round result.' } },
      required: ['answer'],
      additionalProperties: false
    }
  },
  {
    name: 'room_ask_human',
    description:
      'Ask the human one question when only they can decide (a preference, a permission, missing facts). ' +
      'The question is shown in the room, the round pauses, and their answer comes back to you as your next turn. ' +
      'Give `options` when it is a choice. Then end your turn; do not also call room_handoff or room_finish.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'One clear question.' },
        options: { type: 'array', items: { type: 'string' }, maxItems: 6, description: 'Short answer choices shown as buttons (optional).' }
      },
      required: ['question'],
      additionalProperties: false
    }
  },
  {
    name: 'room_todos',
    description: 'List the room’s shared todos (id, text, status open/doing/done, owner). Done items are hidden unless include_done is true.',
    inputSchema: {
      type: 'object',
      properties: { include_done: { type: 'boolean', description: 'Also list finished todos.' } },
      additionalProperties: false
    }
  },
  {
    name: 'room_todo_add',
    description: 'Add one or more shared todos for this room, optionally with an owner (a member name). Everyone in the room sees them.',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: {
            type: 'object',
            properties: { text: { type: 'string' }, owner: { type: 'string', description: 'Member name (optional).' } },
            required: ['text'],
            additionalProperties: false
          }
        }
      },
      required: ['items'],
      additionalProperties: false
    }
  },
  {
    name: 'room_todo_update',
    description: 'Change a shared todo by id: its status (open, doing, done), text, or owner (empty string clears the owner).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        status: { type: 'string', enum: ['open', 'doing', 'done'] },
        text: { type: 'string' },
        owner: { type: 'string' }
      },
      required: ['id'],
      additionalProperties: false
    }
  }
]

const TOOL_NAMES = new Set<string>(ROOM_TOOL_DEFS.map((t) => t.name))

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function bearerOf(header: string | string[] | undefined): string | undefined {
  if (typeof header !== 'string') return undefined
  return /^Bearer\s+([A-Za-z0-9_-]{20,})$/i.exec(header.trim())?.[1]
}

function writeJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
  res.end(JSON.stringify(body))
}

function jsonResult(value: unknown, isError = false): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], ...(isError ? { isError: true } : {}) }
}

/** Claude Code spells MCP tools `mcp__<server>__<tool>`; the whole string must match. */
function isClaudeRoomToolName(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const bare = /^mcp__botark-room__([a-z_]+)$/.exec(value)?.[1]
  return Boolean(bare && TOOL_NAMES.has(bare))
}

/**
 * Is this permission request for one of BotArk's own room tools? Only the
 * structured identity counts (never the human-readable title, which for a shell
 * command is the command text): Kiro puts it in `_meta.kiro.mcpTool.identity`,
 * Claude Code in the tool call's `_meta.claudeCode.toolName`.
 */
export function isRoomToolPermission(request: { _meta?: unknown; toolCall?: { _meta?: unknown } }): boolean {
  const kiro = (meta: unknown) =>
    (meta as { kiro?: { mcpTool?: { identity?: { serverName?: unknown; toolName?: unknown } } } } | undefined)?.kiro?.mcpTool?.identity
  const identity = kiro(request._meta) ?? kiro(request.toolCall?._meta)
  if (identity) return identity.serverName === ROOM_MCP_NAME && typeof identity.toolName === 'string' && TOOL_NAMES.has(identity.toolName)
  const claude = (request.toolCall?._meta as { claudeCode?: { toolName?: unknown } } | undefined)?.claudeCode?.toolName
  return isClaudeRoomToolName(claude)
}

export class RoomMcpServer {
  private http: HttpServer | null = null
  private starting: Promise<string> | null = null
  private mcpUrl = ''
  /** token hash -> caller */
  private readonly grants = new Map<string, RoomToolCaller>()
  /** caller key -> token (stable for the app's lifetime, so session/load reuses it) */
  private readonly tokens = new Map<string, string>()
  private readonly pending = new Map<string, { resolve: (r: CallToolResult) => void; timer: ReturnType<typeof setTimeout> }>()

  constructor(private readonly dispatch: RoomToolDispatch) {}

  /** `mcpServers` entry for a room member's ACP session. */
  async serverFor(caller: RoomToolCaller): Promise<{ type: 'http'; name: string; url: string; headers: Array<{ name: string; value: string }> }> {
    const url = await this.ensure()
    const key = JSON.stringify([caller.accountId, caller.roomId, caller.botId])
    let token = this.tokens.get(key)
    if (!token) {
      token = randomBytes(32).toString('base64url')
      this.tokens.set(key, token)
      this.grants.set(hashToken(token), { ...caller })
    }
    return { type: 'http', name: ROOM_MCP_NAME, url, headers: [{ name: 'Authorization', value: `Bearer ${token}` }] }
  }

  /** Forget every grant of an account (account removed or reconfigured). */
  revokeAccount(accountId: string): void {
    for (const [key, token] of this.tokens) {
      if ((JSON.parse(key) as string[])[0] !== accountId) continue
      this.grants.delete(hashToken(token))
      this.tokens.delete(key)
    }
  }

  /** Renderer's answer to a forwarded call. */
  settle(callId: string, ok: boolean, result: unknown, error?: string): boolean {
    const entry = this.pending.get(callId)
    if (!entry) return false
    clearTimeout(entry.timer)
    this.pending.delete(callId)
    entry.resolve(ok ? jsonResult(result ?? { ok: true }) : jsonResult({ error: error || 'room tool failed' }, true))
    return true
  }

  async close(): Promise<void> {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.resolve(jsonResult({ error: 'BotArk is shutting down' }, true))
      this.pending.delete(id)
    }
    const http = this.http
    this.http = null
    this.starting = null
    if (!http) return
    await new Promise<void>((resolve) => {
      http.closeAllConnections?.()
      http.close(() => resolve())
    })
  }

  private call(caller: RoomToolCaller, tool: string, args: Record<string, unknown>): Promise<CallToolResult> {
    if (!TOOL_NAMES.has(tool)) return Promise.resolve(jsonResult({ error: `Unknown tool: ${tool}` }, true))
    const callId = createId('roomtool')
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(callId)
        resolve(jsonResult({ error: 'BotArk did not answer in time; the room may be closed.' }, true))
      }, CALL_TIMEOUT_MS)
      this.pending.set(callId, { resolve, timer })
      this.dispatch(callId, caller, tool as AcpRoomToolName, args)
    })
  }

  private ensure(): Promise<string> {
    if (this.http && this.mcpUrl) return Promise.resolve(this.mcpUrl)
    if (!this.starting) {
      this.starting = this.listen().catch((error) => {
        this.starting = null
        throw error
      })
    }
    return this.starting
  }

  private async listen(): Promise<string> {
    const http = createServer((req, res) => void this.handle(req, res))
    await new Promise<void>((resolve, reject) => {
      http.once('error', reject)
      http.listen(0, LOOPBACK_HOST, resolve)
    })
    const address = http.address()
    if (!address || typeof address === 'string') {
      http.close()
      throw new Error('Room MCP listener unavailable')
    }
    this.http = http
    this.mcpUrl = `http://${LOOPBACK_HOST}:${address.port}/mcp`
    return this.mcpUrl
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Agents are local processes; a browser page (which always sends Origin) must not reach this.
    if (req.headers.origin) return writeJson(res, 403, { error: 'forbidden' })
    const token = bearerOf(req.headers.authorization)
    const caller = token ? this.grants.get(hashToken(token)) : undefined
    if (!caller) return writeJson(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' })
    const pathname = (req.url ?? '/').split('?')[0]?.replace(/\/+$/, '') || '/'
    if (pathname !== '/mcp') return writeJson(res, 404, { error: 'not_found' })
    const contentLength = Number(req.headers['content-length'] ?? 0)
    if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BODY_BYTES) {
      return writeJson(res, 413, { error: 'payload_too_large' })
    }
    if (req.method !== 'POST') return writeJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' })

    const server = new Server({ name: ROOM_MCP_NAME, version: '1.0.0' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: ROOM_TOOL_DEFS }))
    server.setRequestHandler(CallToolRequestSchema, async (call) => {
      const args = call.params.arguments
      return this.call(caller, call.params.name, args && typeof args === 'object' ? (args as Record<string, unknown>) : {})
    })
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    res.on('close', () => void server.close())
    try {
      await server.connect(transport)
      await transport.handleRequest(req, res)
    } catch {
      if (!res.headersSent) writeJson(res, 500, { error: 'internal_error' })
      else res.end()
    }
  }
}
