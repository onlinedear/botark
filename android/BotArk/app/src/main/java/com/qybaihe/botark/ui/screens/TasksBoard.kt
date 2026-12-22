package com.qybaihe.botark.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.ExpandLess
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material.icons.rounded.ViewKanban
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.qybaihe.botark.model.SyncedTask
import com.qybaihe.botark.ui.theme.ArkColors
import com.qybaihe.botark.ui.theme.ArkMonoFamily
import com.qybaihe.botark.ui.theme.ArkSansFamily

private val TASK_COLUMNS = listOf("doing" to "进行中", "review" to "待审", "todo" to "待办", "done" to "已结束")

/** Desktop task board, read-only: a summary card that expands into tasks by column. */
@Composable
fun TasksBoardCard(tasks: List<SyncedTask>, openableBotIds: Set<String>, onOpenBot: (String) -> Unit) {
    val palette = ArkColors.current
    var expanded by remember { mutableStateOf(false) }
    val open = tasks.filter { it.column != "done" }
    val review = open.count { it.column == "review" }
    val approvals = open.count { it.needsApproval == true }
    val shape = RoundedCornerShape(16.dp)

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(palette.surface, shape)
            .border(0.8.dp, palette.hairline, shape)
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier
                .fillMaxWidth()
                .clickable { expanded = !expanded }
                .padding(12.dp)
        ) {
            Icon(Icons.Rounded.ViewKanban, contentDescription = null, tint = palette.textPrimary, modifier = Modifier.size(20.dp))
            Spacer(Modifier.width(10.dp))
            Column(Modifier.weight(1f)) {
                Text("任务看板", fontSize = 14.sp, fontFamily = ArkSansFamily, fontWeight = FontWeight.SemiBold, color = palette.textPrimary)
                Text("${open.size} 个未完成 · $review 个待审", fontSize = 11.5.sp, fontFamily = ArkSansFamily, color = palette.textSecondary)
            }
            if (approvals > 0) {
                Pill("$approvals 个等你审批", palette.amber)
                Spacer(Modifier.width(6.dp))
            }
            Icon(
                if (expanded) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                contentDescription = if (expanded) "收起" else "展开",
                tint = palette.textTertiary
            )
        }
        if (expanded) {
            Column(
                verticalArrangement = Arrangement.spacedBy(10.dp),
                modifier = Modifier.padding(start = 12.dp, end = 12.dp, bottom = 12.dp)
            ) {
                TASK_COLUMNS.forEach { (id, title) ->
                    val rows = tasks.filter { it.column == id }
                    if (rows.isNotEmpty()) {
                        Text("$title · ${rows.size}", fontSize = 11.5.sp, fontWeight = FontWeight.SemiBold, color = palette.textSecondary)
                        rows.forEach { task ->
                            val canOpen = id != "done" && task.botId in openableBotIds
                            TaskRow(task, canOpen) { onOpenBot(task.botId) }
                        }
                    }
                }
                Text("完成、合并或放弃任务，请在电脑上操作。", fontSize = 11.sp, color = palette.textTertiary)
            }
        }
    }
}

@Composable
private fun TaskRow(task: SyncedTask, canOpen: Boolean, onOpen: () -> Unit) {
    val palette = ArkColors.current
    val shape = RoundedCornerShape(12.dp)
    Column(
        verticalArrangement = Arrangement.spacedBy(4.dp),
        modifier = Modifier
            .fillMaxWidth()
            .background(palette.subtleFill, shape)
            .then(if (canOpen) Modifier.clickable(onClick = onOpen) else Modifier)
            .padding(10.dp)
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                task.title,
                fontSize = 13.5.sp,
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.SemiBold,
                color = palette.textPrimary,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
            if (task.needsApproval == true) Pill("等你审批", palette.amber)
            when (task.outcome) {
                "merged" -> Pill("已合并", palette.emerald)
                "discarded" -> Pill("已放弃", palette.textSecondary)
            }
            if (canOpen) Icon(Icons.Rounded.ChevronRight, contentDescription = "打开对话", tint = palette.textTertiary, modifier = Modifier.size(18.dp))
        }
        Text(
            "${task.repoName} · ${task.branch} → ${task.baseBranch}",
            fontSize = 10.5.sp,
            fontFamily = ArkMonoFamily,
            color = palette.textSecondary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
        )
        task.stats?.let { st ->
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("${st.files} 个文件", fontSize = 10.5.sp, fontFamily = ArkMonoFamily, color = palette.textSecondary)
                if (st.added > 0) Text("+${st.added}", fontSize = 10.5.sp, fontFamily = ArkMonoFamily, color = palette.emerald)
                if (st.removed > 0) Text("−${st.removed}", fontSize = 10.5.sp, fontFamily = ArkMonoFamily, color = palette.rose)
                if (st.ahead > 0) Text("${st.ahead} 个提交", fontSize = 10.5.sp, fontFamily = ArkMonoFamily, color = palette.textSecondary)
                if (st.uncommitted > 0) Text("${st.uncommitted} 个未提交", fontSize = 10.5.sp, fontFamily = ArkMonoFamily, color = palette.textSecondary)
            }
        }
        task.error?.takeIf { it.isNotBlank() }?.let {
            Text(it, fontSize = 11.5.sp, color = palette.rose, maxLines = 3, overflow = TextOverflow.Ellipsis)
        }
    }
}

@Composable
private fun Pill(text: String, color: Color) {
    Text(
        text,
        fontSize = 10.5.sp,
        fontWeight = FontWeight.Medium,
        color = color,
        modifier = Modifier
            .background(color.copy(alpha = 0.12f), RoundedCornerShape(50))
            .padding(horizontal = 7.dp, vertical = 2.dp)
    )
}
