import { desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { adapterRegistry } from '@adapters/registry'
import { isAcpPlatform } from '@adapters/platforms'
import type { MuseApproval, MuseApprovalOption, PlatformId } from '@adapters/types'
import {
  extractApprovalMetadata,
  isUploadApproval,
  resolveApprovalOptions
} from '@shared/museApprovals'
import { ArkShieldVaultSvg } from '@/components/ui/ArkGlyphs'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import { t } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'
import { runtimePlatform } from '@/lib/bridge'
import { hasOpenOverlay } from '@/lib/overlay'
import { keyBelongsToFocus, pickShortcutOption, shortcutHint, shortcutKind } from './approvalShortcuts'

const IS_MAC = runtimePlatform === 'darwin' || (runtimePlatform === 'web' && /Mac/.test(globalThis.navigator?.platform ?? ''))

/** `⌘⏎` -> `Meta+Enter` for assistive tech. */
function ariaShortcut(hint: string): string {
  return hint.replace('⌘', 'Meta+').replace('⌥', 'Alt+').replace('⏎', 'Enter').replace('Ctrl+⏎', 'Control+Enter')
}

/** Registrable domain for the "always" note: agent.qq.com → qq.com. Heuristic, display only. */
function baseDomain(host: string): string {
  const parts = host.split('.').filter(Boolean)
  if (parts.length <= 2) return host
  const sld = parts[parts.length - 2]!
  const twoPart = ['com', 'net', 'org', 'gov', 'edu', 'co', 'ac'].includes(sld) && parts[parts.length - 1]!.length === 2
  return parts.slice(twoPart ? -3 : -2).join('.')
}

export function formatApprovalOptionLabel(
  approval: MuseApproval,
  option: MuseApprovalOption,
  serviceName?: string
): string {
  if (option.label) return option.label
  switch (option.kind) {
    case 'allow_once':
      return t('Allow once')
    case 'allow_session':
      return t('Allow for this task')
    case 'allow_always': {
      switch (option.scope) {
        case 'connector_all_actions':
          return serviceName
            ? t('Always allow all {service} actions', { service: serviceName })
            : t('Always allow all connector actions')
        case 'entity':
          return t('Always allow for this item')
        case 'recipient':
          return t('Always allow this recipient')
        case 'destination':
          return t('Always allow this destination')
        case 'destination_domain':
          return isUploadApproval(approval)
            ? t('Always allow uploads to this site')
            : t('Always allow this site')
        default:
          if (approval.host) {
            return isUploadApproval(approval)
              ? t('Always allow uploads to this site')
              : t('Always allow this site')
          }
          return t('Always allow')
      }
    }
    case 'deny_always':
      return t('Always deny')
    case 'deny':
      return t('Deny')
    default:
      return option.kind
  }
}

export function formatApprovalTitle(approval: MuseApproval): string {
  if (approval.hasExplicitTitle) return approval.title
  if (approval.host) return t('Allow Muse to share information with {host}?', { host: approval.host })
  return approval.title
}

/** One Sentinel card, in the conversation — mirrors the official Muse permission prompt. Never auto-decides. */
function Card({
  approval,
  busy,
  onDecide
}: {
  approval: MuseApproval
  busy: boolean
  onDecide: (option: MuseApprovalOption) => void
}) {
  const [open, setOpen] = useState(false)
  const host = approval.host
  const meta = extractApprovalMetadata(approval)
  const options = resolveApprovalOptions(approval)
  const kinds = options.map((option) => option.kind)
  const rootRef = useRef<HTMLDivElement>(null)
  // Only the first card on screen answers keys, so its buttons show the hints.
  const [isKeyTarget, setIsKeyTarget] = useState(false)
  useLayoutEffect(() => {
    setIsKeyTarget(document.querySelector('[data-approval-card]') === rootRef.current)
  })
  const latest = useRef({ options, busy, onDecide })
  latest.current = { options, busy, onDecide }
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const { options: current, busy: isBusy, onDecide: decide } = latest.current
      if (isBusy || event.defaultPrevented) return
      if (document.querySelector('[data-approval-card]') !== rootRef.current) return
      if (hasOpenOverlay() || keyBelongsToFocus(event.target)) return
      const index = pickShortcutOption(current.map((option) => option.kind), shortcutKind(event, IS_MAC))
      const option = current[index]
      if (!option) return
      event.preventDefault()
      event.stopPropagation()
      decide(option)
    }
    // Capture phase: runs before the composer's own Enter handling (only reached when it is empty).
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])
  const description = approval.detail ?? approval.reason
  const title = formatApprovalTitle(approval)
  const facts: Array<[string, string]> = []
  if (meta.filename) facts.push([t('File'), meta.filename])
  if (host) facts.push([t('Destination'), `${meta.scheme ?? 'https'}://${host}${meta.path ?? ''}`])
  if (meta.method) facts.push([t('Method'), meta.method])
  if (meta.serviceName) facts.push([t('Service'), meta.serviceName])
  if (approval.reason && approval.reason !== description) facts.push([t('Reason'), approval.reason])
  const preview = meta.preview
  const showDomainScopeNote =
    Boolean(host) &&
    options.some((o) => o.kind === 'allow_always' && (!o.scope || o.scope === 'destination_domain'))

  return (
    <div
      ref={rootRef}
      data-approval-card=""
      role="alertdialog"
      aria-label={title}
      className="mx-auto mb-2 w-full max-w-[720px] animate-step-in rounded-2xl border border-line-strong bg-surface p-3.5 shadow-card"
    >
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-full bg-status-attention/12 text-status-attention-ink">
          <ArkShieldVaultSvg className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[14px] leading-5 font-medium text-ink">{title}</p>
          {description && <p className="mt-0.5 text-[13px] leading-[19px] text-ink-secondary">{description}</p>}
          {(facts.length > 0 || preview != null) && (
            <button
              type="button"
              onClick={() => setOpen((v) => !v)}
              aria-expanded={open}
              className="mt-1 inline-flex items-center gap-0.5 text-[12px] text-ink-muted hover:text-ink"
            >
              {open ? t('Hide details') : t('Show details')}
              <ChevronDown className={cn('size-3.5 transition-transform', open && 'rotate-180')} aria-hidden />
            </button>
          )}
          {open && (
            <div className="mt-1.5 animate-veil-in rounded-lg bg-sunken px-3 py-2 text-[12px]">
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
                {facts.map(([k, v]) => (
                  <div key={k} className="contents">
                    <dt className="text-ink-muted">{k}</dt>
                    <dd className="min-w-0 break-all text-ink">{v}</dd>
                  </div>
                ))}
              </dl>
              {preview != null && (
                <pre className="mt-1.5 max-h-40 overflow-auto font-mono text-[11.5px] whitespace-pre-wrap text-ink-secondary">
                  {typeof preview === 'string' ? preview : JSON.stringify(preview, null, 2)}
                </pre>
              )}
            </div>
          )}
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-end gap-1.5">
        {showDomainScopeNote && host && (
          <p className="mr-auto text-[11.5px] text-ink-muted">
            {t('“Always allow” covers {domain} and its subdomains', { domain: baseDomain(host) })}
          </p>
        )}
        {options.map((opt, idx) => {
          const hint = isKeyTarget ? shortcutHint(kinds, idx, IS_MAC) : undefined
          return (
            <Button
              key={`${opt.kind}:${opt.scope ?? idx}`}
              size="sm"
              variant={
                idx === 0 && (opt.kind === 'allow_once' || opt.kind === 'allow_session' || opt.kind === 'allow_always')
                  ? 'primary'
                  : 'secondary'
              }
              disabled={busy}
              onClick={() => onDecide(opt)}
              aria-keyshortcuts={hint ? ariaShortcut(hint) : undefined}
            >
              {formatApprovalOptionLabel(approval, opt, meta.serviceName)}
              {hint && <kbd className="ml-1.5 font-sans text-[11px] opacity-60">{hint}</kbd>}
            </Button>
          )
        })}
      </div>
    </div>
  )
}

/** Pending Muse, Grok Bot or local ACP agent permission requests for the bot's active account, shown above the composer. */
/** Platforms whose pending tool approvals render as chat cards. */
export type ApprovalCardPlatform = 'meta-muse' | 'grok' | 'kiro' | 'claude-code' | 'openclaw'

export function supportsApprovalCards(platformId: PlatformId): platformId is ApprovalCardPlatform {
  return platformId === 'meta-muse' || platformId === 'grok' || isAcpPlatform(platformId)
}

interface ChatApprovalsProps {
  accountId: string
  platformId?: ApprovalCardPlatform
  agentId?: string
  /** Shown above the cards when several bots share one view (collab rooms). */
  memberName?: string
}

export const ChatApprovals = memo(function ChatApprovals({ accountId, platformId = 'meta-muse', agentId, memberName }: ChatApprovalsProps) {
  return <AccountApprovals key={JSON.stringify([accountId, platformId])} accountId={accountId} platformId={platformId} agentId={agentId} memberName={memberName} />
})

function AccountApprovals({ accountId, platformId, agentId, memberName }: ChatApprovalsProps & { platformId: NonNullable<ChatApprovalsProps['platformId']> }) {
  useDesktopLocale()
  const active = useBotStore((s) => {
    const account = s.accounts[accountId]
    return account?.platformId === platformId && account.status !== 'offline'
  })
  const [pending, setPending] = useState<MuseApproval[]>([])
  const [busyId, setBusyId] = useState<string>()
  const [error, setError] = useState<string>()
  const currentPending = useRef<MuseApproval[]>([])
  const deciding = useRef(false)
  const mounted = useRef(false)

  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    const adapter = adapterRegistry.get(platformId)
    if (!adapter) return
    let live = true
    let revision = 0
    const publish = (list: MuseApproval[]) => {
      if (!live) return
      currentPending.current = list
      setPending(list)
    }
    if (!active) {
      publish([])
      return
    }
    const unsub = adapter.subscribe((event) => {
      if (event.type === 'approvals' && event.accountId === accountId) {
        revision += 1
        publish(event.pending)
      }
    })
    const pull = () => {
      const request = ++revision
      void adapter.listApprovals?.(accountId).then((list) => {
        if (request === revision) publish(list)
      }).catch(() => {})
    }
    pull()

    // Official Muse client polls egress.approvals (5s staleTime) so background
    // browser/connector tasks that request approval after a turn ends still surface.
    let timer: ReturnType<typeof setInterval> | undefined
    const onVisibility = () => {
      if (typeof document !== 'undefined' && !document.hidden) pull()
    }
    if (platformId === 'meta-muse') {
      timer = setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden) return
        pull()
      }, 5000)
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onVisibility)
      }
    }
    return () => {
      live = false
      unsub()
      if (timer) clearInterval(timer)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility)
      }
    }
  }, [accountId, platformId, active])

  const visiblePending =
    platformId === 'grok' && agentId
      ? pending.filter((a) => {
          const rawAgent =
            a.raw && typeof a.raw === 'object'
              ? String((a.raw as Record<string, unknown>)['agentId'] ?? '')
              : ''
          return !rawAgent || rawAgent === agentId
        })
      : pending

  if (!active || !visiblePending.length) return null
  const decide = async (id: string, option: MuseApprovalOption) => {
    const adapter = adapterRegistry.get(platformId)
    const account = useBotStore.getState().accounts[accountId]
    if (!mounted.current || deciding.current || !adapter?.decideApproval || account?.platformId !== platformId ||
        account.status === 'offline' || !currentPending.current.some((approval) => approval.id === id)) return
    deciding.current = true
    setBusyId(id)
    setError(undefined)
    try {
      await adapter.decideApproval(accountId, id, option.kind, {
        scope: option.scope,
        opensUrl: option.opensUrl
      })
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : String(err))
    } finally {
      deciding.current = false
      if (mounted.current) setBusyId(undefined)
    }
  }
  return (
    <div className="px-4" data-chat-approvals>
      {memberName && (
        <p className="mx-auto mb-1 max-w-[720px] text-[12px] font-medium text-ink-secondary">
          {t('@{name} needs your confirmation', { name: memberName })}
        </p>
      )}
      {visiblePending.map((a) => (
        <Card key={a.id} approval={a} busy={busyId !== undefined} onDecide={(opt) => void decide(a.id, opt)} />
      ))}
      {error && <p className="mx-auto mb-2 max-w-[720px] text-[12px] text-status-error">{desktopNotice(error)}</p>}
    </div>
  )
}
