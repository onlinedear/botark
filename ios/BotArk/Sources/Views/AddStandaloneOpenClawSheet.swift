import SwiftUI
import UIKit

/// Adds a phone-side OpenClaw bot that talks to the gateway directly, so it keeps
/// working while the computer is off. Signs in with a setup code (`openclaw qr`)
/// or the gateway URL + token; the gateway owner then approves this device once.
struct AddStandaloneOpenClawSheet: View {
    @Bindable var store: BotArkStore
    var initialSetup: OpenClawSetupCode?
    @Environment(\.dismiss) private var dismiss

    enum Method: String, CaseIterable, Identifiable {
        case setupCode, token
        var id: String { rawValue }
    }

    @State private var method: Method = .setupCode
    @State private var name = "OpenClaw"
    @State private var setupCode = ""
    @State private var gatewayUrl = "wss://"
    @State private var token = ""
    @State private var busy = false
    @State private var errorMessage: String?
    @State private var pendingRequestId: String?
    @State private var awaitingApproval = false
    @State private var retryTask: Task<Void, Never>?

    private var parsedSetup: OpenClawSetupCode? { OpenClawSetupCode.parse(setupCode) }

    private var canSubmit: Bool {
        switch method {
        case .setupCode: return parsedSetup != nil
        case .token:
            return DirectOpenClawClient.isAcceptableGatewayUrl(DirectOpenClawClient.normalizeGatewayUrl(gatewayUrl))
                && !token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }

    private var approveCommand: String {
        if let id = pendingRequestId { return "openclaw devices approve \(id)" }
        return "openclaw devices approve --latest"
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField(String(localized: "Name"), text: $name)
                        .font(ArkFont.regular(14))
                    Picker(String(localized: "Sign-In Method"), selection: $method) {
                        Text(String(localized: "Setup Code")).tag(Method.setupCode)
                        Text(String(localized: "Gateway Token")).tag(Method.token)
                    }
                    .pickerStyle(.segmented)
                }

                if method == .setupCode {
                    Section {
                        TextField(String(localized: "Paste the setup code"), text: $setupCode, axis: .vertical)
                            .font(ArkFont.mono(12))
                            .lineLimit(2...4)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                        if let setup = parsedSetup {
                            Label(setup.url, systemImage: "checkmark.seal")
                                .font(ArkFont.mono(11.5))
                                .foregroundStyle(ArkTheme.emerald)
                        }
                    } footer: {
                        Text(String(localized: "On the gateway host run openclaw qr --limited, then scan the QR with the scan button or paste the code here. The code expires in 10 minutes."))
                    }
                } else {
                    Section {
                        TextField("wss://host/openclaw", text: $gatewayUrl)
                            .font(ArkFont.mono(13))
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .keyboardType(.URL)
                        SecureField(String(localized: "Gateway Token"), text: $token)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    } footer: {
                        Text(String(localized: "Use wss:// for a gateway on the internet. After the first sign-in the phone keeps only its own device token, not this one."))
                    }
                }

                if awaitingApproval {
                    Section {
                        VStack(alignment: .leading, spacing: 8) {
                            HStack(spacing: 8) {
                                ProgressView()
                                Text(String(localized: "Waiting for the gateway to approve this iPhone…"))
                                    .font(ArkFont.semibold(13))
                            }
                            Text(String(localized: "Run this on the gateway host. The phone retries automatically."))
                                .font(ArkFont.regular(12))
                                .foregroundStyle(.secondary)
                            HStack {
                                Text(approveCommand)
                                    .font(ArkFont.mono(11.5))
                                    .textSelection(.enabled)
                                Spacer(minLength: 4)
                                Button {
                                    UIPasteboard.general.string = approveCommand
                                    UINotificationFeedbackGenerator().notificationOccurred(.success)
                                } label: {
                                    Image(systemName: "doc.on.doc")
                                }
                                .accessibilityLabel(String(localized: "Copy"))
                            }
                            .padding(10)
                            .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        }
                    }
                }

                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .font(ArkFont.regular(12.5))
                            .foregroundStyle(ArkTheme.rose)
                    }
                }
            }
            .navigationTitle(String(localized: "Connect to OpenClaw"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(String(localized: "Cancel")) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        Task { await connect() }
                    } label: {
                        if busy { ProgressView() } else { Text(String(localized: "Add")).fontWeight(.semibold) }
                    }
                    .disabled(busy || awaitingApproval || !canSubmit)
                }
            }
            .onAppear {
                if let initialSetup {
                    method = .setupCode
                    setupCode = Self.encode(initialSetup)
                    store.pendingOpenClawSetup = nil
                    Task { await connect() }
                }
            }
            .onDisappear { retryTask?.cancel() }
        }
    }

    /// Re-encodes a scanned setup code so the field shows what was scanned.
    private static func encode(_ setup: OpenClawSetupCode) -> String {
        var obj: [String: Any] = ["url": setup.url, "bootstrapToken": setup.bootstrapToken]
        if let exp = setup.expiresAtMs { obj["expiresAtMs"] = exp }
        let data = (try? JSONSerialization.data(withJSONObject: obj)) ?? Data()
        return DirectOpenClawClient.base64Url(data)
    }

    private func connect() async {
        busy = true
        errorMessage = nil
        defer { busy = false }
        do {
            switch method {
            case .setupCode:
                guard let setup = parsedSetup else { return }
                try await store.addStandaloneOpenClaw(name: name, gatewayUrl: setup.url, sharedToken: nil, bootstrapToken: setup.bootstrapToken)
            case .token:
                try await store.addStandaloneOpenClaw(name: name, gatewayUrl: gatewayUrl, sharedToken: token, bootstrapToken: nil)
            }
            retryTask?.cancel()
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            dismiss()
        } catch DirectOpenClawError.pairingRequired(let requestId) {
            if let requestId { pendingRequestId = requestId }
            awaitingApproval = true
            scheduleRetry()
        } catch let error as DirectOpenClawError where awaitingApproval && (error == .timeout || Self.isClosed(error)) {
            // The gateway can drop or stall a handshake around the moment it approves the
            // device; keep waiting instead of surfacing it as a failure.
            scheduleRetry()
        } catch {
            awaitingApproval = false
            errorMessage = error.localizedDescription
        }
    }

    private static func isClosed(_ error: DirectOpenClawError) -> Bool {
        if case .closed = error { return true }
        return false
    }

    private func scheduleRetry() {
        retryTask?.cancel()
        retryTask = Task {
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            guard !Task.isCancelled else { return }
            await connect()
        }
    }
}
