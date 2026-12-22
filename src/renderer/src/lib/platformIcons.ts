import type { PlatformId } from "@adapters/types"
import grokIcon from "@/assets/platforms/grok.png"
import museIcon from "@/assets/platforms/muse.svg"
import harkIcon from "@/assets/platforms/hark.svg"
import dotIcon from "@/assets/platforms/dot.svg"
import geminiIcon from "@/assets/platforms/gemini.svg"
import hermesIcon from "@/assets/platforms/hermes.png"
import antigravityIcon from "@/assets/platforms/antigravity.png"
import cueIcon from "@/assets/platforms/cue.svg"
import dsBotIcon from "@/assets/platforms/ds-bot.svg"
import orcaIcon from "@/assets/platforms/orca.svg"
// LobeHub's MIT icon set (github.com/lobehub/lobe-icons). New platforms take their
// mark from here: `@lobehub/icons-static-svg/icons/<name>-color.svg` (or `<name>.svg`).
import kiroIcon from "@lobehub/icons-static-svg/icons/kiro-color.svg"
import claudeCodeIcon from "@lobehub/icons-static-svg/icons/claudecode-color.svg"
import openClawIcon from "@lobehub/icons-static-svg/icons/openclaw-color.svg"
import todayIcon from "@/assets/platforms/today.png"
import rooterIcon from "@/assets/platforms/rooter.png"

/**
 * Official brand marks, keyed by platform. Muse uses the white app icon from
 * muse.ai/images/landing/brand/muse-app-icon.svg; Grok Bot uses X Corp.'s
 * official App Store app icon; Hermes uses NousResearch/hermes-agent's official
 * emblem; Antigravity uses Google Antigravity's official emblem; Cue uses
 * cue.im's official Cue! app icon; DS Bot uses Fei-Craft/DS-Bot's Apache-2.0 mark;
 * Orca uses stablyai/orca's official app icon (resources/build/icon.png).
 */
const ICONS: Partial<Record<PlatformId, string>> = {
  "meta-muse": museIcon,
  grok: grokIcon,
  hark: harkIcon,
  dot: dotIcon,
  gemini: geminiIcon,
  "gemini-web": geminiIcon,
  hermes: hermesIcon,
  antigravity: antigravityIcon,
  cue: cueIcon,
  "ds-bot": dsBotIcon,
  orca: orcaIcon,
  kiro: kiroIcon,
  "claude-code": claudeCodeIcon,
  openclaw: openClawIcon,
  today: todayIcon,
  rooter: rooterIcon
}

/**
 * Marks drawn on a transparent background (most LobeHub icons), as opposed to
 * app icons that fill their own tile. Large tiles inset them on a neutral surface.
 */
const BARE_MARKS: ReadonlySet<PlatformId> = new Set<PlatformId>(["claude-code", "openclaw"])

export function platformIcon(id: PlatformId | undefined): string | undefined {
  return id ? ICONS[id] : undefined
}

export function isBareMark(id: PlatformId | undefined): boolean {
  return Boolean(id && BARE_MARKS.has(id))
}

/** `object-fit` for an icon `<img>`: app icons fill the tile, bare marks are shown whole. */
export function platformIconFit(id: PlatformId | undefined): string {
  return isBareMark(id) ? "bg-surface object-contain" : "object-cover"
}
