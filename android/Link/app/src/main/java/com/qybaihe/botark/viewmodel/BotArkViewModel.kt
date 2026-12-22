package com.qybaihe.botark.viewmodel

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.qybaihe.botark.model.BridgeConnectionState
import com.qybaihe.botark.model.ConnectionStatus
import com.qybaihe.botark.model.CreateRoomRequest
import com.qybaihe.botark.model.DecisionCardFeedback
import com.qybaihe.botark.model.DecisionRequestTracker
import com.qybaihe.botark.model.DirectHermesCredential
import com.qybaihe.botark.model.MOBILE_CAP_DECISIONS
import com.qybaihe.botark.model.MOBILE_CAP_ROOM_CREATE
import com.qybaihe.botark.model.MobileOutboundAttachment
import com.qybaihe.botark.model.MobileWsEnvelope
import com.qybaihe.botark.model.OfflineSyncInnerPayload
import com.qybaihe.botark.model.OfflineSyncOuterBundle
import com.qybaihe.botark.model.PairedDesktopInfo
import com.qybaihe.botark.model.PairingPayload
import com.qybaihe.botark.model.PendingApprovalItem
import com.qybaihe.botark.model.PlatformId
import com.qybaihe.botark.model.SyncedAccount
import com.qybaihe.botark.model.SyncedBot
import com.qybaihe.botark.model.SyncedDecision
import com.qybaihe.botark.model.SyncedDecisionOption
import com.qybaihe.botark.model.SyncedGroup
import com.qybaihe.botark.model.SyncedMediaPart
import com.qybaihe.botark.model.SyncedMessage
import com.qybaihe.botark.model.SyncedRoomMessage
import com.qybaihe.botark.model.WorkspaceSnapshot
import com.qybaihe.botark.service.DesktopBridgeClient
import com.qybaihe.botark.service.DesktopBridgeException
import com.qybaihe.botark.service.DirectHermesClient
import com.qybaihe.botark.service.DirectOpenClawClient
import com.qybaihe.botark.service.DirectOpenClawCredential
import com.qybaihe.botark.service.DirectOpenClawException
import com.qybaihe.botark.service.SecureVault
import com.qybaihe.botark.service.SyncCrypto
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import java.util.UUID

data class BotArkUiState(
    val snapshot: WorkspaceSnapshot = WorkspaceSnapshot.EMPTY,
    val pairedDesktop: PairedDesktopInfo? = null,
    val directHermesCredentials: List<DirectHermesCredential> = emptyList(),
    val directOpenClawCredentials: List<DirectOpenClawCredential> = emptyList(),
    /** Why setting up direct OpenClaw access through the desktop failed, by account id. */
    val openClawProvisionErrors: Map<String, String> = emptyMap(),
    val connectionState: BridgeConnectionState = BridgeConnectionState.Unpaired,
    val desktopCapabilities: Set<String> = emptySet(),
    val typingByBotId: Map<String, Boolean> = emptyMap(),
    val pairingBusy: Boolean = false,
    val creatingRoom: Boolean = false,
    val decidingDecisionIds: Set<String> = emptySet(),
    val decidingOptionByDecisionId: Map<String, String> = emptyMap(),
    val decisionFeedback: Map<String, DecisionCardFeedback> = emptyMap(),
    val lastError: String? = null
) {
    val pendingApprovals: List<PendingApprovalItem>
        get() {
            val out = mutableListOf<PendingApprovalItem>()
            for ((accountId, items) in snapshot.approvals) {
                val bot = snapshot.bots.firstOrNull { it.activeAccountId == accountId }
                val acc = snapshot.accounts[accountId]
                val platform = bot?.platformId ?: acc?.platformId ?: PlatformId.META_MUSE
                val name = bot?.name ?: acc?.displayName?.ifBlank { null } ?: platform.displayName
                items.filter { it.status == "pending" }.forEach { apr ->
                    out.add(PendingApprovalItem(accountId, name, platform, apr))
                }
            }
            return out
        }

    val supportsDecisionInbox: Boolean
        get() = connectionState.isBridgeConnected && desktopCapabilities.contains(MOBILE_CAP_DECISIONS)

    val pendingDecisions: List<SyncedDecision>
        get() = snapshot.decisions.orEmpty()
            .filter { it.isPending() }
            .sortedWith(compareBy<SyncedDecision> { it.createdAt }.thenBy { it.id })

    val standalonePendingApprovals: List<PendingApprovalItem>
        get() {
            val desktopDecisionKeys = snapshot.decisions.orEmpty()
                .mapNotNull { decision ->
                    decision.approvalId?.takeIf { it.isNotEmpty() }?.let { "${decision.accountId}:$it" }
                }
                .toSet()
            return pendingApprovals.filter { item ->
                "${item.accountId}:${item.approval.id}" !in desktopDecisionKeys &&
                    (item.accountId.startsWith("acc_and_") ||
                        directHermesCredentials.any { cred -> cred.accountId == item.accountId })
            }
        }

    val inboxBadgeCount: Int
        get() = if (supportsDecisionInbox) pendingDecisions.size + standalonePendingApprovals.size else pendingApprovals.size

    fun botName(forDecision: SyncedDecision): String {
        forDecision.botId?.let { botId ->
            snapshot.bots.firstOrNull { it.id == botId }?.let { return it.name }
        }
        snapshot.bots.firstOrNull { it.activeAccountId == forDecision.accountId }?.let { return it.name }
        snapshot.accounts[forDecision.accountId]?.displayName?.takeIf { it.isNotBlank() }?.let { return it }
        return forDecision.platform?.displayName ?: forDecision.sourceBadge
    }

    val hasStandaloneBots: Boolean
        get() = directHermesCredentials.isNotEmpty() || directOpenClawCredentials.isNotEmpty() || snapshot.bots.any { it.isStandaloneWeb }

    /** The OpenClaw gateway credential this phone holds for a bot (phone-added, or set up by the desktop). */
    fun openClawCredential(forBot: SyncedBot): DirectOpenClawCredential? {
        if (forBot.platformId != PlatformId.OPENCLAW) return null
        return directOpenClawCredentials.firstOrNull { it.botId == forBot.id || it.accountId == forBot.activeAccountId }
    }

    /**
     * The credential to use right now: phone-added bots always go direct; desktop bots go direct
     * only while the desktop cannot be reached.
     */
    fun directOpenClawActive(forBot: SyncedBot): DirectOpenClawCredential? {
        val cred = openClawCredential(forBot) ?: return null
        if (cred.deviceToken == null && cred.isViaDesktop) return null
        if (cred.isViaDesktop && connectionState.isBridgeConnected) return null
        return cred
    }

    fun directCredential(forBot: SyncedBot): DirectHermesCredential? {
        if (forBot.platformId != PlatformId.HERMES) return null
        return directHermesCredentials.firstOrNull {
            it.accountId == forBot.activeAccountId || it.botId == forBot.id
        }
    }

    fun status(forBot: SyncedBot): ConnectionStatus {
        if (forBot.isStandaloneWeb) return ConnectionStatus.ONLINE
        if (directOpenClawActive(forBot) != null) return ConnectionStatus.ONLINE
        val acc = snapshot.accounts[forBot.activeAccountId]
        if (acc != null) {
            if (!connectionState.isBridgeConnected && forBot.platformId == PlatformId.HERMES && directCredential(forBot) != null) {
                return ConnectionStatus.ONLINE
            }
            return acc.status
        }
        return if (directCredential(forBot) != null) ConnectionStatus.ONLINE else ConnectionStatus.OFFLINE
    }

    fun canSend(toBot: SyncedBot): Boolean {
        if (toBot.isStandaloneWeb) return true
        if (directOpenClawActive(toBot) != null) return true
        if (connectionState.isBridgeConnected) return true
        return directCredential(toBot) != null
    }

    fun shortTransportLabel(forBot: SyncedBot): String {
        if (forBot.isStandaloneWeb) return "独立直连"
        directOpenClawActive(forBot)?.let { cred ->
            val host = runCatching { java.net.URI(cred.gatewayUrl).host }.getOrNull() ?: cred.gatewayUrl
            return "OpenClaw 直连 · $host"
        }
        val cs = connectionState
        if (cs is BridgeConnectionState.Connected) return "${cs.hostName} · 桥接"
        if (directCredential(forBot) != null) return "Hermes 直连"
        return "离线"
    }

    val canCreateRooms: Boolean
        get() = connectionState.isBridgeConnected && desktopCapabilities.contains(MOBILE_CAP_ROOM_CREATE)

    /**
     * The paired desktop can create rooms, connected or not: the button stays in place (greyed out
     * while the desktop is unreachable) instead of disappearing on every brief relay drop.
     */
    val desktopSupportsRoomCreation: Boolean
        get() = pairedDesktop != null && desktopCapabilities.contains(MOBILE_CAP_ROOM_CREATE)

    val eligibleRoomBots: List<SyncedBot>
        get() = snapshot.bots.filter { bot ->
            bot.platformId.supportsCollabRooms &&
                !bot.isStandaloneWeb &&
                !bot.id.startsWith("bot_and_") &&
                // A desktop bot that also has a direct credential (offline access) still runs
                // rooms on the desktop, so it stays eligible.
                status(bot).isLive
        }

    companion object {
        fun validateRoomCreation(
            title: String,
            goal: String,
            memberIds: List<String>,
            turnLimit: Int
        ): String? {
            val cleaned = memberIds.map { it.trim() }
            if (cleaned.any { it.isEmpty() } || cleaned.toSet().size != cleaned.size) {
                return "每位成员只能选择一次"
            }
            if (cleaned.size !in CreateRoomRequest.MIN_MEMBERS..CreateRoomRequest.MAX_MEMBERS) {
                return "请选择 ${CreateRoomRequest.MIN_MEMBERS}–${CreateRoomRequest.MAX_MEMBERS} 位成员"
            }
            if (title.trim().length > CreateRoomRequest.TITLE_MAX_CHARS) {
                return "群聊名称最多 ${CreateRoomRequest.TITLE_MAX_CHARS} 个字符"
            }
            if (goal.trim().length > CreateRoomRequest.GOAL_MAX_CHARS) {
                return "任务目标最多 ${CreateRoomRequest.GOAL_MAX_CHARS} 个字符"
            }
            if (turnLimit !in CreateRoomRequest.MIN_TURN_LIMIT..CreateRoomRequest.MAX_TURN_LIMIT) {
                return "轮数上限须为 ${CreateRoomRequest.MIN_TURN_LIMIT}–${CreateRoomRequest.MAX_TURN_LIMIT} 轮"
            }
            return null
        }
    }
}

class BotArkViewModel(application: Application) : AndroidViewModel(application) {
    private val vault = SecureVault(application)
    private val bridge = DesktopBridgeClient()
    private val directHermes = DirectHermesClient()
    private val directOpenClaw = DirectOpenClawClient(
        keyStore = vault,
        appVersion = runCatching {
            application.packageManager.getPackageInfo(application.packageName, 0).versionName
        }.getOrNull() ?: "0"
    )
    private val json = Json { ignoreUnknownKeys = true }

    /**
     * Desktop bots the phone talked to directly while the desktop was away. Their messages are kept
     * until the desktop's snapshot has them, and the desktop is asked to reload their history.
     */
    private val directAwaySyncBots = mutableSetOf<String>()
    private var openClawProvisioning = false

    private val _uiState = MutableStateFlow(BotArkUiState())
    val uiState: StateFlow<BotArkUiState> = _uiState.asStateFlow()
    private val commandErrorChannel = Channel<String>(Channel.BUFFERED)
    val commandErrors = commandErrorChannel.receiveAsFlow()

    private var reconnectJob: Job? = null
    private var reconnectAttempt: Int = 0
    private val directJobs = mutableMapOf<String, Job>()
    private val pendingDesktopApprovals = mutableSetOf<Pair<String, String>>()
    private val pendingDecisionIds = mutableSetOf<String>()
    private val decisionRequestTracker = DecisionRequestTracker()
    private val feedbackJobs = mutableMapOf<String, Job>()

    init {
        val desktop = vault.loadPairedDesktop()
        val creds = vault.loadDirectHermesCredentials()
        val cached = vault.loadSnapshotCache()
        _uiState.value = BotArkUiState(
            snapshot = cached,
            pairedDesktop = desktop,
            directHermesCredentials = creds,
            directOpenClawCredentials = vault.loadDirectOpenClawCredentials(),
            // Known from the last pairing, so desktop-only actions do not vanish while reconnecting.
            desktopCapabilities = desktop?.serverCapabilities.orEmpty().toSet(),
            connectionState = if (desktop != null) {
                BridgeConnectionState.Offline(desktop.hostName)
            } else {
                BridgeConnectionState.Unpaired
            }
        )
        if (desktop != null) {
            reconnectDesktop()
        }
    }

    fun pair(rawUri: String, onSuccess: () -> Unit = {}) {
        val payload = PairingPayload.parse(rawUri)
        if (payload == null) {
            _uiState.update { it.copy(lastError = "二维码格式无效，请扫描电脑端 Link 配对码") }
            return
        }
        viewModelScope.launch {
            _uiState.update { it.copy(pairingBusy = true, lastError = null) }
            try {
                val (info, initialSnapshot, directCreds) = bridge.pair(payload)
                vault.savePairedDesktop(info)
                val mergedCreds = mergeDirectCreds(directCreds)
                val mergedSnap = mergeWithLocalStandalone(_uiState.value.snapshot, initialSnapshot)
                vault.saveSnapshotCache(mergedSnap)
                _uiState.update {
                    it.copy(
                        pairedDesktop = info,
                        directHermesCredentials = mergedCreds,
                        snapshot = mergedSnap,
                        connectionState = BridgeConnectionState.Connected(info.hostName, info.activeHost),
                        desktopCapabilities = info.serverCapabilities.orEmpty().toSet(),
                        pairingBusy = false,
                        lastError = null
                    )
                }
                openLiveSocket(info)
                afterDesktopConnected()
                onSuccess()
            } catch (e: Exception) {
                _uiState.update { it.copy(pairingBusy = false, lastError = e.message ?: "配对失败") }
            }
        }
    }

    fun reconnectDesktop() {
        val desktop = _uiState.value.pairedDesktop ?: run {
            _uiState.update { it.copy(connectionState = BridgeConnectionState.Unpaired) }
            return
        }
        viewModelScope.launch {
            _uiState.update { it.copy(connectionState = BridgeConnectionState.Connecting, lastError = null) }
            val candidates = buildList {
                add(desktop.activeHost)
                desktop.candidateHosts.forEach { if (it !in this) add(it) }
            }
            val best = bridge.probeBestHost(candidates, desktop.port)
            if (best != null) {
                val updated = desktop.copy(activeHost = best)
                vault.savePairedDesktop(updated)
                try {
                    val fetched = bridge.fetchSnapshotState(updated)
                    val withCaps = updated.copy(serverCapabilities = fetched.capabilities)
                    vault.savePairedDesktop(withCaps)
                    val fresh = mergeWithLocalStandalone(_uiState.value.snapshot, fetched.snapshot)
                    vault.saveSnapshotCache(fresh)
                    reconnectAttempt = 0
                    _uiState.update {
                        it.copy(
                            pairedDesktop = withCaps,
                            snapshot = fresh,
                            connectionState = BridgeConnectionState.Connected(withCaps.hostName, best),
                            desktopCapabilities = fetched.capabilities.toSet()
                        )
                    }
                    openLiveSocket(withCaps)
                    afterDesktopConnected()
                    return@launch
                } catch (e: DesktopBridgeException) {
                    _uiState.update {
                        it.copy(
                            lastError = e.message,
                            connectionState = BridgeConnectionState.Offline(updated.hostName)
                        )
                    }
                    // A revoked device must re-pair; anything else (e.g. the relay's 502 while the
                    // desktop restarts) is worth another try.
                    if (!e.unauthorized) scheduleReconnect()
                    return@launch
                } catch (e: Exception) {
                    _uiState.update { it.copy(lastError = e.message) }
                }
            }
            _uiState.update { it.copy(connectionState = BridgeConnectionState.Offline(desktop.hostName)) }
            // Keep trying: the desktop may be restarting or the relay briefly unreachable.
            scheduleReconnect()
        }
    }

    private fun scheduleReconnect() {
        reconnectJob?.cancel()
        reconnectAttempt = (reconnectAttempt + 1).coerceAtMost(4)
        val delayMs = (3_000L shl (reconnectAttempt - 1).coerceAtLeast(0)).coerceAtMost(24_000L)
        reconnectJob = viewModelScope.launch {
            delay(delayMs)
            if (_uiState.value.pairedDesktop != null && !_uiState.value.connectionState.isBridgeConnected) reconnectDesktop()
        }
    }

    fun unpairDesktop() {
        reconnectJob?.cancel()
        reconnectJob = null
        bridge.disconnectWebSocket()
        vault.clearPairedDesktop()
        pendingDecisionIds.clear()
        feedbackJobs.values.forEach { it.cancel() }
        feedbackJobs.clear()
        _uiState.update {
            it.copy(
                pairedDesktop = null,
                connectionState = BridgeConnectionState.Unpaired,
                desktopCapabilities = emptySet(),
                decidingDecisionIds = emptySet(),
                decidingOptionByDecisionId = emptyMap(),
                decisionFeedback = emptyMap()
            )
        }
    }

    fun wipeAllLocalData() {
        unpairDesktop()
        vault.clearDirectHermesCredentials()
        vault.clearDirectOpenClawCredentials()
        vault.clearSnapshotCache()
        _uiState.value = BotArkUiState()
    }

    fun importOfflineBundle(fileBytes: ByteArray, transferKey: String): Result<Int> {
        return runCatching {
            val outer = json.decodeFromString<OfflineSyncOuterBundle>(fileBytes.toString(Charsets.UTF_8))
            require(outer.format == "botark-sync-v1") { "不支持的同步包格式：${outer.format}" }
            val plain = SyncCrypto.decryptAesGcmCombined(outer.payload, transferKey).toString(Charsets.UTF_8)
            val inner = json.decodeFromString<OfflineSyncInnerPayload>(plain)
            val merged = mergeDirectCreds(inner.directCredentials.orEmpty())
            val mergedSnap = mergeWithLocalStandalone(_uiState.value.snapshot, inner.snapshot)
            vault.saveSnapshotCache(mergedSnap)
            _uiState.update {
                it.copy(
                    snapshot = mergedSnap,
                    directHermesCredentials = merged,
                    lastError = null
                )
            }
            mergedSnap.bots.size
        }
    }

    suspend fun addStandaloneHermes(
        name: String,
        baseUrl: String,
        apiKey: String?,
        model: String?
    ) {
        val normalized = DirectHermesClient.normalizeBaseUrl(baseUrl)
        val state = _uiState.value
        desktopHermesBot(normalized, state.snapshot, state.directHermesCredentials)?.let { existing ->
            throw Exception("电脑上的「${existing.name}」已经在用这台 Hermes 服务器，电脑关机时也能直连，无需另外添加")
        }
        val (_, defaultModel) = directHermes.probe(normalized, apiKey)
        val finalModel = model?.trim()?.takeIf { it.isNotEmpty() } ?: defaultModel
        val displayName = name.trim().ifEmpty { "Hermes" }
        val accountId = "acc_and_hermes_${UUID.randomUUID().toString().take(8)}"
        val botId = "bot_and_hermes_${UUID.randomUUID().toString().take(8)}"

        val cred = DirectHermesCredential(
            accountId = accountId,
            botId = botId,
            botName = displayName,
            baseUrl = normalized,
            apiKey = apiKey?.trim()?.takeIf { it.isNotEmpty() },
            model = finalModel,
            displayName = displayName
        )
        val mergedCreds = mergeDirectCreds(listOf(cred))

        _uiState.update { state ->
            val snap = state.snapshot
            val groups = if (snap.groups.isNotEmpty()) snap.groups else listOf(SyncedGroup("grp_standalone", "个人智能体"))
            val groupId = groups.first().id
            val newAccounts = snap.accounts.toMutableMap().apply {
                put(accountId, SyncedAccount(accountId, PlatformId.HERMES, displayName, normalized, ConnectionStatus.ONLINE))
            }
            val newBot = SyncedBot(
                id = botId,
                platformId = PlatformId.HERMES,
                name = displayName,
                groupId = groupId,
                activeAccountId = accountId,
                lastActivityAt = System.currentTimeMillis().toDouble()
            )
            val newMessages = snap.messages.toMutableMap().apply { putIfAbsent(botId, emptyList()) }
            val updatedSnap = snap.copy(
                groups = groups,
                accounts = newAccounts,
                bots = listOf(newBot) + snap.bots,
                messages = newMessages
            )
            vault.saveSnapshotCache(updatedSnap)
            state.copy(snapshot = updatedSnap, directHermesCredentials = mergedCreds)
        }
    }

    fun addStandaloneWebBot(
        platformId: PlatformId,
        name: String,
        customUrl: String? = null
    ): SyncedBot {
        val displayName = name.trim().ifEmpty { platformId.displayName }
        val rawUrl = customUrl?.trim()?.takeIf { it.isNotEmpty() } ?: platformId.defaultHomeUrl
        val finalUrl = if (rawUrl.startsWith("http://") || rawUrl.startsWith("https://")) {
            rawUrl
        } else {
            "https://$rawUrl"
        }
        val host = runCatching { java.net.URI(finalUrl).host }.getOrNull().orEmpty().ifBlank { finalUrl }
        val suffix = UUID.randomUUID().toString().take(8)
        val accountId = "acc_and_${platformId.wireId}_$suffix"
        val botId = "bot_and_${platformId.wireId}_$suffix"

        val newBot = SyncedBot(
            id = botId,
            platformId = platformId,
            name = displayName,
            groupId = _uiState.value.snapshot.groups.firstOrNull()?.id ?: "grp_standalone",
            activeAccountId = accountId,
            standaloneUrl = finalUrl,
            lastActivityAt = System.currentTimeMillis().toDouble()
        )

        _uiState.update { state ->
            val snap = state.snapshot
            val groups = if (snap.groups.isNotEmpty()) snap.groups else listOf(SyncedGroup("grp_standalone", "个人智能体"))
            val groupId = groups.first().id
            val resolvedBot = newBot.copy(groupId = groupId)
            val newAccounts = snap.accounts.toMutableMap().apply {
                put(accountId, SyncedAccount(accountId, platformId, displayName, host, ConnectionStatus.ONLINE))
            }
            val newMessages = snap.messages.toMutableMap().apply { putIfAbsent(botId, emptyList()) }
            val updatedSnap = snap.copy(
                groups = groups,
                accounts = newAccounts,
                bots = listOf(resolvedBot) + snap.bots,
                messages = newMessages
            )
            vault.saveSnapshotCache(updatedSnap)
            state.copy(snapshot = updatedSnap)
        }
        return newBot
    }

    fun removeStandaloneBot(botId: String) {
        _uiState.update { state ->
            val snap = state.snapshot
            val removed = snap.bots.firstOrNull { it.id == botId } ?: return@update state
            val newBots = snap.bots.filterNot { it.id == botId }
            val newAccounts = snap.accounts.toMutableMap().apply { remove(removed.activeAccountId) }
            val newMessages = snap.messages.toMutableMap().apply { remove(botId) }
            val updatedSnap = snap.copy(bots = newBots, accounts = newAccounts, messages = newMessages)
            val updatedCreds = state.directHermesCredentials.filterNot {
                it.botId == botId || it.accountId == removed.activeAccountId
            }
            val updatedOpenClaw = state.directOpenClawCredentials.filterNot {
                it.botId == botId || it.accountId == removed.activeAccountId
            }
            vault.saveDirectHermesCredentials(updatedCreds)
            vault.saveDirectOpenClawCredentials(updatedOpenClaw)
            vault.saveSnapshotCache(updatedSnap)
            state.copy(snapshot = updatedSnap, directHermesCredentials = updatedCreds, directOpenClawCredentials = updatedOpenClaw)
        }
    }

    fun sendMessage(
        bot: SyncedBot,
        text: String,
        attachments: List<MobileOutboundAttachment> = emptyList()
    ) {
        val trimmed = text.trim()
        if (trimmed.isEmpty() && attachments.isEmpty()) return
        val clientMsgId = "and_msg_${UUID.randomUUID()}"
        val optimisticMedia = attachments.takeIf { it.isNotEmpty() }?.map { att ->
            val kind = when {
                att.mimeType.startsWith("image/") -> "image"
                att.mimeType.startsWith("video/") -> "video"
                att.mimeType.startsWith("audio/") -> "audio"
                else -> "file"
            }
            SyncedMediaPart(
                kind = kind,
                path = att.dataUrl,
                name = att.name,
                mimeType = att.mimeType
            )
        }
        val userMsg = SyncedMessage(
            id = clientMsgId,
            botId = bot.id,
            accountId = bot.activeAccountId,
            role = "user",
            text = trimmed,
            createdAt = System.currentTimeMillis().toDouble(),
            delivery = "sending",
            media = optimisticMedia
        )
        val state = _uiState.value
        val desktop = state.pairedDesktop
        // Phone-added OpenClaw bots always go direct; desktop ones only while the desktop is away.
        val openClaw = state.directOpenClawActive(bot)
        if (openClaw != null) {
            appendOrUpdateMessage(bot.id, userMsg)
            if (attachments.isNotEmpty()) {
                markDelivery(bot.id, clientMsgId, "failed", "直连 OpenClaw 暂不支持发送图片或文件")
                return
            }
            sendDirectOpenClaw(openClaw, bot, trimmed, clientMsgId)
            return
        }
        if (desktop != null && state.connectionState.isBridgeConnected) {
            appendOrUpdateMessage(bot.id, userMsg.copy(isLocalRelayMessage = true))
            viewModelScope.launch {
                try {
                    val messageId = bridge.sendMessage(desktop, bot.id, trimmed, clientMsgId, attachments)
                    if (messageId != clientMsgId) updateLocalRelayMessage(bot.id, clientMsgId) { null }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    updateLocalRelayMessage(bot.id, clientMsgId) {
                        it.copy(delivery = "failed", error = e.message ?: "发送失败")
                    }
                }
            }
            return
        }
        appendOrUpdateMessage(bot.id, userMsg)

        if (attachments.isNotEmpty() && trimmed.isEmpty()) {
            markDelivery(bot.id, clientMsgId, "failed", "发送图片或视频需要连接电脑端")
            return
        }

        val cred = state.directCredential(bot)
        if (cred != null) {
            if (!bot.id.startsWith("bot_and_")) directAwaySyncBots.add(bot.id)
            markDelivery(bot.id, clientMsgId, "sent", null)
            setTyping(bot.id, true)
            directJobs[bot.id]?.cancel()
            directJobs[bot.id] = viewModelScope.launch {
                try {
                    val result = directHermes.streamChat(
                        credential = cred,
                        botId = bot.id,
                        sessionId = bot.activeSessionId,
                        text = trimmed,
                        onDelta = { msgId, partial, tools, sid ->
                            updateBotSession(bot.id, sid)
                            appendOrUpdateMessage(
                                bot.id,
                                SyncedMessage(
                                    id = msgId,
                                    botId = bot.id,
                                    accountId = bot.activeAccountId,
                                    role = "bot",
                                    text = partial,
                                    createdAt = System.currentTimeMillis().toDouble(),
                                    tools = tools.ifEmpty { null }
                                )
                            )
                        },
                        onApproval = { approvals ->
                            _uiState.update { st ->
                                val map = st.snapshot.approvals.toMutableMap()
                                map[bot.activeAccountId] = approvals
                                st.copy(snapshot = st.snapshot.copy(approvals = map))
                            }
                        }
                    )
                    updateBotSession(bot.id, result.sessionId)
                    appendOrUpdateMessage(
                        bot.id,
                        SyncedMessage(
                            id = result.messageId,
                            botId = bot.id,
                            accountId = bot.activeAccountId,
                            role = "bot",
                            text = result.finalText,
                            createdAt = System.currentTimeMillis().toDouble(),
                            tools = result.tools.ifEmpty { null }
                        )
                    )
                    setTyping(bot.id, false)
                    vault.saveSnapshotCache(_uiState.value.snapshot)
                } catch (e: Exception) {
                    setTyping(bot.id, false)
                    markDelivery(bot.id, clientMsgId, "failed", e.message)
                }
            }
            return
        }

        markDelivery(bot.id, clientMsgId, "failed", "电脑端未连接")
    }

    fun stopGeneration(bot: SyncedBot) {
        directJobs.remove(bot.id)?.cancel()
        _uiState.value.openClawCredential(bot)?.let { cred ->
            if (directOpenClaw.hasLiveTurn(cred.accountId)) {
                viewModelScope.launch { directOpenClaw.abort(cred.accountId, cred.sessionKey) }
                setTyping(bot.id, false)
                return
            }
        }
        val desktop = _uiState.value.pairedDesktop
        if (desktop != null && _uiState.value.connectionState.isBridgeConnected) {
            launchDesktopCommand("停止生成失败") {
                bridge.stopGeneration(desktop, bot.id)
                setTyping(bot.id, false)
            }
        } else {
            setTyping(bot.id, false)
        }
    }

    fun startNewSession(bot: SyncedBot) {
        val desktop = _uiState.value.pairedDesktop
        if (desktop != null && _uiState.value.connectionState.isBridgeConnected) {
            launchDesktopCommand("新建会话失败") { bridge.startNewSession(desktop, bot.id) }
        } else {
            _uiState.update { st ->
                val bots = st.snapshot.bots.map {
                    if (it.id == bot.id) it.copy(activeSessionId = null) else it
                }
                val msgs = st.snapshot.messages.toMutableMap().apply { put(bot.id, emptyList()) }
                val updated = st.snapshot.copy(bots = bots, messages = msgs)
                vault.saveSnapshotCache(updated)
                st.copy(snapshot = updated)
            }
        }
    }

    fun sendRoomMessage(roomId: String, text: String) {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return
        val state = _uiState.value
        val desktop = state.pairedDesktop
        if (desktop == null || !state.connectionState.isBridgeConnected) {
            viewModelScope.launch { commandErrorChannel.send("请连接电脑端 Link 后在协作群中发消息") }
            return
        }
        val clientMsgId = "and_room_${UUID.randomUUID()}"
        val userMsg = SyncedRoomMessage(
            id = clientMsgId,
            author = "User",
            text = trimmed,
            createdAt = System.currentTimeMillis().toDouble(),
            delivery = "sending",
            isLocalRelayMessage = true
        )
        updateLocalRelayRoomMessage(roomId, clientMsgId) { userMsg }
        viewModelScope.launch {
            try {
                val messageId = bridge.sendRoomMessage(desktop, roomId, trimmed, clientMsgId)
                if (messageId != clientMsgId) updateLocalRelayRoomMessage(roomId, clientMsgId) { null }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                updateLocalRelayRoomMessage(roomId, clientMsgId) {
                    it.copy(delivery = "failed", error = e.message ?: "发送失败")
                }
            }
        }
    }

    fun stopRoom(roomId: String) {
        val desktop = _uiState.value.pairedDesktop
        if (desktop != null && _uiState.value.connectionState.isBridgeConnected) {
            launchDesktopCommand("停止协作失败") { bridge.stopRoom(desktop, roomId) }
        }
    }

    fun createRoom(
        title: String,
        goal: String,
        memberIds: List<String>,
        mode: String,
        turnLimit: Int,
        clientRequestId: String,
        onSuccess: (String) -> Unit,
        onError: (String) -> Unit
    ) {
        val validationError = BotArkUiState.validateRoomCreation(title, goal, memberIds, turnLimit)
        if (validationError != null) {
            onError(validationError)
            return
        }
        val state = _uiState.value
        val desktop = state.pairedDesktop
        if (!state.canCreateRooms || desktop == null) {
            onError("当前电脑端暂不支持新建协作群，请更新 Link 电脑端并重新连接")
            return
        }
        if (state.creatingRoom) return
        val request = CreateRoomRequest(
            memberIds = memberIds,
            clientRequestId = clientRequestId,
            mode = mode,
            turnLimit = turnLimit,
            title = title.trim().takeIf { it.isNotEmpty() },
            goal = goal.trim().takeIf { it.isNotEmpty() }
        )
        _uiState.update { it.copy(creatingRoom = true) }
        viewModelScope.launch {
            try {
                val response = bridge.createRoom(desktop, request)
                val roomId = response.roomId
                if (roomId.isNullOrBlank()) {
                    _uiState.update { it.copy(creatingRoom = false) }
                    onError("电脑端返回数据无效：缺少协作群 ID")
                    return@launch
                }
                _uiState.update { current ->
                    val created = response.room
                    val rooms = if (created == null) {
                        current.snapshot.rooms
                    } else {
                        val existingIdx = current.snapshot.rooms.indexOfFirst { it.id == created.id }
                        if (existingIdx >= 0) {
                            current.snapshot.rooms.toMutableList().apply { this[existingIdx] = created }
                        } else {
                            listOf(created) + current.snapshot.rooms
                        }
                    }
                    val nextSnapshot = current.snapshot.copy(rooms = rooms)
                    vault.saveSnapshotCache(nextSnapshot)
                    current.copy(snapshot = nextSnapshot, creatingRoom = false)
                }
                onSuccess(roomId)
            } catch (e: CancellationException) {
                _uiState.update { it.copy(creatingRoom = false) }
                throw e
            } catch (e: Exception) {
                _uiState.update { it.copy(creatingRoom = false) }
                onError(e.message ?: "创建协作群失败")
            }
        }
    }

    private fun updateLocalRelayRoomMessage(
        roomId: String,
        messageId: String,
        change: (SyncedRoomMessage) -> SyncedRoomMessage?
    ) {
        _uiState.update { state ->
            val idx = state.snapshot.rooms.indexOfFirst { it.id == roomId }
            if (idx < 0) return@update state
            val room = state.snapshot.rooms[idx]
            val existingIdx = room.messages.indexOfFirst { it.id == messageId }
            val updated = if (existingIdx >= 0) {
                room.messages.mapNotNull { msg ->
                    if (msg.id == messageId && msg.isLocalRelayMessage) change(msg) else msg
                }
            } else {
                val created = change(
                    SyncedRoomMessage(id = messageId, author = "User", isLocalRelayMessage = true)
                )
                if (created != null) room.messages + created else room.messages
            }
            val rooms = state.snapshot.rooms.toMutableList().apply {
                this[idx] = room.copy(messages = updated)
            }
            state.copy(snapshot = state.snapshot.copy(rooms = rooms))
        }
    }

    fun decideApproval(item: PendingApprovalItem, decision: String) {
        val state = _uiState.value
        val desktop = state.pairedDesktop
        // A direct OpenClaw turn waits for the answer on its own socket.
        if (item.platformId == PlatformId.OPENCLAW && directOpenClaw.hasLiveTurn(item.accountId)) {
            dismissApproval(item)
            viewModelScope.launch {
                try {
                    directOpenClaw.decideApproval(item.accountId, item.approval.id, decision)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    commandErrorChannel.send(e.message ?: "审批提交失败")
                }
            }
            return
        }
        if (desktop != null && state.connectionState.isBridgeConnected) {
            launchDesktopCommand("审批提交失败") {
                val key = item.accountId to item.approval.id
                if (!pendingDesktopApprovals.add(key)) return@launchDesktopCommand
                try {
                    bridge.decideApproval(desktop, item.accountId, item.platformId, item.approval.id, decision)
                    dismissApproval(item)
                } finally {
                    pendingDesktopApprovals.remove(key)
                }
            }
        } else if (item.platformId == PlatformId.HERMES) {
            val credential = state.directHermesCredentials.firstOrNull { it.accountId == item.accountId } ?: return
            dismissApproval(item)
            viewModelScope.launch {
                runCatching { directHermes.decideApproval(credential, item.approval.id, decision) }
            }
        }
    }

    private fun sendDirectOpenClaw(cred: DirectOpenClawCredential, bot: SyncedBot, text: String, clientMsgId: String) {
        if (cred.isViaDesktop) directAwaySyncBots.add(bot.id)
        markDelivery(bot.id, clientMsgId, "sent", null)
        setTyping(bot.id, true)
        directJobs[bot.id]?.cancel()
        directJobs[bot.id] = viewModelScope.launch {
            try {
                val result = directOpenClaw.streamChat(
                    credential = cred,
                    text = text,
                    onDelta = { msgId, partial, tools ->
                        appendOrUpdateMessage(
                            bot.id,
                            SyncedMessage(
                                id = msgId, botId = bot.id, accountId = bot.activeAccountId, role = "bot",
                                text = partial, createdAt = System.currentTimeMillis().toDouble(), tools = tools.ifEmpty { null }
                            )
                        )
                    },
                    onApproval = { approvals ->
                        _uiState.update { st ->
                            st.copy(snapshot = st.snapshot.copy(approvals = st.snapshot.approvals + (bot.activeAccountId to approvals)))
                        }
                    }
                )
                updateOpenClawDeviceToken(cred.accountId, result.deviceToken)
                appendOrUpdateMessage(
                    bot.id,
                    SyncedMessage(
                        id = result.messageId, botId = bot.id, accountId = bot.activeAccountId, role = "bot",
                        text = result.finalText, createdAt = System.currentTimeMillis().toDouble(), tools = result.tools.ifEmpty { null }
                    )
                )
                setTyping(bot.id, false)
                vault.saveSnapshotCache(_uiState.value.snapshot)
            } catch (e: CancellationException) {
                setTyping(bot.id, false)
                throw e
            } catch (e: Exception) {
                setTyping(bot.id, false)
                _uiState.update { st ->
                    st.copy(snapshot = st.snapshot.copy(approvals = st.snapshot.approvals + (bot.activeAccountId to emptyList())))
                }
                markDelivery(bot.id, clientMsgId, "failed", e.message ?: "OpenClaw 发送失败")
            }
        }
    }

    private fun afterDesktopConnected() {
        viewModelScope.launch {
            provisionDesktopOpenClaw()
            requestDesktopHistoryRefresh()
        }
    }

    /**
     * For each OpenClaw account on the paired desktop, gets this phone its own gateway device token:
     * the desktop mints a short-lived setup code and approves this phone's pairing request, so the
     * user scans and approves nothing. The gateway's shared token never leaves the desktop.
     */
    suspend fun provisionDesktopOpenClaw() {
        val state = _uiState.value
        val desktop = state.pairedDesktop ?: return
        if (openClawProvisioning || !state.connectionState.isBridgeConnected) return
        val targets = state.snapshot.bots
            .filter { it.platformId == PlatformId.OPENCLAW && !it.id.startsWith("bot_and_") }
            .distinctBy { it.activeAccountId }
            .filter { bot -> state.directOpenClawCredentials.firstOrNull { it.accountId == bot.activeAccountId }?.deviceToken == null }
        if (targets.isEmpty()) return
        openClawProvisioning = true
        try {
            val deviceId = com.qybaihe.botark.service.OpenClawDeviceIdentity.load(vault).deviceId
            for (bot in targets) {
                val accountId = bot.activeAccountId
                try {
                    val setup = bridge.provisionOpenClaw(desktop, accountId, deviceId, "setup")
                    val url = setup.gatewayUrl ?: throw DirectOpenClawException.Rejected("BAD_SETUP", "电脑端没有返回设置码")
                    val boot = setup.bootstrapToken ?: throw DirectOpenClawException.Rejected("BAD_SETUP", "电脑端没有返回设置码")
                    var cred = DirectOpenClawCredential(
                        accountId = accountId, botId = bot.id, botName = bot.name, gatewayUrl = url,
                        bootstrapToken = boot, sessionKey = "link-android-${bot.id}", viaDesktop = true
                    )
                    var token: String? = null
                    for (attempt in 0 until 4) {
                        try {
                            token = directOpenClaw.verify(cred).deviceToken
                            break
                        } catch (e: DirectOpenClawException.PairingRequired) {
                            // The request now exists on the gateway; let the desktop approve exactly this device.
                            val approved = bridge.provisionOpenClaw(desktop, accountId, deviceId, "approve").approved == true
                            if (!approved && attempt == 3) throw e
                            delay(1_500)
                        } catch (e: DirectOpenClawException) {
                            // A handshake can stall right around the approval; try again.
                            if (attempt == 3 || !(e is DirectOpenClawException.Timeout || e.isClosed)) throw e
                            delay(1_500)
                        }
                    }
                    if (token.isNullOrBlank()) throw DirectOpenClawException.Rejected("NO_TOKEN", "网关没有签发设备令牌")
                    cred = cred.copy(deviceToken = token, bootstrapToken = null)
                    saveOpenClawCredential(cred)
                    propagateOpenClawToken(cred.gatewayUrl, token)
                    _uiState.update { it.copy(openClawProvisionErrors = it.openClawProvisionErrors - accountId) }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    _uiState.update { it.copy(openClawProvisionErrors = it.openClawProvisionErrors + (accountId to (e.message ?: "配置失败"))) }
                }
            }
        } finally {
            openClawProvisioning = false
        }
    }

    fun retryOpenClawProvision() {
        viewModelScope.launch { provisionDesktopOpenClaw() }
    }

    /** After reconnecting, have the desktop pull what the phone said to gateways directly. */
    private suspend fun requestDesktopHistoryRefresh() {
        val state = _uiState.value
        val desktop = state.pairedDesktop ?: return
        if (!state.connectionState.isBridgeConnected) return
        for (botId in directAwaySyncBots.toList()) bridge.refreshHistory(desktop, botId)
    }

    /**
     * Pairs this phone with an OpenClaw gateway and adds a bot for it. Pass either a setup code's
     * bootstrap token (`openclaw qr`) or the gateway token. Throws [DirectOpenClawException.PairingRequired]
     * until the gateway owner approves the device; calling again with the same inputs retries.
     */
    suspend fun addStandaloneOpenClaw(name: String, gatewayUrl: String, sharedToken: String?, bootstrapToken: String?) {
        val url = DirectOpenClawClient.normalizeGatewayUrl(gatewayUrl)
        if (!DirectOpenClawClient.isAcceptableGatewayUrl(url)) throw DirectOpenClawException.InvalidUrl(url)
        val suffix = UUID.randomUUID().toString().take(8)
        val accountId = "acc_and_openclaw_$suffix"
        val botId = "bot_and_openclaw_$suffix"
        val displayName = name.trim().ifEmpty { "OpenClaw" }
        var cred = DirectOpenClawCredential(
            accountId = accountId, botId = botId, botName = displayName, gatewayUrl = url,
            sharedToken = sharedToken?.trim()?.takeIf { it.isNotEmpty() },
            bootstrapToken = bootstrapToken?.trim()?.takeIf { it.isNotEmpty() },
            sessionKey = "link-android-$suffix"
        )
        val token = directOpenClaw.verify(cred).deviceToken
        if (!token.isNullOrBlank()) {
            // The device token replaces the bearer secret used for the first sign-in.
            cred = cred.copy(deviceToken = token, sharedToken = null, bootstrapToken = null)
        }
        saveOpenClawCredential(cred)
        if (!token.isNullOrBlank()) propagateOpenClawToken(url, token)
        val host = runCatching { java.net.URI(url).host }.getOrNull() ?: url
        _uiState.update { state ->
            val snap = state.snapshot
            val groups = snap.groups.ifEmpty { listOf(SyncedGroup("grp_standalone", "个人智能体")) }
            val bot = SyncedBot(
                id = botId, platformId = PlatformId.OPENCLAW, name = displayName, groupId = groups.first().id,
                activeAccountId = accountId, lastActivityAt = System.currentTimeMillis().toDouble()
            )
            val updated = snap.copy(
                groups = groups,
                accounts = snap.accounts + (accountId to SyncedAccount(accountId, PlatformId.OPENCLAW, displayName, host, ConnectionStatus.ONLINE)),
                bots = listOf(bot) + snap.bots,
                messages = snap.messages + (botId to emptyList())
            )
            vault.saveSnapshotCache(updated)
            state.copy(snapshot = updated)
        }
    }

    /** Forgets a gateway credential (the bot itself stays). Desktop bots are set up again on the next connect. */
    fun removeOpenClawCredential(accountId: String) {
        _uiState.update { st ->
            val creds = st.directOpenClawCredentials.filterNot { it.accountId == accountId }
            vault.saveDirectOpenClawCredentials(creds)
            st.copy(directOpenClawCredentials = creds)
        }
    }

    private fun saveOpenClawCredential(cred: DirectOpenClawCredential) {
        _uiState.update { st ->
            val creds = st.directOpenClawCredentials.filterNot { it.accountId == cred.accountId } + cred
            vault.saveDirectOpenClawCredentials(creds)
            st.copy(directOpenClawCredentials = creds)
        }
    }

    private fun updateOpenClawDeviceToken(accountId: String, token: String?) {
        if (token.isNullOrBlank()) return
        val cred = _uiState.value.directOpenClawCredentials.firstOrNull { it.accountId == accountId } ?: return
        if (cred.deviceToken == token) return
        propagateOpenClawToken(cred.gatewayUrl, token)
    }

    /**
     * Every bot on one gateway shares this phone's single device identity, so a freshly issued device
     * token replaces the older one on all of them (the gateway invalidates the previous token).
     */
    private fun propagateOpenClawToken(gatewayUrl: String, token: String) {
        _uiState.update { st ->
            val creds = st.directOpenClawCredentials.map {
                if (it.gatewayUrl == gatewayUrl) it.copy(deviceToken = token, sharedToken = null, bootstrapToken = null) else it
            }
            vault.saveDirectOpenClawCredentials(creds)
            st.copy(directOpenClawCredentials = creds)
        }
    }

    private fun dismissApproval(item: PendingApprovalItem) {
        _uiState.update { st ->
            val map = st.snapshot.approvals.toMutableMap()
            map[item.accountId] = map[item.accountId].orEmpty().filterNot { it.id == item.approval.id }
            st.copy(snapshot = st.snapshot.copy(approvals = map))
        }
    }

    fun decideDecision(decision: SyncedDecision, option: SyncedDecisionOption) {
        // Double-tap guard: ignore taps while this decision is already in flight.
        if (!pendingDecisionIds.add(decision.id)) return
        val state = _uiState.value
        val desktop = state.pairedDesktop
        if (desktop == null || !state.connectionState.isBridgeConnected) {
            pendingDecisionIds.remove(decision.id)
            _uiState.update {
                it.copy(
                    decisionFeedback = it.decisionFeedback + (decision.id to DecisionCardFeedback.Failed("请连接电脑端 Link 后处理决策"))
                )
            }
            return
        }
        _uiState.update { st ->
            val clearedFeedback = if (st.decisionFeedback[decision.id] is DecisionCardFeedback.Failed) {
                st.decisionFeedback - decision.id
            } else {
                st.decisionFeedback
            }
            st.copy(
                decidingDecisionIds = st.decidingDecisionIds + decision.id,
                decidingOptionByDecisionId = st.decidingOptionByDecisionId + (decision.id to option.id),
                decisionFeedback = clearedFeedback
            )
        }
        val requestId = decisionRequestTracker.clientRequestId(decision.id, option.id)
        viewModelScope.launch {
            try {
                bridge.decideDecision(desktop, decision.id, option.id, requestId)
                decisionRequestTracker.clear(decision.id)
                removeDecisionOptimistically(decision.id)
                setTemporaryDecisionFeedback(decision.id, DecisionCardFeedback.Resolved(option.displayLabel))
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                val message = e.message ?: "决策提交失败"
                val lowered = message.lowercase()
                when {
                    lowered.contains("expired") || lowered.contains("过期") -> {
                        removeDecisionOptimistically(decision.id)
                        setTemporaryDecisionFeedback(decision.id, DecisionCardFeedback.Expired)
                    }
                    lowered.contains("already") || lowered.contains("no longer pending") || lowered.contains("已被处理") -> {
                        removeDecisionOptimistically(decision.id)
                        setTemporaryDecisionFeedback(decision.id, DecisionCardFeedback.AlreadyResolved)
                    }
                    else -> {
                        _uiState.update {
                            it.copy(decisionFeedback = it.decisionFeedback + (decision.id to DecisionCardFeedback.Failed(message)))
                        }
                    }
                }
                commandErrorChannel.send(message)
            } finally {
                pendingDecisionIds.remove(decision.id)
                _uiState.update {
                    it.copy(
                        decidingDecisionIds = it.decidingDecisionIds - decision.id,
                        decidingOptionByDecisionId = it.decidingOptionByDecisionId - decision.id
                    )
                }
            }
        }
    }

    private fun removeDecisionOptimistically(decisionId: String) {
        _uiState.update { st ->
            val next = st.snapshot.decisions?.filterNot { it.id == decisionId }
            val updated = st.copy(snapshot = st.snapshot.copy(decisions = next))
            vault.saveSnapshotCache(updated.snapshot)
            updated
        }
    }

    private fun setTemporaryDecisionFeedback(decisionId: String, feedback: DecisionCardFeedback) {
        feedbackJobs.remove(decisionId)?.cancel()
        _uiState.update { it.copy(decisionFeedback = it.decisionFeedback + (decisionId to feedback)) }
        feedbackJobs[decisionId] = viewModelScope.launch {
            delay(2_500L)
            feedbackJobs.remove(decisionId)
            _uiState.update { it.copy(decisionFeedback = it.decisionFeedback - decisionId) }
        }
    }

    private fun launchDesktopCommand(failure: String, action: suspend () -> Unit) {
        viewModelScope.launch {
            try {
                action()
            } catch (e: CancellationException) {
                throw e
            } catch (e: DesktopBridgeException) {
                commandErrorChannel.send(e.message ?: failure)
            } catch (_: Exception) {
                commandErrorChannel.send(failure)
            }
        }
    }

    private fun openLiveSocket(desktop: PairedDesktopInfo) {
        reconnectJob?.cancel()
        bridge.connectWebSocket(
            desktop = desktop,
            onEvent = { env -> handleWsEnvelope(env) },
            onDisconnect = {
                val current = _uiState.value.pairedDesktop ?: return@connectWebSocket
                _uiState.update { it.copy(connectionState = BridgeConnectionState.Offline(current.hostName)) }
                scheduleReconnect()
            }
        )
    }

    private fun handleWsEnvelope(env: MobileWsEnvelope) {
        when (env.type) {
            "snapshot" -> env.snapshot?.let { snap ->
                _uiState.update {
                    it.copy(
                        snapshot = mergeWithLocalStandalone(it.snapshot, snap),
                        desktopCapabilities = env.capabilities?.toSet() ?: it.desktopCapabilities
                    )
                }
                vault.saveSnapshotCache(_uiState.value.snapshot)
            }
            "message_delta" -> {
                val botId = env.botId ?: return
                val msgId = env.messageId ?: return
                setTyping(botId, true)
                appendOrUpdateMessage(
                    botId,
                    SyncedMessage(
                        id = msgId,
                        botId = botId,
                        accountId = env.accountId.orEmpty(),
                        role = "bot",
                        text = env.text.orEmpty(),
                        createdAt = System.currentTimeMillis().toDouble(),
                        tools = env.tools,
                        media = env.media
                    )
                )
            }
            "message" -> {
                val botId = env.botId ?: return
                val msg = env.message ?: return
                setTyping(botId, false)
                appendOrUpdateMessage(botId, msg)
                vault.saveSnapshotCache(_uiState.value.snapshot)
            }
            "typing" -> {
                val botId = env.botId ?: return
                env.isTyping?.let { setTyping(botId, it) }
            }
            "status" -> {
                val accId = env.accountId ?: return
                val st = env.status ?: return
                _uiState.update { state ->
                    val existing = state.snapshot.accounts[accId] ?: return@update state
                    val map = state.snapshot.accounts.toMutableMap()
                    map[accId] = existing.copy(status = st, statusDetail = env.detail)
                    state.copy(snapshot = state.snapshot.copy(accounts = map))
                }
            }
            "approvals" -> {
                val accId = env.accountId ?: return
                val pending = env.pending ?: return
                _uiState.update { state ->
                    val map = state.snapshot.approvals.toMutableMap()
                    map[accId] = pending
                    state.copy(snapshot = state.snapshot.copy(approvals = map))
                }
            }
            "decisions" -> {
                val decisions = env.decisions ?: return
                _uiState.update { state ->
                    state.copy(snapshot = state.snapshot.copy(decisions = decisions))
                }
            }
        }
    }

    private fun mergeWithLocalStandalone(
        current: WorkspaceSnapshot,
        desktop: WorkspaceSnapshot
    ): WorkspaceSnapshot {
        val incoming = carryDirectAwayMessages(current, desktop.carryingLocalRelayMessages(current))
        val incomingIds = incoming.bots.mapTo(hashSetOf()) { it.id }
        val localOnly = current.bots.filter {
            (it.isStandaloneWeb || it.id.startsWith("bot_and_")) && it.id !in incomingIds &&
                !isDuplicateStandaloneHermes(it, incoming)
        }
        dropDuplicateHermesCredentials(current, incoming)
        if (localOnly.isEmpty()) return incoming
        val groups = if (incoming.groups.isNotEmpty()) incoming.groups else listOf(SyncedGroup("grp_standalone", "个人智能体"))
        val fallbackGroupId = groups.first().id
        val groupIds = groups.mapTo(hashSetOf()) { it.id }
        val accounts = incoming.accounts.toMutableMap()
        val messages = incoming.messages.toMutableMap()
        val extraBots = localOnly.map { bot ->
            current.accounts[bot.activeAccountId]?.let { accounts[bot.activeAccountId] = it }
            current.messages[bot.id]?.let { messages[bot.id] = it }
            if (bot.groupId in groupIds) bot else bot.copy(groupId = fallbackGroupId)
        }
        return incoming.copy(
            groups = groups,
            accounts = accounts,
            bots = incoming.bots + extraBots,
            messages = messages
        )
    }

    /**
     * Keeps messages exchanged directly (desktop away) until the desktop's snapshot contains them,
     * matched by role and text since the two sides use different ids.
     */
    private fun carryDirectAwayMessages(current: WorkspaceSnapshot, incoming: WorkspaceSnapshot): WorkspaceSnapshot {
        if (directAwaySyncBots.isEmpty()) return incoming
        val messages = incoming.messages.toMutableMap()
        val stillPending = mutableSetOf<String>()
        for (botId in directAwaySyncBots) {
            if (incoming.bots.none { it.id == botId }) continue
            val received = incoming.messages[botId].orEmpty()
            val ids = received.mapTo(hashSetOf()) { it.id }
            val keys = received.mapTo(hashSetOf()) { "${it.role}|${it.text.trim()}" }
            val missing = current.messages[botId].orEmpty().filter {
                !it.isLocalRelayMessage && it.id !in ids && "${it.role}|${it.text.trim()}" !in keys && it.text.isNotEmpty()
            }
            if (missing.isNotEmpty()) {
                messages[botId] = (received + missing).sortedBy { it.createdAt }
                stillPending.add(botId)
            }
        }
        directAwaySyncBots.retainAll(stillPending)
        return incoming.copy(messages = messages)
    }

    /** The desktop Hermes bot whose synced direct credential points at this server. */
    private fun desktopHermesBot(baseUrl: String, snapshot: WorkspaceSnapshot, creds: List<DirectHermesCredential>): SyncedBot? {
        val target = DirectHermesClient.normalizeBaseUrl(baseUrl).lowercase()
        return snapshot.bots.firstOrNull { bot ->
            if (bot.platformId != PlatformId.HERMES || bot.id.startsWith("bot_and_")) return@firstOrNull false
            val cred = creds.firstOrNull { it.accountId == bot.activeAccountId } ?: return@firstOrNull false
            DirectHermesClient.normalizeBaseUrl(cred.baseUrl).lowercase() == target
        }
    }

    /** A phone-added Hermes bot for a server the desktop's bot already covers is the same agent twice. */
    private fun isDuplicateStandaloneHermes(bot: SyncedBot, incoming: WorkspaceSnapshot): Boolean {
        if (bot.platformId != PlatformId.HERMES || !bot.id.startsWith("bot_and_")) return false
        val creds = _uiState.value.directHermesCredentials
        val cred = creds.firstOrNull { it.botId == bot.id || it.accountId == bot.activeAccountId } ?: return false
        return desktopHermesBot(cred.baseUrl, incoming, creds) != null
    }

    /** Drops the phone copy's credential; its chats stay on the Hermes server. */
    private fun dropDuplicateHermesCredentials(current: WorkspaceSnapshot, incoming: WorkspaceSnapshot) {
        val duplicates = current.bots.filter { isDuplicateStandaloneHermes(it, incoming) }
        if (duplicates.isEmpty()) return
        val remaining = _uiState.value.directHermesCredentials.filterNot { cred ->
            duplicates.any { it.id == cred.botId || it.activeAccountId == cred.accountId }
        }
        vault.saveDirectHermesCredentials(remaining)
        _uiState.update { it.copy(directHermesCredentials = remaining) }
    }

    private fun mergeDirectCreds(incoming: List<DirectHermesCredential>): List<DirectHermesCredential> {
        if (incoming.isEmpty()) return _uiState.value.directHermesCredentials
        val map = _uiState.value.directHermesCredentials.associateBy { it.accountId }.toMutableMap()
        incoming.forEach { map[it.accountId] = it }
        val merged = map.values.toList()
        vault.saveDirectHermesCredentials(merged)
        return merged
    }

    private fun appendOrUpdateMessage(botId: String, msg: SyncedMessage) {
        _uiState.update { st ->
            val list = st.snapshot.messages[botId].orEmpty().toMutableList()
            val idx = list.indexOfFirst { it.id == msg.id }
            if (idx >= 0) list[idx] = msg else list.add(msg)
            val map = st.snapshot.messages.toMutableMap().apply { put(botId, list) }
            st.copy(snapshot = st.snapshot.copy(messages = map))
        }
    }

    private fun markDelivery(botId: String, messageId: String, delivery: String, error: String?) {
        _uiState.update { st ->
            val list = st.snapshot.messages[botId].orEmpty().map {
                if (it.id == messageId) it.copy(delivery = delivery, error = error) else it
            }
            val map = st.snapshot.messages.toMutableMap().apply { put(botId, list) }
            st.copy(snapshot = st.snapshot.copy(messages = map))
        }
    }

    private fun updateLocalRelayMessage(botId: String, messageId: String, change: (SyncedMessage) -> SyncedMessage?) {
        _uiState.update { state ->
            val list = state.snapshot.messages[botId] ?: return@update state
            val updated = list.mapNotNull { message ->
                if (message.id == messageId && message.isLocalRelayMessage) change(message) else message
            }
            state.copy(snapshot = state.snapshot.copy(messages = state.snapshot.messages + (botId to updated)))
        }
    }

    private fun setTyping(botId: String, typing: Boolean) {
        _uiState.update { st ->
            val map = st.typingByBotId.toMutableMap().apply { put(botId, typing) }
            st.copy(typingByBotId = map)
        }
    }

    private fun updateBotSession(botId: String, sessionId: String?) {
        if (sessionId.isNullOrBlank()) return
        _uiState.update { st ->
            val bots = st.snapshot.bots.map {
                if (it.id == botId) it.copy(activeSessionId = sessionId) else it
            }
            st.copy(snapshot = st.snapshot.copy(bots = bots))
        }
    }

    override fun onCleared() {
        bridge.disconnectWebSocket()
        super.onCleared()
    }
}
