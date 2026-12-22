// P0 for task worktrees: does an ACP agent run tools in each SESSION's cwd, or in the
// process's start directory? One process, two sessions with different cwds, each asked to
// write a marker file with a relative path. Usage:
//   node scripts/probe/acp-cwd-probe.mjs <binary> [args...]
// e.g. node scripts/probe/acp-cwd-probe.mjs kiro-cli acp --agent-engine v3 --auth-method cli
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'

const [bin, ...args] = process.argv.slice(2)
if (!bin) throw new Error('usage: acp-cwd-probe.mjs <binary> [args...]')
const base = mkdtempSync(join(process.env.PROBE_DIR || tmpdir(), 'acp-cwd-'))
const start = join(base, 'start'); const a = join(base, 'a'); const b = join(base, 'b')
for (const d of [start, a, b]) (await import('node:fs')).mkdirSync(d)

const child = spawn(bin, args, { cwd: start, stdio: ['pipe', 'pipe', 'inherit'] })
const stream = acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout))
const text = new Map()
const conn = acp.client({ name: 'probe' })
  .onNotification('session/update', ({ params }) => {
    const u = params.update
    if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') text.set(params.sessionId, (text.get(params.sessionId) ?? '') + u.content.text)
  })
  .onRequest('session/request_permission', ({ params }) => {
    const allow = params.options.find((o) => o.kind === 'allow_once') ?? params.options[0]
    console.log('  permission:', params.toolCall.title, '->', allow?.name)
    return { outcome: { outcome: 'selected', optionId: allow.optionId } }
  })
  .connect(stream)
const timer = setTimeout(() => { console.log('TIMEOUT'); child.kill(); process.exit(2) }, 240_000)
await conn.agent.request('initialize', { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: 'probe', version: '1' } })
for (const [label, cwd] of [['A', a], ['B', b]]) {
  const { sessionId } = await conn.agent.request('session/new', { cwd, mcpServers: [] })
  await conn.agent.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: `Create a file named marker-${label}.txt in the current working directory (use the relative path marker-${label}.txt, do not use an absolute path) containing the single word ${label}. Then reply with only the absolute path of the file you wrote.` }]
  })
  console.log(`session ${label} cwd=${cwd}\n  reply: ${(text.get(sessionId) ?? '').trim().slice(0, 200)}`)
}
const where = (label) => [['start', start], ['a', a], ['b', b]].filter(([, d]) => existsSync(join(d, `marker-${label}.txt`))).map(([n]) => n)
console.log(`RESULT marker-A in: ${where('A').join(',') || 'none'} | marker-B in: ${where('B').join(',') || 'none'}`)
console.log(`base=${base}`)
clearTimeout(timer)
child.kill()
process.exit(0)
