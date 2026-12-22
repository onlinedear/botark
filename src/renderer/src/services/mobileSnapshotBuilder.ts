import type { AttachmentMeta, PlatformId } from '@adapters/types'
import type { HermesApprovalView, MuseMediaPartView } from '@shared/ipc'
import { toMobileSyncedApproval } from '@/workspace/decisionsModel'
import type { MuseApproval } from '@shared/museApprovals'
import type {
  MobilePlatformId,
  MobileSyncedAccount,
  MobileSyncedApproval,
  MobileSyncedBot,
  MobileSyncedDecision,
  MobileSyncedGroup,
  MobileSyncedMessage,
  MobileSyncedRoom,
  MobileSyncedRoomMemory,
  MobileSyncedRoomMessage,
  MobileSyncedTask,
  MobileWorkspaceSnapshot
} from '@shared/mobileSync'
import { taskColumn, type LinkTask, type TaskStats } from '@shared/tasks'
import { useTasks } from '@/store/taskStore'
import { getBridge } from '@/lib/bridge'
import type { CollabRoom, RoomMember, RoomMessage } from '@/rooms/model'
import type { RoomTurnProgress } from '@/rooms/roomStore'
import { useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import { deriveRoomTasks } from '@/workspace/roomTasks'

const MAX_MESSAGES_PER_BOT = 60
const MAX_MESSAGES_PER_ROOM = 60
const MAX_TASKS_PER_ROOM = 40
const MAX_MEDIA_CACHE_ENTRIES = 512
const MAX_MOBILE_IMAGE_BYTES = 6 * 1024 * 1024
const MAX_MOBILE_VIDEO_BYTES = 8 * 1024 * 1024

/**
 * Version 1 companion clients decode platform IDs as closed enums. Gemini and
 * Gemini Web are not in that enum, so they never sync. Orca and the local ACP
 * agents (Kiro CLI, Claude Code) sync, but the desktop server strips them back
 * out for clients that have not advertised `orca-platform-v1` /
 * `acp-platform-v1` (see `stripPlatformsFromMobileSnapshot`). The phone never
 * runs those agents itself: it relays messages and approval decisions here.
 */
export function isDesktopOnlyMobilePlatform(platformId: PlatformId): platformId is 'gemini' | 'gemini-web' | 'today' | 'rooter' {
  return platformId === 'gemini' || platformId === 'gemini-web' || platformId === 'today' || platformId === 'rooter'
}

type MobileDecision = NonNullable<HermesApprovalView['decisionOptions']>[number]
const MOBILE_DECISIONS = new Set<string>(['allow_once', 'allow_session', 'allow_always', 'deny', 'deny_always'])

/**
 * Adapter approval -> the shape companion clients decode. ACP agents describe
 * their choices per request (`decisionOptionDetails`), so the phone gets the
 * decisions that request actually offers instead of a fixed button row.
 */
export function toMobileApproval(a: MuseApproval): MobileSyncedApproval {
  const kinds: string[] = a.decisionOptions?.length
    ? a.decisionOptions
    : (a.decisionOptionDetails ?? []).map((option) => option.kind)
  const offered = kinds.filter((kind): kind is MobileDecision => MOBILE_DECISIONS.has(kind))
  const isAcp = a.approvalType === 'acp_permission'
  const labels: NonNullable<HermesApprovalView['decisionLabels']> = {}
  for (const option of a.decisionOptionDetails ?? []) {
    const label = option.label?.trim()
    if (label && MOBILE_DECISIONS.has(option.kind)) labels[option.kind as MobileDecision] = label
  }
  // Upstream's view (decision details for the Decision inbox), plus the phone-facing fields.
  const { raw: _raw, decisionOptions: _options, ...base } = toMobileSyncedApproval(a)
  return {
    ...base,
    ...(offered.length ? { decisionOptions: [...new Set(offered)] } : {}),
    ...(Object.keys(labels).length ? { decisionLabels: labels } : {}),
    // An ACP request's raw payload can carry a whole tool input (a file being
    // written); the phone renders title + detail only, so keep it off the wire.
    ...(!isAcp && a.raw !== undefined ? { raw: a.raw } : {})
  }
}

const resolvedMediaCache = new Map<string, MuseMediaPartView>()
const pendingMediaResolves = new Set<string>()
const failedMediaResolves = new Set<string>()
let mediaCacheVersion = 0

export function clearFailedMediaForAccount(accountId: string): void {
  const prefix = `${accountId}::`
  let cleared = false
  for (const key of failedMediaResolves) {
    if (key.startsWith(prefix)) {
      failedMediaResolves.delete(key)
      cleared = true
    }
  }
  if (cleared) mediaCacheVersion++
}

function rememberResolvedMedia(key: string, part: MuseMediaPartView): void {
  if (resolvedMediaCache.has(key)) resolvedMediaCache.delete(key)
  resolvedMediaCache.set(key, part)
  mediaCacheVersion++
  while (resolvedMediaCache.size > MAX_MEDIA_CACHE_ENTRIES) {
    const oldest = resolvedMediaCache.keys().next().value
    if (!oldest) break
    resolvedMediaCache.delete(oldest)
    failedMediaResolves.add(oldest)
  }
}

function mapAttachmentsToMedia(attachments: AttachmentMeta[] | undefined): MuseMediaPartView[] {
  if (!attachments || attachments.length === 0) return []
  const out: MuseMediaPartView[] = []
  for (const att of attachments) {
    if (!att) continue
    const mime = att.mimeType || 'application/octet-stream'
    const dataUrl = att.dataBase64 ? `data:${mime};base64,${att.dataBase64}` : undefined
    const isImg = mime.startsWith('image/')
    if (isImg && dataUrl && dataUrl.length <= MAX_MOBILE_IMAGE_BYTES * 1.4) {
      out.push({
        kind: 'image',
        path: dataUrl,
        name: att.name,
        mimeType: mime
      })
    } else {
      out.push({
        kind: 'file',
        path:
          dataUrl && dataUrl.length <= MAX_MOBILE_VIDEO_BYTES * 1.4
            ? dataUrl
            : att.name || 'attachment',
        name: att.name,
        mimeType: mime
      })
    }
  }
  return out
}

export interface ResolvedMobileMedia {
  media: MuseMediaPartView[] | undefined
  revalidate: boolean
}

export function resolveMobileMedia(
  accountId: string,
  rawMedia: MuseMediaPartView[] | undefined,
  attachments: AttachmentMeta[] | undefined,
  onResolved?: () => void
): ResolvedMobileMedia {
  if (!rawMedia?.length && !attachments?.length) return { media: undefined, revalidate: false }
  const combined: MuseMediaPartView[] = [...mapAttachmentsToMedia(attachments)]
  let revalidate = false

  for (const part of rawMedia ?? []) {
    if (!part || !part.path) continue
    if (part.path.startsWith('data:')) {
      const isImg = part.kind === 'image' || part.path.startsWith('data:image/')
      combined.push({
        ...part,
        kind: isImg ? 'image' : 'file'
      })
      continue
    }

    const cacheKey = `${accountId}::${part.path}`
    const cached = resolvedMediaCache.get(cacheKey)
    if (cached) {
      combined.push(cached)
      continue
    }

    // Keep original placeholder while background fetch resolves `fs.raw` / session media into a `data:` URI.
    combined.push(part)

    const muse = getBridge()?.muse
    const ownerPlatform = accountId ? useBotStore.getState().accounts[accountId]?.platformId : undefined
    const isMuseAccount = !ownerPlatform || ownerPlatform === 'meta-muse'
    if (
      accountId &&
      isMuseAccount &&
      muse?.previewWorkspaceFile &&
      !pendingMediaResolves.has(cacheKey) &&
      !failedMediaResolves.has(cacheKey)
    ) {
      revalidate = true
      pendingMediaResolves.add(cacheKey)
      void muse
        .previewWorkspaceFile(accountId, part.path)
        .then((res) => {
          if (!res?.dataBase64) {
            failedMediaResolves.add(cacheKey)
            return
          }
          const mime = res.mimeType || part.mimeType || 'application/octet-stream'
          if (mime.startsWith('image/') && res.byteLength <= MAX_MOBILE_IMAGE_BYTES) {
            rememberResolvedMedia(cacheKey, {
              kind: 'image',
              path: `data:${mime};base64,${res.dataBase64}`,
              name: part.name || part.path.split('/').pop(),
              imageId: part.imageId,
              mimeType: mime
            })
            onResolved?.()
          } else if (mime.startsWith('video/') && res.byteLength <= MAX_MOBILE_VIDEO_BYTES) {
            rememberResolvedMedia(cacheKey, {
              kind: 'file',
              path: `data:${mime};base64,${res.dataBase64}`,
              name: part.name || part.path.split('/').pop() || 'video.mp4',
              imageId: part.imageId,
              mimeType: mime
            })
            onResolved?.()
          } else {
            failedMediaResolves.add(cacheKey)
          }
        })
        .catch(() => {
          failedMediaResolves.add(cacheKey)
        })
        .finally(() => {
          pendingMediaResolves.delete(cacheKey)
        })
    }
  }

  return { media: combined.length > 0 ? combined : undefined, revalidate }
}

export function resolveMediaForMobile(
  accountId: string,
  rawMedia: MuseMediaPartView[] | undefined,
  attachments: AttachmentMeta[] | undefined,
  onResolved?: () => void
): MuseMediaPartView[] | undefined {
  return resolveMobileMedia(accountId, rawMedia, attachments, onResolved).media
}

const MOBILE_PLATFORM_IDS = new Set<string>([
  'meta-muse',
  'grok',
  'hark',
  'dot',
  'hermes',
  'antigravity',
  'cue',
  'ds-bot',
  'orca',
  'kiro',
  'claude-code',
  'openclaw'
])

function toMobilePlatformId(platformId: PlatformId): MobilePlatformId | undefined {
  return MOBILE_PLATFORM_IDS.has(platformId) ? (platformId as MobilePlatformId) : undefined
}

interface CachedBotMessage {
  mediaVersion: number
  revalidate: boolean
  mapped: MobileSyncedMessage
}

interface CachedRoomMessage {
  mediaVersion: number
  revalidate: boolean
  mapped: MobileSyncedRoomMessage
}

interface CachedBotTail {
  source: ChatMessage[]
  start: number
  out: MobileSyncedMessage[]
}

interface CachedMobileRoom {
  title: string
  pinned: boolean | undefined
  mode: CollabRoom['mode']
  coordinatorId: string | undefined
  limit: number
  brief: string
  finalId: string | undefined
  createdAt: number | undefined
  speaker: string | undefined
  error: string | undefined
  turnProgress: RoomTurnProgress | undefined
  liveReply: RoomMessage | undefined
  liveReplyText: string | undefined
  onlineBotIds: ReadonlySet<string>
  botsRef: readonly Bot[]
  roomMembersRef: readonly RoomMember[]
  roomMembersById: ReadonlyMap<string, RoomMember>
  messagesRef: readonly RoomMessage[]
  messageCount: number
  lastMessage: RoomMessage | undefined
  taskSnapshot: ReturnType<typeof deriveRoomTasks>
  membersOut: MobileSyncedRoom['members']
  tasksOut: MobileSyncedRoom['tasks']
  messagesOut: MobileSyncedRoomMessage[]
  liveReplyOut: MobileSyncedRoomMessage | undefined
  memoryRef: CollabRoom['memory']
  memoryOut: MobileSyncedRoomMemory | undefined
  mapped: MobileSyncedRoom
}

/**
 * Incremental workspace snapshot builder. Reuses unchanged sections, per-bot
 * message tails, per-message media mappings, and per-room derivations via
 * structural sharing so streaming one bot/room never rebuilds the whole workspace.
 */
export function createMobileSnapshotBuilder(): (
  onMediaResolved?: () => void,
  approvals?: Record<string, MobileSyncedApproval[]>,
  decisions?: readonly MobileSyncedDecision[]
) => MobileWorkspaceSnapshot {
  let accountsRef: Record<string, BotAccount> | undefined
  let accountsOut: Record<string, MobileSyncedAccount> = {}

  let botsRef: readonly Bot[] | undefined
  let messagesRef: Record<string, ChatMessage[]> | undefined
  let desktopOnlyBots = new Set<string>()
  let botPlatformById = new Map<string, PlatformId>()
  let botsOut: MobileSyncedBot[] = []
  const botEntryCache = new WeakMap<Bot, { lastMsgAt: number; mapped: MobileSyncedBot }>()

  let groupsRef: ReturnType<typeof useBotStore.getState>['groups'] | undefined
  let collapsedRef: Record<string, boolean> | undefined
  let groupsOut: MobileSyncedGroup[] = []

  let approvalsSource: Record<string, MobileSyncedApproval[]> | undefined
  let approvalsAccountsRef: Record<string, BotAccount> | undefined
  let approvalsOut: Record<string, MobileSyncedApproval[]> = {}

  let decisionsSource: readonly MobileSyncedDecision[] | undefined
  let decisionsAccountsRef: Record<string, MobileSyncedAccount> | undefined
  let decisionsOut: MobileSyncedDecision[] = []

  let onlineBotsRef: readonly Bot[] | undefined
  let onlineAccountsRef: Record<string, BotAccount> | undefined
  let onlineBotIds = new Set<string>()

  let tasksKey: readonly unknown[] = []
  let tasksOut: MobileSyncedTask[] | undefined
  const messageCache = new WeakMap<ChatMessage, CachedBotMessage>()
  const roomMessageCache = new WeakMap<RoomMessage, CachedRoomMessage>()
  const botTailCache = new Map<string, CachedBotTail>()
  const roomCache = new WeakMap<CollabRoom, CachedMobileRoom>()
  const lastRoomCacheById = new Map<string, CachedMobileRoom>()
  let messagesOut: Record<string, MobileSyncedMessage[]> = {}
  let roomsOut: MobileSyncedRoom[] = []
  let lastMediaVersion = -1

  const mapBotMessage = (m: ChatMessage, onMediaResolved?: () => void): MobileSyncedMessage => {
    const cached = messageCache.get(m)
    if (cached && (!cached.revalidate || cached.mediaVersion === mediaCacheVersion)) {
      return cached.mapped
    }
    const resolved = resolveMobileMedia(m.accountId, m.media, m.attachments, onMediaResolved)
    const mapped: MobileSyncedMessage = {
      id: m.id,
      botId: m.botId,
      accountId: m.accountId,
      role: m.role,
      text: m.text,
      createdAt: m.createdAt,
      delivery: m.delivery,
      error: m.error,
      tools: m.tools,
      media: resolved.media,
      ...(m.turnUsage ? { turnUsage: m.turnUsage } : {})
    }
    messageCache.set(m, { mediaVersion: mediaCacheVersion, revalidate: resolved.revalidate, mapped })
    return mapped
  }

  const mapRoomMessageCached = (m: RoomMessage, onMediaResolved?: () => void): MobileSyncedRoomMessage => {
    const cached = roomMessageCache.get(m)
    if (cached && (!cached.revalidate || cached.mediaVersion === mediaCacheVersion)) {
      return cached.mapped
    }
    const resolved = m.media?.length
      ? resolveMobileMedia(m.mediaSource?.accountId ?? '', m.media, undefined, onMediaResolved)
      : { media: undefined, revalidate: false }
    const mapped: MobileSyncedRoomMessage = {
      id: m.id,
      author: m.author,
      ...(m.authorBotId ? { authorBotId: m.authorBotId } : {}),
      text: m.text,
      ...(m.createdAt !== undefined ? { createdAt: m.createdAt } : {}),
      ...(m.notice ? { notice: true } : {}),
      ...(m.final ? { final: true } : {}),
      ...(m.handoffBotIds?.length ? { handoffBotIds: m.handoffBotIds } : {}),
      ...(resolved.media ? { media: resolved.media } : {}),
      ...(m.turnUsage ? { turnUsage: m.turnUsage } : {})
    }
    roomMessageCache.set(m, { mediaVersion: mediaCacheVersion, revalidate: resolved.revalidate, mapped })
    return mapped
  }

  return function buildWorkspaceSnapshot(
    onMediaResolved?: () => void,
    approvals: Record<string, MobileSyncedApproval[]> = {},
    decisions?: readonly MobileSyncedDecision[]
  ): MobileWorkspaceSnapshot {
    const s = useBotStore.getState()
    const roomState = useRooms.getState()
    const mediaChanged = lastMediaVersion !== mediaCacheVersion

    if (accountsRef !== s.accounts) {
      const next: Record<string, MobileSyncedAccount> = {}
      for (const [id, acc] of Object.entries(s.accounts)) {
        if (isDesktopOnlyMobilePlatform(acc.platformId)) continue
        next[id] = {
          id: acc.id,
          platformId: acc.platformId,
          displayName: acc.displayName,
          handle: acc.handle,
          status: acc.status,
          statusDetail: acc.statusDetail
        }
      }
      accountsRef = s.accounts
      accountsOut = next
    }

    if (botsRef !== s.bots) {
      desktopOnlyBots = new Set<string>()
      botPlatformById = new Map<string, PlatformId>()
      for (const b of s.bots) {
        if (isDesktopOnlyMobilePlatform(b.platformId)) desktopOnlyBots.add(b.id)
        else botPlatformById.set(b.id, b.platformId)
      }
    }

    if (botsRef !== s.bots || messagesRef !== s.messages) {
      let same = botsRef === s.bots && botsOut.length > 0
      const nextBots: MobileSyncedBot[] = []
      for (const b of s.bots) {
        if (isDesktopOnlyMobilePlatform(b.platformId)) continue
        const botMsgs = s.messages[b.id] ?? []
        const lastMsgAt = botMsgs.length ? botMsgs[botMsgs.length - 1]!.createdAt : b.createdAt
        const cached = botEntryCache.get(b)
        const mapped = cached && cached.lastMsgAt === lastMsgAt
          ? cached.mapped
          : {
              id: b.id,
              platformId: b.platformId as MobilePlatformId,
              name: b.name,
              avatar: b.avatar,
              avatarShape: b.avatarShape,
              avatarColor: b.avatarColor,
              emoji: b.emoji,
              groupId: b.groupId,
              pinned: b.pinned,
              activeAccountId: b.activeAccountId,
              activeSessionId: b.activeSessionId,
              lastActivityAt: lastMsgAt
            }
        if (mapped !== cached?.mapped) botEntryCache.set(b, { lastMsgAt, mapped })
        if (nextBots.length >= botsOut.length || botsOut[nextBots.length] !== mapped) same = false
        nextBots.push(mapped)
      }
      if (!same || nextBots.length !== botsOut.length) botsOut = nextBots
    }

    if (messagesRef !== s.messages || mediaChanged) {
      let same = messagesRef === s.messages
      const nextMessages: Record<string, MobileSyncedMessage[]> = {}
      const activeBotIds = new Set<string>()
      for (const [botId, list] of Object.entries(s.messages)) {
        if (desktopOnlyBots.has(botId)) continue
        activeBotIds.add(botId)
        const start = Math.max(0, list.length - MAX_MESSAGES_PER_BOT)
        const cachedTail = botTailCache.get(botId)
        if (cachedTail && cachedTail.start === start && cachedTail.source.length === list.length) {
          let identical = true
          for (let i = start; i < list.length; i++) {
            const m = list[i]!
            if (cachedTail.source[i] !== m) { identical = false; break }
            const entry = messageCache.get(m)
            if (!entry || (mediaChanged && entry.revalidate && entry.mediaVersion !== mediaCacheVersion)) {
              identical = false
              break
            }
          }
          if (identical) {
            if (!Object.hasOwn(messagesOut, botId) || messagesOut[botId] !== cachedTail.out) same = false
            nextMessages[botId] = cachedTail.out
            continue
          }
        }
        const tail = list.slice(start).map((m) => mapBotMessage(m, onMediaResolved))
        botTailCache.set(botId, { source: list, start, out: tail })
        if (!Object.hasOwn(messagesOut, botId) || messagesOut[botId] !== tail) same = false
        nextMessages[botId] = tail
      }
      for (const botId of botTailCache.keys()) {
        if (!activeBotIds.has(botId)) botTailCache.delete(botId)
      }
      if (!same || Object.keys(nextMessages).length !== Object.keys(messagesOut).length) {
        messagesOut = nextMessages
      }
    }
    messagesRef = s.messages
    botsRef = s.bots

    if (groupsRef !== s.groups || collapsedRef !== s.collapsedGroups) {
      groupsRef = s.groups
      collapsedRef = s.collapsedGroups
      groupsOut = s.groups.map((g): MobileSyncedGroup => ({
        id: g.id,
        name: g.name,
        collapsed: Boolean(s.collapsedGroups[g.id])
      }))
    }

    if (approvalsSource !== approvals || approvalsAccountsRef !== s.accounts) {
      approvalsSource = approvals
      approvalsAccountsRef = s.accounts
      approvalsOut = Object.fromEntries(
        Object.entries(approvals).filter(([accountId]) => Object.hasOwn(accountsOut, accountId))
      )
    }

    if (decisions !== undefined && (decisionsSource !== decisions || decisionsAccountsRef !== accountsOut)) {
      decisionsSource = decisions
      decisionsAccountsRef = accountsOut
      const filtered = decisions.filter(
        (decision) =>
          decision.source === 'internal' ||
          Object.hasOwn(accountsOut, decision.accountId) ||
          (decision.botId !== undefined && botPlatformById.has(decision.botId))
      )
      const same =
        filtered.length === decisionsOut.length && filtered.every((item, index) => item === decisionsOut[index])
      if (!same) decisionsOut = filtered
    }

    if (onlineBotsRef !== s.bots || onlineAccountsRef !== s.accounts) {
      onlineBotsRef = s.bots
      onlineAccountsRef = s.accounts
      const nextOnline = new Set<string>()
      for (const bot of s.bots) {
        const status = s.accounts[bot.activeAccountId]?.status
        if (status === 'online' || status === 'attention' || status === 'busy') nextOnline.add(bot.id)
      }
      onlineBotIds = nextOnline
    }

    let sameRooms = mediaChanged === false
    const nextRooms: MobileSyncedRoom[] = []
    for (let i = 0; i < roomState.rooms.length; i++) {
      const room = roomState.rooms[i]!
      const speaker = roomState.speakers[room.id]
      const error = roomState.errors[room.id]
      const turnProgress = roomState.turnProgress[room.id]
      const liveReply = roomState.liveReplies[room.id]
      const lastMessage = room.messages.at(-1)
      const cached = roomCache.get(room) ?? lastRoomCacheById.get(room.id)

      const roomBaseUnchanged =
        cached &&
        cached.title === room.title &&
        cached.pinned === room.pinned &&
        cached.mode === room.mode &&
        cached.coordinatorId === room.coordinatorId &&
        cached.limit === room.limit &&
        cached.brief === room.brief &&
        cached.finalId === room.finalId &&
        cached.createdAt === room.createdAt &&
        cached.speaker === speaker &&
        cached.error === error &&
        cached.onlineBotIds === onlineBotIds &&
        cached.botsRef === s.bots &&
        cached.roomMembersRef === room.members &&
        cached.messagesRef === room.messages &&
        cached.messageCount === room.messages.length &&
        cached.lastMessage === lastMessage &&
        cached.memoryRef === room.memory

      if (
        roomBaseUnchanged &&
        cached.turnProgress === turnProgress &&
        cached.liveReply === liveReply &&
        cached.liveReplyText === liveReply?.text &&
        (!mediaChanged || (
          !room.messages.slice(-MAX_MESSAGES_PER_ROOM).some((m) => {
            const entry = roomMessageCache.get(m)
            return entry?.revalidate && entry.mediaVersion !== mediaCacheVersion
          }) &&
          !(liveReply && (() => {
            const entry = roomMessageCache.get(liveReply)
            return entry?.revalidate && entry.mediaVersion !== mediaCacheVersion
          })())
        ))
      ) {
        if (roomsOut[i] !== cached.mapped) sameRooms = false
        nextRooms.push(cached.mapped)
        continue
      }

      const roomMetaUnchanged =
        cached &&
        cached.title === room.title &&
        cached.pinned === room.pinned &&
        cached.mode === room.mode &&
        cached.coordinatorId === room.coordinatorId &&
        cached.limit === room.limit &&
        cached.brief === room.brief &&
        cached.finalId === room.finalId &&
        cached.createdAt === room.createdAt &&
        cached.speaker === speaker &&
        cached.error === error &&
        cached.botsRef === s.bots &&
        cached.roomMembersRef === room.members &&
        cached.messagesRef === room.messages &&
        cached.messageCount === room.messages.length &&
        cached.lastMessage === lastMessage

      // Task derivation does not depend on room.memory, so memory-only updates reuse it.
      const sameTaskSnapshot = Boolean(
        cached && roomMetaUnchanged && cached.onlineBotIds === onlineBotIds
      )
      const taskSnapshot = sameTaskSnapshot && cached
        ? cached.taskSnapshot
        : deriveRoomTasks(room, { speaker, error, onlineBotIds })
      const roomMembersById = cached?.roomMembersRef === room.members
        ? cached.roomMembersById
        : new Map(room.members.map((m) => [m.botId, m]))

      const membersOut = sameTaskSnapshot && cached
        ? cached.membersOut
        : taskSnapshot.members.map((member) => {
            const platformId = toMobilePlatformId(
              roomMembersById.get(member.botId)?.platform ??
                botPlatformById.get(member.botId) ??
                'meta-muse'
            )
            return {
              botId: member.botId,
              name: member.name,
              ...(platformId ? { platformId } : {}),
              role: member.role,
              state: member.state,
              ...(member.detail ? { detail: member.detail } : {})
            }
          })
      const tasksOut = sameTaskSnapshot && cached
        ? cached.tasksOut
        : taskSnapshot.tasks.slice(-MAX_TASKS_PER_ROOM)

      let reuseMessages = false
      if (cached) {
        const start = Math.max(0, room.messages.length - MAX_MESSAGES_PER_ROOM)
        const prevStart = Math.max(0, cached.messageCount - MAX_MESSAGES_PER_ROOM)
        if (cached.messagesOut.length === room.messages.length - start && room.messages.length - start === cached.messageCount - prevStart) {
          reuseMessages = true
          for (let k = 0; k < cached.messagesOut.length; k++) {
            const msg = room.messages[start + k]!
            const entry = roomMessageCache.get(msg)
            if (!entry || (mediaChanged && entry.revalidate && entry.mediaVersion !== mediaCacheVersion)) {
              reuseMessages = false
              break
            }
          }
        }
      }
      const messagesForRoom = reuseMessages && cached
        ? cached.messagesOut
        : room.messages.slice(-MAX_MESSAGES_PER_ROOM).map((m) => mapRoomMessageCached(m, onMediaResolved))

      let liveReplyOut: MobileSyncedRoomMessage | undefined
      if (liveReply) {
        const prevLive = cached?.liveReply === liveReply && cached.liveReplyText === liveReply.text
          ? roomMessageCache.get(liveReply)
          : undefined
        liveReplyOut = prevLive && (!mediaChanged || !prevLive.revalidate || prevLive.mediaVersion === mediaCacheVersion)
          ? prevLive.mapped
          : mapRoomMessageCached(liveReply, onMediaResolved)
      }

      const memoryOut: MobileSyncedRoomMemory | undefined = !room.memory
        ? undefined
        : cached?.memoryRef === room.memory
          ? cached.memoryOut
          : {
              coveredCount: room.memory.coveredCount,
              foldedCount: room.memory.foldedCount,
              decisions: room.memory.decisions.map((d) => `[${d.author}] ${d.text}`),
              artifacts: room.memory.artifacts.map((a) => a.ref),
              digest: room.memory.digest.map((d) => `#${d.index} ${d.author}: ${d.text}`),
              ...(room.memory.notes ? { notes: room.memory.notes } : {}),
              updatedAtMs: room.memory.updatedAt
            }

      const sameRoomOutput = Boolean(
        cached &&
        sameTaskSnapshot &&
        cached.turnProgress === turnProgress &&
        cached.liveReplyOut === liveReplyOut &&
        cached.messagesOut === messagesForRoom &&
        cached.memoryOut === memoryOut
      )
      const mapped: MobileSyncedRoom = sameRoomOutput && cached
        ? cached.mapped
        : {
            id: room.id,
            title: room.title,
            ...(room.pinned ? { pinned: true } : {}),
            mode: room.mode,
            ...(room.coordinatorId ? { coordinatorId: room.coordinatorId } : {}),
            goal: taskSnapshot.goal,
            isFinal: taskSnapshot.isFinal,
            running: Boolean(speaker || liveReply || turnProgress),
            ...(speaker ? { speaker } : {}),
            ...(turnProgress ? { turn: turnProgress.turn } : {}),
            turnLimit: turnProgress?.limit ?? room.limit,
            ...(error ? { error } : {}),
            taskCounts: taskSnapshot.counts,
            members: membersOut,
            tasks: tasksOut,
            messages: messagesForRoom,
            ...(liveReplyOut ? { liveReply: liveReplyOut } : {}),
            ...(memoryOut ? { memory: memoryOut } : {}),
            updatedAtMs: lastMessage?.createdAt ?? room.createdAt ?? 0
          }
      const cacheEntry: CachedMobileRoom = {
        title: room.title,
        pinned: room.pinned,
        mode: room.mode,
        coordinatorId: room.coordinatorId,
        limit: room.limit,
        brief: room.brief,
        finalId: room.finalId,
        createdAt: room.createdAt,
        speaker,
        error,
        turnProgress,
        liveReply,
        liveReplyText: liveReply?.text,
        onlineBotIds,
        botsRef: s.bots,
        roomMembersRef: room.members,
        roomMembersById,
        messagesRef: room.messages,
        messageCount: room.messages.length,
        lastMessage,
        taskSnapshot,
        membersOut,
        tasksOut,
        messagesOut: messagesForRoom,
        liveReplyOut,
        memoryRef: room.memory,
        memoryOut,
        mapped
      }
      roomCache.set(room, cacheEntry)
      lastRoomCacheById.set(room.id, cacheEntry)
      if (roomsOut[i] !== mapped) sameRooms = false
      nextRooms.push(mapped)
    }
    if (lastRoomCacheById.size > roomState.rooms.length) {
      const activeRoomIds = new Set(roomState.rooms.map((r) => r.id))
      for (const id of lastRoomCacheById.keys()) {
        if (!activeRoomIds.has(id)) lastRoomCacheById.delete(id)
      }
    }
    if (!sameRooms || nextRooms.length !== roomsOut.length) roomsOut = nextRooms
    lastMediaVersion = mediaCacheVersion

    const taskState = useTasks.getState()
    const nextTasksKey = [taskState.tasks, taskState.stats, s.messages, s.typing, s.accounts]
    if (nextTasksKey.some((ref, i) => ref !== tasksKey[i])) {
      tasksKey = nextTasksKey
      const built = buildMobileTasks(taskState.tasks, taskState.stats, s)
      const same = tasksOut !== undefined && built.length === tasksOut.length &&
        built.every((t, i) => JSON.stringify(t) === JSON.stringify(tasksOut![i]))
      if (!same) tasksOut = built
    }

    return {
      version: 1,
      updatedAtMs: Date.now(),
      hostName: 'Link Desktop',
      selectedBotId: s.selectedBotId && desktopOnlyBots.has(s.selectedBotId) ? null : s.selectedBotId,
      groups: groupsOut,
      bots: botsOut,
      accounts: accountsOut,
      messages: messagesOut,
      approvals: approvalsOut,
      rooms: roomsOut,
      ...(decisions !== undefined ? { decisions: decisionsOut } : {}),
      ...(tasksOut?.length ? { tasks: tasksOut } : {})
    }
  }
}

/** Board rows for the phone: open tasks plus the 12 most recently closed. */
export function buildMobileTasks(
  tasks: readonly LinkTask[],
  stats: Record<string, TaskStats | { error: string } | undefined>,
  store: { messages: Record<string, ChatMessage[]>; typing: Record<string, boolean>; accounts: Record<string, BotAccount> }
): MobileSyncedTask[] {
  const rows = tasks.map((task): MobileSyncedTask => {
    const list = store.messages[task.botId] ?? []
    const last = list[list.length - 1]
    const column = taskColumn(task, {
      hasUserMessage: list.some((m) => m.role === 'user'),
      agentBusy: Boolean(store.typing[task.botId]),
      hasReply: Boolean(last && last.role !== 'user')
    })
    const st = stats[task.id]
    return {
      id: task.id,
      title: task.title,
      botId: task.botId,
      platformId: task.presetId as MobilePlatformId,
      repoName: task.repoName,
      branch: task.branch,
      baseBranch: task.baseBranch,
      column,
      ...(task.outcome ? { outcome: task.outcome } : {}),
      ...(column !== 'done' && store.accounts[task.accountId]?.status === 'attention' ? { needsApproval: true } : {}),
      ...(task.error ? { error: task.error } : {}),
      ...(st && !('error' in st)
        ? { stats: { ahead: st.ahead, behind: st.behind, added: st.added, removed: st.removed, files: st.files, uncommitted: st.dirty.length } }
        : {}),
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      ...(task.closedAt ? { closedAt: task.closedAt } : {})
    }
  })
  const open = rows.filter((t) => t.column !== 'done').sort((a, b) => b.updatedAt - a.updatedAt)
  const done = rows.filter((t) => t.column === 'done').sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0)).slice(0, 12)
  return [...open, ...done]
}
