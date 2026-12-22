import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { AcpMainEvent } from '@shared/ipc'
import { AcpAgent, AcpAgentError, isTransientUpstreamError } from './acpAgent'
import type { AcpPreset } from './acpPresets'

const FAKE_AGENT = fileURLToPath(new URL('./fixtures/fakeAcpAgent.mjs', import.meta.url))

const preset: AcpPreset = {
  id: 'kiro',
  label: 'Fake',
  binaryNames: ['node'],
  args: [FAKE_AGENT],
  loginHint: 'run fake login'
}

const agents: AcpAgent[] = []

const askPreset: AcpPreset = {
  ...preset,
  ask: {
    modeId: 'botark-ask',
    sessionMeta: () => ({ kiro: { modeId: 'botark-ask', customAgents: [{ id: 'botark-ask' }] } })
  },
  modelMeta: (model) => ({ kiro: { modelId: model } })
}

function makeAgent(
  env?: Record<string, string>,
  extra?: Partial<Pick<ConstructorParameters<typeof AcpAgent>[0], 'preset' | 'access' | 'model' | 'mode' | 'retryDelaysMs'>>
) {
  const events: AcpMainEvent[] = []
  const saved: Array<[string, string]> = []
  for (const [k, v] of Object.entries(env ?? {})) process.env[k] = v
  const agent = new AcpAgent({
    accountId: 'acc1',
    preset,
    binaryPath: process.execPath,
    cwd: process.cwd(),
    emit: (event) => events.push(event),
    onSession: (conversationId, sessionId) => saved.push([conversationId, sessionId]),
    ...extra
  })
  agents.push(agent)
  return { agent, events, saved }
}

afterEach(() => {
  for (const agent of agents.splice(0)) agent.dispose()
  delete process.env['FAKE_ACP_REQUIRE_LOGIN']
})

describe('AcpAgent', () => {
  it('initializes, streams a reply as snapshots, and persists the session', async () => {
    const { agent, events, saved } = makeAgent()
    const info = await agent.start()
    expect(info).toMatchObject({ agentName: 'Fake ACP', agentVersion: '9.9.9', loadSession: false })

    let accepted = false
    const result = await agent.prompt({
      conversationId: 'bot1',
      requestId: 'r1',
      text: 'hello',
      onAccepted: () => {
        accepted = true
      }
    })
    expect(accepted).toBe(true)
    expect(result).toMatchObject({ text: 'Hello!', stopReason: 'end_turn', sessionId: 'fake-session-1' })
    expect(saved).toEqual([['bot1', 'fake-session-1']])

    const streams = events.filter((e): e is Extract<AcpMainEvent, { type: 'stream' }> => e.type === 'stream')
    const final = streams.at(-1)!
    expect(final).toMatchObject({ done: true, text: 'Hello!', conversationId: 'bot1', requestId: 'r1' })
    // Every snapshot is a prefix of the final text (snapshot semantics, not chunks).
    for (const s of streams) expect('Hello!'.startsWith(s.text)).toBe(true)
    expect(events.some((e) => e.type === 'activity' && !e.busy)).toBe(true)

    // Same conversation reuses the same session.
    const again = await agent.prompt({ conversationId: 'bot1', requestId: 'r2', text: 'hello' })
    expect(again.sessionId).toBe('fake-session-1')
  })

  it('surfaces permission requests and answers with the picked option', async () => {
    const { agent, events } = makeAgent()
    const turn = agent.prompt({ conversationId: 'bot1', requestId: 'r1', text: 'use tool' })
    const pending = await waitFor(() => (agent.listPermissions().length ? agent.listPermissions() : undefined))
    expect(pending[0]).toMatchObject({ title: 'Fake 请求运行命令：Run ls', options: [{ optionId: 'yes' }, { optionId: 'no' }] })
    expect(events.some((e) => e.type === 'approvals' && e.pending.length === 1)).toBe(true)

    expect(agent.decide(pending[0]!.id, 'yes')).toBe(true)
    const result = await turn
    expect(result.text).toBe('chose:yes')
    expect(agent.listPermissions()).toEqual([])
    const final = events.filter((e) => e.type === 'stream').at(-1) as Extract<AcpMainEvent, { type: 'stream' }>
    expect(final.tools).toEqual([{ id: 't1', name: 'Run ls', status: 'completed', summary: 'execute' }])
  })

  it('refuses edits outside a task worktree without asking, and asks for ones inside', async () => {
    const fence = '/tmp/link-fence/worktree'
    const events: AcpMainEvent[] = []
    const agent = new AcpAgent({ accountId: 'acc_task', preset, binaryPath: process.execPath, cwd: process.cwd(), writeFence: fence, emit: (e) => events.push(e) })
    agents.push(agent)
    const outside = await agent.prompt({ conversationId: 'bot_task', requestId: 'r1', text: 'write /tmp/link-fence/main/outside.txt' })
    expect(outside.text).toBe('chose:no')
    expect(agent.listPermissions()).toEqual([])
    expect(events.some((e) => e.type === 'activity' && e.activityCode === 'acp-fence')).toBe(true)

    const inside = agent.prompt({ conversationId: 'bot_task', requestId: 'r2', text: `write file://${fence}/src/a.ts` })
    const pending = await waitFor(() => (agent.listPermissions().length ? agent.listPermissions() : undefined))
    expect(agent.decide(pending[0]!.id, 'yes')).toBe(true)
    expect((await inside).text).toBe('chose:yes')
  })

  it('reports per-turn usage: tokens, this turn cost from the cumulative one, context share', async () => {
    const { agent, events } = makeAgent()
    const final = () => events.filter((e) => e.type === 'stream').at(-1) as Extract<AcpMainEvent, { type: 'stream' }>
    await agent.prompt({ conversationId: 'c-usage', requestId: 'u1', text: 'usage' })
    expect(final().usage).toEqual({ inputTokens: 10, outputTokens: 20, totalTokens: 30, cost: { amount: 0.75, currency: 'USD' }, contextPercent: 20 })
    await agent.prompt({ conversationId: 'c-usage', requestId: 'u2', text: 'usage' })
    expect(final().usage?.cost).toEqual({ amount: 0.25, currency: 'USD' })
    await agent.prompt({ conversationId: 'c-usage', requestId: 'u3', text: 'kiro usage' })
    expect(final().usage).toEqual({ cost: { amount: 0.2, currency: 'credits' }, contextPercent: 3.5, elapsedMs: 2100 })
    await agent.prompt({ conversationId: 'c-usage', requestId: 'u4', text: 'hello' })
    expect(final().usage).toBeUndefined()
  })

  it('retries a turn that failed upstream before doing anything', async () => {
    const { agent, events } = makeAgent(undefined, { retryDelaysMs: [10, 10] })
    const result = await agent.prompt({ conversationId: 'c-flaky', requestId: 'f1', text: 'flaky 2' })
    expect(result.text).toBe('ok after 3')
    const retries = events.filter((e) => e.type === 'activity' && e.activityCode === 'acp-retry')
    expect(retries).toHaveLength(2)
  })

  it('does not retry after a tool ran, on quota errors, or past the retry budget', async () => {
    const { agent } = makeAgent(undefined, { retryDelaysMs: [10] })
    await expect(agent.prompt({ conversationId: 'c-tool', requestId: 'f2', text: 'flaky 1 tool' })).rejects.toThrow(/529/)
    await expect(agent.prompt({ conversationId: 'c-quota', requestId: 'f3', text: 'flaky 1 quota' })).rejects.toThrow(/Quota/)
    await expect(agent.prompt({ conversationId: 'c-many', requestId: 'f4', text: 'flaky 2' })).rejects.toThrow(/529/)
  })

  it('stops a retry wait on cancel', async () => {
    const { agent } = makeAgent(undefined, { retryDelaysMs: [60_000] })
    const turn = agent.prompt({ conversationId: 'c-wait', requestId: 'f5', text: 'flaky 1' })
    await new Promise((r) => setTimeout(r, 300))
    expect(agent.cancel('f5')).toBe(1)
    await expect(turn).resolves.toMatchObject({ stopReason: 'cancelled' })
  })

  it('classifies upstream errors', () => {
    expect(isTransientUpstreamError({ code: -32603, message: 'Internal error', data: { details: 'HTTP 503 Service Unavailable' } })).toBe(true)
    expect(isTransientUpstreamError({ code: -32603, message: 'ThrottlingException: rate exceeded' })).toBe(true)
    expect(isTransientUpstreamError({ code: -32003, message: 'rate limited' })).toBe(false)
    expect(isTransientUpstreamError({ code: -32603, message: '429 usage limit reached, resets at 5pm' })).toBe(false)
    expect(isTransientUpstreamError({ code: -32603, message: 'Not logged in · Please run /login' })).toBe(false)
    expect(isTransientUpstreamError(new Error('file not found'))).toBe(false)
  })

  it('maps a deny decision without an option id to the reject option', async () => {
    const { agent } = makeAgent()
    const turn = agent.prompt({ conversationId: 'bot1', requestId: 'r1', text: 'use tool' })
    const pending = await waitFor(() => (agent.listPermissions().length ? agent.listPermissions() : undefined))
    expect(agent.decide(pending[0]!.id, undefined, 'deny')).toBe(true)
    expect((await turn).text).toBe('chose:no')
  })

  it('cancels a running turn', async () => {
    const { agent } = makeAgent()
    const turn = agent.prompt({ conversationId: 'bot1', requestId: 'r1', text: 'wait' })
    await waitFor(() => (agent.cancel('r1') > 0 ? true : undefined))
    expect((await turn).stopReason).toBe('cancelled')
  })

  it('ask mode registers the ask agent and keeps the session in its mode', async () => {
    const { agent } = makeAgent(undefined, { preset: askPreset, access: 'ask', mode: 'plan', model: 'm1' })
    expect(agent.access).toBe('ask')
    const result = await agent.prompt({ conversationId: 'bot1', requestId: 'r1', text: 'state' })
    // The user's mode choice is ignored in ask mode; the model still applies.
    expect(JSON.parse(result.text)).toMatchObject({ mode: 'botark-ask', model: 'm1', askAgent: true })
  })

  it('agent-rules mode switches to the chosen mode and model', async () => {
    const { agent } = makeAgent(undefined, { preset: askPreset, access: 'agent-rules', mode: 'plan', model: 'm1' })
    const result = await agent.prompt({ conversationId: 'bot1', requestId: 'r1', text: 'state' })
    expect(JSON.parse(result.text)).toMatchObject({ mode: 'plan', model: 'm1', askAgent: false })
  })

  it('uses the preset default mode when none is picked, and the user choice over it', async () => {
    const claudeLike: AcpPreset = { ...preset, defaultMode: 'plan' }
    const fallback = makeAgent(undefined, { preset: claudeLike, access: 'agent-rules' })
    const first = await fallback.agent.prompt({ conversationId: 'bot1', requestId: 'r1', text: 'state' })
    expect(JSON.parse(first.text)).toMatchObject({ mode: 'plan' })
    const chosen = makeAgent(undefined, { preset: claudeLike, access: 'agent-rules', mode: 'vibe' })
    const second = await chosen.agent.prompt({ conversationId: 'bot2', requestId: 'r2', text: 'state' })
    expect(JSON.parse(second.text)).toMatchObject({ mode: 'vibe' })
  })

  it('skips a preset default mode the agent does not offer', async () => {
    const { agent } = makeAgent(undefined, { preset: { ...preset, defaultMode: 'nope' }, access: 'agent-rules' })
    const result = await agent.prompt({ conversationId: 'bot1', requestId: 'r1', text: 'state' })
    expect(JSON.parse(result.text)).toMatchObject({ mode: 'vibe' })
  })

  it('room turns keep one session per member, attach the room server, and are not stored', async () => {
    const { agent, saved } = makeAgent()
    const room = { mcpServers: [{ type: 'http' as const, name: 'botark-room', url: 'http://127.0.0.1:1/mcp', headers: [] }] }
    const first = await agent.prompt({ conversationId: 'room-turn-1', requestId: 'r1', text: 'state', room })
    const state = JSON.parse(first.text)
    expect(state.mcpServers).toEqual(['botark-room'])
    const second = await agent.prompt({ conversationId: 'room-turn-2', requestId: 'r2', text: 'state', room: { ...room, resume: first.sessionId } })
    expect(second.sessionId).toBe(first.sessionId)
    expect(saved).toEqual([])
    // A one-to-one chat gets no room server.
    const chat = await agent.prompt({ conversationId: 'bot1', requestId: 'r3', text: 'state' })
    expect(JSON.parse(chat.text).mcpServers).toEqual([])
  })

  it('joins rooms without the room server when the preset rejects per-session MCP', async () => {
    const { agent } = makeAgent(undefined, { preset: { ...preset, sessionMcp: false } })
    const room = { mcpServers: [{ type: 'http' as const, name: 'botark-room', url: 'http://127.0.0.1:1/mcp', headers: [] }] }
    const first = await agent.prompt({ conversationId: 'room-turn-1', requestId: 'r1', text: 'state', room })
    expect(JSON.parse(first.text).mcpServers).toEqual([])
    // The member still keeps one session across room turns.
    const second = await agent.prompt({ conversationId: 'room-turn-2', requestId: 'r2', text: 'state', room: { ...room, resume: first.sessionId } })
    expect(second.sessionId).toBe(first.sessionId)
    // Without the room server, a room-tool-shaped request is not auto-approved.
    const turn = agent.prompt({ conversationId: 'room-turn-3', requestId: 'r3', text: 'use room tool', room: { ...room, resume: first.sessionId } })
    for (let i = 0; i < 50 && !agent.listPermissions().length; i++) await new Promise((r) => setTimeout(r, 20))
    const pending = agent.listPermissions()[0]!
    expect(pending).toBeTruthy()
    agent.decide(pending.id, undefined, 'deny')
    expect((await turn).text).toBe('chose:no')
  })

  it('adds the preset new-session meta (a fresh value per session) to session/new only', async () => {
    let n = 0
    const { agent } = makeAgent(undefined, { preset: { ...preset, newSessionMeta: () => ({ sessionKey: `link:${++n}` }) } })
    const a = await agent.prompt({ conversationId: 'c1', requestId: 'r1', text: 'state' })
    const b = await agent.prompt({ conversationId: 'c2', requestId: 'r2', text: 'state' })
    expect(JSON.parse(a.text).meta).toEqual({ sessionKey: 'link:1' })
    expect(JSON.parse(b.text).meta).toEqual({ sessionKey: 'link:2' })
  })

  it('passes the given environment to the agent process', async () => {
    const { agent } = makeAgent(undefined, {})
    const custom = new AcpAgent({
      accountId: 'acc-env',
      preset,
      binaryPath: process.execPath,
      cwd: process.cwd(),
      env: { ...process.env, FAKE_ACP_REQUIRE_LOGIN: '1' },
      emit: () => undefined
    })
    agents.push(custom)
    // FAKE_ACP_REQUIRE_LOGIN only reaches the fake agent through `env`.
    await expect(custom.probe()).rejects.toMatchObject({ code: 'needs-login' })
    await expect(agent.probe()).resolves.toBeTruthy()
  })

  it('allows its own room tools without asking, only in room sessions', async () => {
    const { agent } = makeAgent()
    const room = { mcpServers: [{ type: 'http' as const, name: 'botark-room', url: 'http://127.0.0.1:1/mcp', headers: [] }] }
    const inRoom = await agent.prompt({ conversationId: 'room-turn-1', requestId: 'r1', text: 'use room tool', room })
    expect(inRoom.text).toBe('chose:yes')
    // Outside a room session the same request is a normal approval card.
    const turn = agent.prompt({ conversationId: 'bot1', requestId: 'r2', text: 'use room tool' })
    for (let i = 0; i < 50 && !agent.listPermissions().length; i++) await new Promise((r) => setTimeout(r, 20))
    const pending = agent.listPermissions()[0]!
    expect(pending).toBeTruthy()
    agent.decide(pending.id, undefined, 'deny')
    expect((await turn).text).toBe('chose:no')
  })

  it('ignores a model the agent does not offer', async () => {
    const { agent } = makeAgent(undefined, { preset: askPreset, access: 'agent-rules', model: 'nope' })
    const result = await agent.prompt({ conversationId: 'bot1', requestId: 'r1', text: 'state' })
    expect(JSON.parse(result.text)).toMatchObject({ mode: 'vibe', model: 'auto' })
  })

  it('sends images as image blocks and text files as embedded resources', async () => {
    const { agent } = makeAgent()
    const result = await agent.prompt({
      conversationId: 'bot1',
      requestId: 'r1',
      text: 'state',
      attachments: [
        { name: 'shot.png', mimeType: 'image/png', dataBase64: Buffer.from('png').toString('base64') },
        { name: 'notes.md', mimeType: 'text/markdown', dataBase64: Buffer.from('# hi').toString('base64') }
      ]
    })
    expect(JSON.parse(result.text).blocks).toEqual(['text:state', 'image:image/png', 'resource:# hi'])
  })

  it('refuses binary attachments it cannot hand to the agent', async () => {
    const { agent } = makeAgent()
    const error = await agent
      .prompt({
        conversationId: 'bot1',
        requestId: 'r1',
        text: 'hi',
        attachments: [{ name: 'a.zip', mimeType: 'application/zip', dataBase64: 'AAAA' }]
      })
      .catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 'protocol' })
    expect(String((error as Error).message)).toContain('a.zip')
  })

  it('probe lists models and modes from the new session', async () => {
    const { agent } = makeAgent()
    const info = await agent.probe()
    expect(info.models.map((m) => m.value)).toEqual(['auto', 'm1'])
    expect(info.defaultModel).toBe('auto')
    expect(info.modes.map((m) => m.value)).toContain('plan')
    expect(info.defaultMode).toBe('vibe')
    expect(info.supportsImages).toBe(true)
  })

  it('reports a missing login as needs-login with the preset hint', async () => {
    const { agent } = makeAgent({ FAKE_ACP_REQUIRE_LOGIN: '1' })
    const error = await agent.probe().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AcpAgentError)
    expect(error).toMatchObject({ code: 'needs-login', message: 'run fake login' })
  })
})

async function waitFor<T>(check: () => T | undefined, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = check()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
