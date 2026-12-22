// What usage/cost data does an ACP agent report? Prints every session update other than
// text chunks, plus the session/prompt response (stable `usage_update`, unstable `usage`).
//   node scripts/probe/acp-usage-probe.mjs <binary> [args...]
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'

const [bin, ...args] = process.argv.slice(2)
if (!bin) throw new Error('usage: acp-usage-probe.mjs <binary> [args...]')
const cwd = mkdtempSync(join(process.env.PROBE_DIR || tmpdir(), 'acp-usage-'))
const child = spawn(bin, args, { cwd, stdio: ['pipe', 'pipe', 'inherit'] })
const stream = acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout))
const conn = acp.client({ name: 'probe' })
  .onNotification('session/update', ({ params }) => {
    const u = params.update
    if (u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'agent_thought_chunk') return
    console.log('update:', JSON.stringify(u).slice(0, 600))
  })
  .onRequest('session/request_permission', ({ params }) => {
    const allow = params.options.find((o) => o.kind === 'allow_once') ?? params.options[0]
    return { outcome: { outcome: 'selected', optionId: allow.optionId } }
  })
  .connect(stream)
const timer = setTimeout(() => { console.log('TIMEOUT'); child.kill(); process.exit(2) }, 180_000)
const init = await conn.agent.request('initialize', { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: 'probe', version: '1' } })
console.log('init _meta/caps:', JSON.stringify({ meta: init._meta, caps: init.agentCapabilities }).slice(0, 800))
const created = await conn.agent.request('session/new', { cwd, mcpServers: [] })
console.log('session/new:', JSON.stringify({ ...created, configOptions: undefined, modes: undefined, models: undefined, _meta: created._meta }).slice(0, 600))
for (const text of ['Reply with just the word hi.', 'Now reply with just the word bye.']) {
  const res = await conn.agent.request('session/prompt', { sessionId: created.sessionId, prompt: [{ type: 'text', text }] })
  console.log('prompt response:', JSON.stringify(res).slice(0, 800))
}
clearTimeout(timer)
child.kill()
process.exit(0)
