/**
 * Account store for local ACP agents.
 *
 * Persists `acp-accounts.json` in `userData` with `0600` atomic writes.
 * An account is which preset/binary to run, the working directory, and the
 * ACP session id per BotArk conversation so a restarted agent can
 * `session/load` the same conversation. Local CLIs keep their own login, so
 * there is no secret; gateway presets (OpenClaw) store the gateway token or
 * password encrypted with the system keychain (`safeStorage`), never in clear.
 */
import { join } from 'node:path'
import { app, safeStorage } from 'electron'
import type { AcpAccessMode, AcpPresetId } from '@shared/ipc'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'

const STORE_FILE = 'acp-accounts.json'

export interface StoredAcpAccount {
  accountId: string
  presetId: AcpPresetId
  binaryPath?: string
  cwd: string
  displayName?: string
  /** Missing on accounts saved before this field existed: treated as `ask`. */
  access?: AcpAccessMode
  model?: string
  mode?: string
  /** BotArk conversation id -> ACP session id. */
  sessions?: Record<string, string>
  /** Task accounts: file edits outside this directory (the task worktree) are refused. */
  writeFence?: string
  /** Set on accounts created for a task (src/main/tasks). */
  taskId?: string
  /** Gateway presets only. */
  gatewayUrl?: string
  gatewayAuthKind?: 'token' | 'password'
  /** `safeStorage` ciphertext, base64. */
  gatewaySecretEnc?: string
  updatedAtMs: number
}

function encryptionAvailable(): boolean {
  try {
    return typeof safeStorage?.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable()
  } catch {
    return false
  }
}

export function encryptGatewaySecret(secret: string): string {
  if (!encryptionAvailable()) throw new Error('系统钥匙串加密（safeStorage）当前不可用，已拒绝明文保存网关令牌')
  return safeStorage.encryptString(secret).toString('base64')
}

export function decryptGatewaySecret(enc: string | undefined): string | undefined {
  if (!enc) return undefined
  if (!encryptionAvailable()) throw new Error('系统钥匙串加密（safeStorage）不可用，无法解密网关令牌')
  return safeStorage.decryptString(Buffer.from(enc, 'base64'))
}

type StoredAcpAccountMap = Record<string, Omit<StoredAcpAccount, 'accountId'>>

function storePath(): string {
  return join(app.getPath('userData'), STORE_FILE)
}

function readRawStore(): StoredAcpAccountMap {
  return readJsonFile<StoredAcpAccountMap>(
    storePath(),
    {},
    (raw) => Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
  )
}

function writeRawStore(data: StoredAcpAccountMap): void {
  writeJsonAtomic(storePath(), data, 0o600)
}

export function acpHandle(account: Pick<StoredAcpAccount, 'cwd'>): string {
  return account.cwd
}

export function getAcpAccount(accountId: string): StoredAcpAccount | undefined {
  const record = readRawStore()[accountId]
  if (!record || typeof record.presetId !== 'string' || typeof record.cwd !== 'string') return undefined
  return { accountId, ...record }
}

export function listAcpAccounts(): StoredAcpAccount[] {
  return Object.keys(readRawStore())
    .map((accountId) => getAcpAccount(accountId))
    .filter((account): account is StoredAcpAccount => Boolean(account))
}

export function saveAcpAccount(account: StoredAcpAccount): StoredAcpAccount {
  const store = readRawStore()
  const { accountId, ...record } = account
  store[accountId] = { ...record, sessions: record.sessions ?? store[accountId]?.sessions, updatedAtMs: Date.now() }
  writeRawStore(store)
  return { accountId, ...store[accountId] }
}

export function saveAcpSession(accountId: string, conversationId: string, sessionId: string): void {
  const store = readRawStore()
  const record = store[accountId]
  if (!record) return
  record.sessions = { ...(record.sessions ?? {}), [conversationId]: sessionId }
  writeRawStore(store)
}

export function clearAcpAccount(accountId: string): void {
  if (accountId === '*') {
    writeRawStore({})
    return
  }
  const store = readRawStore()
  if (!(accountId in store)) return
  delete store[accountId]
  writeRawStore(store)
}
