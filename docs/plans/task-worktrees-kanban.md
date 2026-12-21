# 规划：任务工作树 + 看板

状态：草案，待 Steven 拍板（见文末「需要你决定的」）
参考：群岛 Archipelago 的 `task-workdir-core.ts`、`kanban-core.ts`（Apache-2.0，https://github.com/xianglifei/archipelago-app）

## 要解决的问题

现在 Kiro CLI 和 Claude Code 在 Link 里各只有一个工作目录（账号设置里的 cwd）。同一个仓库想让 Agent 同时做两件事，它们会改同一份文件、互相踩；做到一半也没有地方看「哪件事做到哪了」。

目标：
1. 每件事是一个**任务**，有自己的会话和自己的 Git 工作树（独立分支），多个任务可以同时跑。
2. 一个**看板**按真实进度显示所有任务：待办 / 进行中 / 待审阅 / 已完成。
3. 点「完成」时，把任务分支合并回原分支并清理工作树；有冲突就停下来交给人。

不做：
- 不替代 Orca。Link 里接入的 Orca Bot 自己管理工作树，这里只针对走 ACP 的 Kiro CLI 和 Claude Code。
- 不做跨机器的任务同步（手机端第一版只读）。

## 关键事实（已核对）

- ACP 的 `session/new` 本来就带 `cwd` 参数，按协议一个 Agent 进程可以开多个会话、各用不同目录。Link 现在的 `AcpAgent` 把账号的 cwd 传给每个会话（`src/main/acp/acpAgent.ts` 的 `session/new` / `session/load`）。
- **未核对**：Kiro CLI 和 Claude Code 的 ACP 适配器是否真的按会话的 cwd 执行工具，而不是用进程启动时的目录。这是第一步要实测的，结论决定是「一个进程多个会话」还是「每个任务一个 Agent 进程」。
- ACP 的权限请求带 `locations`（要动的文件路径），Link 能在弹审批卡之前看到路径。所以可以做「工作树外的写入直接拒绝」的硬围栏。
- 群聊已有待办（`RoomTodo`：open / doing / done，最多 50 条），可以作为任务卡的来源之一。
- 这轮刚做的「本轮改动文件列表」（`src/shared/turnFiles.ts`）可以直接用在任务卡上，显示这个任务累计改了哪些文件。

## 数据模型

```ts
interface LinkTask {
  id: string                 // task_xxxxxx
  title: string
  botId: string              // 执行这个任务的 Kiro / Claude Bot
  accountId: string
  conversationId: string     // 任务自己的会话，和这个 Bot 的日常对话分开
  repoRoot: string           // 仓库主目录（realpath）
  baseBranch: string         // 建任务时所在分支，完成时合并回这里
  branch: string             // task/<bot 名>/<id 后 6 位>
  worktreePath: string
  wtState: 'none' | 'preparing' | 'ready' | 'finalizing' | 'closing' | 'closed' | 'error'
  column: 'todo' | 'doing' | 'review' | 'done'
  error?: string             // 人能看懂的原因，例如「合并冲突：src/a.ts」
  createdAt: number
  updatedAt: number
  origin?: { roomId: string; todoId: string }   // 从群聊待办转来的
}
```

工作树状态机照搬群岛的迁移表，所有状态变化都只能走合法迁移，写库前校验：

```
none → preparing → ready ⇄ finalizing → closing → closed
                     ↘ error ↙（任何中间态都可以进 error，修好后回 none 重来）
```

看板列由事件推动，不让用户随手拖乱：
- 建卡 → `todo`
- 发出第一条消息、Agent 开始干活 → `doing`
- 一轮结束且这轮有文件改动 → `review`（卡上显示改动文件和增删行数）
- 用户点「完成」并合并成功 → `done`
- 用户在 `review` 里继续追问 → 回到 `doing`

存储：`userData/link-tasks.json`（主进程读写，原子写入），会话记录照旧存在原来的地方。

## 分阶段

| 阶段 | 内容 | 验收 | 估计 |
|---|---|---|---|
| P0 实测 | 用 Kiro 和 Claude 各开两个不同 cwd 的会话，确认工具在各自目录执行 | 一份结论：共用进程 / 每任务一进程 | 半天 |
| P1 核心 | `src/main/tasks/`：git 调用（`execFile` 参数数组，不走 shell）、状态机、分支名清洗、存储；纯逻辑全部单测 | 能建、能列、能删工作树，单测覆盖迁移表和分支命名 | 1 天 |
| P2 任务会话 | 任务用自己的 conversationId 和工作树 cwd 开 ACP 会话；侧栏「任务」分组；工作树外的写入权限自动拒绝并在聊天里说明 | 两个任务同时改同一仓库，互不影响 | 1–1.5 天 |
| P3 看板 | 四列看板页 + 列表视图；卡片显示 Bot、分支、改动文件、最后动静；点卡片进任务会话 | 列随真实进度流转 | 1–1.5 天 |
| P4 收尾 | 「完成」：先确认工作树干净（未提交的改动让 Agent 提交或询问），再合并回 baseBranch；冲突就标 `error` 并保留工作树；成功后删工作树和分支 | 正常合并、冲突、主目录有未提交改动三种情况都有测试 | 1 天 |
| P5 联动 | 群聊待办一键转任务卡；手机端只读看板；任务完成通知 | — | 1 天 |

合计约 6–7 天，P0 的结论可能让 P2 多或少半天。

## 风险

- **主目录不干净**：建任务、合并前都要检查。合并只在主目录干净且当前分支就是 baseBranch 时进行，否则停下提示，不自动 stash。
- **依赖安装**：新工作树没有 `node_modules` 之类的依赖。第一版在任务设置里留一条可选的「准备命令」（例如 `npm ci`），由用户填写，Agent 执行时照常走审批。
- **磁盘占用**：工作树放在仓库外（见下），看板显示每个工作树大小，提供一键清理已完成的。
- **Agent 进程数**：如果 P0 结论是每任务一个进程，同时运行的任务数要设上限（默认 3）。

## 需要你决定的

1. **完成时怎么收尾**：本地直接合并回原分支（群岛的做法），还是推送任务分支、去 GitHub 开 PR？也可以两个都做，默认其中一个。
2. **工作树放哪**：仓库旁边的 `<仓库>.link-worktrees/`，还是统一放 `~/Link/worktrees/<仓库名>/`？
3. **工作树外的写入**：一律自动拒绝（安全，但 Agent 改不了仓库外的配置），还是照常弹审批卡让你决定？
4. **手机端**：第一版只读看板，还是也能在手机上建任务、点完成？
