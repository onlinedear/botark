/**
 * Launch presets for local agents that speak the Agent Client Protocol.
 *
 * Everything ACP-generic lives in `acpAgent.ts`; a preset only says which
 * binary to look for, how to start it in ACP mode, and what to tell the user
 * when it is not signed in. Adding a CLI = adding one entry here (plus its id
 * in `AcpPresetId` and a platform entry in the renderer).
 */
import { randomUUID } from 'node:crypto'
import { accessSync, constants } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import type { AcpPresetId } from '@shared/ipc'

export interface AcpPreset {
  id: AcpPresetId
  label: string
  /** Executable names to look for, in order. */
  binaryNames: string[]
  /** Arguments that start the CLI as an ACP agent on stdio. */
  args: string[]
  /** Shown when `session/new` reports the CLI is not signed in. */
  loginHint: string
  /**
   * "Ask for every tool call": `_meta` for `session/new` / `session/load` and
   * the mode id the session must end up in. Presets without it only offer the
   * CLI's own permission rules.
   */
  ask?: { sessionMeta: () => Record<string, unknown>; modeId: string }
  /** Pick the model when the session is created (some agents list models only afterwards). */
  modelMeta?: (model: string) => Record<string, unknown>
  /**
   * Mode for new sessions when the user picked none (`agent-rules` only), if
   * the agent offers it. Used where the agent's own default is looser than
   * BotArk wants (Claude Code starts in `auto` otherwise).
   */
  defaultMode?: string
  /** Extra environment for the CLI process (non-secret). */
  env?: Record<string, string>
  /**
   * The CLI is a bridge to a remote gateway: its URL and secret come from the
   * account and are handed over as environment variables (never argv, which
   * other local processes can read; never a file on disk).
   */
  gateway?: { urlEnv: string; tokenEnv: string; passwordEnv: string }
  /**
   * `false` when the agent rejects `mcpServers` in `session/new`: room turns
   * then go without BotArk's room tools and use the text protocol.
   */
  sessionMcp?: boolean
  /**
   * Extra `_meta` for `session/new` only (fresh per call). OpenClaw: a remote
   * gateway cannot use this computer's working directory, and the bridge only
   * skips `sessions.create { cwd }` when the session comes with its own key.
   */
  newSessionMeta?: () => Record<string, unknown>
}

/** Mode id of the per-session Kiro agent BotArk registers for "ask for everything". */
const KIRO_ASK_MODE = 'botark-ask'

export const ACP_PRESETS: Record<AcpPresetId, AcpPreset> = {
  kiro: {
    id: 'kiro',
    label: 'Kiro CLI',
    binaryNames: ['kiro-cli'],
    // v3 is the engine that speaks ACP v1; `cli` reuses the `kiro-cli login` session.
    args: ['acp', '--agent-engine', 'v3', '--auth-method', 'cli'],
    loginHint: '在终端运行 kiro-cli login 登录后再试。',
    // Kiro merges permission rules strictest-first (deny > ask > allow), so one
    // "ask for all" rule outranks any allow in the user's own settings; their denies still apply.
    ask: {
      modeId: KIRO_ASK_MODE,
      sessionMeta: () => ({
        kiro: {
          modeId: KIRO_ASK_MODE,
          customAgents: [
            {
              id: KIRO_ASK_MODE,
              description: 'BotArk: every tool call asks for confirmation in BotArk',
              prompt: '',
              tools: '*',
              permissions: { rules: [{ capability: 'all', effect: 'ask' }] }
            }
          ]
        }
      })
    },
    modelMeta: (model) => ({ kiro: { modelId: model } })
  },
  'claude-code': {
    id: 'claude-code',
    label: 'Claude Code',
    // Claude Code itself has no ACP mode; the official adapter
    // (@agentclientprotocol/claude-agent-acp) runs it through the Claude Agent SDK.
    binaryNames: ['claude-agent-acp'],
    args: [],
    loginHint: '在终端运行 claude，用 /login 登录后再试。',
    // No rule mechanism to force "ask for everything". Claude's `default` mode
    // asks before edits and commands; the adapter would otherwise start in `auto`.
    defaultMode: 'default'
  },
  openclaw: {
    id: 'openclaw',
    label: 'OpenClaw',
    // `openclaw acp` speaks ACP on stdio and forwards to an OpenClaw Gateway
    // over WebSocket; the agent, its model and tools run in the gateway.
    // The local working directory means nothing to a remote gateway, so it is
    // not prefixed to prompts.
    binaryNames: ['openclaw'],
    args: ['acp', '--no-prefix-cwd'],
    loginHint: '网关拒绝了连接，请检查网关地址和令牌（或密码）。',
    env: { OPENCLAW_HIDE_BANNER: '1', OPENCLAW_SUPPRESS_NOTES: '1' },
    gateway: {
      urlEnv: 'OPENCLAW_GATEWAY_URL',
      tokenEnv: 'OPENCLAW_GATEWAY_TOKEN',
      passwordEnv: 'OPENCLAW_GATEWAY_PASSWORD'
    },
    // "ACP bridge mode does not support per-session MCP servers."
    sessionMcp: false,
    // Otherwise the gateway resolves `cwd` (a path on this Mac) on its own host and fails.
    newSessionMeta: () => ({ sessionKey: `link:${randomUUID()}` })
  }
}

/** Gateway URLs the bridge accepts: `ws://` or `wss://`, no credentials in the URL. */
export function normalizeGatewayUrl(raw: string | undefined): string | undefined {
  const value = raw?.trim()
  if (!value) return undefined
  let url: URL
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `ws://${value}`)
  } catch {
    throw new TypeError(`网关地址格式无效：${value}`)
  }
  if (url.protocol === 'http:') url.protocol = 'ws:'
  if (url.protocol === 'https:') url.protocol = 'wss:'
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') throw new TypeError('网关地址必须是 ws:// 或 wss://')
  if (url.username || url.password) throw new TypeError('不要把账号密码写进网关地址，请填在令牌/密码一栏')
  return url.toString().replace(/\/$/, '')
}

/** A remote gateway over plain `ws://` would carry the secret in clear text. */
export function isLoopbackGateway(url: string): boolean {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '')
  return host === 'localhost' || host === '::1' || /^127\./.test(host)
}

/** Environment for the CLI process: preset env plus the gateway URL and secret. */
export function agentEnv(
  preset: AcpPreset,
  gateway?: { url?: string; authKind?: 'token' | 'password'; secret?: string }
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: agentPath(), ...preset.env }
  if (!preset.gateway) return env
  // Never let an inherited OPENCLAW_GATEWAY_* from Link's own environment pick the gateway.
  delete env[preset.gateway.urlEnv]
  delete env[preset.gateway.tokenEnv]
  delete env[preset.gateway.passwordEnv]
  if (gateway?.url) env[preset.gateway.urlEnv] = gateway.url
  if (gateway?.secret) env[gateway.authKind === 'password' ? preset.gateway.passwordEnv : preset.gateway.tokenEnv] = gateway.secret
  return env
}

/** Merge `_meta` objects one level deep, so two presets' `kiro: {…}` parts combine. */
export function mergeMeta(...parts: Array<Record<string, unknown> | undefined>): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {}
  for (const part of parts) {
    if (!part) continue
    for (const [key, value] of Object.entries(part)) {
      const prev = out[key]
      out[key] =
        prev && typeof prev === 'object' && value && typeof value === 'object' && !Array.isArray(value)
          ? { ...(prev as Record<string, unknown>), ...(value as Record<string, unknown>) }
          : value
    }
  }
  return Object.keys(out).length ? out : undefined
}

export function getAcpPreset(id: unknown): AcpPreset {
  const preset = typeof id === 'string' ? ACP_PRESETS[id as AcpPresetId] : undefined
  if (!preset) throw new TypeError(`Unknown ACP preset: ${String(id)}`)
  return preset
}

/**
 * Directories GUI-launched apps usually miss: macOS apps do not read the
 * shell profile, so `~/.local/bin` and Homebrew are often absent from PATH.
 */
function extraBinDirs(): string[] {
  const home = homedir()
  return [join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', join(home, '.bun', 'bin')]
}

export function agentPath(): string {
  const parts = (process.env['PATH'] ?? '').split(delimiter).filter(Boolean)
  for (const dir of extraBinDirs()) if (!parts.includes(dir)) parts.push(dir)
  return parts.join(delimiter)
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export class AcpBinaryMissingError extends Error {
  constructor(preset: AcpPreset, tried: string) {
    super(`找不到 ${preset.label}（${tried}）。请确认已安装，或填写可执行文件的绝对路径。`)
    this.name = 'AcpBinaryMissingError'
  }
}

/** Resolve the CLI to an absolute path; an explicit path must be absolute and executable. */
export function resolveAcpBinary(preset: AcpPreset, binaryPath?: string): string {
  const explicit = binaryPath?.trim()
  if (explicit) {
    if (!isAbsolute(explicit) || !isExecutable(explicit)) throw new AcpBinaryMissingError(preset, explicit)
    return explicit
  }
  for (const dir of agentPath().split(delimiter)) {
    for (const name of preset.binaryNames) {
      const candidate = join(dir, name)
      if (isExecutable(candidate)) return candidate
    }
  }
  throw new AcpBinaryMissingError(preset, preset.binaryNames.join(', '))
}

/** Working directory for the agent: an absolute path, or the home directory. */
export function resolveAcpCwd(cwd?: string): string {
  const value = cwd?.trim()
  if (!value) return homedir()
  if (value === '~') return homedir()
  if (value.startsWith('~/')) return join(homedir(), value.slice(2))
  if (!isAbsolute(value)) throw new TypeError('工作目录必须是绝对路径')
  return value
}
