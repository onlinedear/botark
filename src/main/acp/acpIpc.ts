import { BrowserWindow, ipcMain, shell, type IpcMainInvokeEvent } from 'electron'
import { readFile, stat } from 'node:fs/promises'
import { resolveInside } from './revealFile'
import {
  ACP_CHANNELS,
  type AcpAttachmentInput,
  type AcpAuthStatus,
  type AcpConfigureRequest,
  type AcpDetection,
  type AcpMainEvent,
  type AcpPresetId,
  type AcpRpcRequest,
  type AcpRpcResponse
} from '@shared/ipc'
import { createId } from '@shared/id'
import { AcpAgent, AcpAgentError } from './acpAgent'
import {
  AcpBinaryMissingError,
  agentEnv,
  getAcpPreset,
  normalizeGatewayUrl,
  resolveAcpBinary,
  resolveAcpCwd,
  type AcpPreset
} from './acpPresets'
import { RoomMcpServer } from './roomMcpServer'
import {
  acpHandle,
  clearAcpAccount,
  decryptGatewaySecret,
  encryptGatewaySecret,
  getAcpAccount,
  listAcpAccounts,
  saveAcpAccount,
  saveAcpSession,
  type StoredAcpAccount
} from './acpStore'

/** Largest HTML/SVG file the artifact preview reads. */
const ARTIFACT_MAX_BYTES = 2 * 1024 * 1024

const DETECT_TIMEOUT_MS = 30_000

let registered = false
const agents = new Map<string, AcpAgent>()

function broadcast(payload: AcpMainEvent): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue
    win.webContents.send(ACP_CHANNELS.event, payload)
  }
}

/** Room tools for ACP members; started on the first room turn. */
const roomMcp = new RoomMcpServer((callId, caller, tool, args) =>
  broadcast({
    type: 'roomTool',
    accountId: caller.accountId,
    callId,
    ...(caller.scope ? { scope: caller.scope } : {}),
    roomId: caller.roomId,
    botId: caller.botId,
    tool,
    args
  })
)

const ROOM_ID_RE = /^[A-Za-z0-9_-]{1,120}$/

function roomContext(raw: unknown): { roomId: string; botId: string } | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const { roomId, botId } = raw as Record<string, unknown>
  if (typeof roomId !== 'string' || typeof botId !== 'string') return undefined
  return ROOM_ID_RE.test(roomId) && ROOM_ID_RE.test(botId) ? { roomId, botId } : undefined
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

type GatewayRuntime = { url?: string; authKind?: 'token' | 'password'; secret?: string }

/** The account's gateway with its secret decrypted (main process only). */
function storedGateway(preset: AcpPreset, account?: StoredAcpAccount): GatewayRuntime | undefined {
  if (!preset.gateway || !account) return undefined
  return {
    url: account.gatewayUrl,
    authKind: account.gatewayAuthKind,
    secret: decryptGatewaySecret(account.gatewaySecretEnc)
  }
}

/**
 * Gateway settings from a renderer request. An empty secret with `keepSecret`
 * reuses the account's stored one, but only for the same gateway URL, so a
 * changed address never receives the old gateway's token.
 */
function requestedGateway(preset: AcpPreset, raw: unknown, previous?: StoredAcpAccount): GatewayRuntime | undefined {
  if (!preset.gateway) return undefined
  const req = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const url = normalizeGatewayUrl(typeof req['url'] === 'string' ? req['url'] : undefined)
  const authKind = req['authKind'] === 'password' ? 'password' : 'token'
  const secret = typeof req['secret'] === 'string' ? req['secret'].trim() : ''
  if (secret) return { url, authKind, secret: secret.slice(0, 4096) }
  if (req['keepSecret'] === true && previous?.gatewaySecretEnc && previous.gatewayUrl === url) {
    return { url, authKind: previous.gatewayAuthKind ?? authKind, secret: decryptGatewaySecret(previous.gatewaySecretEnc) }
  }
  return { url, authKind }
}

function agentFor(account: StoredAcpAccount): AcpAgent {
  let agent = agents.get(account.accountId)
  if (!agent) {
    const preset = getAcpPreset(account.presetId)
    agent = new AcpAgent(
      {
        accountId: account.accountId,
        preset,
        binaryPath: resolveAcpBinary(preset, account.binaryPath),
        cwd: account.cwd,
        env: agentEnv(preset, storedGateway(preset, account)),
        access: account.access,
        model: account.model,
        mode: account.mode,
        writeFence: account.writeFence,
        emit: broadcast,
        onSession: (conversationId, sessionId) => saveAcpSession(account.accountId, conversationId, sessionId)
      },
      account.sessions
    )
    agents.set(account.accountId, agent)
  }
  return agent
}

function disposeAgent(accountId: string): void {
  if (accountId === '*') {
    for (const agent of agents.values()) agent.dispose()
    agents.clear()
    void roomMcp.close()
    return
  }
  agents.get(accountId)?.dispose()
  agents.delete(accountId)
  // The agent process is gone, so are its sessions; their room-tool tokens go with them.
  roomMcp.revokeAccount(accountId)
}

function statusFor(accountId: string): AcpAuthStatus {
  const account = getAcpAccount(accountId)
  if (!account) return { accountId, signedIn: false }
  const preset = getAcpPreset(account.presetId)
  const base: AcpAuthStatus = {
    accountId,
    signedIn: true,
    presetId: account.presetId,
    binaryPath: account.binaryPath,
    cwd: account.cwd,
    handle: acpHandle(account),
    displayName: account.displayName || preset.label,
    access: account.access === 'agent-rules' || !preset.ask ? 'agent-rules' : 'ask',
    model: account.model,
    mode: account.mode,
    ...(preset.gateway
      ? {
          handle: account.gatewayUrl || 'openclaw config',
          gateway: { url: account.gatewayUrl, authKind: account.gatewayAuthKind, hasSecret: Boolean(account.gatewaySecretEnc) }
        }
      : {})
  }
  try {
    resolveAcpBinary(preset, account.binaryPath)
    return base
  } catch (error) {
    return { ...base, signedIn: false, error: errorText(error) }
  }
}

/** Start a throwaway agent, check `initialize` + `session/new`, then stop it. */
async function detect(
  presetId: AcpPresetId,
  cwdInput?: string,
  binaryInput?: string,
  gatewayInput?: unknown,
  accountId?: string
): Promise<AcpDetection> {
  const preset = getAcpPreset(presetId)
  const usesGateway = Boolean(preset.gateway)
  let cwd = ''
  let binaryPath: string | undefined
  let gateway: GatewayRuntime | undefined
  try {
    cwd = resolveAcpCwd(cwdInput)
    binaryPath = resolveAcpBinary(preset, binaryInput)
    const previous = accountId ? getAcpAccount(accountId) : undefined
    gateway = requestedGateway(preset, gatewayInput, previous?.presetId === presetId ? previous : undefined)
  } catch (error) {
    return { presetId, usesGateway, reachable: false, cwd: cwd || (cwdInput ?? ''), binaryPath, error: errorText(error) }
  }
  const agent = new AcpAgent({
    accountId: createId('acpdetect'),
    preset,
    binaryPath,
    cwd,
    env: agentEnv(preset, gateway),
    emit: () => undefined
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const info = await Promise.race([
      agent.probe(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${preset.label} 在 ${DETECT_TIMEOUT_MS / 1000} 秒内没有响应`)), DETECT_TIMEOUT_MS)
      })
    ])
    return {
      presetId,
      usesGateway,
      reachable: true,
      binaryPath,
      cwd,
      agentName: info.agentName,
      agentVersion: info.agentVersion,
      supportsAsk: Boolean(preset.ask),
      supportsImages: info.supportsImages,
      supportsTextFiles: true,
      models: info.models,
      defaultModel: info.defaultModel,
      // BotArk's own ask mode is an implementation detail; never offer it as a mode.
      modes: info.modes.filter((m) => m.value !== preset.ask?.modeId),
      defaultMode:
        preset.defaultMode && info.modes.some((m) => m.value === preset.defaultMode) ? preset.defaultMode : info.defaultMode
    }
  } catch (error) {
    const needsLogin = error instanceof AcpAgentError && error.code === 'needs-login'
    return {
      presetId,
      usesGateway,
      reachable: false,
      binaryPath,
      cwd,
      needsLogin,
      supportsAsk: Boolean(preset.ask),
      error: errorText(error)
    }
  } finally {
    if (timer) clearTimeout(timer)
    agent.dispose()
  }
}

const MAX_ATTACHMENTS = 10
const MAX_ATTACHMENT_BASE64 = 28 * 1024 * 1024

/** Keep only well-formed attachments from the renderer; drop anything else. */
function sanitizeAttachments(raw: unknown): AcpAttachmentInput[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const out: AcpAttachmentInput[] = []
  for (const item of raw.slice(0, MAX_ATTACHMENTS)) {
    if (!item || typeof item !== 'object') continue
    const { name, mimeType, dataBase64 } = item as Record<string, unknown>
    if (typeof dataBase64 !== 'string' || !dataBase64 || dataBase64.length > MAX_ATTACHMENT_BASE64) continue
    out.push({
      name: typeof name === 'string' && name.trim() ? name.trim().slice(0, 200) : 'attachment',
      mimeType: typeof mimeType === 'string' && mimeType ? mimeType : 'application/octet-stream',
      dataBase64: dataBase64.replace(/^data:[^,]*,/, '')
    })
  }
  return out.length ? out : undefined
}

function optionalText(value: unknown, max = 200): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined
}

function rpcError(error: unknown): AcpRpcResponse {
  if (error instanceof AcpBinaryMissingError) return { ok: false, status: 404, code: 'cli-missing', message: error.message }
  if (error instanceof AcpAgentError) {
    const status = error.code === 'needs-login' ? 401 : error.code === 'agent-exited' ? 503 : 502
    return { ok: false, status, code: error.code, message: error.message }
  }
  return { ok: false, status: 500, message: errorText(error) }
}

async function runAcpRpc(req: AcpRpcRequest): Promise<AcpRpcResponse> {
  if (typeof req.accountId !== 'string' || !req.accountId.trim()) {
    return { ok: false, status: 400, message: 'accountId required' }
  }
  const account = getAcpAccount(req.accountId)
  if (!account) return { ok: false, status: 401, code: 'not-configured', message: '该本机 Agent 尚未配置' }
  try {
    switch (req.op) {
      case 'sendMessage': {
        if (typeof req.text !== 'string' || (!req.text.trim() && !req.attachments?.length)) {
          return { ok: false, status: 400, code: 'invalid-input', message: '消息内容不能为空' }
        }
        if (typeof req.conversationId !== 'string' || !req.conversationId) {
          return { ok: false, status: 400, code: 'invalid-input', message: 'conversationId required' }
        }
        const requestId = typeof req.requestId === 'string' && req.requestId ? req.requestId : createId('acpreq')
        const room = roomContext(req.room)
        // No room-tool token for agents that cannot take a per-session MCP server.
        const roomTools = getAcpPreset(account.presetId).sessionMcp !== false
        // 1-on-1 chats (conversationId = the bot id) get only the schedule tools.
        const chatBotId = !room && roomTools && ROOM_ID_RE.test(req.conversationId) ? req.conversationId : undefined
        const result = await agentFor(account).prompt({
          conversationId: req.conversationId,
          requestId,
          text: req.text,
          attachments: sanitizeAttachments(req.attachments),
          ...(room
            ? {
                room: {
                  resume: optionalText(req.sessionId, 200),
                  mcpServers: roomTools ? [await roomMcp.serverFor({ accountId: req.accountId, ...room })] : []
                }
              }
            : chatBotId
              ? { chatMcpServers: [await roomMcp.serverFor({ accountId: req.accountId, roomId: '', botId: chatBotId, scope: 'chat' })] }
              : {}),
          onAccepted: () => broadcast({ type: 'accepted', accountId: req.accountId, requestId })
        })
        return { ok: true, data: result }
      }
      case 'stopRun':
        return { ok: true, data: { stopped: (agents.get(req.accountId)?.cancel(req.requestId) ?? 0) > 0 } }
      case 'listApprovals':
        return { ok: true, data: agents.get(req.accountId)?.listPermissions() ?? [] }
      case 'roomToolResult': {
        const settled = roomMcp.settle(String(req.callId), req.ok === true, req.result, optionalText(req.error, 500))
        return settled ? { ok: true, data: { settled: true } } : { ok: false, status: 404, code: 'not-found', message: 'room tool call expired' }
      }
      case 'decideApproval': {
        const agent = agents.get(req.accountId)
        const done = agent?.decide(String(req.approvalId), req.optionId, req.decision) ?? false
        if (!done) return { ok: false, status: 404, code: 'not-found', message: '该确认请求已失效' }
        return { ok: true, data: { decided: true } }
      }
      default:
        return { ok: false, status: 400, message: 'Unknown ACP RPC op' }
    }
  } catch (error) {
    return rpcError(error)
  }
}

/**
 * A task's own ACP account: the source account's agent, binary, access, model and mode,
 * working in the task worktree with a write fence around it (src/main/tasks).
 */
export function createTaskAccount(sourceAccountId: string, accountId: string, worktree: string, taskId: string, label: string): StoredAcpAccount | undefined {
  const source = getAcpAccount(sourceAccountId)
  if (!source) return undefined
  const preset = getAcpPreset(source.presetId)
  if (preset.sessionMcp === false || source.gatewayUrl) return undefined
  const saved = saveAcpAccount({
    accountId,
    presetId: source.presetId,
    binaryPath: source.binaryPath,
    cwd: worktree,
    displayName: label,
    access: source.access,
    model: source.model,
    mode: source.mode,
    writeFence: worktree,
    taskId,
    updatedAtMs: Date.now()
  })
  const status = statusFor(accountId)
  if (status.signedIn) broadcast({ type: 'login', accountId, signedIn: true, handle: status.handle, displayName: status.displayName })
  return saved
}

/** Stop a task account's agent and forget the account. */
export function removeTaskAccount(accountId: string): void {
  if (!getAcpAccount(accountId)?.taskId) return
  disposeAgent(accountId)
  clearAcpAccount(accountId)
  broadcast({ type: 'login', accountId, signedIn: false })
}

/** Is the task's agent mid-turn (finishing would yank its worktree)? */
export function isAcpAccountBusy(accountId: string): boolean {
  return agents.get(accountId)?.busy ?? false
}

/** Any Kiro / Claude / OpenClaw turn still running (used by keep-awake). */
export function hasActiveAcpTurns(): boolean {
  for (const agent of agents.values()) if (agent.busy) return true
  return false
}

export function stopAllAcpAgents(): void {
  disposeAgent('*')
}

export function registerAcpIpc(
  getWindow: () => BrowserWindow | null = () => BrowserWindow.getAllWindows()[0] ?? null
): void {
  if (registered) return
  registered = true

  const assertDesktopSender = (event: IpcMainInvokeEvent): void => {
    const contents = getWindow()?.webContents
    if (!contents || contents.isDestroyed() || event.sender !== contents || event.senderFrame !== contents.mainFrame) {
      throw new Error('Desktop window required')
    }
  }

  ipcMain.handle(ACP_CHANNELS.detect, async (event, request: unknown): Promise<AcpDetection> => {
    assertDesktopSender(event)
    const req = (typeof request === 'object' && request !== null ? request : {}) as Record<string, unknown>
    const presetId = req['presetId'] as AcpPresetId
    getAcpPreset(presetId)
    return detect(
      presetId,
      typeof req['cwd'] === 'string' ? req['cwd'] : undefined,
      typeof req['binaryPath'] === 'string' ? req['binaryPath'] : undefined,
      req['gateway'],
      typeof req['accountId'] === 'string' ? req['accountId'] : undefined
    )
  })

  ipcMain.handle(ACP_CHANNELS.configure, async (event, request: unknown): Promise<AcpAuthStatus> => {
    assertDesktopSender(event)
    if (typeof request !== 'object' || request === null) throw new TypeError('Invalid ACP configure request')
    const req = request as AcpConfigureRequest
    const accountId = typeof req.accountId === 'string' ? req.accountId.trim() : ''
    if (!accountId) throw new TypeError('accountId required')
    const preset = getAcpPreset(req.presetId)
    const binaryPath = typeof req.binaryPath === 'string' ? req.binaryPath.trim() || undefined : undefined
    const cwd = resolveAcpCwd(typeof req.cwd === 'string' ? req.cwd : undefined)
    resolveAcpBinary(preset, binaryPath)
    const previous = getAcpAccount(accountId)
    const gateway = requestedGateway(preset, req.gateway, previous?.presetId === preset.id ? previous : undefined)
    const gatewayFields = gateway
      ? {
          gatewayUrl: gateway.url,
          gatewayAuthKind: gateway.authKind,
          gatewaySecretEnc: gateway.secret ? encryptGatewaySecret(gateway.secret) : undefined
        }
      : {}
    disposeAgent(accountId)
    saveAcpAccount({
      accountId,
      presetId: preset.id,
      binaryPath,
      cwd,
      ...gatewayFields,
      displayName: typeof req.displayName === 'string' ? req.displayName.trim() || undefined : undefined,
      access: req.access === 'agent-rules' ? 'agent-rules' : 'ask',
      model: optionalText(req.model),
      mode: optionalText(req.mode),
      updatedAtMs: Date.now()
    })
    const status = statusFor(accountId)
    broadcast(
      status.signedIn
        ? { type: 'login', accountId, signedIn: true, handle: status.handle, displayName: status.displayName }
        : { type: 'login', accountId, signedIn: false }
    )
    return status
  })

  ipcMain.handle(ACP_CHANNELS.authStatus, async (event, accountId: unknown): Promise<AcpAuthStatus> => {
    assertDesktopSender(event)
    return statusFor(typeof accountId === 'string' ? accountId : '')
  })

  ipcMain.handle(ACP_CHANNELS.listAccounts, async (event): Promise<AcpAuthStatus[]> => {
    assertDesktopSender(event)
    return listAcpAccounts().map((account) => statusFor(account.accountId))
  })

  ipcMain.handle(ACP_CHANNELS.clearAuth, async (event, accountId: unknown): Promise<AcpAuthStatus> => {
    assertDesktopSender(event)
    const id = typeof accountId === 'string' ? accountId : ''
    disposeAgent(id)
    clearAcpAccount(id)
    if (id !== '*') broadcast({ type: 'login', accountId: id, signedIn: false })
    return { accountId: id, signedIn: false }
  })

  ipcMain.handle(ACP_CHANNELS.revealFile, async (event, accountId: unknown, filePath: unknown): Promise<boolean> => {
    assertDesktopSender(event)
    if (typeof accountId !== 'string' || typeof filePath !== 'string') return false
    const account = getAcpAccount(accountId)
    if (!account?.cwd) return false
    // Only reveal (never open or run) a file inside the working directory the agent was given.
    const target = resolveInside(account.cwd, filePath)
    if (!target) return false
    shell.showItemInFolder(target)
    return true
  })

  ipcMain.handle(ACP_CHANNELS.readArtifact, async (event, accountId: unknown, filePath: unknown): Promise<string | null> => {
    assertDesktopSender(event)
    if (typeof accountId !== 'string' || typeof filePath !== 'string') return null
    const account = getAcpAccount(accountId)
    if (!account?.cwd) return null
    // Read-only, for the sandboxed preview: an HTML/SVG file the agent wrote inside its working directory.
    const target = resolveInside(account.cwd, filePath)
    if (!target || !/\.(?:html?|svg)$/i.test(target)) return null
    try {
      const info = await stat(target)
      if (!info.isFile() || info.size > ARTIFACT_MAX_BYTES) return null
      return await readFile(target, 'utf8')
    } catch {
      return null
    }
  })

  ipcMain.handle(ACP_CHANNELS.rpc, async (event, request: unknown): Promise<AcpRpcResponse> => {
    assertDesktopSender(event)
    if (typeof request !== 'object' || request === null) {
      return { ok: false, status: 400, message: 'Invalid ACP rpc request' }
    }
    return runAcpRpc(request as AcpRpcRequest)
  })
}
