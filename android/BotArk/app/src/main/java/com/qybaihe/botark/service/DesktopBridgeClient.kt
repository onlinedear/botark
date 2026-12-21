package com.qybaihe.botark.service

import android.os.Build
import com.qybaihe.botark.model.CreateRoomApiResponse
import com.qybaihe.botark.model.CreateRoomRequest
import com.qybaihe.botark.model.DecideDecisionApiResponse
import com.qybaihe.botark.model.DecideDecisionRequest
import com.qybaihe.botark.model.DirectHermesCredential
import com.qybaihe.botark.model.MobileOutboundAttachment
import com.qybaihe.botark.model.MobileWsEnvelope
import com.qybaihe.botark.model.PairApiResponse
import com.qybaihe.botark.model.PairedDesktopInfo
import com.qybaihe.botark.model.PairingPayload
import com.qybaihe.botark.model.PlatformId
import com.qybaihe.botark.model.SnapshotFetchResult
import com.qybaihe.botark.model.WorkspaceSnapshot
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.TimeUnit

class DesktopBridgeException(message: String, val unauthorized: Boolean = false) : Exception(message)

@Serializable
private data class PairRequestBody(
    val pairToken: String,
    val deviceName: String,
    val deviceModel: String
)

@Serializable
private data class SendMessageBody(
    val text: String,
    val clientMessageId: String,
    val attachments: List<MobileOutboundAttachment>? = null
)

@Serializable
private data class ApprovalDecisionBody(
    val platformId: String,
    val decision: String
)

@Serializable
private data class SnapshotApiResponse(
    val ok: Boolean = false,
    val snapshot: WorkspaceSnapshot? = null,
    val capabilities: List<String>? = null
)

@Serializable
private data class DesktopCommandResponse(val messageId: String? = null, val message: String? = null)

@Serializable
private data class OpenClawProvisionBody(val accountId: String, val deviceId: String, val action: String)

@Serializable
data class OpenClawProvisionResponse(
    val ok: Boolean = false,
    val message: String? = null,
    val action: String? = null,
    val gatewayUrl: String? = null,
    val bootstrapToken: String? = null,
    val expiresAtMs: Double? = null,
    val approved: Boolean? = null
)

class DesktopBridgeClient internal constructor(private val client: OkHttpClient) {
    constructor() : this(
        OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .pingInterval(20, TimeUnit.SECONDS)
            .build()
    )

    companion object {
        /**
         * Advertised to the desktop:
         * - `orca-platform-v1`: this build can decode Orca bots/accounts/room members.
         * - `acp-platform-v1`: decodes "kiro" and "claude-code" (ACP agents on the desktop;
         *   the phone relays messages and approval decisions).
         * - `openclaw-platform-v1`: decodes "openclaw" bots, relayed the same way.
         * - `room-create-v1`: this build can create collaboration rooms when the
         *   desktop echoes the capability back.
         * - `decisions-v1`: this build renders unified Decision Inbox quick replies
         *   when the desktop echoes `decisions-v1`; older desktops use legacy approvals.
         */
        const val CAPS_QUERY = "caps=orca-platform-v1,acp-platform-v1,openclaw-platform-v1,room-create-v1,decisions-v1"

        /**
         * A pairing host is a bare LAN/Tailscale IP (reached as `http://<ip>:<port>`) or a full
         * `https://` relay origin advertised by the desktop, which carries its own port.
         */
        fun isRelayOrigin(host: String): Boolean = host.lowercase().startsWith("https://")

        fun origin(host: String, port: Int): String =
            if (isRelayOrigin(host)) host.trimEnd('/') else "http://$host:$port"

        fun wsOrigin(host: String, port: Int): String =
            if (isRelayOrigin(host)) "wss://" + host.trimEnd('/').substring("https://".length) else "ws://$host:$port"

        /** Human-readable endpoint for settings screens. */
        fun displayEndpoint(host: String, port: Int): String =
            if (isRelayOrigin(host)) host else "$host:$port"
    }

    private val json = Json { ignoreUnknownKeys = true }
    private val jsonMedia = "application/json; charset=utf-8".toMediaType()

    private val probeClient = OkHttpClient.Builder()
        .connectTimeout(2500, TimeUnit.MILLISECONDS)
        .readTimeout(2500, TimeUnit.MILLISECONDS)
        .build()

    /**
     * A LAN host answers in milliseconds; an https relay goes phone -> server -> SSH tunnel ->
     * computer and back, which takes 1-13 s from China to a US server.
     */
    private val relayProbeClient = probeClient.newBuilder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .build()

    /** The desktop talks to the OpenClaw gateway on our behalf, which can take a while. */
    private val provisionClient = client.newBuilder().readTimeout(60, TimeUnit.SECONDS).build()

    @Volatile
    private var activeSocket: WebSocket? = null

    /**
     * Probes all LAN / Hotspot / Tailscale IPs in parallel and returns the first healthy host.
     */
    suspend fun probeBestHost(hosts: List<String>, port: Int): String? = coroutineScope {
        val candidates = hosts.distinct()
        val deferred = candidates.map { host ->
            async(Dispatchers.IO) {
                val req = Request.Builder()
                    .url("${origin(host, port)}/api/mobile/v1/ping")
                    .get()
                    .build()
                runCatching {
                    (if (isRelayOrigin(host)) relayProbeClient else probeClient).newCall(req).execute().use { resp ->
                        if (!resp.isSuccessful) return@use null
                        val body = resp.body?.string().orEmpty()
                        val obj = json.decodeFromString<JsonObject>(body)
                        if (obj["ok"]?.jsonPrimitive?.booleanOrNull == true) host else null
                    }
                }.getOrNull()
            }
        }
        deferred.awaitAll().firstOrNull { it != null }
    }

    internal fun pairUrl(host: String, port: Int): String =
        "${origin(host, port)}/api/mobile/v1/pair?$CAPS_QUERY"

    internal fun snapshotUrl(desktop: PairedDesktopInfo): String =
        "${origin(desktop.activeHost, desktop.port)}/api/mobile/v1/snapshot?$CAPS_QUERY"

    internal fun webSocketUrl(desktop: PairedDesktopInfo): String =
        "${wsOrigin(desktop.activeHost, desktop.port)}/api/mobile/v1/ws?token=${desktop.deviceToken}&$CAPS_QUERY"

    internal fun createRoomUrl(desktop: PairedDesktopInfo): String =
        "${origin(desktop.activeHost, desktop.port)}/api/mobile/v1/rooms"

    internal fun decisionUrl(desktop: PairedDesktopInfo, decisionId: String): String =
        commandUrl(desktop, "decisions", decisionId, "decide").toString()

    suspend fun pair(
        payload: PairingPayload
    ): Triple<PairedDesktopInfo, WorkspaceSnapshot, List<DirectHermesCredential>> = withContext(Dispatchers.IO) {
        val activeHost = probeBestHost(payload.hosts, payload.port)
            ?: throw DesktopBridgeException(
                "无法连接电脑端（${payload.hosts.joinToString(", ")}），请确认在同一 Wi-Fi / Tailscale 下"
            )

        val deviceName = "${Build.MANUFACTURER.replaceFirstChar { it.uppercase() }} ${Build.MODEL}".trim()
        val bodyJson = json.encodeToString(
            PairRequestBody(
                pairToken = payload.token,
                deviceName = deviceName.ifBlank { "Android" },
                deviceModel = "Android ${Build.VERSION.RELEASE}"
            )
        )

        val req = Request.Builder()
            .url(pairUrl(activeHost, payload.port))
            .post(bodyJson.toRequestBody(jsonMedia))
            .build()

        val respBody = client.newCall(req).execute().use { resp ->
            val raw = resp.body?.string().orEmpty()
            val parsed = runCatching { json.decodeFromString<PairApiResponse>(raw) }.getOrNull()
                ?: throw DesktopBridgeException("电脑端返回数据无效（HTTP ${resp.code}）")
            if (!resp.isSuccessful || !parsed.ok || parsed.deviceId.isNullOrBlank() || parsed.deviceToken.isNullOrBlank()) {
                throw DesktopBridgeException(parsed.message ?: "配对失败（HTTP ${resp.code}）")
            }
            parsed
        }

        val directCreds = respBody.directCredentialsEnc?.takeIf { it.isNotBlank() }?.let { enc ->
            runCatching {
                val plain = SyncCrypto.decryptAesGcmCombined(enc, payload.key).toString(Charsets.UTF_8)
                json.decodeFromString<List<DirectHermesCredential>>(plain)
            }.getOrDefault(emptyList())
        } ?: emptyList()

        val info = PairedDesktopInfo(
            deviceId = respBody.deviceId!!,
            deviceToken = respBody.deviceToken!!,
            hostName = respBody.hostName ?: payload.name,
            activeHost = activeHost,
            candidateHosts = payload.hosts,
            port = payload.port,
            fingerprint = respBody.fp ?: payload.fp,
            pairedAtMs = System.currentTimeMillis().toDouble(),
            serverCapabilities = respBody.capabilities
        )
        Triple(info, respBody.snapshot ?: WorkspaceSnapshot.EMPTY, directCreds)
    }

    suspend fun fetchSnapshot(desktop: PairedDesktopInfo): WorkspaceSnapshot =
        fetchSnapshotState(desktop).snapshot

    suspend fun fetchSnapshotState(desktop: PairedDesktopInfo): SnapshotFetchResult = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(snapshotUrl(desktop))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .get()
            .build()

        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException("设备授权已失效，请重新扫码", unauthorized = true)
            if (!resp.isSuccessful) throw DesktopBridgeException("同步失败（HTTP ${resp.code}）")
            val raw = resp.body?.string().orEmpty()
            val parsed = json.decodeFromString<SnapshotApiResponse>(raw)
            SnapshotFetchResult(
                snapshot = parsed.snapshot ?: WorkspaceSnapshot.EMPTY,
                capabilities = parsed.capabilities.orEmpty()
            )
        }
    }

    suspend fun sendMessage(
        desktop: PairedDesktopInfo,
        botId: String,
        text: String,
        clientMessageId: String,
        attachments: List<MobileOutboundAttachment> = emptyList()
    ): String? {
        val body = json.encodeToString(
            SendMessageBody(
                text = text,
                clientMessageId = clientMessageId,
                attachments = attachments.takeIf { it.isNotEmpty() }
            )
        )
        return postCommand(desktop, "bots", botId, "send", failure = "发送失败", body = body.toRequestBody(jsonMedia))?.messageId
    }

    suspend fun stopGeneration(desktop: PairedDesktopInfo, botId: String) {
        postCommand(desktop, "bots", botId, "stop", failure = "停止生成失败")
    }

    suspend fun startNewSession(desktop: PairedDesktopInfo, botId: String) {
        postCommand(desktop, "bots", botId, "new-session", failure = "新建会话失败")
    }

    suspend fun sendRoomMessage(
        desktop: PairedDesktopInfo,
        roomId: String,
        text: String,
        clientMessageId: String
    ): String? {
        val body = json.encodeToString(
            SendMessageBody(text = text, clientMessageId = clientMessageId)
        )
        return postCommand(desktop, "rooms", roomId, "send", failure = "发送失败", body = body.toRequestBody(jsonMedia))?.messageId
    }

    suspend fun stopRoom(desktop: PairedDesktopInfo, roomId: String) {
        postCommand(desktop, "rooms", roomId, "stop", failure = "停止协作失败")
    }

    suspend fun createRoom(
        desktop: PairedDesktopInfo,
        request: CreateRoomRequest
    ): CreateRoomApiResponse = withContext(Dispatchers.IO) {
        val body = json.encodeToString(request).toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url(createRoomUrl(desktop))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .post(body)
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException("授权已失效", unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<CreateRoomApiResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful || payload == null || !payload.ok || payload.roomId.isNullOrBlank()) {
                throw DesktopBridgeException(payload?.message ?: "创建协作群失败（HTTP ${resp.code}）")
            }
            payload
        }
    }

    suspend fun decideApproval(
        desktop: PairedDesktopInfo,
        accountId: String,
        platformId: PlatformId,
        approvalId: String,
        decision: String
    ) {
        val body = json.encodeToString(ApprovalDecisionBody(platformId.wireId, decision))
        postCommand(
            desktop, "approvals", accountId, approvalId,
            failure = "审批提交失败", body = body.toRequestBody(jsonMedia)
        )
    }

    /**
     * Asks the desktop to set up direct OpenClaw access for one of its accounts: `setup` returns a
     * short-lived bootstrap token, `approve` approves this phone's pending gateway pairing (matched
     * by its gateway device id).
     */
    suspend fun provisionOpenClaw(
        desktop: PairedDesktopInfo,
        accountId: String,
        deviceId: String,
        action: String
    ): OpenClawProvisionResponse = withContext(Dispatchers.IO) {
        val body = json.encodeToString(OpenClawProvisionBody(accountId, deviceId, action)).toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url(commandUrl(desktop, "openclaw", "provision"))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .post(body)
            .build()
        provisionClient.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException("授权已失效", unauthorized = true)
            val parsed = runCatching {
                json.decodeFromString<OpenClawProvisionResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful || parsed?.ok != true) {
                throw DesktopBridgeException(parsed?.message ?: "电脑端代配 OpenClaw 失败（HTTP ${resp.code}）")
            }
            parsed
        }
    }

    /** Asks the desktop to reload a bot's history (after the phone talked to its gateway directly). */
    suspend fun refreshHistory(desktop: PairedDesktopInfo, botId: String): Boolean =
        runCatching { postCommand(desktop, "bots", botId, "refresh-history", failure = "刷新历史失败") }.isSuccess

    internal fun commandUrl(desktop: PairedDesktopInfo, vararg path: String): HttpUrl {
        val base = origin(desktop.activeHost, desktop.port).toHttpUrl()
        return base.newBuilder()
            .addPathSegments("api/mobile/v1")
            .apply { path.forEach { addPathSegment(it) } }
            .build()
    }

    suspend fun decideDecision(
        desktop: PairedDesktopInfo,
        decisionId: String,
        optionId: String,
        clientRequestId: String
    ): DecideDecisionApiResponse = withContext(Dispatchers.IO) {
        val body = json.encodeToString(DecideDecisionRequest(optionId, clientRequestId))
            .toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url(decisionUrl(desktop, decisionId))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .post(body)
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException("设备授权已失效，请重新扫码", unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<DecideDecisionApiResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful || payload == null || !payload.ok) {
                throw DesktopBridgeException(payload?.message ?: "决策提交失败（HTTP ${resp.code}）")
            }
            payload
        }
    }

    private suspend fun postCommand(
        desktop: PairedDesktopInfo,
        vararg path: String,
        failure: String,
        body: RequestBody = ByteArray(0).toRequestBody()
    ) = withContext(Dispatchers.IO) {
        val url = commandUrl(desktop, *path)
        val req = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .post(body)
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException("授权已失效", unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<DesktopCommandResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful) throw DesktopBridgeException(payload?.message ?: "$failure（HTTP ${resp.code}）")
            payload
        }
    }

    fun connectWebSocket(
        desktop: PairedDesktopInfo,
        onEvent: (MobileWsEnvelope) -> Unit,
        onDisconnect: () -> Unit
    ) {
        disconnectWebSocket()
        val req = Request.Builder()
            .url(webSocketUrl(desktop))
            .build()
        activeSocket = client.newWebSocket(req, object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                runCatching { json.decodeFromString<MobileWsEnvelope>(text) }
                    .onSuccess(onEvent)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (activeSocket === webSocket) {
                    activeSocket = null
                    onDisconnect()
                }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (activeSocket === webSocket) {
                    activeSocket = null
                    onDisconnect()
                }
            }
        })
    }

    fun disconnectWebSocket() {
        activeSocket?.close(1000, "client_disconnect")
        activeSocket = null
    }
}
