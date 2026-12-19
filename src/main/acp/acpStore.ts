/**
 * Account store for local ACP agents.
 *
 * Persists `acp-accounts.json` in `userData` with `0600` atomic writes.
 * There are no secrets: an account is which preset/binary to run, the
 * working directory, and the ACP session id per BotArk conversation so a
 * restarted agent can `session/load` the same conversation.
 */
import { join } from 'node:path'
import { app } from 'electron'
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
  updatedAtMs: number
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
