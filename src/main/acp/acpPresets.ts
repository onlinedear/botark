/**
 * Launch presets for local agents that speak the Agent Client Protocol.
 *
 * Everything ACP-generic lives in `acpAgent.ts`; a preset only says which
 * binary to look for, how to start it in ACP mode, and what to tell the user
 * when it is not signed in. Adding a CLI = adding one entry here (plus its id
 * in `AcpPresetId` and a platform entry in the renderer).
 */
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
  }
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
