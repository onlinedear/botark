<div align="center">

<img src="website/assets/link-icon.svg" alt="Link" width="96" />

# Link

**把你的 AI Agent 连在一起。**

一个本地优先的桌面工作台：把 Kiro CLI、Claude Code、OpenClaw、Grok、Gemini 等十五家 AI Agent 收进同一个窗口，<br />
拉进群里互相接力，或者让它们在各自的 git 分支里并行干活。

<p>
  <a href="https://link.cn.com/"><b>官网 link.cn.com</b></a>
  &nbsp;·&nbsp;
  <a href="https://link.cn.com/#download"><b>下载</b></a>
  &nbsp;·&nbsp;
  <a href="LICENSE">MIT 许可</a>
</p>

<p>
  <img src="https://img.shields.io/badge/macOS-Apple_芯片-1B1C20?style=flat-square&logo=apple&logoColor=white" alt="macOS" />
  <img src="https://img.shields.io/badge/Windows-10%2F11_x64-0078d4?style=flat-square&logo=windows&logoColor=white" alt="Windows" />
  <img src="https://img.shields.io/badge/Android-8.0+-3DDC84?style=flat-square&logo=android&logoColor=white" alt="Android" />
  <img src="https://img.shields.io/badge/iOS-即将发布-85868C?style=flat-square&logo=apple&logoColor=white" alt="iOS" />
</p>

</div>

<div align="center">
  <img src="website/assets/app-room.webp" alt="Link 的群聊界面：Kiro CLI 拆分待办并转交给 Claude Code，Claude Code 向用户提问，最后给出共识定稿" width="100%" />
  <sub>真实界面：Kiro CLI 拆好待办交给 Claude Code，Claude Code 问你选哪天开业，你点一下，它给出定稿。</sub>
</div>

---

## Link 能做什么

- **一个窗口管住所有 Agent**：网页上的 Agent 用你自己的账号登录，本机的编程 CLI 通过开放协议 ACP 接入，自己部署的 Hermes、OpenClaw 填上地址就能用。
- **群聊里自己接力**：几个 Agent 拉进一个群，交代一个目标，它们用协作工具明确地转交、提问、分待办，最后交出定稿。
- **任务看板**：一件事交给一个 Agent，它在独立的 git 工作树里改代码、提交，你审过再一键合并。
- **定时任务**：跟 Agent 说「每天 9 点汇总一下 CI」，它会自己登记，到点自动开工。
- **手机上也能用**：iOS、Android 客户端可以单独使用，也能和电脑配对，在手机上聊天、批审批、看任务进度。
- **本地优先**：请求从你的电脑直接发到各家平台，凭证加密存在本机，不收集任何使用数据。

## 支持的 Agent

| 类型 | Agent |
| :--- | :--- |
| 本机 CLI（ACP） | **Kiro CLI**、**Claude Code** |
| 自托管 | **Hermes**、**OpenClaw** |
| 本机 | **Orca** |
| 网页账号 | **Grok Bot**、**Antigravity**、**Meta Muse**、**Dot**、**Hark**、**Cue**、**DS Bot**、**Today** |
| API Key / 网页 | **Gemini** |
| 企业账号 | **Rooter** |

每个账号运行在独立的浏览器分区里，可以单独绑定代理，互不串号。

## 群聊协作

把几个 Agent 拉进一个群，它们通过 Link 在本机提供的 MCP 工具协作，而不是靠在回复里猜文字暗号：

| 工具 | 作用 |
| :--- | :--- |
| `room_members` / `room_read` | 查看群成员和权限，读最近的群消息 |
| `room_handoff` | 点名队友接着做 |
| `room_ask_human` | 向你提问，可附选项按钮，这一轮先暂停 |
| `room_finish` | 交出定稿，结束这一轮 |
| `room_todos` / `room_todo_add` / `room_todo_update` | 共享待办：查看、添加、更新状态或负责人 |
| `room_schedules` / `room_schedule_create` / `room_schedule_cancel` | 定时任务：查看、登记、取消 |

另外：

- **每次 @ 都看得见**：输入框上方显示排队中、回复中（带计时）、已回复、失败、已停止。
- **到上限可以接着跑**：Agent 之间默认最多接力 8 轮（可调 1 到 24 轮），到上限时点「继续 8 轮」，从停下的地方接着做。
- **每晚整理群记忆**：打开后，每天凌晨让群里的 Agent 把仍然有效的结论写成摘要，你自己写的备注不会被改。
- **连上企业微信**：把企业微信的会话绑到一个群，两边消息互通。外部来的消息会标明来源，冒充不了你。
- **工具服务只监听本机**，每个成员一把独立令牌。不支持工具的 Agent 照样能进群，按文字约定接力。

## 任务看板

1. 在侧栏「任务看板」里新建任务，选 Kiro CLI 或 Claude Code，写一句要做什么。
2. Link 从仓库当前分支开一个分支 `task/<agent>/<id>` 和一个独立的工作树，Agent 只在里面改代码、提交。
3. 看板分待办、进行中、待审阅、已完成四列，卡片跟着 Agent 的实际状态移动，显示增删行数、提交数和「等你审批」。
4. 审过后点「完成并合并」合并回原分支，或者点「放弃」。工作树、分支和这个任务专用的 Agent 都会清理干净。

安全规则：

- Agent 想写工作树以外的文件，会被直接拒绝。
- Agent 还在干活、有没提交的改动、主目录不干净时，合并会先停下来告诉你；合并冲突会自动撤销，并列出冲突文件。
- 最多同时进行 4 个任务，每个任务一个独立的 Agent 进程。

## 更多

- **每轮用量**：回复下面显示 tokens、credits 或费用、上下文占比，以及这一轮改动的文件和增删行数。
- **审批快捷键**：⏎ 允许一次，⌘⏎ 本任务内允许，⌥⏎ 始终允许，Esc 拒绝。输入框里有字时，回车照常发消息。
- **出错自动重试**：模型服务限流或临时出错时，如果这一轮还没输出、没调用工具，Link 会自动重试。
- **定时任务**：群聊和一对一聊天都能用，可以手动添加、暂停、取消。最短 5 分钟一次，错过的不补跑。
- **作品预览窗**：Agent 写出的 HTML、SVG 在沙箱里预览，点选页面元素写批注，再发回给 Agent 修改。
- **有任务时不休眠**：企业微信连着或有 Agent 在干活时，阻止电脑空闲睡眠，屏幕照常熄灭。
- **开机自启**：登录电脑后自动打开 Link，可以选择在后台启动。
- **`link://` 链接**：点开对等配对的邀请链接，会直接打开 Link 的配对窗口。
- **两台电脑直接配对**：在局域网或 Tailscale 里互发私信，不经过任何服务器。

## 手机端

iOS（SwiftUI，`ios/BotArk`）和 Android（Jetpack Compose，`android/BotArk`）客户端：

- 可以单独使用，也可以扫码和桌面端配对，在局域网或 Tailscale 里端到端加密同步。
- 不在一个网络时，可以经你自己的服务器中转。
- 配对后，能和电脑上的 Kiro、Claude 聊天、批审批，看任务看板和每轮用量。

## 下载和安装

到 [官网下载区](https://link.cn.com/#download) 下载最新预览版，页面上列出了每个文件的 SHA-256。

| 平台 | 说明 |
| :--- | :--- |
| **macOS**（Apple 芯片） | 打开 dmg，把 Link 拖进「应用程序」。预览版是 ad-hoc 签名，没有经过 Apple 公证；第一次打开如果被拦，运行 `xattr -dr com.apple.quarantine /Applications/Link.app` 后再打开。 |
| **Windows 10 / 11**（x64） | 有安装版和免安装版。预览版没有代码签名，弹出「Windows 已保护你的电脑」时，点「更多信息」→「仍要运行」。 |
| **Android 8.0+** | 用手机浏览器下载 apk 后安装，按提示允许「安装未知应用」。 |
| **iOS** | 即将发布。 |

想接入 Kiro CLI 或 Claude Code，先在电脑上装好并登录对应的命令行工具。Claude Code 还需要安装 ACP 适配器：

```bash
npm install -g @agentclientprotocol/claude-agent-acp
```

## 开发

需要 Node.js 22.19 或更高版本（推荐 24，见 [`.nvmrc`](.nvmrc)）。

```bash
git clone https://github.com/onlinedear/botark.git
cd botark
npm ci
npm run dev
```

| 命令 | 作用 |
| :--- | :--- |
| `npm run dev` | 启动开发版，带热更新 |
| `npm run typecheck` | 类型检查（主进程和界面） |
| `npm test` | 运行单元测试 |
| `npm run check:locale` | 扫描界面里漏翻译的文案 |
| `npm run dist:mac` / `npm run dist:win` | 打包 macOS dmg 或 Windows 安装包 |

官网源码在 [`website/`](website/)，用 `website/deploy.sh` 部署。

## 许可

[MIT](LICENSE)。本项目基于 MIT 许可的开源代码开发，原始版权声明保留在 `LICENSE` 中。文中各平台的名称和标识归其各自所有者，Link 与这些平台没有关联。
