import XCTest
@testable import BotArk

final class SyncProtocolTests: XCTestCase {
    func testEnglishAndSimplifiedChineseAreBundled() throws {
        func localization(_ language: String) throws -> Bundle {
            let path = try XCTUnwrap(Bundle.main.path(forResource: language, ofType: "lproj"))
            return try XCTUnwrap(Bundle(path: path))
        }

        let english = try localization("en")
        let chinese = try localization("zh-Hans")
        XCTAssertEqual(english.localizedString(forKey: "Scan to Pair", value: nil, table: nil), "Scan to Pair")
        XCTAssertEqual(chinese.localizedString(forKey: "Scan to Pair", value: nil, table: nil), "扫码配对")

        let format = chinese.localizedString(forKey: "Agents Imported: %lld", value: nil, table: nil)
        XCTAssertEqual(String.localizedStringWithFormat(format, 4), "已导入 4 个智能体")
        XCTAssertEqual(
            chinese.localizedString(forKey: "NSCameraUsageDescription", value: nil, table: "InfoPlist"),
            "扫描 Link 电脑端二维码以配对设备。"
        )
    }

    func testStandaloneGroupFollowsLanguageWithoutRenamingUserGroups() throws {
        let en = try XCTUnwrap(Bundle(path: XCTUnwrap(Bundle.main.path(forResource: "en", ofType: "lproj"))))
        let zh = try XCTUnwrap(Bundle(path: XCTUnwrap(Bundle.main.path(forResource: "zh-Hans", ofType: "lproj"))))
        for savedName in ["Personal Agents", "个人智能体"] {
            let saved = SyncedGroup(id: SyncedGroup.standaloneDefault.id, name: savedName)
            XCTAssertEqual(saved.displayName(in: en), "Personal Agents")
            XCTAssertEqual(saved.displayName(in: zh), "个人智能体")
        }
        XCTAssertEqual(SyncedGroup(id: "desktop-group", name: "Personal Agents").displayName(in: zh), "Personal Agents")
        XCTAssertEqual(SyncedGroup(id: SyncedGroup.standaloneDefault.id, name: "My team").displayName(in: zh), "My team")
    }

    func testDesktopSnapshotReconcilesOptimisticSendByID() {
        let bot = SyncedBot(id: "bot", platformId: .hermes, name: "Fixture", groupId: "group",
                            activeAccountId: "account", activeSessionId: "session")
        var current = WorkspaceSnapshot.empty
        current.bots = [bot]
        var pending = SyncedMessage(id: "client-id", botId: "bot", accountId: "account", role: "user",
                                    text: "Draft", createdAt: 1, delivery: "sending")
        pending.isLocalRelayMessage = true
        current.messages = ["bot": [pending]]

        var incoming = WorkspaceSnapshot.empty
        incoming.bots = [bot]
        incoming.carryLocalRelayMessages(from: current)
        XCTAssertEqual(incoming.messages["bot"], [pending])
        XCTAssertEqual(incoming.withoutLocalRelayMessages.messages["bot"], [])

        var confirmed = pending
        confirmed.isLocalRelayMessage = false
        confirmed.delivery = "failed"
        incoming.messages = ["bot": [confirmed]]
        incoming.carryLocalRelayMessages(from: current)
        XCTAssertEqual(incoming.messages["bot"], [confirmed])

        incoming.messages = [:]
        incoming.bots[0].activeSessionId = "new-session"
        incoming.carryLocalRelayMessages(from: current)
        XCTAssertNil(incoming.messages["bot"])
    }

    func testParseValidPairingUriWithLanAndTailscaleHosts() {
        let uri = "botark://pair?v=1&hosts=192.168.1.24,100.88.12.5&port=19472&token=abc123token&key=QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI&name=MacBook%20Pro&fp=9A12BC34"
        let payload = PairingPayload.parse(uri)
        XCTAssertNotNil(payload)
        XCTAssertEqual(payload?.version, 1)
        XCTAssertEqual(payload?.hosts, ["192.168.1.24", "100.88.12.5"])
        XCTAssertEqual(payload?.port, 19472)
        XCTAssertEqual(payload?.token, "abc123token")
        XCTAssertEqual(payload?.name, "MacBook Pro")
        XCTAssertEqual(payload?.fp, "9A12BC34")
    }

    func testRelayOriginHostsUseTlsAndIgnoreLanPort() {
        let uri = "botark://pair?v=1&hosts=172.20.9.82,https%3A%2F%2Flink.cn.com&port=19472&token=t&key=k&name=Mac&fp=FP"
        let payload = PairingPayload.parse(uri)
        XCTAssertEqual(payload?.hosts, ["172.20.9.82", "https://link.cn.com"])
        XCTAssertEqual(DesktopBridgeClient.origin(host: "172.20.9.82", port: 19472), "http://172.20.9.82:19472")
        XCTAssertEqual(DesktopBridgeClient.origin(host: "https://link.cn.com", port: 19472), "https://link.cn.com")
        XCTAssertEqual(DesktopBridgeClient.wsOrigin(host: "172.20.9.82", port: 19472), "ws://172.20.9.82:19472")
        XCTAssertEqual(DesktopBridgeClient.wsOrigin(host: "https://link.cn.com", port: 19472), "wss://link.cn.com")
        XCTAssertEqual(DesktopBridgeClient.displayEndpoint(host: "https://link.cn.com", port: 19472), "https://link.cn.com")
    }

    func testRejectInvalidPairingUris() {
        XCTAssertNil(PairingPayload.parse("https://example.com/pair"))
        XCTAssertNil(PairingPayload.parse("botark://other?hosts=127.0.0.1&port=19472&token=x&key=y"))
        XCTAssertNil(PairingPayload.parse("botark://pair?hosts=&port=19472&token=x&key=y"))
        // Current desktops emit link://, older ones botark://; both pair.
        XCTAssertEqual(PairingPayload.parse("link://pair?v=1&hosts=10.0.0.2&port=19472&token=t&key=k&name=Mac&fp=FP")?.token, "t")
        XCTAssertNil(PairingPayload.parse("other://pair?v=1&hosts=10.0.0.2&port=19472&token=t&key=k"))
        XCTAssertNil(PairingPayload.parse("botark://pair?hosts=127.0.0.1&port=99999&token=x&key=y"))
        XCTAssertNil(PairingPayload.parse("botark://pair?hosts=127.0.0.1&port=19472&token=&key=y"))
    }

    /// Exact cross-platform Node.js (`mobileSyncCrypto.ts`) <-> iOS Swift CryptoKit AES-256-GCM vector.
    /// Key = 32 x 0x42 (base64url), IV = 12 x 0x11, Plaintext = "BotArk-Zero-Server-2026".
    func testCrossPlatformNodeAesGcmDecryptionVector() throws {
        let keyB64Url = "QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI"
        let nodeCombined = "ERERERERERERERER8QhfUh+nrX1Z7heaMOWG40BHL9Jxa+Y1CErghXDNameMDktFOYBf"

        let decrypted = try SyncCrypto.decryptAesGcmCombined(nodeCombined, keyBase64Url: keyB64Url)
        XCTAssertEqual(String(data: decrypted, encoding: .utf8), "BotArk-Zero-Server-2026")

        // Verify Swift encrypt with identical IV matches Node byte-for-byte
        let iv = Data(repeating: 0x11, count: 12)
        let reEncrypted = try SyncCrypto.encryptAesGcmCombined(
            Data("BotArk-Zero-Server-2026".utf8),
            keyBase64Url: keyB64Url,
            nonceData: iv
        )
        XCTAssertEqual(reEncrypted, nodeCombined)
    }

    func testAesGcmDecryptionRejectsWrongKey() {
        let wrongKey = SyncCrypto.encodeBase64Url(Data(repeating: 0x99, count: 32))
        let nodeCombined = "ERERERERERERERER8QhfUh+nrX1Z7heaMOWG40BHL9Jxa+Y1CErghXDNameMDktFOYBf"
        XCTAssertThrowsError(try SyncCrypto.decryptAesGcmCombined(nodeCombined, keyBase64Url: wrongKey))
    }

    func testHermesSseParserHandlesCrlfCommentsAndMultipleEvents() {
        var parser = HermesSseParser()
        XCTAssertNil(parser.feedLine(": keepalive\r"))
        XCTAssertNil(parser.feedLine("event: assistant.delta\r"))
        XCTAssertNil(parser.feedLine("data: {\"delta\":\"Hello\"}\r"))
        let first = parser.feedLine("\r")
        XCTAssertEqual(first?.event, "assistant.delta")
        XCTAssertEqual(first?.data, "{\"delta\":\"Hello\"}")

        XCTAssertNil(parser.feedLine("event: tool.started"))
        XCTAssertNil(parser.feedLine("data: {\"tool_name\":\"terminal\"}"))
        let second = parser.feedLine("")
        XCTAssertEqual(second?.event, "tool.started")
        XCTAssertEqual(second?.data, "{\"tool_name\":\"terminal\"}")

        XCTAssertNil(parser.feedLine("event: approval.request"))
        XCTAssertNil(parser.feedLine("data: {\"request_id\":\"req_1\",\"command\":\"git status\"}"))
        let third = parser.feedLine("")
        XCTAssertEqual(third?.event, "approval.request")
        XCTAssertEqual(third?.data, "{\"request_id\":\"req_1\",\"command\":\"git status\"}")
    }

    func testDirectHermesUrlNormalization() {
        XCTAssertEqual(DirectHermesClient.normalizeBaseUrl("127.0.0.1:8642/v1/chat/completions"), "http://127.0.0.1:8642")
        XCTAssertEqual(DirectHermesClient.normalizeBaseUrl("https://hermes.ts.net:8642/v1/"), "https://hermes.ts.net:8642")
        XCTAssertEqual(DirectHermesClient.normalizeBaseUrl("http://localhost:8642///"), "http://localhost:8642")
    }

    func testDirectHermesStreamRetryOnlyCoversFailuresBeforeTheTurnStarted() {
        XCTAssertTrue([429, 502, 503].allSatisfy(DirectHermesClient.isRetryableStreamStatus))
        XCTAssertFalse([400, 401, 404, 500, 504].contains(where: DirectHermesClient.isRetryableStreamStatus))
        XCTAssertTrue(DirectHermesClient.neverConnected(URLError(.cannotConnectToHost)))
        XCTAssertTrue(DirectHermesClient.neverConnected(URLError(.dnsLookupFailed)))
        // A dropped or timed-out connection may mean Hermes already took the message.
        XCTAssertFalse(DirectHermesClient.neverConnected(URLError(.networkConnectionLost)))
        XCTAssertFalse(DirectHermesClient.neverConnected(URLError(.timedOut)))
        XCTAssertEqual(DirectHermesClient.streamRetryDelay(status: 502, attempt: 0, retryAfter: nil), 1)
        XCTAssertEqual(DirectHermesClient.streamRetryDelay(status: 502, attempt: 4, retryAfter: nil), 3)
        XCTAssertEqual(DirectHermesClient.streamRetryDelay(status: 429, attempt: 1, retryAfter: nil), 6)
        XCTAssertEqual(DirectHermesClient.streamRetryDelay(status: 429, attempt: 0, retryAfter: "4"), 4)
        XCTAssertEqual(DirectHermesClient.streamRetryDelay(status: 429, attempt: 0, retryAfter: "600"), 10)
    }

    func testDecodesCollaborationRoomsAndToleratesLegacySnapshotsAndUnknownPlatforms() throws {
        let legacyJson = """
        {"version":1,"updatedAtMs":1,"hostName":"Mac","selectedBotId":null,"groups":[],"bots":[],"accounts":{},"messages":{},"approvals":{}}
        """
        let legacy = try JSONDecoder().decode(WorkspaceSnapshot.self, from: Data(legacyJson.utf8))
        XCTAssertEqual(legacy.collaborationRooms, [])

        let roomJson = """
        {
          "version": 1,
          "updatedAtMs": 100,
          "hostName": "Mac",
          "selectedBotId": null,
          "groups": [],
          "bots": [],
          "accounts": {},
          "messages": {},
          "approvals": {},
          "rooms": [{
            "id": "room_1",
            "title": "发布评审",
            "pinned": true,
            "mode": "auto",
            "coordinatorId": "bot_grok",
            "goal": "请审阅发布方案",
            "isFinal": false,
            "running": true,
            "speaker": "Grok 研究员",
            "turn": 2,
            "turnLimit": 8,
            "taskCounts": {"open": 1, "working": 1, "done": 1, "failed": 0, "total": 2},
            "members": [
              {"botId": "bot_grok", "name": "Grok 研究员", "platformId": "grok", "role": "coordinator", "state": "working"},
              {"botId": "bot_gem", "name": "Gemini 审阅", "platformId": "gemini", "role": "member", "state": "done"}
            ],
            "tasks": [
              {"id": "t1", "assigneeBotId": "bot_grok", "assigneeName": "Grok 研究员", "prompt": "审阅方案", "assignedBy": "User", "state": "working"}
            ],
            "messages": [
              {"id": "m1", "author": "User", "text": "@Grok 研究员 请审阅发布方案", "createdAt": 50}
            ],
            "updatedAtMs": 50
          }]
        }
        """
        let decoded = try JSONDecoder().decode(WorkspaceSnapshot.self, from: Data(roomJson.utf8))
        let room = try XCTUnwrap(decoded.collaborationRooms.first)
        XCTAssertEqual(room.title, "发布评审")
        XCTAssertTrue(room.running)
        XCTAssertEqual(room.taskCounts.working, 1)
        XCTAssertEqual(room.members[0].platform, .grok)
        XCTAssertEqual(room.members[1].platformId, "gemini")
        XCTAssertNil(room.members[1].platform)
        XCTAssertTrue(room.messages[0].isUser)
    }

    /// Desktop syncs platformId "orca" bots/accounts/room members only to
    /// clients advertising the `orca-platform-v1` capability; this build must
    /// decode them (older builds without the case never receive them).
    func testDecodesOrcaBotAccountAndRoomMember() throws {
        let json = """
        {
          "version": 1,
          "updatedAtMs": 100,
          "hostName": "Mac",
          "selectedBotId": "bot_orca",
          "groups": [],
          "bots": [{
            "id": "bot_orca",
            "platformId": "orca",
            "name": "Orcy",
            "groupId": "group",
            "activeAccountId": "acc_orca",
            "lastActivityAt": 90
          }],
          "accounts": {
            "acc_orca": {
              "id": "acc_orca",
              "platformId": "orca",
              "displayName": "Orca",
              "handle": "mini",
              "status": "online"
            }
          },
          "messages": {},
          "approvals": {},
          "rooms": [{
            "id": "room_1",
            "title": "评审",
            "mode": "auto",
            "goal": "",
            "isFinal": false,
            "running": false,
            "turnLimit": 6,
            "taskCounts": {"open": 0, "working": 0, "done": 0, "failed": 0, "total": 0},
            "members": [
              {"botId": "bot_orca", "name": "Orcy", "platformId": "orca", "role": "member", "state": "idle"}
            ],
            "tasks": [],
            "messages": [],
            "updatedAtMs": 50
          }]
        }
        """
        let decoded = try JSONDecoder().decode(WorkspaceSnapshot.self, from: Data(json.utf8))
        let bot = try XCTUnwrap(decoded.bots.first)
        XCTAssertEqual(bot.platformId, .orca)
        XCTAssertEqual(decoded.accounts["acc_orca"]?.platformId, .orca)
        let member = try XCTUnwrap(decoded.collaborationRooms.first?.members.first)
        XCTAssertEqual(member.platformId, "orca")
        XCTAssertEqual(member.platform, .orca)

        XCTAssertEqual(PlatformId.orca.displayName, "Orca")
        XCTAssertEqual(PlatformId.orca.shortLabel, "Orca")
        XCTAssertEqual(PlatformId.orca.assetImageName, "PlatformOrca")
        XCTAssertEqual(PlatformId.orca.defaultHomeUrl, "https://orca.dev/docs/bots")
        // Orca is desktop-configured; never offer on-device account creation.
        XCTAssertFalse(PlatformId.pickerOrder.contains(.orca))
    }

    /// Kiro CLI / Claude Code arrive only after advertising `acp-platform-v1`;
    /// they are relayed through the desktop and never offered for sign-in.
    func testDecodesAcpAgentsAndBuildsApprovalChoices() throws {
        let json = """
        {
          "version": 1,
          "updatedAtMs": 100,
          "hostName": "Mac",
          "selectedBotId": null,
          "groups": [],
          "bots": [
            {"id": "bot_kiro", "platformId": "kiro", "name": "Kiro", "groupId": "g", "activeAccountId": "acc_kiro", "lastActivityAt": 1},
            {"id": "bot_cc", "platformId": "claude-code", "name": "Claude", "groupId": "g", "activeAccountId": "acc_cc", "lastActivityAt": 2},
            {"id": "bot_oc", "platformId": "openclaw", "name": "OpenClaw", "groupId": "g", "activeAccountId": "acc_oc", "lastActivityAt": 3}
          ],
          "accounts": {},
          "messages": {},
          "approvals": {
            "acc_cc": [{
              "id": "p1",
              "status": "pending",
              "title": "Claude Code 请求写入文件",
              "approvalType": "acp_permission",
              "decisionOptions": ["deny", "allow_once", "allow_always"],
              "decisionLabels": {"allow_always": "Yes, allow all edits during this session"}
            }],
            "acc_mu": [{"id": "m1", "status": "pending", "title": "Upload", "decisionOptions": ["allow_once", "deny"]}]
          }
        }
        """
        let decoded = try JSONDecoder().decode(WorkspaceSnapshot.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.bots.map(\.platformId), [.kiro, .claudeCode, .openClaw])
        XCTAssertTrue(PlatformId.kiro.isDesktopRelayOnly)
        XCTAssertTrue(PlatformId.claudeCode.isDesktopRelayOnly)
        XCTAssertFalse(PlatformId.openClaw.isDesktopRelayOnly)
        XCTAssertFalse(PlatformId.pickerOrder.contains(.kiro))
        XCTAssertFalse(PlatformId.pickerOrder.contains(.claudeCode))
        XCTAssertTrue(PlatformId.pickerOrder.contains(.openClaw))
        let caps = DesktopBridgeClient.syncCapabilities.split(separator: ",")
        XCTAssertTrue(caps.contains("acp-platform-v1"))
        XCTAssertTrue(caps.contains("openclaw-platform-v1"))

        let choices = try XCTUnwrap(decoded.approvals["acc_cc"]?.first?.acpChoices)
        XCTAssertEqual(choices.map(\.decision), ["allow_once", "allow_always", "deny"])
        XCTAssertEqual(choices[1].label, "Yes, allow all edits during this session")
        XCTAssertTrue(choices[2].isDeny)
        // Non-ACP approvals keep the fixed button row.
        XCTAssertNil(decoded.approvals["acc_mu"]?.first?.acpChoices)
    }

    func testDesktopSnapshotReconcilesOptimisticRoomSendByID() {
        var pending = SyncedRoomMessage(id: "room-client-1", author: "User", text: "@Grok 检查一下", delivery: "sending")
        pending.isLocalRelayMessage = true
        var current = WorkspaceSnapshot.empty
        current.rooms = [SyncedRoom(id: "room_1", title: "评审", messages: [pending])]

        var incoming = WorkspaceSnapshot.empty
        incoming.rooms = [SyncedRoom(id: "room_1", title: "评审", messages: [])]
        incoming.carryLocalRelayMessages(from: current)
        XCTAssertEqual(incoming.collaborationRooms.first?.messages, [pending])
        XCTAssertEqual(incoming.withoutLocalRelayMessages.collaborationRooms.first?.messages, [])

        var confirmed = pending
        confirmed.isLocalRelayMessage = false
        confirmed.delivery = nil
        incoming.rooms = [SyncedRoom(id: "room_1", title: "评审", messages: [confirmed])]
        incoming.carryLocalRelayMessages(from: current)
        XCTAssertEqual(incoming.collaborationRooms.first?.messages, [confirmed])
    }

    func testRoomMentionAutocomplete() {
        let members = [
            SyncedRoomMember(botId: "b1", name: "Grok 研究员", platformId: "grok", role: "coordinator"),
            SyncedRoomMember(botId: "b2", name: "Muse 审阅", platformId: "meta-muse")
        ]
        XCTAssertNil(RoomMentionAutocomplete.activeQuery(in: "email@example.com"))
        XCTAssertNil(RoomMentionAutocomplete.activeQuery(in: "你好 @Grok 研究员 请"))
        XCTAssertEqual(RoomMentionAutocomplete.activeQuery(in: "请 @"), "")
        XCTAssertEqual(RoomMentionAutocomplete.activeQuery(in: "请 @gr"), "gr")

        let matches = RoomMentionAutocomplete.matchingMembers(query: "gr", members: members)
        XCTAssertEqual(matches.map(\.botId), ["b1"])
        let inserted = RoomMentionAutocomplete.insertingMention(member: members[0], into: "请 @gr")
        XCTAssertEqual(inserted, "请 @Grok 研究员 ")
    }

    func testCreateRoomRequestEncodingAndResponseDecoding() throws {
        let full = CreateRoomRequest(
            title: "  发布互审  ",
            goal: "  请交叉审阅发布方案  ",
            memberIds: ["bot_grok", "bot_muse"],
            mode: .manual,
            turnLimit: 6,
            clientRequestId: "ios_roomcreate_abc123"
        )
        let fullData = try JSONEncoder().encode(full)
        let fullObj = try XCTUnwrap(JSONSerialization.jsonObject(with: fullData) as? [String: Any])
        XCTAssertEqual(fullObj["title"] as? String, "发布互审")
        XCTAssertEqual(fullObj["goal"] as? String, "请交叉审阅发布方案")
        XCTAssertEqual(fullObj["memberIds"] as? [String], ["bot_grok", "bot_muse"])
        XCTAssertEqual(fullObj["mode"] as? String, "manual")
        XCTAssertEqual(fullObj["turnLimit"] as? Int, 6)
        XCTAssertEqual(fullObj["clientRequestId"] as? String, "ios_roomcreate_abc123")

        let minimal = CreateRoomRequest(
            title: "   ",
            goal: nil,
            memberIds: ["bot_grok", "bot_muse"],
            clientRequestId: "ios_roomcreate_minimal"
        )
        let minimalObj = try XCTUnwrap(
            JSONSerialization.jsonObject(with: JSONEncoder().encode(minimal)) as? [String: Any]
        )
        XCTAssertNil(minimalObj["title"])
        XCTAssertNil(minimalObj["goal"])
        XCTAssertEqual(minimalObj["mode"] as? String, "auto")
        XCTAssertEqual(minimalObj["turnLimit"] as? Int, 8)

        let createdJson = """
        {
          "ok": true,
          "roomId": "room_created_1",
          "room": {
            "id": "room_created_1",
            "title": "发布互审",
            "mode": "manual",
            "goal": "请交叉审阅发布方案",
            "isFinal": false,
            "running": true,
            "turnLimit": 6,
            "taskCounts": {"open": 1, "working": 0, "done": 0, "failed": 0, "total": 1},
            "members": [
              {"botId": "bot_grok", "name": "Grok", "platformId": "grok", "role": "member", "state": "waiting"},
              {"botId": "bot_muse", "name": "Muse", "platformId": "meta-muse", "role": "member", "state": "idle"}
            ],
            "tasks": [],
            "messages": [{"id": "m1", "author": "User", "text": "请交叉审阅发布方案", "createdAt": 10}],
            "updatedAtMs": 10
          }
        }
        """
        let created = try JSONDecoder().decode(CreateRoomApiResponse.self, from: Data(createdJson.utf8))
        XCTAssertTrue(created.ok)
        XCTAssertEqual(created.roomId, "room_created_1")
        XCTAssertEqual(created.room?.title, "发布互审")
        XCTAssertEqual(created.room?.turnLimit, 6)
        XCTAssertEqual(created.room?.members.count, 2)

        let errorJson = """
        {"ok":false,"code":"ineligible_bot","message":"Orcy is not eligible for collaboration rooms"}
        """
        let error = try JSONDecoder().decode(CreateRoomApiResponse.self, from: Data(errorJson.utf8))
        XCTAssertFalse(error.ok)
        XCTAssertNil(error.roomId)
        XCTAssertEqual(error.code, "ineligible_bot")
        XCTAssertEqual(error.message, "Orcy is not eligible for collaboration rooms")
    }

    func testRoomCreateCapabilityNegotiationAndLegacyCompatibility() throws {
        XCTAssertTrue(DesktopBridgeClient.syncCapabilities.contains("orca-platform-v1"))
        XCTAssertTrue(DesktopBridgeClient.syncCapabilities.contains("room-create-v1"))

        let legacyPair = try JSONDecoder().decode(
            PairApiResponse.self,
            from: Data(#"{"ok":true,"deviceId":"ios_1","deviceToken":"tok","hostName":"Old Mac","fp":"AA"}"#.utf8)
        )
        XCTAssertNil(legacyPair.capabilities)

        let updatedPair = try JSONDecoder().decode(
            PairApiResponse.self,
            from: Data(#"{"ok":true,"deviceId":"ios_1","deviceToken":"tok","capabilities":["room-create-v1"]}"#.utf8)
        )
        XCTAssertEqual(updatedPair.capabilities, ["room-create-v1"])

        let legacyWs = try JSONDecoder().decode(
            MobileWsEnvelope.self,
            from: Data(#"{"type":"snapshot"}"#.utf8)
        )
        XCTAssertNil(legacyWs.capabilities)
        let updatedWs = try JSONDecoder().decode(
            MobileWsEnvelope.self,
            from: Data(#"{"type":"snapshot","capabilities":["room-create-v1"]}"#.utf8)
        )
        XCTAssertEqual(updatedWs.capabilities, ["room-create-v1"])

        let legacyDesktop = try JSONDecoder().decode(
            PairedDesktopInfo.self,
            from: Data(
                #"{"deviceId":"ios_1","deviceToken":"tok","hostName":"Mac","activeHost":"192.168.1.2","candidateHosts":["192.168.1.2"],"port":19472,"fingerprint":"AA","pairedAtMs":1}"#.utf8
            )
        )
        XCTAssertNil(legacyDesktop.serverCapabilities)
    }

    func testRoomEligibilityExcludesOrca() {
        for platform in PlatformId.allCases {
            XCTAssertEqual(platform.supportsCollabRooms, platform != .orca, "Unexpected room eligibility for \(platform)")
        }
        XCTAssertFalse(PlatformId.orca.supportsCollabRooms)
        XCTAssertTrue(PlatformId.grok.supportsCollabRooms)
        XCTAssertTrue(PlatformId.metaMuse.supportsCollabRooms)
    }

    @MainActor
    func testRoomCreationValidationRules() {
        XCTAssertNotNil(BotArkStore.validateRoomCreation(title: "", goal: "", memberIds: ["b1"], turnLimit: 8))
        XCTAssertNotNil(BotArkStore.validateRoomCreation(
            title: "", goal: "", memberIds: ["b1", "b2", "b3", "b4", "b5", "b6", "b7"], turnLimit: 8
        ))
        XCTAssertNotNil(BotArkStore.validateRoomCreation(title: "", goal: "", memberIds: ["b1", "b1"], turnLimit: 8))
        XCTAssertNotNil(BotArkStore.validateRoomCreation(
            title: String(repeating: "a", count: 121), goal: "", memberIds: ["b1", "b2"], turnLimit: 8
        ))
        XCTAssertNotNil(BotArkStore.validateRoomCreation(
            title: "", goal: String(repeating: "g", count: 8_001), memberIds: ["b1", "b2"], turnLimit: 8
        ))
        XCTAssertNotNil(BotArkStore.validateRoomCreation(title: "", goal: "", memberIds: ["b1", "b2"], turnLimit: 0))
        XCTAssertNotNil(BotArkStore.validateRoomCreation(title: "", goal: "", memberIds: ["b1", "b2"], turnLimit: 25))
        XCTAssertNil(BotArkStore.validateRoomCreation(title: "评审", goal: "开始", memberIds: ["b1", "b2"], turnLimit: 8))
    }

    func testRoomCreateRequestTrackerReusesIdAcrossRetriesAndRotatesOnFormChange() {
        var tracker = RoomCreateRequestTracker()
        let first = tracker.clientRequestId(
            title: "  评审  ",
            goal: "  开始  ",
            memberIds: ["b1", "b2"],
            mode: .auto,
            turnLimit: 8
        )
        XCTAssertTrue(first.hasPrefix("ios_roomcreate_"))
        XCTAssertEqual(
            tracker.clientRequestId(title: "评审", goal: "开始", memberIds: ["b1", "b2"], mode: .auto, turnLimit: 8),
            first
        )
        XCTAssertNotEqual(
            tracker.clientRequestId(title: "新标题", goal: "开始", memberIds: ["b1", "b2"], mode: .auto, turnLimit: 8),
            first
        )
        XCTAssertNotEqual(
            tracker.clientRequestId(title: "评审", goal: "新目标", memberIds: ["b1", "b2"], mode: .auto, turnLimit: 8),
            first
        )
        XCTAssertNotEqual(
            tracker.clientRequestId(title: "评审", goal: "开始", memberIds: ["b2", "b1"], mode: .auto, turnLimit: 8),
            first
        )
        XCTAssertNotEqual(
            tracker.clientRequestId(title: "评审", goal: "开始", memberIds: ["b1", "b2"], mode: .manual, turnLimit: 8),
            first
        )
        XCTAssertNotEqual(
            tracker.clientRequestId(title: "评审", goal: "开始", memberIds: ["b1", "b2"], mode: .auto, turnLimit: 6),
            first
        )
        XCTAssertEqual(
            tracker.clientRequestId(title: "评审", goal: "开始", memberIds: ["b1", "b2"], mode: .auto, turnLimit: 8),
            first
        )

        var reopenedSheet = RoomCreateRequestTracker()
        XCTAssertNotEqual(
            reopenedSheet.clientRequestId(title: "评审", goal: "开始", memberIds: ["b1", "b2"], mode: .auto, turnLimit: 8),
            first
        )
    }

    func testDecisionsCapabilityNegotiationAndLegacySnapshotDecoding() throws {
        XCTAssertTrue(DesktopBridgeClient.syncCapabilities.contains("decisions-v1"))
        XCTAssertEqual(DesktopBridgeClient.decisionsCapability, "decisions-v1")

        // Legacy desktop snapshots omit `decisions` and enriched approval metadata entirely.
        let legacyJson = """
        {
          "version": 1, "updatedAtMs": 1, "hostName": "Old Mac", "selectedBotId": null,
          "groups": [], "bots": [], "accounts": {}, "messages": {},
          "approvals": {"acc_1": [{"id": "req_1", "status": "pending", "title": "Allow?"}]}
        }
        """
        let legacy = try JSONDecoder().decode(WorkspaceSnapshot.self, from: Data(legacyJson.utf8))
        XCTAssertNil(legacy.decisions)
        XCTAssertNil(legacy.approvals["acc_1"]?.first?.decisionOptionDetails)
        XCTAssertNil(legacy.approvals["acc_1"]?.first?.createdAt)

        let updatedPair = try JSONDecoder().decode(
            PairApiResponse.self,
            from: Data(#"{"ok":true,"deviceId":"ios_1","deviceToken":"tok","capabilities":["room-create-v1","decisions-v1"]}"#.utf8)
        )
        XCTAssertEqual(updatedPair.capabilities, ["room-create-v1", "decisions-v1"])
    }

    func testDecodesUnifiedDecisionsEnrichedApprovalsAndWsDecisionsEvent() throws {
        let json = """
        {
          "version": 1,
          "updatedAtMs": 100,
          "hostName": "Mac",
          "selectedBotId": null,
          "groups": [],
          "bots": [{"id": "bot_m1", "platformId": "meta-muse", "name": "Muse", "groupId": "g", "activeAccountId": "acc_m1", "lastActivityAt": 1}],
          "accounts": {"acc_m1": {"id": "acc_m1", "platformId": "meta-muse", "displayName": "Muse", "handle": "@muse", "status": "attention"}},
          "messages": {},
          "approvals": {
            "acc_m1": [{
              "id": "appr_1",
              "status": "pending",
              "title": "Share with github.com?",
              "hasExplicitTitle": true,
              "createdAt": 90,
              "decisionOptions": ["allow_always", "deny"],
              "decisionOptionDetails": [{"kind": "allow_always", "scope": "destination_domain"}, {"kind": "deny"}]
            }]
          },
          "decisions": [
            {
              "id": "muse-sentinel:acc_m1:appr_1",
              "source": "muse-sentinel",
              "botId": "bot_m1",
              "accountId": "acc_m1",
              "platformId": "meta-muse",
              "approvalId": "appr_1",
              "title": "Share with github.com?",
              "createdAt": 90,
              "expiresAt": 9999999999999,
              "status": "pending",
              "options": [
                {"id": "allow_always:destination_domain", "label": "Always allow this site", "style": "primary", "decision": "allow_always", "scope": "destination_domain"},
                {"id": "deny", "label": "Deny", "style": "danger", "decision": "deny"}
              ]
            },
            {
              "id": "internal:portal:c1",
              "source": "internal",
              "accountId": "",
              "platformId": "future-internal-platform",
              "title": "Confirm dispatch?",
              "createdAt": 50,
              "expiresAt": 1,
              "status": "pending",
              "options": [{"id": "confirm", "label": "Confirm", "style": "primary"}]
            }
          ]
        }
        """
        let decoded = try JSONDecoder().decode(WorkspaceSnapshot.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.decisions?.count, 2)
        let first = try XCTUnwrap(decoded.decisions?.first)
        XCTAssertTrue(first.isPending(nowMs: 100))
        XCTAssertEqual(first.platform, .metaMuse)
        XCTAssertEqual(first.sourceBadge, "Muse Sentinel")
        XCTAssertEqual(first.options[0].scope, "destination_domain")

        // Unknown future platformId strings and expired decisions must not break decoding.
        let second = try XCTUnwrap(decoded.decisions?.last)
        XCTAssertNil(second.platform)
        XCTAssertFalse(second.isPending(nowMs: 100))
        XCTAssertEqual(decoded.approvals["acc_m1"]?.first?.decisionOptionDetails?.first?.scope, "destination_domain")

        let ws = try JSONDecoder().decode(
            MobileWsEnvelope.self,
            from: Data(#"{"type":"decisions","decisions":[{"id":"hermes:acc_h:1","source":"hermes","accountId":"acc_h","platformId":"hermes","title":"Run?","createdAt":1,"status":"pending","options":[{"id":"allow_once","label":"Allow once"}]}]}"#.utf8)
        )
        XCTAssertEqual(ws.decisions?.first?.id, "hermes:acc_h:1")
    }

    func testDecisionRequestTrackerAndResponseDecoding() throws {
        var tracker = DecisionRequestTracker()
        let first = tracker.clientRequestId(decisionId: "d1", optionId: "allow_once")
        XCTAssertTrue(first.hasPrefix("ios_decide_"))
        XCTAssertEqual(tracker.clientRequestId(decisionId: "d1", optionId: "allow_once"), first)
        XCTAssertNotEqual(tracker.clientRequestId(decisionId: "d1", optionId: "deny"), first)
        XCTAssertNotEqual(tracker.clientRequestId(decisionId: "d2", optionId: "allow_once"), first)
        tracker.clear(decisionId: "d1")
        XCTAssertNotEqual(tracker.clientRequestId(decisionId: "d1", optionId: "allow_once"), first)

        let encoded = try JSONEncoder().encode(DecideDecisionRequest(optionId: "allow_once", clientRequestId: first))
        let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        XCTAssertEqual(obj["optionId"] as? String, "allow_once")
        XCTAssertEqual(obj["clientRequestId"] as? String, first)

        let ok = try JSONDecoder().decode(
            DecideDecisionApiResponse.self,
            from: Data(#"{"ok":true,"decisionId":"d1","optionId":"allow_once","status":"resolved"}"#.utf8)
        )
        XCTAssertTrue(ok.ok)
        XCTAssertEqual(ok.status, "resolved")

        for code in ["unknown_decision", "already_resolved", "decision_expired", "invalid_option", "duplicate_request"] {
            let err = try JSONDecoder().decode(
                DecideDecisionApiResponse.self,
                from: Data("{\"ok\":false,\"code\":\"\(code)\",\"message\":\"Rejected\"}".utf8)
            )
            XCTAssertFalse(err.ok)
            XCTAssertEqual(err.code, code)
        }
    }

    @MainActor
    func testDecisionLocalNotificationsOnlyFireOncePerPendingDecisionAndUseStableIdentifier() throws {
        let store = BotArkStore()
        store.wipeAllLocalData()
        store.connectionState = .connected(hostName: "Mac", activeHost: "127.0.0.1")
        store.desktopCapabilities = ["decisions-v1"]
        let d1 = SyncedDecision(
            id: "hermes:acc_h:1", source: "hermes", accountId: "acc_h", platformId: "hermes",
            title: "Run ls", createdAt: 10, status: "pending",
            options: [SyncedDecisionOption(id: "allow_once", label: "Allow once")]
        )
        let d2 = SyncedDecision(
            id: "muse-sentinel:acc_m:2", source: "muse-sentinel", accountId: "acc_m", platformId: "meta-muse",
            title: "Share file", createdAt: 20, status: "pending",
            options: [SyncedDecisionOption(id: "allow_once", label: "Allow once")]
        )
        let makeEnvelope: ([SyncedDecision]) -> MobileWsEnvelope = { decisions in
            let data = try! JSONEncoder().encode(["decisions": decisions])
            let obj = try! JSONSerialization.jsonObject(with: data) as! [String: Any]
            var dict: [String: Any] = ["type": "decisions"]
            dict["decisions"] = obj["decisions"]
            let raw = try! JSONSerialization.data(withJSONObject: dict)
            return try! JSONDecoder().decode(MobileWsEnvelope.self, from: raw)
        }

        store.handleWsEnvelope(makeEnvelope([d1]))
        store.handleWsEnvelope(makeEnvelope([d1]))
        store.handleWsEnvelope(makeEnvelope([d1, d2]))
        store.handleWsEnvelope(makeEnvelope([d1, d2]))

        XCTAssertEqual(store.postedNotifications.map(\.id), ["decision:hermes:acc_h:1", "decision:muse-sentinel:acc_m:2"])

        // Once d1 is resolved/expired and later reappears as pending, it may notify again.
        var resolvedD1 = d1
        resolvedD1 = SyncedDecision(
            id: d1.id, source: d1.source, accountId: d1.accountId, platformId: d1.platformId,
            title: d1.title, createdAt: d1.createdAt, status: "resolved", options: d1.options
        )
        store.handleWsEnvelope(makeEnvelope([resolvedD1, d2]))
        store.handleWsEnvelope(makeEnvelope([d1, d2]))
        XCTAssertEqual(store.postedNotifications.map(\.id), [
            "decision:hermes:acc_h:1", "decision:muse-sentinel:acc_m:2", "decision:hermes:acc_h:1"
        ])
        store.wipeAllLocalData()
    }

    @MainActor
    func testStandaloneApprovalsExcludeDesktopDecisionsWhenDirectCredentialsSynced() {
        let store = BotArkStore()
        store.wipeAllLocalData()
        store.directHermesCredentials = [
            DirectHermesCredential(accountId: "acc_desktop_hermes", baseUrl: "http://127.0.0.1:8642"),
            DirectHermesCredential(accountId: "acc_ios_hermes_local", baseUrl: "http://127.0.0.1:8643")
        ]
        store.snapshot.approvals = [
            "acc_desktop_hermes": [SyncedApproval(id: "req_shared", status: "pending", title: "Shared desktop approval")],
            "acc_ios_hermes_local": [SyncedApproval(id: "req_local", status: "pending", title: "Phone-local approval")]
        ]
        store.snapshot.decisions = [
            SyncedDecision(
                id: "hermes:acc_desktop_hermes:req_shared", source: "hermes",
                accountId: "acc_desktop_hermes", platformId: "hermes", approvalId: "req_shared",
                title: "Shared desktop approval", createdAt: 1, status: "pending",
                options: [SyncedDecisionOption(id: "allow_once", label: "Allow once")]
            )
        ]
        store.connectionState = .connected(hostName: "Mac", activeHost: "127.0.0.1")
        store.desktopCapabilities = ["decisions-v1"]
        XCTAssertEqual(store.pendingDecisions.map(\.id), ["hermes:acc_desktop_hermes:req_shared"])
        XCTAssertEqual(store.standalonePendingApprovals.map(\.id), ["acc_ios_hermes_local::req_local"])
        XCTAssertEqual(store.inboxBadgeCount, 2)
        store.wipeAllLocalData()
    }

    @MainActor
    func testStoreDecisionInboxCapabilityGateAndDoubleTapGuard() async {
        let store = BotArkStore()
        store.wipeAllLocalData()
        store.snapshot.decisions = [
            SyncedDecision(
                id: "hermes:acc_h:1", source: "hermes", accountId: "acc_h", platformId: "hermes",
                title: "Run ls", createdAt: 10, status: "pending",
                options: [SyncedDecisionOption(id: "allow_once", label: "Allow once", style: "primary")]
            ),
            SyncedDecision(
                id: "hermes:acc_h:2", source: "hermes", accountId: "acc_h", platformId: "hermes",
                title: "Expired", createdAt: 5, expiresAt: 1, status: "pending",
                options: [SyncedDecisionOption(id: "allow_once", label: "Allow once")]
            )
        ]
        // Older desktop (no `decisions-v1` capability): falls back to legacy approvals UI.
        store.connectionState = .connected(hostName: "Mac", activeHost: "127.0.0.1")
        store.desktopCapabilities = ["room-create-v1"]
        XCTAssertFalse(store.supportsDecisionInbox)
        XCTAssertEqual(store.inboxBadgeCount, 0)

        // Updated desktop echoes `decisions-v1`.
        store.desktopCapabilities = ["room-create-v1", "decisions-v1"]
        XCTAssertTrue(store.supportsDecisionInbox)
        XCTAssertEqual(store.pendingDecisions.map(\.id), ["hermes:acc_h:1"])
        XCTAssertEqual(store.inboxBadgeCount, 1)

        // Double-tap guard: second call while in flight returns immediately without overwriting state.
        let decision = try! XCTUnwrap(store.pendingDecisions.first)
        store.decidingDecisionIds.insert(decision.id)
        store.pairedDesktop = PairedDesktopInfo(
            deviceId: "ios_t", deviceToken: "tok", hostName: "Mac", activeHost: "127.0.0.1",
            candidateHosts: ["127.0.0.1"], port: 1, fingerprint: "AA", pairedAtMs: 1
        )
        await store.decideDecision(decision, option: decision.options[0])
        XCTAssertTrue(store.decidingDecisionIds.contains(decision.id))
        XCTAssertNil(store.decisionFeedback[decision.id])
        store.wipeAllLocalData()
    }
}

import CryptoKit

final class DirectOpenClawTests: XCTestCase {
    func testSetupCodeParsesBase64UrlJson() throws {
        let json = #"{"url":"wss://link.cn.com/openclaw","bootstrapToken":"boot-123","expiresAtMs":1797767568759}"#
        let code = DirectOpenClawClient.base64Url(Data(json.utf8))
        let parsed = try XCTUnwrap(OpenClawSetupCode.parse(code))
        XCTAssertEqual(parsed.url, "wss://link.cn.com/openclaw")
        XCTAssertEqual(parsed.bootstrapToken, "boot-123")
        XCTAssertNil(OpenClawSetupCode.parse("botark://pair?h=1"))
        // A public ws:// code is refused: the bootstrap token would cross the internet in clear text.
        let insecure = DirectOpenClawClient.base64Url(Data(#"{"url":"ws://example.com","bootstrapToken":"x"}"#.utf8))
        XCTAssertNil(OpenClawSetupCode.parse(insecure))
    }

    func testGatewayUrlRules() {
        XCTAssertTrue(DirectOpenClawClient.isAcceptableGatewayUrl("wss://link.cn.com/openclaw"))
        XCTAssertTrue(DirectOpenClawClient.isAcceptableGatewayUrl("ws://192.168.1.20:18789"))
        XCTAssertTrue(DirectOpenClawClient.isAcceptableGatewayUrl("ws://127.0.0.1:18789"))
        XCTAssertFalse(DirectOpenClawClient.isAcceptableGatewayUrl("ws://38.14.254.60:18789"))
        XCTAssertFalse(DirectOpenClawClient.isAcceptableGatewayUrl("https://link.cn.com"))
        XCTAssertEqual(DirectOpenClawClient.normalizeGatewayUrl("https://link.cn.com/openclaw/"), "wss://link.cn.com/openclaw")
        XCTAssertEqual(DirectOpenClawClient.normalizeGatewayUrl("link.cn.com/openclaw"), "wss://link.cn.com/openclaw")
    }

    func testDeviceIdentityMatchesGatewayDerivation() throws {
        // Known Ed25519 key: deviceId must be sha256(raw public key) in hex, as the gateway derives it.
        let key = try Curve25519.Signing.PrivateKey(rawRepresentation: Data(repeating: 7, count: 32))
        let expected = SHA256.hash(data: key.publicKey.rawRepresentation).map { String(format: "%02x", $0) }.joined()
        XCTAssertEqual(OpenClawDeviceIdentity.deviceId(key), expected)
        XCTAssertEqual(OpenClawDeviceIdentity.deviceId(key).count, 64)
        XCTAssertFalse(OpenClawDeviceIdentity.publicKeyBase64Url(key).contains("="))
    }

    func testDeviceAuthPayloadV3Layout() {
        let payload = DirectOpenClawClient.deviceAuthPayload(deviceId: "dev", role: "operator", signedAtMs: 42, token: "tok", nonce: "n1")
        XCTAssertEqual(payload, "v3|dev|openclaw-ios|ui|operator|operator.read,operator.write,operator.approvals|42|tok|n1|ios|iphone")
        let noToken = DirectOpenClawClient.deviceAuthPayload(deviceId: "dev", role: "operator", signedAtMs: 42, token: nil, nonce: "n1")
        XCTAssertTrue(noToken.contains("|42||n1|"))
    }

    func testExecApprovalMapsToAcpButtons() throws {
        let payload: [String: Any] = [
            "id": "aa1bd8e5-086b-43cc-8a41-15c99028ef6a",
            "request": [
                "command": "date",
                "cwd": "/opt/openclaw/workspace",
                "host": "gateway",
                "allowedDecisions": ["allow-once", "allow-always", "deny"],
                "runId": "run-1"
            ]
        ]
        let approval = try XCTUnwrap(DirectOpenClawClient.approval(from: payload, runId: "run-1"))
        XCTAssertEqual(approval.approvalType, "acp_permission")
        XCTAssertEqual(approval.acpChoices?.map(\.decision), ["allow_once", "allow_always", "deny"])
        XCTAssertTrue(approval.title.contains("date"))
        // An approval from another run on the same gateway is not this turn's.
        XCTAssertNil(DirectOpenClawClient.approval(from: payload, runId: "other"))
    }

    func testChatMessageTextExtraction() {
        let msg: [String: Any] = ["role": "assistant", "content": [["type": "text", "text": "Hey "], ["type": "image"], ["type": "text", "text": "there"]]]
        XCTAssertEqual(DirectOpenClawClient.text(of: msg), "Hey there")
    }
}

final class HermesSseLinesTests: XCTestCase {
    /// `AsyncBytes.lines` drops blank lines, which end SSE events; the parser must still see them.
    func testSseLinesKeepEventSeparators() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("hermes-sse-\(UUID().uuidString).txt")
        try Data("event: assistant.delta\ndata: {\"delta\":\"Hi\"}\n\nevent: assistant.completed\ndata: {\"content\":\"Hi there\"}\n\n".utf8).write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        let (bytes, _) = try await URLSession.shared.bytes(from: url)
        var parser = HermesSseParser()
        var events: [ParsedHermesSseEvent] = []
        for try await line in DirectHermesClient.sseLines(bytes) {
            if let event = parser.feedLine(line) { events.append(event) }
        }
        XCTAssertEqual(events.map(\.event), ["assistant.delta", "assistant.completed"])
        XCTAssertEqual(events.last?.data, "{\"content\":\"Hi there\"}")
    }
}

final class TaskBoardSyncTests: XCTestCase {
    func testDecodesTurnUsageAndTaskBoard() throws {
        let raw = """
        {"version":1,"updatedAtMs":1,"hostName":"Mac","groups":[],"bots":[],"accounts":{},"approvals":{},
         "messages":{"b":[{"id":"m","botId":"b","accountId":"a","role":"bot","text":"ok","createdAt":1,
           "turnUsage":{"totalTokens":18797,"cost":{"amount":0.0045,"currency":"USD"},"contextPercent":2.4}}]},
         "tasks":[{"id":"t","title":"Fix login","botId":"bt","platformId":"kiro","repoName":"app","branch":"task/kiro/abc",
           "baseBranch":"main","column":"review","needsApproval":true,
           "stats":{"ahead":2,"behind":0,"added":10,"removed":3,"files":2,"uncommitted":1},
           "createdAt":1,"updatedAt":2,"futureField":1}]}
        """
        let snap = try JSONDecoder().decode(WorkspaceSnapshot.self, from: Data(raw.utf8))
        let usage = try XCTUnwrap(snap.messages["b"]?.first?.turnUsage)
        XCTAssertTrue(usage.summary.hasPrefix("19k tokens · $0.0045 · "))
        let task = try XCTUnwrap(snap.tasks?.first)
        XCTAssertEqual(task.column, "review")
        XCTAssertEqual(task.needsApproval, true)
        XCTAssertEqual(task.stats?.added, 10)

        let old = """
        {"version":1,"updatedAtMs":1,"hostName":"Mac","groups":[],"bots":[],"accounts":{},"messages":{},"approvals":{}}
        """
        XCTAssertNil(try JSONDecoder().decode(WorkspaceSnapshot.self, from: Data(old.utf8)).tasks)
    }
}
