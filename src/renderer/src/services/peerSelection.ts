import { create } from 'zustand'

/** Selected human peer. This is not `selectedBotId`, which routes to a bot or a room. */
export const usePeerSelection = create<{
  selectedPeerId: string | null
  pairingOpen: boolean
  /** Invite token handed in by a `link://peer-invite` link; the dialog fills it in and clears it. */
  prefillInviteToken: string | null
  selectPeer: (peerId: string | null) => void
  setPairingOpen: (open: boolean) => void
  openPairingWithInvite: (token: string) => void
  takePrefillInviteToken: () => string | null
  clear: () => void
}>((set, get) => ({
  selectedPeerId: null,
  pairingOpen: false,
  prefillInviteToken: null,
  selectPeer: (peerId) => set({ selectedPeerId: peerId, pairingOpen: false }),
  setPairingOpen: (open) => set({ pairingOpen: open }),
  openPairingWithInvite: (token) => set({ pairingOpen: true, prefillInviteToken: token }),
  takePrefillInviteToken: () => {
    const token = get().prefillInviteToken
    if (token !== null) set({ prefillInviteToken: null })
    return token
  },
  clear: () => set({ selectedPeerId: null, pairingOpen: false, prefillInviteToken: null })
}))
