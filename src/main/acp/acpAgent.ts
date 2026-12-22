/**
 * One running ACP agent process (e.g. `kiro-cli acp`) for one BotArk account.
 *
 * Generic over presets: it speaks ACP v1 through the official
 * `@agentclientprotocol/sdk` over the child's stdio. Each BotArk conversation
 * gets its own ACP session; the session id is persisted so a restarted agent
 * resumes with `session/load` when the agent supports it.
 *
 * The client advertises no file-system or terminal capability: the agent
 * uses its own tools, and its own permission rules decide what needs asking.
 * Anything it asks (`session/request_permission`) is surfaced to the UI as an
 * approval card and answered with the option the user picks.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'
import { createId } from '@shared/id'
import type {
  AcpAccessMode,
  AcpAttachmentInput,
  AcpConfigChoice,
  AcpMainEvent,
  AcpPermissionInfo,
  AcpToolCallInfo
} from '@shared/ipc'
import { agentPath, mergeMeta, type AcpPreset } from './acpPresets'
import { isRoomToolPermission } from './roomMcpServer'
import { fileChangeFromDiff, mergeToolFiles, type TurnFileChange } from '@shared/turnFiles'
import { isInsideDir } from '@shared/tasks'
import { isAbsolute, resolve } from 'node:path'
import { kiroMetaUsage, sanitizeTurnUsage, tokensFromPromptUsage, type TurnUsage } from '@shared/turnUsage'

const STREAM_THROTTLE_MS = 80
/** Retries after a transient upstream failure (429 / 5xx / overloaded) of a turn that did nothing yet. */
const UPSTREAM_RETRY_DELAYS_MS = [5_000, 15_000]

/** Quota, budget and sign-in problems do not go away by retrying. */
const PERMANENT_UPSTREAM = /quota|usage limit|budget|insufficient|billing|payment|credits? (?:exhausted|exceeded)|\/login|not logged in|unauthori[sz]ed|forbidden|\b40[13]\b|invalid api key|context (?:window|length)|too long/i
const TRANSIENT_UPSTREAM = /\b(?:429|500|502|503|504|529)\b|overloaded|rate[ _-]?limit|too many requests|throttl|temporarily unavailable|service unavailable|bad gateway|gateway time-?out|internal server error|econnreset|etimedout|socket hang up|network error|fetch failed|connection (?:reset|error|closed)/i

/** True for an upstream (model provider) failure worth another try: rate limits, overload, 5xx, network blips. */
export function isTransientUpstreamError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const e = error as { code?: unknown; message?: unknown; data?: unknown }
  // -32000 auth required, -32003 quota exceeded (claude-agent-acp).
  if (e.code === -32000 || e.code === -32003) return false
  let text = typeof e.message === 'string' ? e.message : ''
  try {
    if (e.data !== undefined) text += ' ' + JSON.stringify(e.data)
  } catch {
    /* unserializable data: the message alone decides */
  }
  return !PERMANENT_UPSTREAM.test(text) && TRANSIENT_UPSTREAM.test(text)
}
const STDERR_TAIL = 2000

export type AcpErrorCode = 'needs-login' | 'agent-exited' | 'aborted' | 'protocol'

export class AcpAgentError extends Error {
  readonly code: AcpErrorCode
  constructor(code: AcpErrorCode, message: string) {
    super(message)
    this.name = 'AcpAgentError'
    this.code = code
  }
}

export interface AcpAgentOptions {
  accountId: string
  preset: AcpPreset
  binaryPath: string
  cwd: string
  /** Process environment (from `agentEnv`); default: inherited env with the extended PATH. */
  env?: NodeJS.ProcessEnv
  /** Defaults to `ask` when the preset supports it, else `agent-rules`. */
  access?: AcpAccessMode
  /** Model config value for new sessions; empty = the agent's default. */
  model?: string
  /** Mode config value for new sessions in `agent-rules`; empty = default. */
  mode?: string
  emit: (event: AcpMainEvent) => void
  /** Called when a conversation gets a new ACP session id (persist it). */
  onSession?: (conversationId: string, sessionId: string) => void
  /** Task worktree: edit/delete/move requests touching paths outside it are refused without asking. */
  writeFence?: string
  /** Waits before each automatic retry of a turn that failed upstream with nothing done (tests shorten it). */
  retryDelaysMs?: readonly number[]
}

/** What `probe()` learned about the agent and a fresh session. */
export interface AcpProbeResult extends AcpAgentInfo {
  models: AcpConfigChoice[]
  defaultModel?: string
  modes: AcpConfigChoice[]
  defaultMode?: string
}

interface SessionState {
  modes?: acp.SessionModeState | null
  configOptions?: acp.SessionConfigOption[] | null
}

const MAX_TEXT_ATTACHMENT_BYTES = 512 * 1024

function isTextMime(mimeType: string, name: string): boolean {
  return (
    mimeType.startsWith('text/') ||
    /json|xml|yaml|javascript|typescript|x-sh|toml|csv|markdown/.test(mimeType) ||
    /\.(md|txt|json|ya?ml|toml|csv|ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|java|kt|swift|c|h|cpp|hpp|cs|sh|zsh|sql|html|css|scss|xml|log|ini|conf|env)$/i.test(name)
  )
}

/** Choices of the select config option in `category` (or with that `id`). */
function configChoices(options: acp.SessionConfigOption[] | null | undefined, kind: 'model' | 'mode') {
  const option = options?.find((o) => o.type === 'select' && (o.category === kind || o.id === kind))
  if (!option || option.type !== 'select') return undefined
  const flat: AcpConfigChoice[] = []
  for (const entry of option.options) {
    if ('value' in entry) flat.push({ value: entry.value, name: entry.name, description: entry.description ?? undefined })
    else for (const item of entry.options) flat.push({ value: item.value, name: item.name, description: item.description ?? undefined })
  }
  return { id: option.id, current: option.currentValue, choices: flat }
}

interface ActiveTurn {
  requestId: string
  conversationId: string
  sessionId: string
  messageId: string
  text: string
  tools: Map<string, AcpToolCallInfo>
  lastEmit: number
  timer?: ReturnType<typeof setTimeout>
  /** Usage reported during this turn (merged with the prompt response at the end). */
  usage: TurnUsage
  /** Cumulative session cost when the turn started, to turn `usage_update.cost` into this turn's cost. */
  costBase?: number
  /** Set by cancel(); wakes a retry wait. */
  cancelled?: boolean
  wake?: () => void
}

interface PendingPermission {
  info: AcpPermissionInfo
  resolve: (response: acp.RequestPermissionResponse) => void
}

export interface AcpAgentInfo {
  agentName?: string
  agentVersion?: string
  loadSession: boolean
  supportsImages: boolean
  supportsEmbeddedContext: boolean
}

function isAuthError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error)
  const data = (error as { data?: unknown })?.data
  return /auth|log ?in|sign ?in/i.test(`${text} ${data ? JSON.stringify(data) : ''}`)
}

function toolStatus(status: acp.ToolCallStatus | null | undefined): AcpToolCallInfo['status'] {
  if (status === 'completed') return 'completed'
  if (status === 'failed') return 'errored'
  return 'running'
}

const TOOL_KIND_LABEL: Record<string, string> = {
  read: '读取文件',
  edit: '修改文件',
  delete: '删除文件',
  move: '移动文件',
  search: '搜索',
  execute: '运行命令',
  think: '思考',
  fetch: '访问网络',
  switch_mode: '切换模式',
  other: '使用工具'
}

function permissionTitle(label: string, request: acp.RequestPermissionRequest): string {
  const action = TOOL_KIND_LABEL[String(request.toolCall.kind ?? 'other')] ?? TOOL_KIND_LABEL['other']
  const what = request.toolCall.title?.trim()
  return what ? `${label} 请求${action}：${what}` : `${label} 请求${action}`
}

function permissionDetail(request: acp.RequestPermissionRequest): string | undefined {
  const tool = request.toolCall
  const parts: string[] = []
  for (const location of tool.locations ?? []) parts.push(location.path)
  for (const content of tool.content ?? []) {
    if (content.type === 'diff') parts.push(content.path)
    else if (content.type === 'content' && content.content.type === 'text') parts.push(content.content.text)
  }
  const text = parts.join('\n').trim()
  return text ? text.slice(0, 1200) : undefined
}

/** Paths a tool call says it touches (locations and diff blocks); file URIs become paths. */
function toolPaths(tool: { locations?: acp.ToolCallLocation[] | null; content?: acp.ToolCallContent[] | null }): string[] {
  return [
    ...(tool.locations ?? []).map((l) => l.path),
    ...(tool.content ?? []).flatMap((c) => (c.type === 'diff' ? [c.path] : []))
  ].map((p) => (/^file:\/\//i.test(p) ? decodeURIComponent(new URL(p).pathname) : p))
}

/** `diff` blocks of a tool call -> per-file line counts for the "files changed" list. */
function diffFiles(content: acp.ToolCallContent[] | null | undefined): TurnFileChange[] {
  const files: TurnFileChange[] = []
  for (const block of content ?? []) {
    if (block.type !== 'diff') continue
    const change = fileChangeFromDiff(block)
    if (change) files.push(change)
  }
  return files
}

export class AcpAgent {
  private child: ChildProcessWithoutNullStreams | null = null
  private connection: acp.ClientConnection | null = null
  private starting: Promise<AcpAgentInfo> | null = null
  private info: AcpAgentInfo | null = null
  private stderrTail = ''
  private readonly sessions = new Map<string, string>()
  /** Sessions being restored with `session/load`: their replayed history is not a live reply. */
  private readonly loading = new Set<string>()
  private readonly turns = new Map<string, ActiveTurn>()
  private readonly permissions = new Map<string, PendingPermission>()
  /** Latest cumulative session cost from `usage_update`, by session. */
  private readonly sessionCost = new Map<string, number>()
  /** Sessions created by this process: their cumulative cost starts at 0. A loaded one may not. */
  private readonly freshSessions = new Set<string>()

  constructor(private readonly options: AcpAgentOptions, storedSessions?: Record<string, string>) {
    for (const [conversationId, sessionId] of Object.entries(storedSessions ?? {})) {
      this.sessions.set(conversationId, sessionId)
    }
  }

  get running(): boolean {
    return this.connection !== null
  }

  /** A prompt turn is in flight (including one waiting on an approval). */
  get busy(): boolean {
    return this.turns.size > 0
  }

  /** Start the process and run `initialize` (once; concurrent callers share it). */
  start(): Promise<AcpAgentInfo> {
    if (this.info && this.connection) return Promise.resolve(this.info)
    if (!this.starting) {
      this.starting = this.spawnAndInitialize().finally(() => {
        this.starting = null
      })
    }
    return this.starting
  }

  private async spawnAndInitialize(): Promise<AcpAgentInfo> {
    const { preset, binaryPath, cwd } = this.options
    const child = spawn(binaryPath, preset.args, {
      cwd,
      env: this.options.env ?? { ...process.env, PATH: agentPath(), ...preset.env },
      stdio: ['pipe', 'pipe', 'pipe']
    })
    this.child = child
    this.stderrTail = ''
    child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL)
    })
    child.stdin.on('error', () => undefined)
    const exited = new Promise<never>((_, reject) => {
      child.once('error', (error) => reject(new AcpAgentError('agent-exited', error.message)))
      child.once('exit', (code, signal) =>
        reject(new AcpAgentError('agent-exited', this.exitMessage(code, signal)))
      )
    })
    exited.catch(() => undefined)
    child.once('exit', (code, signal) => this.handleExit(child, this.exitMessage(code, signal)))

    const stream = acp.ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
    )
    const connection = acp
      .client({ name: 'botark' })
      .onNotification('session/update', ({ params }) => this.handleUpdate(params))
      .onRequest('session/request_permission', ({ params }) => this.handlePermission(params))
      .connect(stream)
    this.connection = connection

    const init = await Promise.race([
      connection.agent.request('initialize', {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: 'botark', version: '1' }
      }),
      exited
    ])
    this.info = {
      agentName: init.agentInfo?.title ?? init.agentInfo?.name ?? preset.label,
      agentVersion: init.agentInfo?.version,
      loadSession: Boolean(init.agentCapabilities?.loadSession),
      supportsImages: Boolean(init.agentCapabilities?.promptCapabilities?.image),
      supportsEmbeddedContext: Boolean(init.agentCapabilities?.promptCapabilities?.embeddedContext)
    }
    return this.info
  }

  private exitMessage(code: number | null, signal: NodeJS.Signals | null): string {
    const tail = this.stderrTail.trim().split('\n').slice(-3).join(' ').trim()
    return `${this.options.preset.label} 已退出（${signal ?? `code ${code}`}）${tail ? `：${tail}` : ''}`
  }

  private handleExit(child: ChildProcessWithoutNullStreams, message: string): void {
    if (this.child !== child) return
    this.child = null
    this.connection?.close(new AcpAgentError('agent-exited', message))
    this.connection = null
    this.info = null
    this.loading.clear()
    this.liveSessions.clear()
    for (const pending of this.permissions.values()) pending.resolve({ outcome: { outcome: 'cancelled' } })
    this.permissions.clear()
    this.publishApprovals()
  }

  private conn(): acp.ClientConnection {
    if (!this.connection) throw new AcpAgentError('agent-exited', `${this.options.preset.label} 未在运行`)
    return this.connection
  }

  /** The access mode actually in force: `ask` needs preset support. */
  get access(): AcpAccessMode {
    const wanted = this.options.access ?? 'ask'
    return wanted === 'ask' && this.options.preset.ask ? 'ask' : 'agent-rules'
  }

  private sessionMeta(): Record<string, unknown> | undefined {
    const { preset, model } = this.options
    return mergeMeta(
      this.access === 'ask' ? preset.ask?.sessionMeta() : undefined,
      model && preset.modelMeta ? preset.modelMeta(model) : undefined
    )
  }

  /**
   * After `session/new` / `session/load`, make the session match the account
   * settings. In `ask`, a session that is not in the ask mode must not run:
   * the agent's own (looser) rules would apply silently.
   */
  private async applySessionSettings(sessionId: string, state: SessionState): Promise<void> {
    const { preset, mode, model } = this.options
    const modeOption = configChoices(state.configOptions, 'mode')
    const offered = modeOption?.choices.map((c) => c.value) ?? state.modes?.availableModes.map((m) => m.id) ?? []
    const fallbackMode = preset.defaultMode && offered.includes(preset.defaultMode) ? preset.defaultMode : undefined
    const wantMode = this.access === 'ask' ? preset.ask?.modeId : mode || fallbackMode
    const currentMode = modeOption?.current ?? state.modes?.currentModeId
    if (wantMode && currentMode !== wantMode) {
      try {
        if (modeOption) {
          await this.conn().agent.request('session/set_config_option', { sessionId, configId: modeOption.id, value: wantMode })
        } else {
          await this.conn().agent.request('session/set_mode', { sessionId, modeId: wantMode })
        }
      } catch (error) {
        if (this.access === 'ask') {
          throw new AcpAgentError(
            'protocol',
            `无法切到「每次确认」模式，已停止发送以免按 CLI 自己的规则直接执行：${error instanceof Error ? error.message : String(error)}`
          )
        }
      }
    }
    const modelOption = configChoices(state.configOptions, 'model')
    if (model && modelOption && modelOption.current !== model && modelOption.choices.some((c) => c.value === model)) {
      await this.conn()
        .agent.request('session/set_config_option', { sessionId, configId: modelOption.id, value: model })
        .catch(() => undefined)
    }
  }

  /**
   * Create (or resume) the ACP session behind a BotArk conversation.
   * Room turns pass the member's session (`resume`) and the room MCP server;
   * they are not stored per conversation, because each room turn has its own id.
   */
  private async sessionFor(
    conversationId: string,
    room?: { resume?: string; mcpServers: acp.McpServer[] },
    chatMcpServers?: acp.McpServer[]
  ): Promise<string> {
    const info = await this.start()
    const known = room ? room.resume : this.sessions.get(conversationId)
    const cwd = this.options.cwd
    const _meta = this.sessionMeta()
    // Agents that reject per-session MCP (OpenClaw's bridge) join rooms without the room tools.
    const sessionServers = room ? room.mcpServers : chatMcpServers ?? []
    const roomTools = sessionServers.length > 0 && this.options.preset.sessionMcp !== false
    const mcpServers = roomTools ? sessionServers : []
    if (known && this.connectionOwns(known)) return known
    if (known && info.loadSession) {
      this.loading.add(known)
      let loaded: acp.LoadSessionResponse | undefined
      try {
        loaded = await this.conn().agent.request('session/load', { sessionId: known, cwd, mcpServers, ...(_meta ? { _meta } : {}) })
      } catch {
        // Fall through to a fresh session (the agent forgot it, or load is unsupported here).
      } finally {
        this.loading.delete(known)
      }
      if (loaded) {
        await this.applySessionSettings(known, loaded)
        this.liveSessions.add(known)
        if (roomTools) this.roomSessions.add(known)
        return known
      }
    }
    let created: acp.NewSessionResponse
    const newMeta = mergeMeta(_meta, this.options.preset.newSessionMeta?.())
    try {
      created = await this.conn().agent.request('session/new', { cwd, mcpServers, ...(newMeta ? { _meta: newMeta } : {}) })
    } catch (error) {
      if (isAuthError(error)) throw new AcpAgentError('needs-login', this.options.preset.loginHint)
      throw new AcpAgentError('protocol', error instanceof Error ? error.message : String(error))
    }
    await this.applySessionSettings(created.sessionId, created)
    this.liveSessions.add(created.sessionId)
    this.freshSessions.add(created.sessionId)
    // Room sessions and 1-on-1 sessions with the schedule tools: Link's own tool calls need no card.
    if (roomTools) this.roomSessions.add(created.sessionId)
    if (!room) {
      this.sessions.set(conversationId, created.sessionId)
      this.options.onSession?.(conversationId, created.sessionId)
    }
    return created.sessionId
  }

  /** Session ids opened or loaded by the current process. */
  private readonly liveSessions = new Set<string>()
  /** Live sessions that carry BotArk's room MCP server (their room-tool calls need no confirmation). */
  private readonly roomSessions = new Set<string>()

  private connectionOwns(sessionId: string): boolean {
    return this.liveSessions.has(sessionId)
  }

  /** Check login and reachability without sending a prompt (`session/new` only), and read the model/mode lists. */
  async probe(): Promise<AcpProbeResult> {
    const info = await this.start()
    let created: acp.NewSessionResponse
    try {
      const newMeta = this.options.preset.newSessionMeta?.()
      created = await this.conn().agent.request('session/new', {
        cwd: this.options.cwd,
        mcpServers: [],
        ...(newMeta ? { _meta: newMeta } : {})
      })
    } catch (error) {
      if (isAuthError(error)) throw new AcpAgentError('needs-login', this.options.preset.loginHint)
      throw new AcpAgentError('protocol', error instanceof Error ? error.message : String(error))
    }
    const models = configChoices(created.configOptions, 'model')
    const modeOption = configChoices(created.configOptions, 'mode')
    const modes =
      modeOption?.choices ??
      (created.modes?.availableModes ?? []).map((m) => ({ value: m.id, name: m.name, description: m.description ?? undefined }))
    return {
      ...info,
      models: models?.choices ?? [],
      defaultModel: models?.current,
      modes,
      defaultMode: modeOption?.current ?? created.modes?.currentModeId
    }
  }

  /** Turn text + attachments into ACP content blocks, or explain which file the agent cannot take. */
  private promptBlocks(text: string, attachments: AcpAttachmentInput[] | undefined): acp.ContentBlock[] {
    const info = this.info
    const blocks: acp.ContentBlock[] = []
    for (const file of attachments ?? []) {
      if (file.mimeType.startsWith('image/')) {
        if (!info?.supportsImages) throw new AcpAgentError('protocol', `${this.options.preset.label} 不接受图片：${file.name}`)
        blocks.push({ type: 'image', mimeType: file.mimeType, data: file.dataBase64 })
        continue
      }
      if (isTextMime(file.mimeType, file.name)) {
        const bytes = Buffer.from(file.dataBase64, 'base64')
        if (bytes.byteLength > MAX_TEXT_ATTACHMENT_BYTES) {
          throw new AcpAgentError('protocol', `文本附件过大（上限 512 KB）：${file.name}`)
        }
        const content = bytes.toString('utf8')
        if (info?.supportsEmbeddedContext) {
          blocks.push({
            type: 'resource',
            resource: { uri: `file:///botark-attachment/${encodeURIComponent(file.name)}`, mimeType: file.mimeType || 'text/plain', text: content }
          })
        } else {
          blocks.push({ type: 'text', text: `附件 ${file.name}：\n\`\`\`\n${content}\n\`\`\`` })
        }
        continue
      }
      throw new AcpAgentError('protocol', `${this.options.preset.label} 目前只接受图片和文本文件：${file.name}`)
    }
    if (text.trim()) blocks.unshift({ type: 'text', text })
    return blocks
  }

  async prompt(args: {
    conversationId: string
    requestId: string
    text: string
    attachments?: AcpAttachmentInput[]
    onAccepted?: () => void
    /** Collaboration-room turn: resume the member's session and attach the room MCP server. */
    room?: { resume?: string; mcpServers: acp.McpServer[] }
    /**
     * 1-on-1 chat: Link's schedule tools. Attached when the session is created or
     * loaded (after a restart); a session already open in this process keeps what it has.
     */
    chatMcpServers?: acp.McpServer[]
  }): Promise<{ messageId: string; sessionId: string; text: string; stopReason: string }> {
    const sessionId = await this.sessionFor(args.conversationId, args.room, args.chatMcpServers)
    const blocks = this.promptBlocks(args.text, args.attachments)
    if (!blocks.length) throw new AcpAgentError('protocol', '消息内容不能为空')
    if (this.turns.has(sessionId)) {
      throw new AcpAgentError('protocol', '上一条消息还在处理中，请稍后或先停止')
    }
    const turn: ActiveTurn = {
      requestId: args.requestId,
      conversationId: args.conversationId,
      sessionId,
      messageId: createId('acpm'),
      text: '',
      tools: new Map(),
      lastEmit: 0,
      usage: {},
      costBase: this.sessionCost.get(sessionId) ?? (this.freshSessions.has(sessionId) ? 0 : undefined)
    }
    this.turns.set(sessionId, turn)
    this.activity(turn, 'acp-working', `${this.options.preset.label} 正在处理`, true)
    const delays = this.options.retryDelaysMs ?? UPSTREAM_RETRY_DELAYS_MS
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          const pending = this.conn().agent.request('session/prompt', { sessionId, prompt: blocks })
          if (attempt === 0) args.onAccepted?.()
          const response = await pending
          Object.assign(turn.usage, tokensFromPromptUsage((response as { usage?: unknown }).usage))
          this.flush(turn, true)
          return { messageId: turn.messageId, sessionId, text: turn.text, stopReason: response.stopReason }
        } catch (error) {
          // Resend only when the failed attempt left nothing behind: no reply text, no tool call.
          const delay = delays[attempt]
          if (
            delay === undefined || turn.cancelled || !this.connection || turn.text.trim() || turn.tools.size ||
            !isTransientUpstreamError(error)
          ) throw error
          this.activity(
            turn,
            'acp-retry',
            `上游服务暂时出错，${Math.max(1, Math.round(delay / 1000))} 秒后自动重试（${attempt + 1}/${delays.length}）`,
            true
          )
          await new Promise<void>((wake) => {
            const timer = setTimeout(wake, delay)
            turn.wake = () => { clearTimeout(timer); wake() }
          })
          turn.wake = undefined
          if (turn.cancelled) {
            this.flush(turn, true)
            return { messageId: turn.messageId, sessionId, text: turn.text, stopReason: 'cancelled' }
          }
          this.activity(turn, 'acp-working', `${this.options.preset.label} 正在处理`, true)
        }
      }
    } catch (error) {
      this.flush(turn, true)
      if (error instanceof AcpAgentError) throw error
      if (!this.connection) throw new AcpAgentError('agent-exited', error instanceof Error ? error.message : String(error))
      throw new AcpAgentError('protocol', error instanceof Error ? error.message : String(error))
    } finally {
      if (turn.timer) clearTimeout(turn.timer)
      this.turns.delete(sessionId)
      this.activity(turn, 'acp-idle', undefined, false)
    }
  }

  /** Cancel the running turn (all turns when `requestId` is omitted). Returns how many were cancelled. */
  cancel(requestId?: string): number {
    let count = 0
    for (const turn of this.turns.values()) {
      if (requestId && turn.requestId !== requestId) continue
      count++
      turn.cancelled = true
      turn.wake?.()
      void this.connection?.agent.notify('session/cancel', { sessionId: turn.sessionId }).catch(() => undefined)
      for (const [id, pending] of this.permissions) {
        if (pending.info.sessionId !== turn.sessionId) continue
        pending.resolve({ outcome: { outcome: 'cancelled' } })
        this.permissions.delete(id)
      }
    }
    if (count) this.publishApprovals()
    return count
  }

  listPermissions(): AcpPermissionInfo[] {
    return [...this.permissions.values()].map((p) => p.info)
  }

  /** Answer a permission request. `optionId` wins; otherwise map an allow/deny decision to the closest option. */
  decide(approvalId: string, optionId?: string, decision?: string): boolean {
    const pending = this.permissions.get(approvalId)
    if (!pending) return false
    const options = pending.info.options
    let chosen = optionId ? options.find((o) => o.optionId === optionId) : undefined
    if (!chosen && decision) {
      const wantAllow = !decision.startsWith('deny') && !decision.startsWith('reject')
      const wantAlways = decision.endsWith('always')
      const kind = `${wantAllow ? 'allow' : 'reject'}_${wantAlways ? 'always' : 'once'}`
      chosen =
        options.find((o) => o.kind === kind) ??
        options.find((o) => o.kind.startsWith(wantAllow ? 'allow' : 'reject'))
    }
    this.permissions.delete(approvalId)
    pending.resolve(
      chosen ? { outcome: { outcome: 'selected', optionId: chosen.optionId } } : { outcome: { outcome: 'cancelled' } }
    )
    this.publishApprovals()
    return true
  }

  dispose(): void {
    this.cancel()
    const child = this.child
    this.connection?.close()
    this.connection = null
    this.child = null
    this.info = null
    this.liveSessions.clear()
    if (child && child.exitCode === null) child.kill()
  }

  // ---- inbound -----------------------------------------------------------

  private handleUpdate(notification: acp.SessionNotification): void {
    const { sessionId, update } = notification
    if (update.sessionUpdate === 'usage_update' && update.cost && Number.isFinite(update.cost.amount)) {
      this.sessionCost.set(sessionId, update.cost.amount)
    }
    if (this.loading.has(sessionId)) return
    const turn = this.turns.get(sessionId)
    if (!turn) return
    switch (update.sessionUpdate) {
      case 'usage_update': {
        if (update.size > 0) turn.usage.contextPercent = Math.min(100, (update.used / update.size) * 100)
        // A loaded session's first report covers its whole history: without a baseline, show no cost.
        if (update.cost && Number.isFinite(update.cost.amount) && turn.costBase !== undefined) {
          turn.usage.cost = { amount: Math.max(0, update.cost.amount - turn.costBase), currency: update.cost.currency }
        }
        break
      }
      case 'session_info_update':
        Object.assign(turn.usage, kiroMetaUsage(update._meta))
        break
      case 'agent_message_chunk':
        if (update.content.type === 'text') {
          turn.text += update.content.text
          this.flush(turn, false)
        }
        break
      case 'agent_thought_chunk':
        this.activity(turn, 'acp-thinking', `${this.options.preset.label} 正在思考`, true)
        break
      case 'plan': {
        const total = update.entries.length
        const done = update.entries.filter((e) => e.status === 'completed').length
        const current = update.entries.find((e) => e.status === 'in_progress')?.content
        this.activity(turn, 'acp-plan', `计划 ${done}/${total}${current ? `：${current}` : ''}`, true)
        break
      }
      case 'tool_call': {
        this.toolTargets.delete(update.toolCallId)
        this.rememberToolTargets(update.toolCallId, update)
        const files = mergeToolFiles(undefined, diffFiles(update.content))
        turn.tools.set(update.toolCallId, {
          id: update.toolCallId,
          name: update.title || String(update.kind ?? 'tool'),
          status: toolStatus(update.status),
          summary: update.kind ? String(update.kind) : undefined,
          ...(files ? { files } : {})
        })
        this.flush(turn, false)
        break
      }
      case 'tool_call_update': {
        this.rememberToolTargets(update.toolCallId, update)
        const prev = turn.tools.get(update.toolCallId)
        const files = mergeToolFiles(prev?.files, diffFiles(update.content))
        turn.tools.set(update.toolCallId, {
          id: update.toolCallId,
          name: update.title || prev?.name || 'tool',
          status: update.status ? toolStatus(update.status) : prev?.status ?? 'running',
          summary: prev?.summary,
          ...(files ? { files } : {})
        })
        this.flush(turn, false)
        break
      }
      default:
        break
    }
  }

  private handlePermission(request: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse> {
    // BotArk's own room tools only route the conversation or read it; asking
    // the user before every handoff would make the tools useless. Only in
    // sessions BotArk gave the room server, and only for "allow once".
    if (this.roomSessions.has(request.sessionId) && isRoomToolPermission(request)) {
      const allow = request.options.find((o) => o.kind === 'allow_once')
      if (allow) return Promise.resolve({ outcome: { outcome: 'selected', optionId: allow.optionId } })
    }
    const fenced = this.outsideFence(request)
    if (fenced) {
      const reject = request.options.find((o) => o.kind === 'reject_once') ?? request.options.find((o) => o.kind.startsWith('reject'))
      if (reject) {
        const turn = [...this.turns.values()].find((t) => t.sessionId === request.sessionId)
        if (turn) this.activity(turn, 'acp-fence', `已拒绝修改任务工作树以外的文件：${fenced}`, true)
        return Promise.resolve({ outcome: { outcome: 'selected', optionId: reject.optionId } })
      }
    }
    const id = createId('acpperm')
    const info: AcpPermissionInfo = {
      id,
      sessionId: request.sessionId,
      title: permissionTitle(this.options.preset.label, request),
      detail: permissionDetail(request),
      options: request.options.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind }))
    }
    return new Promise((resolve) => {
      this.permissions.set(id, { info, resolve })
      this.publishApprovals()
    })
  }

  /**
   * Kind and target paths seen in `tool_call` notifications, by tool call id. Some agents
   * (Kiro CLI) send a bare permission request with only the id, so the fence needs these.
   */
  private readonly toolTargets = new Map<string, { kind?: string; paths: string[] }>()

  private rememberToolTargets(
    id: string,
    update: { kind?: acp.ToolKind | null; locations?: acp.ToolCallLocation[] | null; content?: acp.ToolCallContent[] | null }
  ): void {
    if (!this.options.writeFence) return
    const prev = this.toolTargets.get(id)
    const paths = [...(prev?.paths ?? []), ...toolPaths(update)]
    this.toolTargets.set(id, { kind: update.kind ? String(update.kind) : prev?.kind, paths })
    if (this.toolTargets.size > 500) this.toolTargets.delete(this.toolTargets.keys().next().value!)
  }

  /** First path an edit-type request would touch outside the task worktree, if any. */
  private outsideFence(request: acp.RequestPermissionRequest): string | undefined {
    const fence = this.options.writeFence
    if (!fence) return undefined
    const seen = this.toolTargets.get(request.toolCall.toolCallId)
    const kind = String(request.toolCall.kind ?? seen?.kind ?? '')
    if (kind !== 'edit' && kind !== 'delete' && kind !== 'move') return undefined
    const paths = [...toolPaths(request.toolCall), ...(seen?.paths ?? [])]
    return paths.find((p) => isAbsolute(p) && !isInsideDir(resolve(fence), resolve(p)))
  }

  // ---- outbound events ---------------------------------------------------

  private flush(turn: ActiveTurn, done: boolean): void {
    const now = Date.now()
    if (!done && now - turn.lastEmit < STREAM_THROTTLE_MS) {
      if (!turn.timer) {
        turn.timer = setTimeout(() => {
          turn.timer = undefined
          this.flush(turn, false)
        }, STREAM_THROTTLE_MS)
      }
      return
    }
    if (turn.timer) {
      clearTimeout(turn.timer)
      turn.timer = undefined
    }
    if (!done && !turn.text && turn.tools.size === 0) return
    turn.lastEmit = now
    this.options.emit({
      type: 'stream',
      accountId: this.options.accountId,
      requestId: turn.requestId,
      conversationId: turn.conversationId,
      sessionId: turn.sessionId,
      messageId: turn.messageId,
      text: turn.text,
      tools: turn.tools.size ? [...turn.tools.values()] : undefined,
      ...(done ? { usage: sanitizeTurnUsage(turn.usage) } : {}),
      done
    })
  }

  private activity(turn: ActiveTurn, code: string, text: string | undefined, busy: boolean): void {
    this.options.emit({
      type: 'activity',
      accountId: this.options.accountId,
      requestId: turn.requestId,
      activityCode: code,
      activityText: text,
      busy
    })
  }

  private publishApprovals(): void {
    this.options.emit({ type: 'approvals', accountId: this.options.accountId, pending: this.listPermissions() })
  }
}
