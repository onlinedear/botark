package com.qybaihe.botark.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.qybaihe.botark.service.DirectOpenClawException
import com.qybaihe.botark.service.OpenClawSetupCode
import com.qybaihe.botark.ui.theme.ArkColors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay

private const val PAIRING_RETRY_MS = 4_000L
private const val PAIRING_MAX_RETRIES = 45

/**
 * Adds a phone-only OpenClaw bot that connects to its gateway directly, so it works with the
 * computer off. Accepts an `openclaw qr` setup code, or a gateway address plus its token. A new
 * device needs the gateway owner's approval once: the dialog shows the command and keeps retrying.
 */
@Composable
fun AddOpenClawDialog(
    initialSetupCode: String? = null,
    onAdd: suspend (name: String, gatewayUrl: String, sharedToken: String?, bootstrapToken: String?) -> Unit,
    onDismiss: () -> Unit
) {
    val palette = ArkColors.current
    val clipboard = LocalClipboardManager.current
    var name by remember { mutableStateOf("OpenClaw") }
    var setupCode by remember { mutableStateOf(initialSetupCode.orEmpty()) }
    var gatewayUrl by remember { mutableStateOf("") }
    var token by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var pairingRequestId by remember { mutableStateOf<String?>(null) }
    var waitingForApproval by remember { mutableStateOf(false) }
    // Bumped to (re)start an attempt; the effect below runs it.
    var attempt by remember { mutableIntStateOf(0) }

    val parsedCode = OpenClawSetupCode.parse(setupCode)
    val usingCode = setupCode.isNotBlank()
    val ready = !busy && if (usingCode) parsedCode != null else gatewayUrl.isNotBlank() && token.isNotBlank()

    LaunchedEffect(attempt) {
        if (attempt == 0) return@LaunchedEffect
        busy = true
        error = null
        var retries = 0
        while (true) {
            try {
                if (usingCode) {
                    val code = parsedCode ?: throw IllegalArgumentException("设置码无效")
                    if (code.isExpired()) throw IllegalArgumentException("设置码已过期，请在网关上重新运行 openclaw qr")
                    onAdd(name, code.url, null, code.bootstrapToken)
                } else {
                    onAdd(name, gatewayUrl, token, null)
                }
                busy = false
                waitingForApproval = false
                onDismiss()
                return@LaunchedEffect
            } catch (e: CancellationException) {
                throw e
            } catch (e: DirectOpenClawException.PairingRequired) {
                // The gateway now lists this phone as a pending device; retry until the owner approves it.
                pairingRequestId = e.requestId ?: pairingRequestId
                waitingForApproval = true
                if (++retries > PAIRING_MAX_RETRIES) {
                    busy = false
                    error = "还没有批准。在网关上批准后，点「重试」。"
                    return@LaunchedEffect
                }
                delay(PAIRING_RETRY_MS)
            } catch (e: Exception) {
                busy = false
                waitingForApproval = false
                error = e.message ?: "连接失败"
                return@LaunchedEffect
            }
        }
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("添加 OpenClaw 网关", fontSize = 16.sp, fontWeight = FontWeight.Bold) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    "手机直接连网关，电脑关机也能用。在网关上运行 openclaw qr 拿到设置码，或者填网关地址和令牌。",
                    fontSize = 12.sp,
                    lineHeight = 17.sp,
                    color = palette.textSecondary
                )
                OutlinedTextField(value = name, onValueChange = { name = it }, label = { Text("名称", fontSize = 12.sp) }, singleLine = true)
                OutlinedTextField(
                    value = setupCode,
                    onValueChange = { setupCode = it.trim() },
                    label = { Text("设置码", fontSize = 12.sp) },
                    maxLines = 3,
                    textStyle = androidx.compose.ui.text.TextStyle(fontSize = 12.sp, fontFamily = FontFamily.Monospace),
                    isError = usingCode && parsedCode == null
                )
                if (!usingCode) {
                    OutlinedTextField(
                        value = gatewayUrl,
                        onValueChange = { gatewayUrl = it },
                        label = { Text("网关地址（wss://…）", fontSize = 12.sp) },
                        singleLine = true
                    )
                    OutlinedTextField(
                        value = token,
                        onValueChange = { token = it },
                        label = { Text("网关令牌", fontSize = 12.sp) },
                        singleLine = true,
                        visualTransformation = androidx.compose.ui.text.input.PasswordVisualTransformation()
                    )
                }
                if (waitingForApproval) {
                    val command = "openclaw devices approve ${pairingRequestId ?: "<请求号>"}"
                    Column(
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(12.dp))
                            .background(palette.subtleFill)
                            .padding(10.dp)
                    ) {
                        Text("等待网关批准这台手机。在网关上运行：", fontSize = 12.sp, color = palette.textSecondary)
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(command, fontSize = 11.5.sp, fontFamily = FontFamily.Monospace, color = palette.textPrimary, modifier = Modifier.weight(1f))
                            Icon(
                                Icons.Rounded.ContentCopy,
                                contentDescription = "复制命令",
                                tint = palette.textSecondary,
                                modifier = Modifier
                                    .size(18.dp)
                                    .clickable { clipboard.setText(AnnotatedString(command)) }
                            )
                        }
                        if (busy) {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(12.dp))
                                Text("批准后会自动完成", fontSize = 11.5.sp, color = palette.textTertiary)
                            }
                        }
                    }
                }
                if (error != null) Text(error!!, fontSize = 12.sp, color = palette.rose)
            }
        },
        confirmButton = {
            TextButton(enabled = ready, onClick = { attempt++ }) {
                Text(if (busy) "连接中..." else if (error != null && waitingForApproval) "重试" else "添加")
            }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("取消") } }
    )
}
