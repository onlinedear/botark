// Minimal ACP agent used by acpAgent.test.ts. Speaks ACP v1 over stdio with
// the official SDK and scripts a deterministic turn:
//   prompt "hello"      -> streams "Hel" + "lo!" and ends the turn
//   prompt "use tool"   -> reports a tool call, asks for permission, then
//                          replies with the chosen option id
//   prompt "login"      -> session/new is refused as "Authentication required"
//   prompt "wait"       -> waits until session/cancel, then stops as cancelled
import { Readable, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'

const cancelled = new Map()
const requireLogin = process.env.FAKE_ACP_REQUIRE_LOGIN === '1'
let sessionCount = 0
/** Per session: current mode/model and the _meta it was created with. */
const sessions = new Map()

function configOptions(state) {
  return [
    {
      type: 'select', id: 'mode', name: 'Mode', category: 'mode', currentValue: state.mode,
      options: [{ value: 'vibe', name: 'Default' }, { value: 'plan', name: 'Plan' }, { value: 'botark-ask', name: 'botark-ask' }]
    },
    {
      type: 'select', id: 'model', name: 'Model', category: 'model', currentValue: state.model,
      options: [{ value: 'auto', name: 'Auto' }, { value: 'm1', name: 'Model One' }]
    }
  ]
}

const app = acp
  .agent({ name: 'fake-acp' })
  .onRequest('initialize', () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentInfo: { name: 'fake-acp', title: 'Fake ACP', version: '9.9.9' },
    agentCapabilities: { loadSession: false, promptCapabilities: { image: true, embeddedContext: true } }
  }))
  .onRequest('session/new', ({ params }) => {
    if (requireLogin) throw new acp.RequestError(-32000, 'Authentication required. Not logged in.')
    sessionCount += 1
    const sessionId = `fake-session-${sessionCount}`
    // Like Kiro: a modeId in _meta (for a custom agent it registers) picks the starting mode.
    const state = { mode: params._meta?.kiro?.modeId ?? 'vibe', model: 'auto', meta: params._meta ?? null, mcpServers: params.mcpServers ?? [] }
    sessions.set(sessionId, state)
    return { sessionId, configOptions: configOptions(state) }
  })
  .onRequest('session/set_config_option', ({ params }) => {
    const state = sessions.get(params.sessionId)
    if (params.configId === 'mode') state.mode = params.value
    if (params.configId === 'model') state.model = params.value
    return { configOptions: configOptions(state) }
  })
  .onNotification('session/cancel', ({ params }) => {
    cancelled.get(params.sessionId)?.()
  })
  .onRequest('session/prompt', async ({ params, client }) => {
    const sessionId = params.sessionId
    const text = params.prompt.map((block) => (block.type === 'text' ? block.text : '')).join('')
    const say = (chunk) =>
      client.notify('session/update', {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } }
      })
    if (text === 'state') {
      const state = sessions.get(sessionId)
      await say(JSON.stringify({
        mode: state.mode,
        model: state.model,
        askAgent: Boolean(state.meta?.kiro?.customAgents?.length),
        sessionId,
        mcpServers: state.mcpServers.map((s) => s.name),
        meta: state.meta,
        blocks: params.prompt.map((b) => (b.type === 'resource' ? `resource:${b.resource.text}` : b.type === 'image' ? `image:${b.mimeType}` : `text:${b.text}`))
      }))
      return { stopReason: 'end_turn' }
    }
    if (text === 'wait') {
      await new Promise((resolve) => cancelled.set(sessionId, resolve))
      return { stopReason: 'cancelled' }
    }
    if (text === 'use room tool') {
      // Kiro's shape: the structured MCP tool identity rides in the request's _meta.
      const answer = await client.request('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 't2', title: '@botark-room/room_handoff', kind: 'other' },
        options: [
          { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
          { optionId: 'no', name: 'Reject', kind: 'reject_once' }
        ],
        _meta: { kiro: { mcpTool: { identity: { serverName: 'botark-room', toolName: 'room_handoff' } } } }
      })
      await say(`chose:${answer.outcome.outcome === 'selected' ? answer.outcome.optionId : 'cancelled'}`)
      return { stopReason: 'end_turn' }
    }
    if (text.startsWith('write ')) {
      // Kiro's shape: the tool_call notification carries kind + diff; the permission request only the id.
      const path = text.slice(6)
      await client.notify('session/update', {
        sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'w1', title: 'Write File', kind: 'edit', status: 'pending', content: [{ type: 'diff', path, oldText: null, newText: 'hi\n' }] }
      })
      const answer = await client.request('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 'w1', title: 'Write File' },
        options: [
          { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
          { optionId: 'no', name: 'Reject', kind: 'reject_once' }
        ]
      })
      await say(`chose:${answer.outcome.outcome === 'selected' ? answer.outcome.optionId : 'cancelled'}`)
      return { stopReason: 'end_turn' }
    }
    if (text === 'use tool') {
      await client.notify('session/update', {
        sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Run ls', kind: 'execute', status: 'pending' }
      })
      const answer = await client.request('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 't1', title: 'Run ls', kind: 'execute' },
        options: [
          { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
          { optionId: 'no', name: 'Reject', kind: 'reject_once' }
        ]
      })
      const chosen = answer.outcome.outcome === 'selected' ? answer.outcome.optionId : 'cancelled'
      await client.notify('session/update', {
        sessionId,
        update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: chosen === 'yes' ? 'completed' : 'failed' }
      })
      await say(`chose:${chosen}`)
      return { stopReason: 'end_turn' }
    }
    if (text.startsWith('flaky ')) {
      // "flaky <n> [tool|quota]": fail the first n attempts upstream (Claude adapter shape), then reply.
      const [, n, how] = text.split(' ')
      const state = sessions.get(sessionId)
      state.attempts = (state.attempts ?? 0) + 1
      if (state.attempts <= Number(n)) {
        if (how === 'tool') {
          await client.notify('session/update', {
            sessionId,
            update: { sessionUpdate: 'tool_call', toolCallId: `f${state.attempts}`, title: 'Run ls', kind: 'execute', status: 'completed' }
          })
        }
        if (how === 'quota') throw new acp.RequestError(-32003, 'Quota exceeded', { errorKind: 'rate_limit' })
        throw acp.RequestError.internalError({ errorKind: 'server_error' }, 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}')
      }
      await say(`ok after ${state.attempts}`)
      return { stopReason: 'end_turn' }
    }
    if (text === 'usage') {
      // Claude adapter's shape: usage_update (context + cumulative cost) and tokens in the response.
      const state = sessions.get(sessionId)
      state.cost = (state.cost ?? 0.5) + 0.25
      await client.notify('session/update', {
        sessionId,
        update: { sessionUpdate: 'usage_update', used: 2000, size: 10000, cost: { amount: state.cost, currency: 'USD' } }
      })
      await say('counted')
      return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 } }
    }
    if (text === 'kiro usage') {
      await client.notify('session/update', {
        sessionId,
        update: { sessionUpdate: 'session_info_update', _meta: { kiro: { kind: 'context_usage', usagePercentage: 3.5 } } }
      })
      await client.notify('session/update', {
        sessionId,
        update: { sessionUpdate: 'session_info_update', _meta: { kiro: { kind: 'turn_completion', elapsedTime: 2100, promptTurnSummaries: [{ unit: 'credit', unitPlural: 'credits', usage: 0.2 }] } } }
      })
      await say('counted')
      return { stopReason: 'end_turn' }
    }
    await say('Hel')
    await say('lo!')
    return { stopReason: 'end_turn' }
  })

app.connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)))
