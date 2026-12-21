import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { useLayoutEffect, useRef, useState } from 'react'
import { RefreshCw, Sparkles } from 'lucide-react'
import { Dialog } from '@/components/ui/Dialog'
import { Button } from '@/components/ui/Button'
import {
  BOT_COLORS,
  NotionAvatar,
  DEFAULT_VARIANT,
  avatarVariantsPage,
  botColorHex,
  resolveBotColor,
  type BotColorId
} from '@/components/ui/NotionAvatar'
import { avatarFromFile } from '@/lib/avatarImage'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { useBotStore } from '@/store/botStore'
import type { Bot } from '@/types'
import { useT } from '@/lib/i18n'

interface BotAvatarEditorDialogProps {
  bot: Bot
  open: boolean
  onOpenChange: (open: boolean) => void
}

/**
 * Avatar editor (`Bot | Photo` tabs):
 * - Bot tab: preview + a page of Notion-style faces (with "more") + background colors
 * - Photo tab: upload custom image or switch back to the generated face
 */
export function BotAvatarEditorDialog({ bot, open, onOpenChange }: BotAvatarEditorDialogProps) {
  useDesktopLocale()
  const t = useT()
  const setBotAvatar = useBotStore((s) => s.setBotAvatar)
  const setBotCharacter = useBotStore((s) => s.setBotCharacter)
  const renameBot = useBotStore((s) => s.renameBot)
  const [tab, setTab] = useState<'bot' | 'upload'>(bot.avatar ? 'upload' : 'bot')
  const [page, setPage] = useState(0)
  const [syncingMuse, setSyncingMuse] = useState(false)
  const [museSyncHint, setMuseSyncHint] = useState<string>()
  const [avatarError, setAvatarError] = useState<string>()
  const fileRef = useRef<HTMLInputElement>(null)
  const selectionId = useRef(0)
  const canSyncMuseIdentity = bot.platformId === 'meta-muse' && Boolean(getBridge()?.muse?.syncIdentity)

  useLayoutEffect(() => {
    setAvatarError(undefined)
    setMuseSyncHint(undefined)
    setSyncingMuse(false)
    return () => { selectionId.current++ }
  }, [open, bot.id, bot.activeAccountId])

  const invalidateSelection = () => {
    selectionId.current++
    setAvatarError(undefined)
    setMuseSyncHint(undefined)
    setSyncingMuse(false)
  }

  const changeOpen = (next: boolean) => {
    if (!next) invalidateSelection()
    onOpenChange(next)
  }

  const pickFile = async (file: File) => {
    if (!open) return
    invalidateSelection()
    const selection = selectionId.current
    try {
      const avatar = await avatarFromFile(file)
      if (selectionId.current !== selection) return
      setBotAvatar(bot.id, avatar)
      changeOpen(false)
    } catch (error) {
      if (selectionId.current === selection) {
        setAvatarError(t('Could not read image: {reason}', {
          reason: error instanceof Error ? error.message : String(error)
        }))
      }
    }
  }

  const handleImportMuseAvatar = async () => {
    const muse = getBridge()?.muse
    if (!open || !muse?.syncIdentity || !bot.activeAccountId) return
    invalidateSelection()
    const selection = selectionId.current
    setSyncingMuse(true)
    try {
      const identity = await muse.syncIdentity(bot.activeAccountId)
      if (selectionId.current !== selection) return
      if (identity.avatarDataUrl) {
        setBotAvatar(bot.id, identity.avatarDataUrl)
        setTab('upload')
      }
      if (identity.displayName && /^(?:Meta Muse|Muse)(?:\s+\d+)?$/i.test(bot.name.trim())) {
        renameBot(bot.id, `Muse · ${identity.displayName}`, { lock: false })
      }
      if (identity.avatarDataUrl) {
        setMuseSyncHint(desktopCopy("已导入 Muse 虚拟形象{0}", "Imported Muse avatar{0}", [(identity.displayName ? `（${identity.displayName}）` : '')]))
      } else if (identity.displayName) {
        setMuseSyncHint(desktopCopy("已同步 Muse 角色名「{0}」（当前账号未设置自定义头像图片）", "Synced the Muse name “{0}”. This account has no custom avatar.", [(identity.displayName)]))
      } else {
        setMuseSyncHint(desktopCopy("当前 Muse 账号暂未配置自定义虚拟形象图片", "This Muse account has no custom avatar yet."))
      }
    } catch {
      if (selectionId.current === selection) setMuseSyncHint(desktopCopy("无法读取 Muse 虚拟形象，请确认账号在线后重试", "Couldn’t load the Muse avatar. Make sure the account is online and try again."))
    } finally {
      if (selectionId.current === selection) setSyncingMuse(false)
    }
  }

  /** Face variant; empty = the bot's default face (seeded by its id alone). */
  const currentVariant = bot.avatarShape === DEFAULT_VARIANT ? '' : (bot.avatarShape ?? '')
  const currentColor = resolveBotColor(bot.id, bot.avatarColor)
  // First cell of the first page is the default face, so a bot can always go back to it.
  const variants = page === 0 ? ['', ...avatarVariantsPage(0).slice(1)] : avatarVariantsPage(page)

  const selectVariant = (variant: string) => {
    invalidateSelection()
    if (bot.avatar) setBotAvatar(bot.id, undefined)
    // An empty shape would be ignored by the store (`?? previous`), so store a marker for "default".
    setBotCharacter(bot.id, { shape: variant || DEFAULT_VARIANT, color: bot.avatarColor ?? currentColor })
  }

  const selectColor = (color: BotColorId) => {
    invalidateSelection()
    if (bot.avatar) setBotAvatar(bot.id, undefined)
    setBotCharacter(bot.id, { shape: bot.avatarShape, color })
  }

  const isSelected = (variant: string) => !bot.avatar && currentVariant === variant

  return (
    <Dialog open={open} onOpenChange={changeOpen} title={t('Bot appearance')} className="max-w-[360px]">
      <div className="mb-3 flex rounded-lg bg-hover p-0.5 text-[12px]" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'bot'}
          onClick={() => {
            invalidateSelection()
            setTab('bot')
          }}
          className={cn(
            'flex-1 rounded-md py-1 font-medium transition-colors',
            tab === 'bot' ? 'bg-surface text-ink shadow-soft' : 'text-ink-secondary hover:text-ink'
          )}
        >
          Bot
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'upload'}
          onClick={() => setTab('upload')}
          className={cn(
            'flex-1 rounded-md py-1 font-medium transition-colors',
            tab === 'upload' ? 'bg-surface text-ink shadow-soft' : 'text-ink-secondary hover:text-ink'
          )}
        >
          {t('Photo')}
        </button>
      </div>

      {canSyncMuseIdentity && (
        <div className="mb-3 flex flex-col items-center gap-1.5">
          <Button
            size="sm"
            variant="secondary"
            disabled={syncingMuse}
            onClick={() => void handleImportMuseAvatar()}
            className="w-full justify-center"
          >
            <Sparkles className="size-3.5 text-accent-600" aria-hidden />
            {syncingMuse ? desktopCopy("正在同步 Muse 虚拟形象…", "Syncing Muse avatar…") : desktopCopy("一键导入 Muse 虚拟形象", "Import Muse avatar")}
          </Button>
          {museSyncHint && <p className="text-center text-[11.5px] text-ink-secondary">{museSyncHint}</p>}
        </div>
      )}

      {tab === 'bot' ? (
        <div className="flex flex-col items-center gap-3">
          <NotionAvatar seed={bot.id} variant={currentVariant} color={currentColor} sizePx={88} />

          <div className="w-full rounded-xl bg-hover/40 p-2">
            <div aria-label={t('Bot faces')} className="grid w-full grid-cols-5 gap-1.5">
              {variants.map((variant) => {
                const selected = isSelected(variant)
                return (
                  <button
                    key={variant || 'default'}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => selectVariant(variant)}
                    className={cn(
                      'press-icon flex size-12 items-center justify-center rounded-xl transition-all',
                      selected ? 'bg-surface ring-2 ring-ink shadow-soft' : 'hover:bg-surface/70'
                    )}
                  >
                    <NotionAvatar seed={bot.id} variant={variant} color={currentColor} sizePx={40} />
                  </button>
                )
              })}
            </div>
            <div className="mt-1.5 flex justify-end">
              <button
                type="button"
                onClick={() => setPage((p) => p + 1)}
                className="press inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[12px] text-ink-secondary hover:bg-surface hover:text-ink"
              >
                <RefreshCw className="size-3" aria-hidden />
                {t('More faces')}
              </button>
            </div>
          </div>

          {/* 11 Colors Palette */}
          <div aria-label="Bot colors" className="flex flex-wrap items-center justify-center gap-1 py-1">
            {BOT_COLORS.map((c) => {
              const selected = !bot.avatar && currentColor === c.id
              return (
                <button
                  key={c.id}
                  type="button"
                  title={c.label}
                  aria-pressed={selected}
                  onClick={() => selectColor(c.id)}
                  className={cn(
                    'press-icon grid size-6 place-items-center rounded-full transition-transform',
                    selected && 'scale-110 ring-2 ring-ink ring-offset-2 ring-offset-surface'
                  )}
                >
                  <span className="size-4.5 rounded-full ring-1 ring-black/10" style={{ backgroundColor: botColorHex(c.id) }} />
                </button>
              )
            })}
          </div>
        </div>
      ) : (
        <div className="flex flex-col items-center gap-3 py-4">
          {bot.avatar ? (
            <img src={bot.avatar} alt="" className="size-24 rounded-full object-cover ring-1 ring-line" />
          ) : (
            <NotionAvatar seed={bot.id} variant={currentVariant} color={currentColor} sizePx={96} />
          )}
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) void pickFile(file)
            }}
          />
          <div className="flex gap-2">
            <Button variant="primary" size="sm" onClick={() => fileRef.current?.click()}>
              {bot.avatar ? t('Change photo') : t('Add a photo')}
            </Button>
            {bot.avatar && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  invalidateSelection()
                  setBotAvatar(bot.id, undefined)
                  setTab('bot')
                }}
              >
                {t('Use generated avatar')}
              </Button>
            )}
          </div>
        </div>
      )}
      {avatarError && <p className="mt-2 text-center text-[12px] text-status-error" role="alert">{avatarError}</p>}
    </Dialog>
  )
}
