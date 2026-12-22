import CryptoKit
import Foundation

/// An OpenClaw setup code (`openclaw qr`): base64url JSON `{ url, bootstrapToken, expiresAtMs }`.
/// The bootstrap token is a short-lived, single-device bearer credential, not the gateway token.
public struct OpenClawSetupCode: Equatable, Sendable {
    public let url: String
    public let bootstrapToken: String
    public let expiresAtMs: Double?

    public static func parse(_ raw: String) -> OpenClawSetupCode? {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if let r = s.range(of: "://"), s.hasPrefix("oc-pair") { s = String(s[r.upperBound...]) }
        guard !s.isEmpty, !s.contains(" ") else { return nil }
        var b64 = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while b64.count % 4 != 0 { b64 += "=" }
        guard let data = Data(base64Encoded: b64),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let url = obj["url"] as? String,
              let token = obj["bootstrapToken"] as? String, !token.isEmpty,
              DirectOpenClawClient.isAcceptableGatewayUrl(url) else { return nil }
        return OpenClawSetupCode(url: url, bootstrapToken: token, expiresAtMs: obj["expiresAtMs"] as? Double)
    }
}

public enum DirectOpenClawError: LocalizedError, Equatable {
    var isClosed: Bool {
        if case .closed = self { return true }
        return false
    }

    case invalidUrl(String)
    case pairingRequired(requestId: String?)
    case rejected(code: String, message: String)
    case closed(String)
    case timeout

    public var errorDescription: String? {
        switch self {
        case .invalidUrl(let u):
            return String.localizedStringWithFormat(String(localized: "Invalid OpenClaw gateway URL: %@"), u)
        case .pairingRequired(let id):
            if let id {
                return String.localizedStringWithFormat(String(localized: "Waiting for approval on the gateway. Run: openclaw devices approve %@"), id)
            }
            return String(localized: "Waiting for approval on the gateway. Run: openclaw devices list")
        case .rejected(_, let message): return "OpenClaw: \(message)"
        case .closed(let reason): return reason.isEmpty ? String(localized: "The OpenClaw gateway closed the connection.") : "OpenClaw: \(reason)"
        case .timeout: return String(localized: "The OpenClaw gateway did not respond in time.")
        }
    }
}

/// Credential for one phone-side OpenClaw bot. The device's own Ed25519 key lives
/// separately in the keychain (`OpenClawDeviceIdentity`); this holds the gateway's
/// grant for it.
public struct DirectOpenClawCredential: Codable, Identifiable, Equatable, Sendable {
    public var id: String { accountId }
    public let accountId: String
    public var botId: String
    public var botName: String
    public var gatewayUrl: String
    /// Issued by the gateway after pairing; the reusable credential for reconnects.
    public var deviceToken: String?
    /// Shared gateway token, only kept until the first device token is issued.
    public var sharedToken: String?
    /// Setup-code bootstrap token, only kept until the first device token is issued.
    public var bootstrapToken: String?
    public var sessionKey: String
    /// Set up by the paired desktop for one of its own OpenClaw bots. Such a bot
    /// still relays through the desktop while it is reachable (history stays there)
    /// and connects directly only when it is not.
    public var viaDesktop: Bool?

    public var isViaDesktop: Bool { viaDesktop == true }
}

/// This phone's gateway device identity: one Ed25519 key, shared by every OpenClaw bot.
public enum OpenClawDeviceIdentity {
    private static let keyAccount = "openclaw_device_key_v1"

    public static func load() -> Curve25519.Signing.PrivateKey {
        if let raw: Data = KeychainStore.load(Data.self, forKey: keyAccount),
           let key = try? Curve25519.Signing.PrivateKey(rawRepresentation: raw) {
            return key
        }
        let key = Curve25519.Signing.PrivateKey()
        KeychainStore.save(key.rawRepresentation, forKey: keyAccount)
        return key
    }

    public static func publicKeyBase64Url(_ key: Curve25519.Signing.PrivateKey) -> String {
        DirectOpenClawClient.base64Url(key.publicKey.rawRepresentation)
    }

    /// `sha256(raw public key)` as lowercase hex, the id the gateway derives too.
    public static func deviceId(_ key: Curve25519.Signing.PrivateKey) -> String {
        SHA256.hash(data: key.publicKey.rawRepresentation).map { String(format: "%02x", $0) }.joined()
    }
}

/// Direct phone -> OpenClaw Gateway client (Gateway WS protocol v4, signed device
/// identity). Used for phone-side OpenClaw bots, so they work while the computer is off.
public actor DirectOpenClawClient {
    public static let clientId = "openclaw-ios"
    public static let clientMode = "ui"
    public static let scopes = ["operator.read", "operator.write", "operator.approvals"]

    private let session: URLSession
    /// Live socket per account while a turn runs, so approvals can be resolved on it.
    private var liveConnections: [String: Connection] = [:]

    public init() {
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 30
        cfg.timeoutIntervalForResource = 900
        self.session = URLSession(configuration: cfg)
    }

    // MARK: - Helpers

    public static func base64Url(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    /// `wss://` anywhere; plain `ws://` only for loopback or private LAN hosts,
    /// because the token and session traffic would otherwise cross the internet in clear text.
    public static func isAcceptableGatewayUrl(_ raw: String) -> Bool {
        guard let url = URL(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
              let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased(), !host.isEmpty else { return false }
        if scheme == "wss" { return true }
        guard scheme == "ws" else { return false }
        if host == "localhost" || host == "127.0.0.1" || host == "::1" || host.hasSuffix(".local") { return true }
        let parts = host.split(separator: ".").compactMap { Int($0) }
        guard parts.count == 4 else { return false }
        return parts[0] == 10 || (parts[0] == 192 && parts[1] == 168) || (parts[0] == 172 && (16...31).contains(parts[1]))
    }

    public static func normalizeGatewayUrl(_ raw: String) -> String {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.hasPrefix("https://") { s = "wss://" + s.dropFirst(8) }
        if s.hasPrefix("http://") { s = "ws://" + s.dropFirst(7) }
        if !s.contains("://") { s = "wss://\(s)" }
        while s.hasSuffix("/") { s.removeLast() }
        return s
    }

    /// The v3 device-auth payload the gateway verifies (`buildDeviceAuthPayloadV3`).
    public static func deviceAuthPayload(deviceId: String, role: String, signedAtMs: Int64, token: String?, nonce: String) -> String {
        ["v3", deviceId, clientId, clientMode, role, scopes.joined(separator: ","), String(signedAtMs), token ?? "", nonce, "ios", "iphone"]
            .joined(separator: "|")
    }

    // MARK: - Connect

    public struct HelloResult: Sendable {
        public let deviceToken: String?
        public let serverVersion: String?
    }

    /// Opens a socket and completes the handshake. Throws `.pairingRequired` until the
    /// gateway owner approves this device (`openclaw devices approve <requestId>`).
    public func connect(credential: DirectOpenClawCredential) async throws -> (Connection, HelloResult) {
        guard let url = URL(string: credential.gatewayUrl), Self.isAcceptableGatewayUrl(credential.gatewayUrl) else {
            throw DirectOpenClawError.invalidUrl(credential.gatewayUrl)
        }
        let conn = Connection(task: session.webSocketTask(with: url))
        conn.start()
        do {
            let challenge = try await conn.waitForEvent("connect.challenge", timeout: 15)
            guard let nonce = challenge["nonce"] as? String,
                  let ts = (challenge["ts"] as? NSNumber)?.int64Value else {
                throw DirectOpenClawError.rejected(code: "BAD_CHALLENGE", message: "malformed connect.challenge")
            }
            let key = OpenClawDeviceIdentity.load()
            let deviceId = OpenClawDeviceIdentity.deviceId(key)
            var auth: [String: Any] = [:]
            let signedToken: String?
            if let t = credential.deviceToken, !t.isEmpty {
                auth["deviceToken"] = t; signedToken = t
            } else if let t = credential.sharedToken, !t.isEmpty {
                auth["token"] = t; signedToken = t
            } else if let t = credential.bootstrapToken, !t.isEmpty {
                auth["bootstrapToken"] = t; signedToken = t
            } else {
                signedToken = nil
            }
            let payload = Self.deviceAuthPayload(deviceId: deviceId, role: "operator", signedAtMs: ts, token: signedToken, nonce: nonce)
            let signature = try key.signature(for: Data(payload.utf8))
            let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
            let params: [String: Any] = [
                "minProtocol": 4,
                "maxProtocol": 4,
                "client": [
                    "id": Self.clientId,
                    "displayName": "Link (iPhone)",
                    "version": version,
                    "platform": "ios",
                    "deviceFamily": "iPhone",
                    "mode": Self.clientMode
                ],
                "role": "operator",
                "scopes": Self.scopes,
                "caps": ["approvals", "exec-approvals", "chat-only-assistant-text"],
                "auth": auth,
                "locale": Locale.preferredLanguages.first ?? "en-US",
                "userAgent": "Link-iOS/\(version)",
                "device": [
                    "id": deviceId,
                    "publicKey": OpenClawDeviceIdentity.publicKeyBase64Url(key),
                    "signature": Self.base64Url(signature),
                    "signedAt": ts,
                    "nonce": nonce
                ]
            ]
            let hello = try await conn.request("connect", params: params, timeout: 30)
            let authInfo = hello["auth"] as? [String: Any]
            let server = hello["server"] as? [String: Any]
            return (conn, HelloResult(deviceToken: authInfo?["deviceToken"] as? String, serverVersion: server?["version"] as? String))
        } catch {
            conn.close()
            throw error
        }
    }

    /// Handshake only, to verify a new credential. Returns the issued device token.
    public func verify(credential: DirectOpenClawCredential) async throws -> HelloResult {
        let (conn, hello) = try await connect(credential: credential)
        conn.close()
        return hello
    }

    // MARK: - Chat

    /// Sends one message and streams the reply. `onDelta(messageId, text, tools)`;
    /// `onApproval` gets the pending approvals of this turn (empty when cleared).
    /// Returns the final text and the device token (refreshed on every hello).
    public func streamChat(
        credential: DirectOpenClawCredential,
        text: String,
        onDelta: @escaping @Sendable (String, String, [SyncedToolCall]) -> Void,
        onApproval: @escaping @Sendable ([SyncedApproval]) -> Void
    ) async throws -> (messageId: String, finalText: String, tools: [SyncedToolCall], deviceToken: String?) {
        let (conn, hello) = try await connect(credential: credential)
        liveConnections[credential.accountId] = conn
        defer {
            liveConnections.removeValue(forKey: credential.accountId)
            conn.close()
        }

        let ack = try await conn.request("chat.send", params: [
            "sessionKey": credential.sessionKey,
            "message": text,
            "idempotencyKey": UUID().uuidString.lowercased()
        ], timeout: 30)
        let runId = (ack["runId"] as? String) ?? UUID().uuidString
        let messageId = "openclaw_\(runId)"

        var accumulated = ""
        var tools: [SyncedToolCall] = []
        var approvals: [SyncedApproval] = []

        while true {
            try Task.checkCancellation()
            let (event, payload) = try await conn.nextEvent(timeout: 600)
            let eventRun = payload["runId"] as? String
            switch event {
            case "chat":
                guard eventRun == nil || eventRun == runId else { continue }
                let state = payload["state"] as? String
                let messageText = Self.text(of: payload["message"])
                if state == "delta" {
                    if payload["replace"] as? Bool == true {
                        if !messageText.isEmpty { accumulated = messageText }
                    } else if let piece = payload["deltaText"] as? String {
                        accumulated += piece
                    }
                    if !accumulated.isEmpty { onDelta(messageId, accumulated, tools) }
                } else if state == "final" {
                    if !messageText.isEmpty { accumulated = messageText }
                    onApproval([])
                    return (messageId, accumulated, tools, hello.deviceToken)
                } else if state == "error" || state == "aborted" {
                    onApproval([])
                    let message = (payload["errorMessage"] as? String)
                        ?? ((payload["error"] as? [String: Any])?["message"] as? String)
                        ?? (state == "aborted" ? String(localized: "Stopped") : String(localized: "OpenClaw run failed"))
                    if state == "aborted" { return (messageId, accumulated, tools, hello.deviceToken) }
                    throw DirectOpenClawError.rejected(code: "RUN_ERROR", message: message)
                }
            case "agent":
                guard eventRun == runId, payload["stream"] as? String == "item",
                      let data = payload["data"] as? [String: Any], data["kind"] as? String == "tool",
                      let itemId = data["itemId"] as? String else { continue }
                let name = (data["title"] as? String) ?? (data["name"] as? String) ?? "tool"
                let rawStatus = (data["status"] as? String) ?? "running"
                let status = rawStatus == "completed" ? "completed" : (rawStatus == "failed" || rawStatus == "error" ? "errored" : "running")
                let summary = data["meta"] as? String
                if let idx = tools.firstIndex(where: { $0.id == itemId }) {
                    tools[idx].status = status
                    if let summary { tools[idx].summary = summary }
                } else {
                    tools.append(SyncedToolCall(id: itemId, name: name, status: status, summary: summary))
                }
                onDelta(messageId, accumulated, tools)
            case "exec.approval.requested":
                guard let approval = Self.approval(from: payload, runId: runId) else { continue }
                approvals.removeAll { $0.id == approval.id }
                approvals.append(approval)
                onApproval(approvals)
            case "exec.approval.resolved":
                guard let id = payload["id"] as? String else { continue }
                approvals.removeAll { $0.id == id }
                onApproval(approvals)
            default:
                continue
            }
        }
    }

    /// Resolves an approval on the account's live socket. Decision uses the phone's
    /// ids (`allow_once`, `allow_always`, `deny`).
    public func decideApproval(accountId: String, approvalId: String, decision: String) async throws {
        guard let conn = liveConnections[accountId] else { return }
        let wire: String
        switch decision {
        case "allow_once": wire = "allow-once"
        case "allow_always", "allow_session": wire = "allow-always"
        default: wire = "deny"
        }
        _ = try await conn.request("exec.approval.resolve", params: ["id": approvalId, "decision": wire], timeout: 20)
    }

    public func hasLiveTurn(accountId: String) -> Bool {
        liveConnections[accountId] != nil
    }

    public func abort(accountId: String, sessionKey: String) async {
        guard let conn = liveConnections[accountId] else { return }
        _ = try? await conn.request("chat.abort", params: ["sessionKey": sessionKey], timeout: 10)
    }

    static func text(of message: Any?) -> String {
        guard let m = message as? [String: Any] else { return "" }
        if let s = m["text"] as? String { return s }
        guard let parts = m["content"] as? [[String: Any]] else { return "" }
        return parts.compactMap { $0["type"] as? String == "text" ? $0["text"] as? String : nil }.joined()
    }

    /// Maps `exec.approval.requested` to the phone's approval card (ACP-style buttons).
    static func approval(from payload: [String: Any], runId: String) -> SyncedApproval? {
        guard let id = payload["id"] as? String else { return nil }
        let request = payload["request"] as? [String: Any] ?? [:]
        if let r = request["runId"] as? String, r != runId { return nil }
        let command = (request["command"] as? String) ?? ""
        let allowed = (request["allowedDecisions"] as? [String]) ?? ["allow-once", "allow-always", "deny"]
        let options = allowed.compactMap { d -> String? in
            switch d {
            case "allow-once": return "allow_once"
            case "allow-always": return "allow_always"
            case "deny": return "deny"
            default: return nil
            }
        }
        var detail: [String] = []
        if let cwd = request["cwd"] as? String, !cwd.isEmpty { detail.append(cwd) }
        if let warning = request["warningText"] as? String, !warning.isEmpty { detail.append(warning) }
        var approval = SyncedApproval(
            id: id,
            title: command.isEmpty
                ? String(localized: "OpenClaw Command Approval")
                : String.localizedStringWithFormat(String(localized: "Allow command: %@"), command),
            detail: detail.isEmpty ? nil : detail.joined(separator: "\n"),
            approvalType: "acp_permission",
            host: request["host"] as? String,
            decisionOptions: options
        )
        approval.decisionLabels = nil
        return approval
    }

    // MARK: - Socket

    /// One WebSocket with request/response correlation and an event queue.
    public final class Connection: @unchecked Sendable {
        private let task: URLSessionWebSocketTask
        private let lock = NSLock()
        private var seq = 0
        private var pending: [String: CheckedContinuation<[String: Any], Error>] = [:]
        private var events: [(String, [String: Any])] = []
        private var eventWaiter: CheckedContinuation<(String, [String: Any]), Error>?
        private var closedError: Error?

        init(task: URLSessionWebSocketTask) {
            self.task = task
            task.maximumMessageSize = 32 * 1024 * 1024
        }

        func start() {
            task.resume()
            receiveLoop()
        }

        func close() {
            task.cancel(with: .normalClosure, reason: nil)
            fail(DirectOpenClawError.closed(""))
        }

        private func receiveLoop() {
            task.receive { [weak self] result in
                guard let self else { return }
                switch result {
                case .failure(let error):
                    let reason = self.task.closeReason.flatMap { String(data: $0, encoding: .utf8) } ?? error.localizedDescription
                    if reason.contains("pairing required") {
                        self.fail(DirectOpenClawError.pairingRequired(requestId: Self.requestId(in: reason)))
                    } else {
                        self.fail(DirectOpenClawError.closed(reason))
                    }
                case .success(let message):
                    let data: Data?
                    switch message {
                    case .string(let s): data = s.data(using: .utf8)
                    case .data(let d): data = d
                    @unknown default: data = nil
                    }
                    if let data, let frame = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                        self.handle(frame)
                    }
                    self.receiveLoop()
                }
            }
        }

        static func requestId(in text: String) -> String? {
            guard let r = text.range(of: "requestId: ") else { return nil }
            let tail = text[r.upperBound...]
            let id = tail.prefix { $0.isLetter || $0.isNumber || $0 == "-" }
            return id.isEmpty ? nil : String(id)
        }

        private func handle(_ frame: [String: Any]) {
            let type = frame["type"] as? String
            if type == "res", let id = frame["id"] as? String {
                lock.lock(); let cont = pending.removeValue(forKey: id); lock.unlock()
                if frame["ok"] as? Bool == true {
                    cont?.resume(returning: frame["payload"] as? [String: Any] ?? [:])
                } else {
                    let err = frame["error"] as? [String: Any] ?? [:]
                    let details = err["details"] as? [String: Any] ?? [:]
                    let code = (details["code"] as? String) ?? (err["code"] as? String) ?? "ERROR"
                    if code == "PAIRING_REQUIRED" || err["code"] as? String == "NOT_PAIRED" {
                        cont?.resume(throwing: DirectOpenClawError.pairingRequired(requestId: details["requestId"] as? String))
                    } else {
                        cont?.resume(throwing: DirectOpenClawError.rejected(code: code, message: (err["message"] as? String) ?? code))
                    }
                }
                return
            }
            guard type == "event", let name = frame["event"] as? String else { return }
            if name == "tick" || name == "health" || name == "presence" { return }
            let payload = frame["payload"] as? [String: Any] ?? [:]
            lock.lock()
            if let waiter = eventWaiter {
                eventWaiter = nil; lock.unlock()
                waiter.resume(returning: (name, payload))
            } else {
                events.append((name, payload)); lock.unlock()
            }
        }

        private func fail(_ error: Error) {
            lock.lock()
            if closedError == nil { closedError = error }
            let conts = Array(pending.values); pending.removeAll()
            let waiter = eventWaiter; eventWaiter = nil
            lock.unlock()
            conts.forEach { $0.resume(throwing: error) }
            waiter?.resume(throwing: error)
        }

        func request(_ method: String, params: [String: Any], timeout: TimeInterval) async throws -> [String: Any] {
            lock.lock(); seq += 1; let id = "ios\(seq)"; let closed = closedError; lock.unlock()
            if let closed { throw closed }
            let body = try JSONSerialization.data(withJSONObject: ["type": "req", "id": id, "method": method, "params": params])
            return try await withThrowingTaskGroup(of: [String: Any].self) { group in
                group.addTask {
                    try await withCheckedThrowingContinuation { cont in
                        self.lock.lock(); self.pending[id] = cont; self.lock.unlock()
                        self.task.send(.string(String(decoding: body, as: UTF8.self))) { error in
                            if let error {
                                self.lock.lock(); let c = self.pending.removeValue(forKey: id); self.lock.unlock()
                                c?.resume(throwing: error)
                            }
                        }
                    }
                }
                group.addTask {
                    try await Task.sleep(nanoseconds: UInt64(timeout * 1_000_000_000))
                    self.lock.lock(); let c = self.pending.removeValue(forKey: id); self.lock.unlock()
                    c?.resume(throwing: DirectOpenClawError.timeout)
                    throw DirectOpenClawError.timeout
                }
                let result = try await group.next()!
                group.cancelAll()
                return result
            }
        }

        func nextEvent(timeout: TimeInterval) async throws -> (String, [String: Any]) {
            try await withThrowingTaskGroup(of: (String, [String: Any]).self) { group in
                group.addTask {
                    try await withCheckedThrowingContinuation { cont in
                        self.lock.lock()
                        if !self.events.isEmpty {
                            let first = self.events.removeFirst(); self.lock.unlock()
                            cont.resume(returning: first)
                        } else if let closed = self.closedError {
                            self.lock.unlock(); cont.resume(throwing: closed)
                        } else {
                            self.eventWaiter = cont; self.lock.unlock()
                        }
                    }
                }
                group.addTask {
                    try await Task.sleep(nanoseconds: UInt64(timeout * 1_000_000_000))
                    self.lock.lock(); let w = self.eventWaiter; self.eventWaiter = nil; self.lock.unlock()
                    w?.resume(throwing: DirectOpenClawError.timeout)
                    throw DirectOpenClawError.timeout
                }
                let result = try await group.next()!
                group.cancelAll()
                return result
            }
        }

        func waitForEvent(_ name: String, timeout: TimeInterval) async throws -> [String: Any] {
            let deadline = Date().addingTimeInterval(timeout)
            while true {
                let remaining = deadline.timeIntervalSinceNow
                if remaining <= 0 { throw DirectOpenClawError.timeout }
                let (event, payload) = try await nextEvent(timeout: remaining)
                if event == name { return payload }
            }
        }
    }
}

extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}
