package com.qybaihe.botark

import com.qybaihe.botark.service.DirectOpenClawClient
import com.qybaihe.botark.service.DirectOpenClawCredential
import com.qybaihe.botark.service.DirectOpenClawException
import com.qybaihe.botark.service.DirectOpenClawStreamResult
import com.qybaihe.botark.service.OpenClawDeviceIdentity
import com.qybaihe.botark.service.OpenClawKeyStore
import com.qybaihe.botark.service.OpenClawSetupCode
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.bouncycastle.crypto.params.Ed25519PrivateKeyParameters
import org.bouncycastle.crypto.params.Ed25519PublicKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.MessageDigest
import java.util.Base64

class DirectOpenClawClientTest {

    private class MemKeyStore(private var seed: ByteArray? = null) : OpenClawKeyStore {
        override fun loadDeviceKey(): ByteArray? = seed
        override fun saveDeviceKey(seed: ByteArray) {
            this.seed = seed
        }
    }

    private fun setupCode(url: String, token: String, expiresAtMs: Long?): String {
        val expiry = if (expiresAtMs != null) ""","expiresAtMs":$expiresAtMs""" else ""
        val jsonStr = """{"url":"$url","bootstrapToken":"$token"$expiry}"""
        return Base64.getUrlEncoder().withoutPadding().encodeToString(jsonStr.toByteArray(Charsets.UTF_8))
    }

    // MARK: - Setup code

    @Test
    fun parsesValidSetupCode() {
        val future = System.currentTimeMillis() + 600_000
        val raw = setupCode("wss://gw.example.com/ws", "boot-token-1", future)
        val code = OpenClawSetupCode.parse(raw)
        assertNotNull(code)
        assertEquals("wss://gw.example.com/ws", code!!.url)
        assertEquals("boot-token-1", code.bootstrapToken)
        assertEquals(future.toDouble(), code.expiresAtMs!!, 0.0)
        assertFalse(code.isExpired())
    }

    @Test
    fun parsesSetupCodeWithOcPairPrefixAndBase64UrlChars() {
        val future = System.currentTimeMillis() + 600_000
        val raw = "oc-pair://" + setupCode("wss://gw.example.com/path", "tok_-_", future)
        val code = OpenClawSetupCode.parse(raw)
        assertNotNull(code)
        assertEquals("wss://gw.example.com/path", code!!.url)
    }

    @Test
    fun parsesExpiredSetupCodeButFlagsIsExpired() {
        // Matches Swift: parse still succeeds for an expired code; isExpired is an Android helper.
        val past = System.currentTimeMillis() - 10_000
        val raw = setupCode("wss://gw.example.com/ws", "boot-token-2", past)
        val code = OpenClawSetupCode.parse(raw)
        assertNotNull(code)
        assertTrue(code!!.isExpired())
    }

    @Test
    fun rejectsGarbageAndIncompleteSetupCodes() {
        assertNull(OpenClawSetupCode.parse("not base64 at all !!"))
        assertNull(OpenClawSetupCode.parse(""))
        assertNull(OpenClawSetupCode.parse("has space here"))
        // Valid base64url JSON but missing bootstrapToken.
        assertNull(OpenClawSetupCode.parse(setupCode("wss://gw.example.com", "", null)))
        // Valid JSON but rejected gateway URL (plain ws to a public host).
        val badUrl = Base64.getUrlEncoder().withoutPadding()
            .encodeToString("""{"url":"ws://public.example.com","bootstrapToken":"t"}""".toByteArray())
        assertNull(OpenClawSetupCode.parse(badUrl))
    }

    // MARK: - URL validation / normalization

    @Test
    fun acceptsWssEverywhereAndWsOnlyOnLoopbackOrLan() {
        assertTrue(DirectOpenClawClient.isAcceptableGatewayUrl("wss://gateway.example.com/ws"))
        assertTrue(DirectOpenClawClient.isAcceptableGatewayUrl("wss://1.2.3.4:443"))
        assertTrue(DirectOpenClawClient.isAcceptableGatewayUrl("ws://localhost:8080"))
        assertTrue(DirectOpenClawClient.isAcceptableGatewayUrl("ws://127.0.0.1:19472"))
        assertTrue(DirectOpenClawClient.isAcceptableGatewayUrl("ws://my-mac.local:8080"))
        assertTrue(DirectOpenClawClient.isAcceptableGatewayUrl("ws://10.0.0.5:8080"))
        assertTrue(DirectOpenClawClient.isAcceptableGatewayUrl("ws://192.168.1.24:8080"))
        assertTrue(DirectOpenClawClient.isAcceptableGatewayUrl("ws://172.16.0.1:8080"))
        assertTrue(DirectOpenClawClient.isAcceptableGatewayUrl("ws://172.31.255.254:8080"))

        assertFalse(DirectOpenClawClient.isAcceptableGatewayUrl("ws://public.example.com/ws"))
        assertFalse(DirectOpenClawClient.isAcceptableGatewayUrl("ws://8.8.8.8"))
        assertFalse(DirectOpenClawClient.isAcceptableGatewayUrl("ws://172.32.0.1"))
        assertFalse(DirectOpenClawClient.isAcceptableGatewayUrl("ws://192.169.0.1"))
        assertFalse(DirectOpenClawClient.isAcceptableGatewayUrl("http://127.0.0.1"))
        assertFalse(DirectOpenClawClient.isAcceptableGatewayUrl("garbage"))
        assertFalse(DirectOpenClawClient.isAcceptableGatewayUrl(""))
    }

    @Test
    fun normalizesGatewayUrls() {
        assertEquals("wss://gw.example.com", DirectOpenClawClient.normalizeGatewayUrl("https://gw.example.com/"))
        assertEquals("ws://127.0.0.1:8080", DirectOpenClawClient.normalizeGatewayUrl("http://127.0.0.1:8080/"))
        assertEquals("wss://gw.example.com", DirectOpenClawClient.normalizeGatewayUrl("gw.example.com"))
        assertEquals("wss://gw.example.com/ws", DirectOpenClawClient.normalizeGatewayUrl("  wss://gw.example.com/ws///  "))
    }

    // MARK: - Device-auth payload

    @Test
    fun buildsExactDeviceAuthPayload() {
        val withToken = DirectOpenClawClient.deviceAuthPayload(
            deviceId = "abc123",
            role = "operator",
            signedAtMs = 1_700_000_000_000L,
            token = "dev-token",
            nonce = "nonce-xyz"
        )
        assertEquals(
            "v3|abc123|openclaw-android|ui|operator|operator.read,operator.write,operator.approvals|" +
                "1700000000000|dev-token|nonce-xyz|android|phone",
            withToken
        )

        val withoutToken = DirectOpenClawClient.deviceAuthPayload(
            deviceId = "abc123",
            role = "operator",
            signedAtMs = 42L,
            token = null,
            nonce = "n"
        )
        assertEquals(
            "v3|abc123|openclaw-android|ui|operator|operator.read,operator.write,operator.approvals|42||n|android|phone",
            withoutToken
        )
        assertEquals("openclaw-android", DirectOpenClawClient.CLIENT_ID)
        assertEquals("ui", DirectOpenClawClient.CLIENT_MODE)
        assertEquals(listOf("operator.read", "operator.write", "operator.approvals"), DirectOpenClawClient.SCOPES)
    }

    // MARK: - base64url

    @Test
    fun base64UrlEncodesWithoutPaddingAndUrlAlphabet() {
        assertEquals("-_8", DirectOpenClawClient.base64Url(byteArrayOf(0xFB.toByte(), 0xFF.toByte())))
        assertEquals("____", DirectOpenClawClient.base64Url(byteArrayOf(0xFF.toByte(), 0xFF.toByte(), 0xFF.toByte())))
        assertEquals("Zm9vYmFy", DirectOpenClawClient.base64Url("foobar".toByteArray(Charsets.UTF_8)))
    }

    // MARK: - Device identity

    @Test
    fun deviceIdFromFixedKeyIsDeterministicAndHexSha256OfPublicKey() {
        val seed = ByteArray(32) { 0x42 }
        val identity = OpenClawDeviceIdentity.fromRawPrivateKey(seed)

        // Public key is the raw 32-byte Ed25519 key.
        assertEquals(32, identity.publicKeyRaw.size)

        // deviceId = lowercase hex SHA-256 of the raw public key (computed independently here).
        val expected = MessageDigest.getInstance("SHA-256").digest(identity.publicKeyRaw)
            .joinToString("") { "%02x".format(it) }
        assertEquals(expected, identity.deviceId)
        assertEquals(64, identity.deviceId.length)
        assertTrue(identity.deviceId.all { it in "0123456789abcdef" })

        // publicKeyBase64Url is the base64url (no padding) of the same raw bytes.
        assertEquals(DirectOpenClawClient.base64Url(identity.publicKeyRaw), identity.publicKeyBase64Url)

        // Deterministic: the same seed yields the same identity.
        val again = OpenClawDeviceIdentity.fromRawPrivateKey(seed)
        assertEquals(identity.deviceId, again.deviceId)

        // Signature round-trips against the public key.
        val message = "v3|hello".toByteArray(Charsets.UTF_8)
        val signature = identity.sign(message)
        val pub = Ed25519PrivateKeyParameters(seed, 0).generatePublicKey() as Ed25519PublicKeyParameters
        val verifier = Ed25519Signer()
        verifier.init(false, pub)
        verifier.update(message, 0, message.size)
        assertTrue(verifier.verifySignature(signature))
    }

    @Test
    fun deviceIdentityPersistsFirstKeyThroughKeyStore() {
        val store = MemKeyStore()
        val first = OpenClawDeviceIdentity.load(store)
        // A key was created and saved.
        assertNotNull(store.loadDeviceKey())
        // Loading again returns the same persisted identity, not a fresh key.
        val second = OpenClawDeviceIdentity.load(store)
        assertEquals(first.deviceId, second.deviceId)
    }

    // MARK: - Approval mapping (both ways)

    @Test
    fun mapsGatewayAllowedDecisionsToPhoneOptions() {
        val payload = Json.parseToJsonElement(
            """
            {
              "id": "apr-1",
              "request": {
                "runId": "run-1",
                "command": "rm -rf /tmp/x",
                "allowedDecisions": ["allow-once", "allow-always", "deny"],
                "cwd": "/work",
                "warningText": "destructive",
                "host": "mini"
              }
            }
            """.trimIndent()
        ).jsonObject

        val approval = DirectOpenClawClient.approvalFrom(payload, "run-1")
        assertNotNull(approval)
        assertEquals("apr-1", approval!!.id)
        assertEquals("Allow command: rm -rf /tmp/x", approval.title)
        assertEquals("acp_permission", approval.approvalType)
        assertEquals("mini", approval.host)
        assertEquals(listOf("allow_once", "allow_always", "deny"), approval.decisionOptions)
        assertEquals("/work\ndestructive", approval.detail)

        // runId mismatch is dropped.
        assertNull(DirectOpenClawClient.approvalFrom(payload, "other-run"))

        // Empty command falls back to the generic title; default decisions apply when absent.
        val bare = Json.parseToJsonElement("""{"id":"apr-2","request":{}}""").jsonObject
        val bareApproval = DirectOpenClawClient.approvalFrom(bare, "run-1")
        assertNotNull(bareApproval)
        assertEquals("OpenClaw Command Approval", bareApproval!!.title)
        assertEquals(listOf("allow_once", "allow_always", "deny"), bareApproval.decisionOptions)
        assertNull(bareApproval.detail)
    }

    @Test
    fun mapsPhoneDecisionsToGatewayWire() {
        assertEquals("allow-once", DirectOpenClawClient.decisionToWire("allow_once"))
        assertEquals("allow-always", DirectOpenClawClient.decisionToWire("allow_always"))
        assertEquals("allow-always", DirectOpenClawClient.decisionToWire("allow_session"))
        assertEquals("deny", DirectOpenClawClient.decisionToWire("deny"))
        assertEquals("deny", DirectOpenClawClient.decisionToWire("anything-else"))
    }

    // MARK: - Loopback handshake + chat + approval

    @Test
    fun loopbackHandshakeChatAndApproval() {
        val server = MockWebServer()
        val gateway = object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: okhttp3.Response) {
                webSocket.send(
                    """{"type":"event","event":"connect.challenge","payload":{"nonce":"nonce-xyz","ts":1700000000000}}"""
                )
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                val obj = Json.parseToJsonElement(text).jsonObject
                val id = obj["id"]?.jsonPrimitive?.contentOrNull
                when (obj["method"]?.jsonPrimitive?.contentOrNull) {
                    "connect" -> webSocket.send(
                        """{"type":"res","id":"$id","ok":true,"payload":{"auth":{"deviceToken":"issued-token-1"},"server":{"version":"4.2.0"}}}"""
                    )
                    "chat.send" -> {
                        webSocket.send("""{"type":"res","id":"$id","ok":true,"payload":{"runId":"run-1"}}""")
                        webSocket.send(
                            """{"type":"event","event":"chat","payload":{"runId":"run-1","state":"delta","deltaText":"Hello "}}"""
                        )
                        webSocket.send(
                            """{"type":"event","event":"exec.approval.requested","payload":{"id":"apr-1","request":{"runId":"run-1","command":"ls","allowedDecisions":["allow-once","deny"],"cwd":"/tmp"}}}"""
                        )
                    }
                    "exec.approval.resolve" -> {
                        webSocket.send("""{"type":"res","id":"$id","ok":true,"payload":{}}""")
                        webSocket.send("""{"type":"event","event":"exec.approval.resolved","payload":{"id":"apr-1"}}""")
                        webSocket.send(
                            """{"type":"event","event":"chat","payload":{"runId":"run-1","state":"final","message":{"text":"Hello world"}}}"""
                        )
                        // Close from the server so the mock server's reader drains on shutdown.
                        webSocket.close(1000, "done")
                    }
                }
            }
        }
        server.enqueue(MockResponse().withWebSocketUpgrade(gateway))
        server.start()

        val http = OkHttpClient()
        try {
            val client = DirectOpenClawClient(MemKeyStore(ByteArray(32) { 0x7.toByte() }), httpClient = http)
            val cred = DirectOpenClawCredential(
                accountId = "acc-1",
                botId = "bot-1",
                botName = "Clawd",
                gatewayUrl = "ws://127.0.0.1:${server.port}/ws",
                bootstrapToken = "boot-1",
                sessionKey = "link-android-1"
            )

            val deltas = mutableListOf<String>()
            val approvalBatches = mutableListOf<List<String>>()
            lateinit var result: DirectOpenClawStreamResult

            runBlocking {
                withTimeout(15_000) {
                    val scope = this
                    val resolved = CompletableDeferred<Unit>()
                    result = client.streamChat(
                        credential = cred,
                        text = "hi",
                        onDelta = { _, partial, _ -> deltas.add(partial) },
                        onApproval = { approvals ->
                            approvalBatches.add(approvals.map { it.id })
                            if (approvals.any { it.id == "apr-1" } && !resolved.isCompleted) {
                                resolved.complete(Unit)
                                scope.launch {
                                    client.decideApproval(cred.accountId, "apr-1", "allow_once")
                                }
                            }
                        }
                    )
                }
            }

            assertEquals("Hello world", result.finalText)
            assertEquals("issued-token-1", result.deviceToken)
            assertTrue(deltas.contains("Hello "))
            // The approval was surfaced, then cleared.
            assertTrue(approvalBatches.any { it == listOf("apr-1") })
            assertEquals(emptyList<String>(), approvalBatches.last())
        } finally {
            // Release the client's sockets so the mock server's reader threads can drain.
            http.dispatcher.executorService.shutdown()
            http.connectionPool.evictAll()
            server.shutdown()
        }
    }

    @Test
    fun connectRejectsUnacceptableGatewayUrl() {
        val client = DirectOpenClawClient(MemKeyStore())
        val cred = DirectOpenClawCredential(
            accountId = "a",
            botId = "b",
            botName = "n",
            gatewayUrl = "ws://public.example.com/ws",
            sessionKey = "s"
        )
        val error = runCatching { runBlocking { client.verify(cred) } }.exceptionOrNull()
        assertTrue(error is DirectOpenClawException.InvalidUrl)
    }
}
