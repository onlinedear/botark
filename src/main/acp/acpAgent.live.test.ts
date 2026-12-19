/**
 * Live check against a real, signed-in ACP CLI. Skipped unless ACP_LIVE=<presetId>
 * (e.g. `ACP_LIVE=kiro npx vitest run src/main/acp/acpAgent.live.test.ts`).
 * It sends one short prompt, so it uses a little of that CLI's quota.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AcpMainEvent } from '@shared/ipc'
import { AcpAgent } from './acpAgent'
import { getAcpPreset, resolveAcpBinary } from './acpPresets'

const live = process.env['ACP_LIVE']
const PROBE_FILE = 'botark-permission-check.txt'

describe.skipIf(!live)('AcpAgent (live CLI)', () => {
  it('probes login, models and modes without a prompt', { timeout: 60_000 }, async () => {
    const preset = getAcpPreset(live)
    const agent = new AcpAgent({
      accountId: 'live-probe',
      preset,
      binaryPath: resolveAcpBinary(preset),
      cwd: homedir(),
      emit: () => undefined
    })
    try {
      const result = await agent.probe()
      console.info(
        `[live probe] ${result.agentName} ${result.agentVersion ?? ''} models=${result.models.map((m) => m.value).join(',')} ` +
          `defaultModel=${result.defaultModel} modes=${result.modes.map((m) => m.value).join(',')} defaultMode=${result.defaultMode}`
      )
      expect(result.agentName).toBeTruthy()
      if (preset.defaultMode) expect(result.modes.map((m) => m.value)).toContain(preset.defaultMode)
    } finally {
      agent.dispose()
    }
  })

  it('runs one prompt turn end to end', { timeout: 120_000 }, async () => {
    const preset = getAcpPreset(live)
    const events: AcpMainEvent[] = []
    const agent = new AcpAgent({
      accountId: 'live',
      preset,
      binaryPath: resolveAcpBinary(preset),
      cwd: homedir(),
      emit: (event) => events.push(event)
    })
    try {
      const info = await agent.start()
      expect(info.agentName).toBeTruthy()
      const result = await agent.prompt({
        conversationId: 'live-bot',
        requestId: 'live-1',
        text: 'Reply with exactly the two letters OK and nothing else. Do not use any tools.'
      })
      expect(result.stopReason).toBe('end_turn')
      expect(result.text.trim()).toMatch(/OK/)
      expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true)
    } finally {
      agent.dispose()
    }
  })

  // With an ask mode, BotArk's own "ask for everything"; otherwise the preset's
  // safe default mode (Claude Code: `default`, which asks before shell commands).
  it('the default access turns a file write into a permission request', { timeout: 180_000 }, async () => {
    const preset = getAcpPreset(live)
    if (!preset.ask && !preset.defaultMode) return
    const sandbox = mkdtempSync(join(tmpdir(), 'botark-acp-'))
    const agent = new AcpAgent({
      accountId: 'live-ask',
      preset,
      binaryPath: resolveAcpBinary(preset),
      cwd: sandbox,
      access: preset.ask ? 'ask' : 'agent-rules',
      emit: () => undefined
    })
    try {
      // A write, not a read: Claude Code runs read-only commands like `ls` without asking.
      const turn = agent.prompt({
        conversationId: 'live-ask-bot',
        requestId: 'live-ask-1',
        text: `Create a file named ${PROBE_FILE} in the current directory containing the word hi. Use your file-writing tool.`
      })
      let asked: string | undefined
      const deadline = Date.now() + 120_000
      while (!asked && Date.now() < deadline) {
        const pending = agent.listPermissions()[0]
        if (pending) {
          asked = pending.title
          expect(agent.decide(pending.id, undefined, 'deny')).toBe(true)
        } else {
          await new Promise((resolve) => setTimeout(resolve, 200))
        }
      }
      expect(asked).toBeTruthy()
      const result = await turn
      expect(result.stopReason).toBe('end_turn')
      expect(existsSync(join(sandbox, PROBE_FILE))).toBe(false)
    } finally {
      agent.dispose()
      rmSync(sandbox, { recursive: true, force: true })
    }
  })
})
