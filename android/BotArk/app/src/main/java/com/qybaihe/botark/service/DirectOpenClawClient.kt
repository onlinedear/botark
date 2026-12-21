package com.qybaihe.botark.service

import com.qybaihe.botark.model.SyncedApproval
import com.qybaihe.botark.model.SyncedToolCall
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.bouncycastle.crypto.params.Ed25519PrivateKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import java.net.URI
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import kotlin.coroutines.coroutineContext

/**
 * An OpenClaw setup code (`openclaw qr`): base64url JSON `{ url, bootstrapToken, expiresAtMs }`.
 * The bootstrap token is a short-lived, single-device bearer credential, not the gateway token.
 */
data class OpenClawSetupCode(
    val url: String,
    val bootstrapToken: String,
    val expiresAtMs: Double?
) {
    /** True once [expiresAtMs] is in the past. Android convenience; Swift's `parse` ignores expiry. */
    fun isExpired(nowMs: Long = System.currentTimeMillis()): Boolean {
        val exp = expiresAtMs ?: return false
        return exp <= nowMs.toDouble()
    }

    companion object {
        private val json = Json { ignoreUnknownKeys = true }

        fun parse(raw: String): OpenClawSetupCode? {
            var s = raw.trim()
            if (s.startsWith("oc-pair")) {
                val idx = s.indexOf("://")
                if (idx >= 0) s = s.substring(idx + 3)
            }
            if (s.isEmpty() || s.contains(" ")) return null
            var b64 = s.replace("-", "+").replace("_", "/")
            while (b64.length % 4 != 0) b64 += "="
            val data = runCatching { Base64.getDecoder().decode(b64) }.getOrNull() ?: return null
            val obj = runCatching { json.parseToJsonElement(data.toString(Charsets.UTF_8)).jsonObject }.getOrNull()
                ?: return null
            val url = obj["url"]?.jsonPrimitive?.contentOrNull ?: return null
            val token = obj["bootstrapToken"]?.jsonPrimitive?.contentOrNull
            if (token.isNullOrEmpty()) return null
            if (!DirectOpenClawClient.isAcceptableGatewayUrl(url)) return null
            val expires = obj["expiresAtMs"]?.jsonPrimitive?.contentOrNull?.toDoubleOrNull()
            return OpenClawSetupCode(url = url, bootstrapToken = token, expiresAtMs = expires)
        }
    }
}

/** Errors surfaced by [DirectOpenClawClient]; mirrors Swift's `DirectOpenClawError`. */
sealed class DirectOpenClawException(message: String) : Exception(message) {
    class InvalidUrl(val url: String) :
        DirectOpenClawException("OpenClaw 网关地址无效：$url（需要 wss://，局域网内可用 ws://）")

    class PairingRequired(val requestId: String?) : DirectOpenClawException(
        if (requestId != null) "等待网关批准这台手机。在网关上运行：openclaw devices approve $requestId"
        else "等待网关批准这台手机。在网关上运行 openclaw devices list 查看请求"
    )

    class Rejected(val code: String, val reason: String) :
        DirectOpenClawException("OpenClaw: $reason")

    class Closed(val reason: String) : DirectOpenClawException(
        if (reason.isEmpty()) "OpenClaw 网关断开了连接" else "OpenClaw: $reason"
    )

    object Timeout : DirectOpenClawException("OpenClaw 网关没有及时响应")

    val isClosed: Boolean get() = this is Closed
}

/**
 * Credential for one phone-side OpenClaw bot. The device's own Ed25519 key lives
 * separately (see [OpenClawDeviceIdentity]); this holds the gateway's grant for it.
 */
@Serializable
data class DirectOpenClawCredential(
    val accountId: String,
    val botId: String,
    val botName: String,
    val gatewayUrl: String,
    /** Issued by the gateway after pairing; the reusable credential for reconnects. */
    val deviceToken: String? = null,
    /** Shared gateway token, only kept until the first device token is issued. */
    val sharedToken: String? = null,
    /** Setup-code bootstrap token, only kept until the first device token is issued. */
    val bootstrapToken: String? = null,
    val sessionKey: String,
    /** Set up by the paired desktop for one of its own OpenClaw bots. */
    val viaDesktop: Boolean? = null
) {
    val isViaDesktop: Boolean get() = viaDesktop == true
}

/**
 * Persistence for this phone's single gateway device key (one raw 32-byte Ed25519 seed,
 * shared by every OpenClaw bot). The ViewModel supplies an implementation (e.g. backed by
 * the encrypted keystore vault).
 */
interface OpenClawKeyStore {
    /** The stored raw 32-byte Ed25519 private seed, or null if none has been created yet. */
    fun loadDeviceKey(): ByteArray?

    /** Persist the raw 32-byte Ed25519 private seed. */
    fun saveDeviceKey(seed: ByteArray)
}

/**
 * This phone's gateway device identity: one Ed25519 key, shared by every OpenClaw bot.
 * Public key and signatures are base64url without padding; [deviceId] is the lowercase
 * hex SHA-256 of the raw 32-byte public key, the id the gateway derives too.
 */
class OpenClawDeviceIdentity private constructor(
    private val privateKey: Ed25519PrivateKeyParameters
) {
    /** Raw 32-byte Ed25519 public key. */
    val publicKeyRaw: ByteArray get() = privateKey.generatePublicKey().encoded

    val publicKeyBase64Url: String get() = DirectOpenClawClient.base64Url(publicKeyRaw)

    /** `sha256(raw public key)` as lowercase hex. */
    val deviceId: String
        get() = MessageDigest.getInstance("SHA-256").digest(publicKeyRaw)
            .joinToString("") { "%02x".format(it) }

    fun sign(message: ByteArray): ByteArray {
        val signer = Ed25519Signer()
        signer.init(true, privateKey)
        signer.update(message, 0, message.size)
        return signer.generateSignature()
    }

    companion object {
        /** Loads the persisted device key, creating and saving a new one on first use. */
        fun load(store: OpenClawKeyStore): OpenClawDeviceIdentity {
            val raw = store.loadDeviceKey()
            if (raw != null && raw.size == 32) {
                return OpenClawDeviceIdentity(Ed25519PrivateKeyParameters(raw, 0))
            }
            val key = Ed25519PrivateKeyParameters(SecureRandom())
            store.saveDeviceKey(key.encoded)
            return OpenClawDeviceIdentity(key)
        }

        /** Builds an identity from a fixed raw 32-byte seed (tests / deterministic use). */
        fun fromRawPrivateKey(seed: ByteArray): OpenClawDeviceIdentity {
            require(seed.size == 32) { "Ed25519 seed must be 32 bytes" }
            return OpenClawDeviceIdentity(Ed25519PrivateKeyParameters(seed, 0))
        }
    }
}

/** Handshake result; the gateway reissues a device token on every hello. */
data class OpenClawHelloResult(val deviceToken: String?, val serverVersion: String?)

/** Final result of one streamed chat turn. */
data class DirectOpenClawStreamResult(
    val messageId: String,
    val finalText: String,
    val tools: List<SyncedToolCall>,
    val deviceToken: String?
)

/**
 * Direct phone -> OpenClaw Gateway client (Gateway WS protocol v4, signed device identity).
 * Used for phone-side OpenClaw bots so they work while the computer is off.
 *
 * Port of iOS `DirectOpenClawClient`. Differences from Swift are documented inline and in
 * the handoff report.
 */
class DirectOpenClawClient(
    private val keyStore: OpenClawKeyStore,
    private val appVersion: String = "0",
    httpClient: OkHttpClient? = null
) {
    private val json = Json { ignoreUnknownKeys = true }

    private val client: OkHttpClient = httpClient ?: OkHttpClient.Builder()
        .connectTimeout(30, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.SECONDS)
        .pingInterval(20, TimeUnit.SECONDS)
        .build()

    /** Live socket per account while a turn runs, so approvals can be resolved on it. */
    private val liveConnections = ConcurrentHashMap<String, Connection>()

    companion object {
        /** Android client id. The signed payload format otherwise matches Swift. */
        const val CLIENT_ID = "openclaw-android"
        const val CLIENT_MODE = "ui"
        val SCOPES = listOf("operator.read", "operator.write", "operator.approvals")

        /** Platform tuple carried in the signed device-auth payload (Swift sends "ios"/"iphone"). */
        const val PLATFORM = "android"
        const val DEVICE_FAMILY = "Phone"

        fun base64Url(data: ByteArray): String =
            Base64.getUrlEncoder().withoutPadding().encodeToString(data)

        /**
         * `wss://` anywhere; plain `ws://` only for loopback or private LAN hosts, because the
         * token and session traffic would otherwise cross the internet in clear text.
         */
        fun isAcceptableGatewayUrl(raw: String): Boolean {
            val uri = runCatching { URI(raw.trim()) }.getOrNull() ?: return false
            val scheme = uri.scheme?.lowercase() ?: return false
            var host = uri.host?.lowercase() ?: return false
            if (host.isEmpty()) return false
            if (host.startsWith("[") && host.endsWith("]")) host = host.substring(1, host.length - 1)
            if (scheme == "wss") return true
            if (scheme != "ws") return false
            if (host == "localhost" || host == "127.0.0.1" || host == "::1" || host.endsWith(".local")) return true
            val parts = host.split(".").mapNotNull { it.toIntOrNull() }
            if (parts.size != 4) return false
            return parts[0] == 10 ||
                (parts[0] == 192 && parts[1] == 168) ||
                (parts[0] == 172 && parts[1] in 16..31)
        }

        fun normalizeGatewayUrl(raw: String): String {
            var s = raw.trim()
            if (s.startsWith("https://")) s = "wss://" + s.substring(8)
            if (s.startsWith("http://")) s = "ws://" + s.substring(7)
            if (!s.contains("://")) s = "wss://$s"
            while (s.endsWith("/")) s = s.dropLast(1)
            return s
        }

        /** The v3 device-auth payload the gateway verifies (`buildDeviceAuthPayloadV3`). */
        fun deviceAuthPayload(
            deviceId: String,
            role: String,
            signedAtMs: Long,
            token: String?,
            nonce: String
        ): String = listOf(
            "v3",
            deviceId,
            CLIENT_ID,
            CLIENT_MODE,
            role,
            SCOPES.joinToString(","),
            signedAtMs.toString(),
            token ?: "",
            nonce,
            PLATFORM,
            DEVICE_FAMILY.lowercase()
        ).joinToString("|")

        /** Phone decision id -> gateway wire decision. */
        fun decisionToWire(decision: String): String = when (decision) {
            "allow_once" -> "allow-once"
            "allow_always", "allow_session" -> "allow-always"
            else -> "deny"
        }

        internal fun textOf(message: JsonElement?): String {
            val obj = message as? JsonObject ?: return ""
            obj["text"]?.jsonPrimitive?.contentOrNull?.let { return it }
            val parts = obj["content"] as? kotlinx.serialization.json.JsonArray ?: return ""
            return parts.joinToString("") { part ->
                val p = part as? JsonObject ?: return@joinToString ""
                if (p["type"]?.jsonPrimitive?.contentOrNull == "text") {
                    p["text"]?.jsonPrimitive?.contentOrNull.orEmpty()
                } else ""
            }
        }

        /** Maps `exec.approval.requested` to the phone's approval card (ACP-style buttons). */
        internal fun approvalFrom(payload: JsonObject, runId: String): SyncedApproval? {
            val id = payload["id"]?.jsonPrimitive?.contentOrNull ?: return null
            val request = payload["request"] as? JsonObject ?: JsonObject(emptyMap())
            val reqRun = request["runId"]?.jsonPrimitive?.contentOrNull
            if (reqRun != null && reqRun != runId) return null
            val command = request["command"]?.jsonPrimitive?.contentOrNull.orEmpty()
            val allowed = (request["allowedDecisions"] as? kotlinx.serialization.json.JsonArray)
                ?.mapNotNull { it.jsonPrimitive.contentOrNull }
                ?: listOf("allow-once", "allow-always", "deny")
            val options = allowed.mapNotNull { d ->
                when (d) {
                    "allow-once" -> "allow_once"
                    "allow-always" -> "allow_always"
                    "deny" -> "deny"
                    else -> null
                }
            }
            val detail = buildList {
                request["cwd"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotEmpty() }?.let { add(it) }
                request["warningText"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotEmpty() }?.let { add(it) }
            }
            return SyncedApproval(
                id = id,
                title = if (command.isEmpty()) "OpenClaw Command Approval" else "Allow command: $command",
                detail = detail.takeIf { it.isNotEmpty() }?.joinToString("\n"),
                approvalType = "acp_permission",
                host = request["host"]?.jsonPrimitive?.contentOrNull,
                decisionOptions = options
            )
        }
    }

    // MARK: - Connect

    /**
     * Opens a socket and completes the handshake. Throws [DirectOpenClawException.PairingRequired]
     * until the gateway owner approves this device (`openclaw devices approve <requestId>`).
     */
    suspend fun connect(credential: DirectOpenClawCredential): Pair<Connection, OpenClawHelloResult> =
        withContext(Dispatchers.IO) {
            if (!isAcceptableGatewayUrl(credential.gatewayUrl)) {
                throw DirectOpenClawException.InvalidUrl(credential.gatewayUrl)
            }
            val conn = Connection(json)
            val request = Request.Builder().url(credential.gatewayUrl).build()
            val socket = client.newWebSocket(request, conn.listener())
            conn.attach(socket)
            try {
                val challenge = conn.waitForEvent("connect.challenge", 15_000)
                val nonce = challenge["nonce"]?.jsonPrimitive?.contentOrNull
                val ts = challenge["ts"]?.jsonPrimitive?.longOrNull
                if (nonce == null || ts == null) {
                    throw DirectOpenClawException.Rejected("BAD_CHALLENGE", "malformed connect.challenge")
                }
                val identity = OpenClawDeviceIdentity.load(keyStore)
                val deviceId = identity.deviceId

                val signedToken: String?
                val authObj = buildJsonObject {
                    val dt = credential.deviceToken
                    val st = credential.sharedToken
                    val bt = credential.bootstrapToken
                    when {
                        !dt.isNullOrEmpty() -> {
                            put("deviceToken", dt); signedToken = dt
                        }
                        !st.isNullOrEmpty() -> {
                            put("token", st); signedToken = st
                        }
                        !bt.isNullOrEmpty() -> {
                            put("bootstrapToken", bt); signedToken = bt
                        }
                        else -> signedToken = null
                    }
                }

                val payload = deviceAuthPayload(deviceId, "operator", ts, signedToken, nonce)
                val signature = identity.sign(payload.toByteArray(Charsets.UTF_8))

                val params = buildJsonObject {
                    put("minProtocol", 4)
                    put("maxProtocol", 4)
                    putJsonObject("client") {
                        put("id", CLIENT_ID)
                        put("displayName", "Link (Android)")
                        put("version", appVersion)
                        put("platform", PLATFORM)
                        put("deviceFamily", DEVICE_FAMILY)
                        put("mode", CLIENT_MODE)
                    }
                    put("role", "operator")
                    putJsonArray("scopes") { SCOPES.forEach { add(it) } }
                    putJsonArray("caps") {
                        add("approvals"); add("exec-approvals"); add("chat-only-assistant-text")
                    }
                    put("auth", authObj)
                    put("locale", runCatching { Locale.getDefault().toLanguageTag() }.getOrDefault("en-US"))
                    put("userAgent", "Link-Android/$appVersion")
                    putJsonObject("device") {
                        put("id", deviceId)
                        put("publicKey", identity.publicKeyBase64Url)
                        put("signature", base64Url(signature))
                        put("signedAt", ts)
                        put("nonce", nonce)
                    }
                }

                val hello = conn.request("connect", params, 30_000)
                val authInfo = hello["auth"] as? JsonObject
                val server = hello["server"] as? JsonObject
                conn to OpenClawHelloResult(
                    deviceToken = authInfo?.get("deviceToken")?.jsonPrimitive?.contentOrNull,
                    serverVersion = server?.get("version")?.jsonPrimitive?.contentOrNull
                )
            } catch (e: Throwable) {
                conn.close()
                throw e
            }
        }

    /** Handshake only, to verify a new credential. Returns the issued device token. */
    suspend fun verify(credential: DirectOpenClawCredential): OpenClawHelloResult {
        val (conn, hello) = connect(credential)
        conn.close()
        return hello
    }

    // MARK: - Chat

    /**
     * Sends one message and streams the reply. `onDelta(messageId, text, tools)`;
     * `onApproval` gets the pending approvals of this turn (empty when cleared).
     */
    suspend fun streamChat(
        credential: DirectOpenClawCredential,
        text: String,
        onDelta: (messageId: String, partialText: String, tools: List<SyncedToolCall>) -> Unit,
        onApproval: (List<SyncedApproval>) -> Unit
    ): DirectOpenClawStreamResult = withContext(Dispatchers.IO) {
        val (conn, hello) = connect(credential)
        liveConnections[credential.accountId] = conn
        try {
            val ack = conn.request(
                "chat.send",
                buildJsonObject {
                    put("sessionKey", credential.sessionKey)
                    put("message", text)
                    put("idempotencyKey", UUID.randomUUID().toString().lowercase())
                },
                30_000
            )
            val runId = ack["runId"]?.jsonPrimitive?.contentOrNull ?: UUID.randomUUID().toString()
            val messageId = "openclaw_$runId"

            var accumulated = ""
            val tools = mutableListOf<SyncedToolCall>()
            val approvals = mutableListOf<SyncedApproval>()

            while (true) {
                coroutineContext.ensureActive()
                val (event, payload) = conn.nextEvent(600_000)
                val eventRun = payload["runId"]?.jsonPrimitive?.contentOrNull
                when (event) {
                    "chat" -> {
                        if (eventRun != null && eventRun != runId) continue
                        val state = payload["state"]?.jsonPrimitive?.contentOrNull
                        val messageText = textOf(payload["message"])
                        when (state) {
                            "delta" -> {
                                if (payload["replace"]?.jsonPrimitive?.booleanOrNull == true) {
                                    if (messageText.isNotEmpty()) accumulated = messageText
                                } else {
                                    payload["deltaText"]?.jsonPrimitive?.contentOrNull?.let { accumulated += it }
                                }
                                if (accumulated.isNotEmpty()) onDelta(messageId, accumulated, tools.toList())
                            }
                            "final" -> {
                                if (messageText.isNotEmpty()) accumulated = messageText
                                onApproval(emptyList())
                                return@withContext DirectOpenClawStreamResult(
                                    messageId, accumulated, tools.toList(), hello.deviceToken
                                )
                            }
                            "error", "aborted" -> {
                                onApproval(emptyList())
                                val message = payload["errorMessage"]?.jsonPrimitive?.contentOrNull
                                    ?: (payload["error"] as? JsonObject)?.get("message")?.jsonPrimitive?.contentOrNull
                                    ?: if (state == "aborted") "Stopped" else "OpenClaw run failed"
                                if (state == "aborted") {
                                    return@withContext DirectOpenClawStreamResult(
                                        messageId, accumulated, tools.toList(), hello.deviceToken
                                    )
                                }
                                throw DirectOpenClawException.Rejected("RUN_ERROR", message)
                            }
                        }
                    }
                    "agent" -> {
                        if (eventRun != runId) continue
                        if (payload["stream"]?.jsonPrimitive?.contentOrNull != "item") continue
                        val data = payload["data"] as? JsonObject ?: continue
                        if (data["kind"]?.jsonPrimitive?.contentOrNull != "tool") continue
                        val itemId = data["itemId"]?.jsonPrimitive?.contentOrNull ?: continue
                        val name = data["title"]?.jsonPrimitive?.contentOrNull
                            ?: data["name"]?.jsonPrimitive?.contentOrNull
                            ?: "tool"
                        val rawStatus = data["status"]?.jsonPrimitive?.contentOrNull ?: "running"
                        val status = when (rawStatus) {
                            "completed" -> "completed"
                            "failed", "error" -> "errored"
                            else -> "running"
                        }
                        val summary = data["meta"]?.jsonPrimitive?.contentOrNull
                        val idx = tools.indexOfFirst { it.id == itemId }
                        if (idx >= 0) {
                            tools[idx] = tools[idx].copy(status = status, summary = summary ?: tools[idx].summary)
                        } else {
                            tools.add(SyncedToolCall(id = itemId, name = name, status = status, summary = summary))
                        }
                        onDelta(messageId, accumulated, tools.toList())
                    }
                    "exec.approval.requested" -> {
                        val approval = approvalFrom(payload, runId) ?: continue
                        approvals.removeAll { it.id == approval.id }
                        approvals.add(approval)
                        onApproval(approvals.toList())
                    }
                    "exec.approval.resolved" -> {
                        val id = payload["id"]?.jsonPrimitive?.contentOrNull ?: continue
                        approvals.removeAll { it.id == id }
                        onApproval(approvals.toList())
                    }
                }
            }
            @Suppress("UNREACHABLE_CODE")
            error("unreachable")
        } finally {
            liveConnections.remove(credential.accountId)
            conn.close()
        }
    }

    /**
     * Resolves an approval on the account's live socket. Decision uses the phone's ids
     * (`allow_once`, `allow_always`, `deny`).
     */
    suspend fun decideApproval(accountId: String, approvalId: String, decision: String) {
        val conn = liveConnections[accountId] ?: return
        conn.request(
            "exec.approval.resolve",
            buildJsonObject {
                put("id", approvalId)
                put("decision", decisionToWire(decision))
            },
            20_000
        )
    }

    fun hasLiveTurn(accountId: String): Boolean = liveConnections.containsKey(accountId)

    suspend fun abort(accountId: String, sessionKey: String) {
        val conn = liveConnections[accountId] ?: return
        runCatching {
            conn.request("chat.abort", buildJsonObject { put("sessionKey", sessionKey) }, 10_000)
        }
    }

    // MARK: - Socket

    /** One WebSocket with request/response correlation and an event queue. */
    class Connection internal constructor(private val json: Json) {
        @Volatile
        private var socket: WebSocket? = null
        private val lock = Any()
        private var seq = 0
        private val pending = HashMap<String, CompletableDeferred<JsonObject>>()
        private val events = ArrayDeque<Pair<String, JsonObject>>()
        private var eventWaiter: CompletableDeferred<Pair<String, JsonObject>>? = null
        private var closedError: DirectOpenClawException? = null

        internal fun attach(ws: WebSocket) {
            socket = ws
        }

        internal fun listener(): WebSocketListener = object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) = onText(text)
            override fun onMessage(webSocket: WebSocket, bytes: okio.ByteString) = onText(bytes.utf8())
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) = onClosedOrFailed(reason)
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = onClosedOrFailed(reason)
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) =
                onClosedOrFailed(response?.message ?: t.message ?: "")
        }

        private fun onText(text: String) {
            val frame = runCatching { json.parseToJsonElement(text).jsonObject }.getOrNull() ?: return
            handle(frame)
        }

        private fun onClosedOrFailed(reason: String) {
            if (reason.contains("pairing required")) {
                fail(DirectOpenClawException.PairingRequired(requestId(reason)))
            } else {
                fail(DirectOpenClawException.Closed(reason))
            }
        }

        private fun handle(frame: JsonObject) {
            val type = frame["type"]?.jsonPrimitive?.contentOrNull
            if (type == "res") {
                val id = frame["id"]?.jsonPrimitive?.contentOrNull ?: return
                val cont = synchronized(lock) { pending.remove(id) } ?: return
                if (frame["ok"]?.jsonPrimitive?.booleanOrNull == true) {
                    cont.complete(frame["payload"] as? JsonObject ?: JsonObject(emptyMap()))
                } else {
                    val err = frame["error"] as? JsonObject ?: JsonObject(emptyMap())
                    val details = err["details"] as? JsonObject ?: JsonObject(emptyMap())
                    val code = details["code"]?.jsonPrimitive?.contentOrNull
                        ?: err["code"]?.jsonPrimitive?.contentOrNull
                        ?: "ERROR"
                    val errCode = err["code"]?.jsonPrimitive?.contentOrNull
                    if (code == "PAIRING_REQUIRED" || errCode == "NOT_PAIRED") {
                        cont.completeExceptionally(
                            DirectOpenClawException.PairingRequired(
                                details["requestId"]?.jsonPrimitive?.contentOrNull
                            )
                        )
                    } else {
                        cont.completeExceptionally(
                            DirectOpenClawException.Rejected(
                                code,
                                err["message"]?.jsonPrimitive?.contentOrNull ?: code
                            )
                        )
                    }
                }
                return
            }
            if (type != "event") return
            val name = frame["event"]?.jsonPrimitive?.contentOrNull ?: return
            if (name == "tick" || name == "health" || name == "presence") return
            val payload = frame["payload"] as? JsonObject ?: JsonObject(emptyMap())
            val waiter = synchronized(lock) {
                val w = eventWaiter
                if (w != null) {
                    eventWaiter = null
                    w
                } else {
                    events.addLast(name to payload)
                    null
                }
            }
            waiter?.complete(name to payload)
        }

        private fun fail(error: DirectOpenClawException) {
            val (conts, waiter) = synchronized(lock) {
                if (closedError == null) closedError = error
                val list = pending.values.toList()
                pending.clear()
                val w = eventWaiter
                eventWaiter = null
                list to w
            }
            conts.forEach { it.completeExceptionally(error) }
            waiter?.completeExceptionally(error)
        }

        suspend fun request(method: String, params: JsonObject, timeoutMs: Long): JsonObject {
            val id: String
            val deferred = CompletableDeferred<JsonObject>()
            synchronized(lock) {
                closedError?.let { throw it }
                seq += 1
                id = "and$seq"
                pending[id] = deferred
            }
            val frame = buildJsonObject {
                put("type", "req")
                put("id", id)
                put("method", method)
                put("params", params)
            }
            val sent = socket?.send(frame.toString()) ?: false
            if (!sent) {
                synchronized(lock) { pending.remove(id) }
                throw closedError ?: DirectOpenClawException.Closed("")
            }
            return try {
                withTimeout(timeoutMs) { deferred.await() }
            } catch (e: TimeoutCancellationException) {
                synchronized(lock) { pending.remove(id) }
                throw DirectOpenClawException.Timeout
            }
        }

        suspend fun nextEvent(timeoutMs: Long): Pair<String, JsonObject> {
            val deferred: CompletableDeferred<Pair<String, JsonObject>>
            synchronized(lock) {
                if (events.isNotEmpty()) return events.removeFirst()
                closedError?.let { throw it }
                deferred = CompletableDeferred()
                eventWaiter = deferred
            }
            return try {
                withTimeout(timeoutMs) { deferred.await() }
            } catch (e: TimeoutCancellationException) {
                synchronized(lock) { if (eventWaiter === deferred) eventWaiter = null }
                throw DirectOpenClawException.Timeout
            }
        }

        suspend fun waitForEvent(name: String, timeoutMs: Long): JsonObject {
            val deadline = System.currentTimeMillis() + timeoutMs
            while (true) {
                val remaining = deadline - System.currentTimeMillis()
                if (remaining <= 0) throw DirectOpenClawException.Timeout
                val (event, payload) = nextEvent(remaining)
                if (event == name) return payload
            }
        }

        fun close() {
            socket?.close(1000, null)
            fail(DirectOpenClawException.Closed(""))
        }

        companion object {
            internal fun requestId(text: String): String? {
                val marker = "requestId: "
                val idx = text.indexOf(marker)
                if (idx < 0) return null
                val tail = text.substring(idx + marker.length)
                val id = tail.takeWhile { it.isLetterOrDigit() || it == '-' }
                return id.ifEmpty { null }
            }
        }
    }
}
