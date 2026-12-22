import { createContext, useContext } from 'react'
import { create } from 'zustand'
import type { ArtifactSource } from './artifactPreview'

export interface OpenArtifact extends ArtifactSource {
  /** Puts the notes into the composer of the chat the artifact came from. */
  sendBack?: (text: string) => void
}

export const useArtifactPreview = create<{ current?: OpenArtifact }>(() => ({}))

export function openArtifactPreview(artifact: OpenArtifact): void {
  useArtifactPreview.setState({ current: artifact })
}

export function closeArtifactPreview(): void {
  useArtifactPreview.setState({ current: undefined })
}

/** Where "send notes back" goes for previews opened inside this subtree (a chat or a room). */
export const ArtifactSendBackContext = createContext<((text: string) => void) | undefined>(undefined)

export const useArtifactSendBack = () => useContext(ArtifactSendBackContext)

/** 1-on-1 chats: the composer listens for this and appends the text. */
export const COMPOSER_INSERT_EVENT = 'link:composer-insert'

export interface ComposerInsertDetail {
  botId: string
  text: string
}

export function insertIntoComposer(botId: string, text: string): void {
  window.dispatchEvent(new CustomEvent<ComposerInsertDetail>(COMPOSER_INSERT_EVENT, { detail: { botId, text } }))
}
