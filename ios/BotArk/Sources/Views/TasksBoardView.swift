import SwiftUI

/// Entry card on the chat list: counts of the desktop task board.
struct TaskBoardEntryCard: View {
    let tasks: [SyncedTask]
    let action: () -> Void

    var body: some View {
        let open = tasks.filter { $0.column != "done" }
        let review = open.filter { $0.column == "review" }.count
        let approvals = open.filter { $0.needsApproval == true }.count
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: "square.grid.3x1.below.line.grid.1x2")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(ArkTheme.ink)
                    .frame(width: 32, height: 32)
                    .background(ArkTheme.subtleFill, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                VStack(alignment: .leading, spacing: 2) {
                    Text(String(localized: "Task board"))
                        .font(ArkFont.semibold(14))
                        .foregroundStyle(.primary)
                    Text(String.localizedStringWithFormat(String(localized: "%lld open · %lld to review"), Int64(open.count), Int64(review)))
                        .font(ArkFont.regular(11.5))
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 8)
                if approvals > 0 {
                    Text(String.localizedStringWithFormat(String(localized: "%lld need approval"), Int64(approvals)))
                        .font(ArkFont.medium(11))
                        .foregroundStyle(ArkTheme.amber)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(ArkTheme.amber.opacity(0.12), in: Capsule())
                }
                Image(systemName: "chevron.right")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(.tertiary)
            }
            .padding(12)
            .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(ArkTheme.hairline, lineWidth: 0.8))
        }
        .buttonStyle(.plain)
    }
}

/// The desktop task board, read-only: tasks by column; tapping one opens its chat.
struct TasksBoardView: View {
    @Bindable var store: BotArkStore
    let onOpenChat: (String) -> Void
    @Environment(\.dismiss) private var dismiss

    private static let columns: [(id: String, title: String)] = [
        ("doing", String(localized: "In progress")),
        ("review", String(localized: "To review")),
        ("todo", String(localized: "To do")),
        ("done", String(localized: "Finished"))
    ]

    var body: some View {
        let tasks = store.snapshot.tasks ?? []
        NavigationStack {
            List {
                if tasks.isEmpty {
                    Text(String(localized: "No tasks. Create one on the computer from the task board."))
                        .font(ArkFont.regular(13))
                        .foregroundStyle(.secondary)
                }
                ForEach(Self.columns, id: \.id) { column in
                    let rows = tasks.filter { $0.column == column.id }
                    if !rows.isEmpty {
                        Section {
                            ForEach(rows) { task in
                                let canOpen = column.id != "done" && store.snapshot.bots.contains { $0.id == task.botId }
                                Button {
                                    guard canOpen else { return }
                                    dismiss()
                                    onOpenChat(task.botId)
                                } label: {
                                    TaskRow(task: task, canOpen: canOpen)
                                }
                                .buttonStyle(.plain)
                                .disabled(!canOpen)
                            }
                        } header: {
                            Text("\(column.title) · \(rows.count)")
                        }
                    }
                }
                Section {
                    Text(String(localized: "Finish, merge or discard tasks on the computer."))
                        .font(ArkFont.regular(11.5))
                        .foregroundStyle(.tertiary)
                }
            }
            .navigationTitle(String(localized: "Task board"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(String(localized: "Close")) { dismiss() }
                }
            }
        }
    }
}

private struct TaskRow: View {
    let task: SyncedTask
    let canOpen: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 6) {
                Text(task.title)
                    .font(ArkFont.semibold(14))
                    .foregroundStyle(.primary)
                    .lineLimit(2)
                Spacer(minLength: 6)
                if task.needsApproval == true {
                    badge(String(localized: "Needs approval"), ArkTheme.amber)
                }
                if task.outcome == "merged" {
                    badge(String(localized: "Merged"), ArkTheme.emerald)
                } else if task.outcome == "discarded" {
                    badge(String(localized: "Discarded"), Color.secondary)
                }
                if canOpen {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(.tertiary)
                }
            }
            Text("\(task.repoName) · \(task.branch) → \(task.baseBranch)")
                .font(ArkFont.mono(10.5))
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .truncationMode(.middle)
            if let stats = task.stats {
                HStack(spacing: 8) {
                    Text(String.localizedStringWithFormat(String(localized: "%lld files"), Int64(stats.files)))
                    if stats.added > 0 { Text("+\(stats.added)").foregroundStyle(ArkTheme.emerald) }
                    if stats.removed > 0 { Text("−\(stats.removed)").foregroundStyle(ArkTheme.rose) }
                    if stats.ahead > 0 { Text(String.localizedStringWithFormat(String(localized: "%lld commits"), Int64(stats.ahead))) }
                    if stats.uncommitted > 0 { Text(String.localizedStringWithFormat(String(localized: "%lld uncommitted"), Int64(stats.uncommitted))) }
                }
                .font(ArkFont.mono(10.5))
                .foregroundStyle(.secondary)
            }
            if let error = task.error, !error.isEmpty {
                Label(error, systemImage: "exclamationmark.triangle.fill")
                    .font(ArkFont.regular(11.5))
                    .foregroundStyle(ArkTheme.rose)
                    .lineLimit(3)
            }
        }
        .padding(.vertical, 3)
        .contentShape(Rectangle())
    }

    private func badge(_ text: String, _ color: Color) -> some View {
        Text(text)
            .font(ArkFont.medium(10.5))
            .foregroundStyle(color)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(color.opacity(0.12), in: Capsule())
    }
}
