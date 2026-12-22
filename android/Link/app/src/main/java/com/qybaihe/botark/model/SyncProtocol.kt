package com.qybaihe.botark.model

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.Transient
import java.net.URI
import java.net.URLDecoder
import java.util.UUID

@Serializable
enum class PlatformId(
    val wireId: String,
    val displayName: String,
    val shortLabel: String
) {
    @SerialName("meta-muse")
    META_MUSE("meta-muse", "Meta Muse", "Muse"),

    @SerialName("grok")
    GROK("grok", "Grok Bot", "Grok"),

    @SerialName("dot")
    DOT("dot", "ChatGPT Dot", "Dot"),

    @SerialName("hark")
    HARK("hark", "Hark", "Hark"),

    @SerialName("hermes")
    HERMES("hermes", "Hermes", "Hermes"),

    @SerialName("antigravity")
    ANTIGRAVITY("antigravity", "Antigravity", "Antigravity"),

    @SerialName("cue")
    CUE("cue", "Cue (Manus)", "Cue"),

    @SerialName("orca")
    ORCA("orca", "Orca", "Orca"),

    @SerialName("kiro")
    KIRO("kiro", "Kiro CLI", "Kiro"),

    @SerialName("claude-code")
    CLAUDE_CODE("claude-code", "Claude Code", "Claude"),

    @SerialName("openclaw")
    OPENCLAW("openclaw", "OpenClaw", "OpenClaw");

    /**
     * Agents that run on the paired computer (Orca, and Kiro CLI / Claude Code over ACP):
     * the phone relays messages and approvals and never offers them for on-device sign-in.
     * OpenClaw is not one of them: its gateway can be reached from the phone directly.
     */
    val isDesktopRelayOnly: Boolean
        get() = this == ORCA || this == KIRO || this == CLAUDE_CODE

    val supportsQuickNewSession: Boolean
        get() = this == META_MUSE || this == GROK || this == HERMES || this == ANTIGRAVITY

    val supportsCollabRooms: Boolean
        get() = this != ORCA

    val defaultHomeUrl: String
        get() = when (this) {
            ANTIGRAVITY -> "https://antigravity.google.com"
            META_MUSE -> "https://muse.ai"
            GROK -> "https://grok.com"
            DOT -> "https://chatgpt.com/dots"
            HARK -> "https://app.hark.com"
            CUE -> "https://cue.im"
            HERMES -> ""
            ORCA -> "https://orca.dev/docs/bots"
            KIRO -> "https://kiro.dev"
            CLAUDE_CODE -> "https://claude.com/product/claude-code"
            OPENCLAW -> "https://docs.openclaw.ai"
        }

    val standaloneSubtitle: String
        get() = when (this) {
            ANTIGRAVITY -> "Google 云端 Agent"
            META_MUSE -> "Meta 个人智能体"
            GROK -> "xAI Grok"
            DOT -> "OpenAI Dot"
            HARK -> "Hark 个人助手"
            CUE -> "Manus Cue 个人智能体"
            HERMES -> "开源 SSE 网关"
            ORCA -> "本机 / 配对主机 Orca Bot"
            KIRO, CLAUDE_CODE -> "运行在你的电脑上"
            OPENCLAW -> "自托管 Agent 网关"
        }

    val standaloneTag: String
        get() = when (this) {
            HERMES, OPENCLAW -> "原生直连"
            // Configured on the desktop and only synced to the phone.
            ORCA, KIRO, CLAUDE_CODE -> "桌面同步"
            else -> "独立登录"
        }

    companion object {
        // Standalone add-bot picker only: ORCA is deliberately excluded because
        // Orca accounts are configured on the desktop; the phone displays and
        // chats with synced Orca bots through the desktop bridge.
        val pickerOrder: List<PlatformId> = listOf(
            ANTIGRAVITY, META_MUSE, GROK, DOT, HARK, CUE, HERMES, OPENCLAW
        )
    }
}

@Serializable
enum class ConnectionStatus {
    @SerialName("online") ONLINE,
    @SerialName("busy") BUSY,
    @SerialName("attention") ATTENTION,
    @SerialName("offline") OFFLINE,
    @SerialName("error") ERROR;

    val isLive: Boolean
        get() = this == ONLINE || this == BUSY || this == ATTENTION
}

@Serializable
data class SyncedGroup(
    val id: String,
    val name: String,
    val collapsed: Boolean = false
)

@Serializable
data class SyncedAccount(
    val id: String,
    val platformId: PlatformId,
    val displayName: String = "",
    val handle: String = "",
    val status: ConnectionStatus = ConnectionStatus.OFFLINE,
    val statusDetail: String? = null
)

@Serializable
data class SyncedBot(
    val id: String,
    val platformId: PlatformId,
    val name: String,
    val avatar: String? = null,
    val avatarShape: String? = null,
    val avatarColor: String? = null,
    val emoji: String? = null,
    val groupId: String = "default",
    val pinned: Boolean? = null,
    val activeAccountId: String,
    val activeSessionId: String? = null,
    val standaloneUrl: String? = null,
    val lastActivityAt: Double = 0.0
) {
    val isStandaloneWeb: Boolean
        get() = !standaloneUrl.isNullOrBlank()
}

@Serializable
data class SyncedToolCall(
    val id: String,
    val name: String,
    val toolType: String? = null,
    val status: String,
    val summary: String? = null
)

@Serializable
data class SyncedMediaPart(
    val kind: String,
    val path: String,
    val name: String? = null,
    val mimeType: String? = null
)

@Serializable
data class MobileOutboundAttachment(
    val name: String,
    val mimeType: String,
    val dataUrl: String,
    val size: Long? = null
)

@Serializable
data class SyncedMessage(
    val id: String,
    val botId: String,
    val accountId: String = "",
    val role: String,
    val text: String = "",
    val createdAt: Double = 0.0,
    val delivery: String? = null,
    val error: String? = null,
    val tools: List<SyncedToolCall>? = null,
    val media: List<SyncedMediaPart>? = null,
    /** Coding agents: tokens / cost / context of this reply (desktop 0.24+). */
    val turnUsage: SyncedTurnUsage? = null,
    @Transient val isLocalRelayMessage: Boolean = false
) {
    val isUser: Boolean get() = role == "user"
}

@Serializable
data class SyncedApprovalOptionDetail(
    val kind: String,
    val label: String? = null,
    val labelKind: String? = null,
    val scope: String? = null,
    val opensUrl: String? = null
)

@Serializable
data class SyncedApproval(
    val id: String,
    val status: String = "pending",
    val title: String,
    val detail: String? = null,
    val approvalType: String? = null,
    val host: String? = null,
    val decisionOptions: List<String>? = null,
    val reason: String? = null,
    val hasExplicitTitle: Boolean? = null,
    val decisionOptionDetails: List<SyncedApprovalOptionDetail>? = null,
    val createdAt: Double? = null,
    val expiresAt: Double? = null,
    /** The agent's own wording for a decision (e.g. Claude Code's "allow all edits"); older desktops omit it. */
    val decisionLabels: Map<String, String>? = null
) {
    data class Choice(val decision: String, val label: String) {
        val isDeny: Boolean get() = decision.startsWith("deny")
    }

    /**
     * Buttons for an ACP agent's request (Kiro CLI, Claude Code, OpenClaw), built from the
     * decisions that request actually offers. Null for every other approval, which keeps its
     * fixed Allow / This Session / Deny row.
     */
    val acpChoices: List<Choice>?
        get() {
            if (approvalType != "acp_permission") return null
            val options = decisionOptions?.takeIf { it.isNotEmpty() } ?: return null
            return options.filter { it in ACP_DECISION_ORDER }
                .sortedBy { ACP_DECISION_ORDER.indexOf(it) }
                .map { decision ->
                    val custom = decisionLabels?.get(decision)?.trim()?.takeIf { it.isNotEmpty() }
                    Choice(decision, custom ?: when (decision) {
                        "allow_once" -> "允许"
                        "allow_session" -> "本次会话"
                        "allow_always" -> "始终允许"
                        "deny_always" -> "始终拒绝"
                        else -> "拒绝"
                    })
                }
        }

    companion object {
        private val ACP_DECISION_ORDER = listOf("allow_once", "allow_session", "allow_always", "deny", "deny_always")
    }
}

@Serializable
data class SyncedDecisionOption(
    val id: String,
    val label: String,
    val style: String? = null,
    val decision: String? = null,
    val scope: String? = null,
    val opensUrl: String? = null,
    val labelVariant: String? = null,
    val serviceName: String? = null
) {
    val displayLabel: String
        get() {
            val kind = decision ?: id
            return when (kind) {
                "allow_once", "approve" -> if (label != "Allow once") label else "允许一次"
                "allow_session" -> if (label != "Allow for this task") label else "本次任务允许"
                "allow_always" -> when {
                    labelVariant == "uploads" || label == "Always allow uploads to this site" -> "始终允许上传到此网站"
                    labelVariant == "site" || (scope == "destination_domain" && label == "Always allow this site") -> "始终允许此网站"
                    labelVariant == "item" || (scope == "entity" && label == "Always allow for this item") -> "始终允许此项目"
                    labelVariant == "connector_service" && !serviceName.isNullOrBlank() -> "始终允许所有 $serviceName 操作"
                    labelVariant == "connector_all" || (scope == "connector_all_actions" && label == "Always allow all connector actions") -> "始终允许所有连接器操作"
                    labelVariant == "always" -> "始终允许"
                    label != "Always allow" -> label
                    else -> "始终允许"
                }
                "deny", "reject" -> if (label != "Deny") label else "拒绝"
                "deny_always" -> if (label != "Always deny") label else "始终拒绝"
                "confirm" -> if (label != "Confirm") label else "确认"
                "cancel" -> if (label != "Cancel") label else "取消"
                else -> label
            }
        }
}

@Serializable
data class SyncedDecision(
    val id: String,
    val source: String,
    val botId: String? = null,
    val roomId: String? = null,
    val accountId: String = "",
    /** Raw platform wire ID kept as String so internal/future sources never fail decoding. */
    val platformId: String,
    val approvalId: String? = null,
    val title: String,
    val detail: String? = null,
    val createdAt: Double = 0.0,
    val expiresAt: Double? = null,
    val status: String = "pending",
    val resolvedOptionId: String? = null,
    val options: List<SyncedDecisionOption> = emptyList()
) {
    val platform: PlatformId?
        get() = PlatformId.entries.firstOrNull { it.wireId == platformId }

    val sourceBadge: String
        get() = when (source) {
            "hermes" -> "Hermes"
            "muse-sentinel" -> "Muse Sentinel"
            else -> "Link"
        }

    fun isPending(nowMs: Double = System.currentTimeMillis().toDouble()): Boolean {
        if (status != "pending") return false
        val exp = expiresAt
        return exp == null || exp <= 0.0 || exp > nowMs
    }
}

sealed interface DecisionCardFeedback {
    data class Resolved(val optionLabel: String) : DecisionCardFeedback
    data object AlreadyResolved : DecisionCardFeedback
    data object Expired : DecisionCardFeedback
    data class Failed(val message: String) : DecisionCardFeedback
}

@Serializable
data class SyncedRoomMember(
    val botId: String,
    val name: String,
    /** Raw platform wire ID kept as String so unknown platforms never break snapshot decoding. */
    val platformId: String? = null,
    val role: String = "member",
    val state: String = "idle",
    val detail: String? = null
) {
    val platform: PlatformId?
        get() = platformId?.let { id -> PlatformId.entries.firstOrNull { it.wireId == id } }
    val isCoordinator: Boolean get() = role == "coordinator"
}

@Serializable
data class SyncedRoomMessage(
    val id: String,
    val author: String,
    val authorBotId: String? = null,
    val text: String = "",
    val createdAt: Double? = null,
    val notice: Boolean? = null,
    val final: Boolean? = null,
    val handoffBotIds: List<String>? = null,
    val media: List<SyncedMediaPart>? = null,
    val delivery: String? = null,
    val error: String? = null,
    val turnUsage: SyncedTurnUsage? = null,
    @Transient val isLocalRelayMessage: Boolean = false
) {
    val isUser: Boolean
        get() = authorBotId == null && (author == "User" || author.startsWith("Slack ") || author.startsWith("企业微信 "))
}

@Serializable
data class SyncedRoomTask(
    val id: String,
    val assigneeBotId: String,
    val assigneeName: String,
    val prompt: String,
    val assignedBy: String,
    val state: String,
    val updatedAt: Double? = null
)

@Serializable
data class SyncedRoomTaskCounts(
    val open: Int = 0,
    val working: Int = 0,
    val done: Int = 0,
    val failed: Int = 0,
    val total: Int = 0
)

@Serializable
data class SyncedRoom(
    val id: String,
    val title: String,
    val pinned: Boolean? = null,
    val mode: String = "auto",
    val coordinatorId: String? = null,
    val goal: String = "",
    val isFinal: Boolean = false,
    val running: Boolean = false,
    val speaker: String? = null,
    val turn: Int? = null,
    val turnLimit: Int = 6,
    val error: String? = null,
    val taskCounts: SyncedRoomTaskCounts = SyncedRoomTaskCounts(),
    val members: List<SyncedRoomMember> = emptyList(),
    val tasks: List<SyncedRoomTask> = emptyList(),
    val messages: List<SyncedRoomMessage> = emptyList(),
    val liveReply: SyncedRoomMessage? = null,
    val updatedAtMs: Double = 0.0
)

@Serializable
data class WorkspaceSnapshot(
    val version: Int = 1,
    val updatedAtMs: Double = 0.0,
    val hostName: String = "",
    val selectedBotId: String? = null,
    val groups: List<SyncedGroup> = emptyList(),
    val bots: List<SyncedBot> = emptyList(),
    val accounts: Map<String, SyncedAccount> = emptyMap(),
    val messages: Map<String, List<SyncedMessage>> = emptyMap(),
    val approvals: Map<String, List<SyncedApproval>> = emptyMap(),
    val rooms: List<SyncedRoom> = emptyList(),
    val decisions: List<SyncedDecision>? = null,
    /** Desktop task board (each task in its own git worktree), read-only here. */
    val tasks: List<SyncedTask>? = null
) {
    companion object {
        val EMPTY = WorkspaceSnapshot()
    }

    internal fun carryingLocalRelayMessages(current: WorkspaceSnapshot): WorkspaceSnapshot {
        val previousBots = current.bots.associateBy { it.id }
        val merged = messages.toMutableMap()
        for (bot in bots) {
            val previous = previousBots[bot.id] ?: continue
            if (previous.activeAccountId != bot.activeAccountId || previous.activeSessionId != bot.activeSessionId) continue
            val received = messages[bot.id].orEmpty()
            val receivedIds = received.mapTo(hashSetOf()) { it.id }
            val pending = current.messages[bot.id].orEmpty().filter { it.isLocalRelayMessage && it.id !in receivedIds }
            if (pending.isNotEmpty()) merged[bot.id] = received + pending
        }
        val previousRooms = current.rooms.associateBy { it.id }
        val mergedRooms = rooms.map { room ->
            val prev = previousRooms[room.id] ?: return@map room
            val receivedIds = room.messages.mapTo(hashSetOf()) { it.id }
            val pending = prev.messages.filter { it.isLocalRelayMessage && it.id !in receivedIds }
            if (pending.isEmpty()) room else room.copy(messages = room.messages + pending)
        }
        return copy(messages = merged, rooms = mergedRooms)
    }

    internal fun withoutLocalRelayMessages() =
        copy(
            messages = messages.mapValues { (_, list) -> list.filterNot { it.isLocalRelayMessage } },
            rooms = rooms.map { room -> room.copy(messages = room.messages.filterNot { it.isLocalRelayMessage }) }
        )
}

@Serializable
data class DirectHermesCredential(
    val accountId: String,
    val botId: String? = null,
    val botName: String? = null,
    val baseUrl: String,
    val apiKey: String? = null,
    val model: String? = null,
    val displayName: String? = null
)

const val MOBILE_CAP_ROOM_CREATE = "room-create-v1"
const val MOBILE_CAP_DECISIONS = "decisions-v1"

@Serializable
data class CreateRoomRequest(
    val memberIds: List<String>,
    val clientRequestId: String,
    val mode: String,
    val turnLimit: Int,
    val title: String? = null,
    val goal: String? = null
) {
    companion object {
        const val MODE_AUTO = "auto"
        const val MODE_MANUAL = "manual"
        const val MIN_MEMBERS = 2
        const val MAX_MEMBERS = 6
        const val MIN_TURN_LIMIT = 1
        const val MAX_TURN_LIMIT = 24
        const val DEFAULT_TURN_LIMIT = 8
        const val TITLE_MAX_CHARS = 120
        const val GOAL_MAX_CHARS = 8000
    }
}

class RoomCreateRequestTracker {
    private data class FormSignature(
        val title: String,
        val goal: String,
        val memberIds: List<String>,
        val mode: String,
        val turnLimit: Int
    )

    private val idsBySignature = mutableMapOf<FormSignature, String>()

    fun clientRequestId(
        title: String,
        goal: String,
        memberIds: List<String>,
        mode: String,
        turnLimit: Int
    ): String {
        val signature = FormSignature(
            title = title.trim(),
            goal = goal.trim(),
            memberIds = memberIds.toList(),
            mode = mode,
            turnLimit = turnLimit
        )
        return idsBySignature.getOrPut(signature) { newClientRequestId() }
    }

    companion object {
        fun newClientRequestId(): String =
            "and_roomcreate_${UUID.randomUUID().toString().replace("-", "")}"
    }
}

@Serializable
data class CreateRoomApiResponse(
    val ok: Boolean = false,
    val roomId: String? = null,
    val room: SyncedRoom? = null,
    val code: String? = null,
    val message: String? = null
)

@Serializable
data class DecideDecisionRequest(
    val optionId: String,
    val clientRequestId: String
)

@Serializable
data class DecideDecisionApiResponse(
    val ok: Boolean = false,
    val decisionId: String? = null,
    val optionId: String? = null,
    val status: String? = null,
    val alreadyResolved: Boolean? = null,
    val code: String? = null,
    val message: String? = null
)

class DecisionRequestTracker {
    private val idsByTarget = mutableMapOf<String, String>()

    fun clientRequestId(decisionId: String, optionId: String): String {
        val key = "$decisionId\u001F$optionId"
        return idsByTarget.getOrPut(key) { newClientRequestId() }
    }

    fun clear(decisionId: String) {
        val prefix = "$decisionId\u001F"
        idsByTarget.keys.removeAll { it.startsWith(prefix) }
    }

    companion object {
        fun newClientRequestId(): String =
            "and_decide_${UUID.randomUUID().toString().replace("-", "")}"
    }
}

data class SnapshotFetchResult(
    val snapshot: WorkspaceSnapshot,
    val capabilities: List<String>
)

@Serializable
data class PairedDesktopInfo(
    val deviceId: String,
    val deviceToken: String,
    val hostName: String,
    val activeHost: String,
    val candidateHosts: List<String>,
    val port: Int,
    val fingerprint: String,
    val pairedAtMs: Double,
    val serverCapabilities: List<String>? = null
)

data class PairingPayload(
    val version: Int,
    val hosts: List<String>,
    val port: Int,
    val token: String,
    val key: String,
    val name: String,
    val fp: String
) {
    companion object {
        fun parse(raw: String): PairingPayload? {
            val trimmed = raw.trim()
            val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
            // link:// from current desktops, botark:// from desktops before the rename.
            if (!uri.scheme.equals("link", ignoreCase = true) && !uri.scheme.equals("botark", ignoreCase = true)) return null
            if (!uri.host.equals("pair", ignoreCase = true)) return null
            val rawQuery = uri.rawQuery ?: return null
            val params = mutableMapOf<String, String>()
            for (pair in rawQuery.split("&")) {
                val idx = pair.indexOf('=')
                if (idx <= 0) continue
                val k = URLDecoder.decode(pair.substring(0, idx), "UTF-8")
                val v = URLDecoder.decode(pair.substring(idx + 1), "UTF-8")
                params[k] = v
            }
            val hosts = (params["hosts"] ?: "")
                .split(",")
                .map { it.trim() }
                .filter { it.isNotEmpty() }
            val port = params["port"]?.toIntOrNull() ?: return null
            if (hosts.isEmpty() || port !in 1..65535) return null
            val token = params["token"]?.takeIf { it.isNotEmpty() } ?: return null
            val key = params["key"]?.takeIf { it.isNotEmpty() } ?: return null
            val version = params["v"]?.toIntOrNull() ?: 1
            val name = params["name"]?.takeIf { it.isNotEmpty() } ?: "Link Desktop"
            val fp = params["fp"] ?: ""
            return PairingPayload(version, hosts, port, token, key, name, fp)
        }
    }
}

@Serializable
data class PairApiResponse(
    val ok: Boolean = false,
    val message: String? = null,
    val deviceId: String? = null,
    val deviceToken: String? = null,
    val hostName: String? = null,
    val fp: String? = null,
    val snapshot: WorkspaceSnapshot? = null,
    val directCredentialsEnc: String? = null,
    val capabilities: List<String>? = null
)

@Serializable
data class OfflineSyncOuterBundle(
    val format: String = "",
    val cipher: String = "",
    val hostName: String? = null,
    val fingerprint: String? = null,
    val exportedAtMs: Double? = null,
    val payload: String = ""
)

@Serializable
data class OfflineSyncInnerPayload(
    val version: Int = 1,
    val exportedAtMs: Double = 0.0,
    val hostName: String = "",
    val snapshot: WorkspaceSnapshot = WorkspaceSnapshot.EMPTY,
    val directCredentials: List<DirectHermesCredential>? = null
)

@Serializable
data class MobileWsEnvelope(
    val type: String = "",
    val snapshot: WorkspaceSnapshot? = null,
    val botId: String? = null,
    val accountId: String? = null,
    val messageId: String? = null,
    val text: String? = null,
    val tools: List<SyncedToolCall>? = null,
    val media: List<SyncedMediaPart>? = null,
    val message: SyncedMessage? = null,
    val isTyping: Boolean? = null,
    val status: ConnectionStatus? = null,
    val detail: String? = null,
    val pending: List<SyncedApproval>? = null,
    val decisions: List<SyncedDecision>? = null,
    val capabilities: List<String>? = null
)

data class PendingApprovalItem(
    val accountId: String,
    val botName: String,
    val platformId: PlatformId,
    val approval: SyncedApproval
) {
    val id: String get() = "$accountId::${approval.id}"
}

sealed interface BridgeConnectionState {
    data object Unpaired : BridgeConnectionState
    data object Connecting : BridgeConnectionState
    data class Connected(val hostName: String, val activeHost: String) : BridgeConnectionState
    data class Offline(val hostName: String) : BridgeConnectionState

    val isBridgeConnected: Boolean
        get() = this is Connected
}


/** Tokens / cost / context the desktop agent reported for one reply. */
@Serializable
data class SyncedTurnUsage(
    val inputTokens: Double? = null,
    val outputTokens: Double? = null,
    val cachedReadTokens: Double? = null,
    val cachedWriteTokens: Double? = null,
    val totalTokens: Double? = null,
    val cost: Cost? = null,
    val contextPercent: Double? = null,
    val elapsedMs: Double? = null
) {
    @Serializable
    data class Cost(val amount: Double, val currency: String)

    /** "19k tokens · $0.0045 · 上下文 2%", same order as the desktop. */
    val summary: String
        get() {
            val parts = mutableListOf<String>()
            totalTokens?.takeIf { it > 0 }?.let { parts += "${compact(it)} tokens" }
            cost?.let { parts += money(it) }
            elapsedMs?.takeIf { it > 0 }?.let { parts += elapsed(it) }
            contextPercent?.let { parts += "上下文 ${maxOf(1L, Math.round(it))}%" }
            return parts.joinToString(" · ")
        }

    companion object {
        fun compact(n: Double): String = when {
            n < 1000 -> Math.round(n).toString()
            n < 10_000 -> trim(String.format(java.util.Locale.US, "%.1f", n / 1000)) + "k"
            n < 1_000_000 -> Math.round(n / 1000).toString() + "k"
            else -> trim(String.format(java.util.Locale.US, "%.1f", n / 1_000_000)) + "M"
        }

        fun money(cost: Cost): String {
            val a = cost.amount
            val digits = if (a == 0.0) 0 else if (a < 0.01) 4 else if (a < 1) 3 else 2
            val value = String.format(java.util.Locale.US, "%.${digits}f", a)
            return if (cost.currency.equals("USD", ignoreCase = true)) "$$value" else "$value ${cost.currency}"
        }

        fun elapsed(ms: Double): String = when {
            ms < 1000 -> "${Math.round(ms)}ms"
            ms < 60_000 -> String.format(java.util.Locale.US, "%.1fs", ms / 1000)
            else -> {
                val s = Math.round(ms / 1000)
                String.format(java.util.Locale.US, "%dm %02ds", s / 60, s % 60)
            }
        }

        private fun trim(s: String) = if (s.endsWith(".0")) s.dropLast(2) else s
    }
}

/** One row of the desktop task board. */
@Serializable
data class SyncedTask(
    val id: String,
    val title: String,
    val botId: String,
    val platformId: String = "",
    val repoName: String = "",
    val branch: String = "",
    val baseBranch: String = "",
    /** "todo" | "doing" | "review" | "done" */
    val column: String = "todo",
    val outcome: String? = null,
    val needsApproval: Boolean? = null,
    val error: String? = null,
    val stats: Stats? = null,
    val createdAt: Double = 0.0,
    val updatedAt: Double = 0.0,
    val closedAt: Double? = null
) {
    @Serializable
    data class Stats(
        val ahead: Int = 0,
        val behind: Int = 0,
        val added: Int = 0,
        val removed: Int = 0,
        val files: Int = 0,
        val uncommitted: Int = 0
    )
}
