import SwiftUI
import UIKit

enum BotArkTab: Hashable, CaseIterable {
    case chats
    case rooms
    case approvals
    case sync

    var label: String {
        switch self {
        case .chats: return String(localized: "Chats")
        case .rooms: return String(localized: "Rooms")
        case .approvals: return String(localized: "Approvals")
        case .sync: return String(localized: "Sync")
        }
    }

    var icon: String {
        switch self {
        case .chats: return "bubble.left.and.bubble.right.fill"
        case .rooms: return "person.3.fill"
        case .approvals: return "checkmark.shield.fill"
        case .sync: return "dot.radiowaves.left.and.right"
        }
    }
}

struct RootTabView: View {
    @Bindable var store: BotArkStore
    @State private var selectedTab: BotArkTab = .chats
    @State private var activeChatBotId: String? = nil
    @State private var activeRoomId: String? = nil
    @State private var showQRScanner = false
    @State private var showAddHermes = false
    @State private var showAddOpenClaw = false
    @State private var showSettings = false
    @State private var scannedOpenClawSetup: OpenClawSetupCode? = nil
    @State private var showAddPicker = false
    @State private var pendingWebPlatform: PlatformId? = nil
    @Namespace private var dockNamespace

    private func handlePickPlatform(_ platform: PlatformId) {
        // Desktop-relay agents are configured on the computer and synced; never start a phone-side add flow.
        if platform.isDesktopRelayOnly { return }
        if platform == .hermes {
            showAddHermes = true
        } else if platform == .openClaw {
            scannedOpenClawSetup = nil
            showAddOpenClaw = true
        } else {
            pendingWebPlatform = platform
        }
    }

    var body: some View {
        ZStack(alignment: .bottom) {
            ArkTheme.canvas.ignoresSafeArea()

            // Main screen content
            Group {
                if let chatBotId = activeChatBotId, selectedTab == .chats {
                    let activeBot = store.snapshot.bots.first { $0.id == chatBotId }
                    if activeBot?.isStandaloneWeb == true {
                        StandaloneBotWebView(
                            store: store,
                            botId: chatBotId,
                            onBack: {
                                withAnimation(.spring(response: 0.34, dampingFraction: 0.86)) {
                                    activeChatBotId = nil
                                }
                            }
                        )
                        .transition(.move(edge: .trailing).combined(with: .opacity))
                    } else {
                        ChatView(
                            store: store,
                            botId: chatBotId,
                            onBack: {
                                withAnimation(.spring(response: 0.34, dampingFraction: 0.86)) {
                                    activeChatBotId = nil
                                }
                            }
                        )
                        .transition(.move(edge: .trailing).combined(with: .opacity))
                    }
                } else if let roomId = activeRoomId, selectedTab == .rooms {
                    RoomChatView(
                        store: store,
                        roomId: roomId,
                        onBack: {
                            withAnimation(.spring(response: 0.34, dampingFraction: 0.86)) {
                                activeRoomId = nil
                            }
                        }
                    )
                    .transition(.move(edge: .trailing).combined(with: .opacity))
                } else {
                    switch selectedTab {
                    case .chats:
                        BotListView(
                            store: store,
                            showQRScanner: $showQRScanner,
                            showAddPicker: $showAddPicker,
                            showSettings: $showSettings,
                            onPickPlatform: handlePickPlatform,
                            onSelectBot: { botId in
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                withAnimation(.spring(response: 0.34, dampingFraction: 0.86)) {
                                    activeChatBotId = botId
                                }
                            }
                        )
                    case .rooms:
                        RoomsView(
                            store: store,
                            onOpenScanner: { showQRScanner = true },
                            onSelectRoom: { roomId in
                                withAnimation(.spring(response: 0.34, dampingFraction: 0.86)) {
                                    activeRoomId = roomId
                                }
                            }
                        )
                    case .approvals:
                        ApprovalsView(store: store)
                    case .sync:
                        SyncSettingsView(
                            store: store,
                            showQRScanner: $showQRScanner,
                            showAddHermes: $showAddHermes,
                            showAddOpenClaw: $showAddOpenClaw
                        )
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            // Signature Floating Obsidian Capsule Dock (auto-hides smoothly in Chat/Web for pure immersion!)
            if activeChatBotId == nil && activeRoomId == nil {
                floatingDock
                    .padding(.bottom, 10)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .sheet(isPresented: $showQRScanner) {
            QRScannerSheet(store: store)
        }
        .sheet(isPresented: $showSettings) {
            AppSettingsView(store: store)
        }
        .sheet(isPresented: $showAddHermes) {
            AddStandaloneHermesSheet(store: store)
        }
        .onChange(of: showAddOpenClaw) { _, open in
            if !open { scannedOpenClawSetup = nil }
        }
        .sheet(isPresented: $showAddOpenClaw) {
            AddStandaloneOpenClawSheet(store: store, initialSetup: scannedOpenClawSetup)
        }
        .onChange(of: store.pendingOpenClawSetup) { _, setup in
            // A scanned `openclaw qr` code: open the OpenClaw sheet once the scanner has closed.
            guard let setup else { return }
            scannedOpenClawSetup = setup
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.45) { showAddOpenClaw = true }
        }
        .sheet(isPresented: $showAddPicker) {
            AddBotPickerSheet(
                store: store,
                onPickPlatform: handlePickPlatform,
                onOpenScanner: { showQRScanner = true }
            )
        }
        .sheet(item: $pendingWebPlatform) { platform in
            AddStandaloneWebBotSheet(
                store: store,
                platform: platform,
                onCreated: { created in
                    withAnimation(.spring(response: 0.34, dampingFraction: 0.86)) {
                        selectedTab = .chats
                        activeChatBotId = created.id
                    }
                },
                onSwitchToQR: { showQRScanner = true }
            )
        }
        #if DEBUG
        .task {
            switch ProcessInfo.processInfo.environment["BOTARK_TEST_TAB"] {
            case "rooms": selectedTab = .rooms
            case "approvals": selectedTab = .approvals
            case "sync": selectedTab = .sync
            default: break
            }
            if let openRoom = ProcessInfo.processInfo.environment["BOTARK_TEST_OPEN_ROOM"], !openRoom.isEmpty {
                try? await Task.sleep(nanoseconds: 350_000_000)
                selectedTab = .rooms
                activeRoomId = openRoom
            }
            if ProcessInfo.processInfo.environment["BOTARK_TEST_OPEN_SETTINGS"] != nil {
                showSettings = true
            }
            // E2E hook: answer the first pending desktop approval the same way a tap on the card would.
            if let wanted = ProcessInfo.processInfo.environment["BOTARK_TEST_DECIDE_PENDING"], !wanted.isEmpty {
                for _ in 0..<360 {
                    if store.connectionState.isBridgeConnected,
                       let decision = store.snapshot.decisions?.first(where: { $0.status == "pending" }),
                       let option = decision.options.first(where: { $0.decision == wanted || $0.id == wanted }) ?? decision.options.first {
                        NSLog("[e2e] deciding decision %@ (%@) with option %@ (%@)", decision.id, decision.platformId, option.id, option.label)
                        try? await Task.sleep(nanoseconds: 1_500_000_000)
                        await store.decideDecision(decision, option: option)
                        NSLog("[e2e] decision feedback: %@", String(describing: store.decisionFeedback[decision.id]))
                        break
                    }
                    if store.connectionState.isBridgeConnected, let item = store.pendingApprovals.first {
                        // Same value the card's button sends: the agent's own choice when it offers them.
                        let choice = item.approval.acpChoices?.first(where: { $0.decision == wanted || $0.label == wanted })
                            ?? item.approval.acpChoices?.first(where: { !$0.isDeny })
                        let decision = choice?.decision ?? wanted
                        NSLog("[e2e] deciding legacy approval %@ with %@ (%@)", item.approval.id, decision, choice?.label ?? "-")
                        try? await Task.sleep(nanoseconds: 1_500_000_000)
                        await store.decideApproval(item: item, decision: decision)
                        NSLog("[e2e] legacy approval sent, lastError: %@", store.lastError ?? "none")
                        break
                    }
                    try? await Task.sleep(nanoseconds: 500_000_000)
                }
            }
            // E2E hook: message the first phone-side OpenClaw bot, optionally auto-deciding its approvals.
            if let text = ProcessInfo.processInfo.environment["BOTARK_TEST_OPENCLAW_SEND"], !text.isEmpty,
               let bot = store.snapshot.bots.first(where: {
                   ProcessInfo.processInfo.environment["BOTARK_TEST_DIRECT_PLATFORM"] == "hermes"
                       ? ($0.platformId == .hermes && store.directCredential(for: $0) != nil && !store.connectionState.isBridgeConnected)
                       : store.directOpenClawActive(for: $0) != nil
                       && (ProcessInfo.processInfo.environment["BOTARK_TEST_OPENCLAW_DESKTOP_BOT"] == nil || !$0.id.hasPrefix("bot_ios_"))
               }) {
                try? await Task.sleep(nanoseconds: 600_000_000)
                activeChatBotId = bot.id
                await store.sendMessage(to: bot, text: text)
                if let decision = ProcessInfo.processInfo.environment["BOTARK_TEST_AUTO_DECIDE"], !decision.isEmpty {
                    for _ in 0..<240 {
                        if let item = store.pendingApprovals.first(where: { $0.accountId == bot.activeAccountId }) {
                            try? await Task.sleep(nanoseconds: 1_500_000_000)
                            await store.decideApproval(item: item, decision: decision)
                            break
                        }
                        try? await Task.sleep(nanoseconds: 250_000_000)
                    }
                }
            }
            if let openBot = ProcessInfo.processInfo.environment["BOTARK_TEST_OPEN_BOT"], !openBot.isEmpty {
                try? await Task.sleep(nanoseconds: 350_000_000)
                if store.snapshot.bots.contains(where: { $0.id == openBot }) {
                    activeChatBotId = openBot
                }
            }
        }
        #endif
    }

    private var floatingDock: some View {
        HStack(spacing: 4) {
            ForEach(BotArkTab.allCases, id: \.self) { tab in
                let active = selectedTab == tab
                let badge = tab == .approvals ? store.inboxBadgeCount : 0

                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    withAnimation(.spring(response: 0.32, dampingFraction: 0.78)) {
                        activeChatBotId = nil
                        activeRoomId = nil
                        selectedTab = tab
                    }
                } label: {
                    HStack(spacing: 6) {
                        ZStack(alignment: .topTrailing) {
                            Image(systemName: tab.icon)
                                .font(.system(size: 14, weight: .semibold))

                            if badge > 0 {
                                Text(badge > 9 ? "9+" : "\(badge)")
                                    .font(ArkFont.mono(9))
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 4)
                                    .frame(minWidth: 14, minHeight: 14)
                                    .background(ArkTheme.amber, in: Capsule())
                                    .offset(x: 7, y: -6)
                            }
                        }

                        if active {
                            Text(tab.label)
                                .font(ArkFont.semibold(12.5))
                                .lineLimit(1)
                                .fixedSize()
                                .transition(.opacity.combined(with: .scale(scale: 0.9)))
                        }
                    }
                    .foregroundStyle(active ? ArkTheme.obsidian : Color.white.opacity(0.68))
                    .padding(.horizontal, active ? 16 : 14)
                    .frame(height: 40)
                    .background {
                        if active {
                            Capsule()
                                .fill(Color(red: 0.985, green: 0.980, blue: 0.972))
                                .matchedGeometryEffect(id: "dock-pill", in: dockNamespace)
                        }
                    }
                }
                .buttonStyle(.plain)
            }
        }
        .padding(5)
        .background(
            Capsule()
                .fill(ArkTheme.obsidian.opacity(0.95))
                .overlay(
                    Capsule()
                        .strokeBorder(Color.white.opacity(0.11), lineWidth: 0.8)
                )
                .shadow(color: .black.opacity(0.22), radius: 22, y: 10)
        )
    }
}
