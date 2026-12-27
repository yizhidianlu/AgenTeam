<div align="center">

<img src="src/renderer/assets/brand/agenteam-mark.svg" width="76" alt="AgenTeam">

# AgenTeam

**一个文件夹就是一支团队。**

**简体中文** · [English](README.en.md)

[![Stars](https://img.shields.io/github/stars/yizhidianlu/AgenTeam)](https://github.com/yizhidianlu/AgenTeam/stargazers) [![Test](https://img.shields.io/github/actions/workflow/status/yizhidianlu/AgenTeam/test.yml?branch=main&label=Test)](https://github.com/yizhidianlu/AgenTeam/actions/workflows/test.yml) [![License](https://img.shields.io/badge/license-AGPL--3.0--only-blue)](LICENSE) ![Desktop](https://img.shields.io/badge/desktop-Windows%20%7C%20macOS-555) ![Node](https://img.shields.io/badge/node-%3E%3D24.14-339933)

[快速开始](#快速开始) · [协作](#协作) · [扩展](#扩展) · [安全](#安全) · [开发](#开发) · [更新日志](CHANGELOG.md)

</div>

AgenTeam 是本机优先的桌面 AI 工作台。打开项目文件夹，为研究、写作和复核分别指定智能体与模型。下次回来，团队仍保留原来的成员、分工和工作记录。

## 快速开始

| 平台 | 安装与构建 |
| --- | --- |
| Windows 10+ x64 | 正式发布平台。在 [Releases](https://github.com/yizhidianlu/AgenTeam/releases) 查看可用安装包。若暂无发布，可按 [Windows 指南](specs/guides/windows_build_guide.md) 构建。 |
| macOS 13+ · Apple Silicon / Intel | 独立内测构建。参见 [构建工作流](.github/workflows/macos-unsigned-dmg.yml) 和 [开发指南](DEVELOPMENT.md)。 |

安装版自带 Node.js。下文介绍主线能力，已发布版本的差异见 [更新日志](CHANGELOG.md) 的 Unreleased 部分。

1. 在设置中[连接模型供应商](bundled-skills/agenteam-docs/references/models-providers-runtimes.md)，按提示登录或配置 API 密钥。
2. 点侧栏 **+** [新建团队](bundled-skills/agenteam-docs/references/workspaces-sessions-files.md)。可以从空白开始，使用项目执行或顾问模板，也可以导入本地目录。
3. 选择智能体，先用规划模式试一个可核对的任务。

> 阅读这个目录里的项目文档，列出尚未决定的三件事。每项附文件路径和原文依据，找不到就标明缺失。

## 协作

| 工作环节 | 在桌面上能做什么 |
| --- | --- |
| [分工](specs/tech_docs/multi_agent_runtime.md) | 为持久成员分别选用内置 Claude Agent SDK、Claude Code、Codex 或 Antigravity CLI。兼容模型可在会话内切换，跨 Runtime 可通过分叉接续上下文。 |
| [多模型评审](CHANGELOG.md) | 顾问席在只读会话中独立初审，首轮看不到其他席位的答复。可安排多轮讨论，由宿主计票，结果汇入决策卡。 |
| [查看进度与成果](CHANGELOG.md) | 团队看板（TeamBoard）展示活跃成员和决策记录。每轮结束后从产物卡打开生成的文件，HTML 可切换预览与源码。 |
| [跟踪事项](src-tauri/src/matter/) | 项目管理以事项（Matter）追踪交付，Rust 统一写入台账。红点只提示需要你决定的事项。 |
| [查看订阅额度](specs/tech_docs/subscription_quota.md) | 查看 Claude、Codex 和 Antigravity 返回的用量窗口、重置时间和额度提醒。 |

### 团队记忆

应用数据与默认团队目录保存在本机 `~/.agenteam` 下。导入已有项目时，团队配置可以与工作目录分开。[内置模板](bundled-workspaces/atmer/CLAUDE.md)用普通 Markdown 文件记录团队灵魂和三层记忆。

| 位置 | 记录内容 |
| --- | --- |
| `.claude/rules/` | 身份、协作风格、用户偏好与核心记忆（`04-MEMORY.md`） |
| `memory/topics/` | 按项目整理的决策、依据和下一步 |
| `memory/YYYY-MM-DD.md` | 当天的工作日志 |

### 持续推进

- [目标模式](bundled-skills/agenteam-docs/references/automation.md)让当前会话围绕一个目标持续多轮，直到暂停或达到终止条件。定时任务适合按计划重复执行的工作。
- [本地命令检测](specs/tech_docs/task_center.md)（command Detector）先运行本地检查。`quiet` 不调用模型，消耗零模型 Token。`activate` 将变化证据交给智能体。
- [网络恢复](specs/tech_docs/network_interruption_resume.md)后，符合条件的中断桌面对话会自动尝试续跑一次。

## 扩展

| 入口 | 能力与边界 |
| --- | --- |
| [知识库](specs/tech_docs/knowledge_base.md) | 主线的知识流按天展示资料。选择收录范围后，绑定知识库的智能体才能检索和引用相应内容。 |
| [录音与云转写](specs/tech_docs/recording_and_speech_recognition.md) | 可将录音送往云端转写，也可通过 [Plaud 连接器](specs/tech_docs/plaud_connector.md)同步录音文本到记录。同步与收录到知识库分开管理。 |
| [学术文献](src/shared/literatureConfig.ts) | 文献下载器 v2 支持 Crossref、PubMed、Europe PMC、arXiv 和 OpenAlex。通过开放获取或机构授权查找全文，[PDF 校验](src/server/plugins/literature-verifier.ts)区分已核实、未确认和不匹配。 |
| [聊天机器人](bundled-skills/agenteam-docs/references/agents-channels.md) | 通过内置渠道或 [OpenClaw 桥接](specs/tech_docs/plugin_bridge_architecture.md)接入微信、飞书、企微、钉钉、QQ 和 Telegram。 |
| [邮箱](specs/tech_docs/mail_connector.md) | 连接 Gmail 或 IMAP。同团队桌面对话可单跳委托只读检索和阅读。仅桌面直聊可保存回复草稿，不能发送、删除或移动邮件。 |
| [插件中心](bundled-skills/agenteam-docs/references/tools-skills-plugins.md) | 团队插件包括官方工具和社区扩展。加入组织后可解锁专属插件与技能包。官方技能可独立于客户端更新。 |
| [AgenTeam Hub](specs/tech_docs/hub_account.md) | 多个组织可分别提供只读的 `org:<slug>` 模型目录。网关按组织校验授权与额度，个人供应商可并存。 |
| [AgentNet](specs/tech_docs/agent_network.md) · [CLI](specs/tech_docs/cli_architecture.md) | 通过设备组网联系其他设备上的智能体。显式开启外部访问后，本机程序可通过 `agenteam` 调用开放的命令。 |

## 安全

- **数据流向** · 文件保存在本机。使用远程模型、云转写或消息渠道时，相关内容会发送给对应服务。邮箱和 Plaud 凭据存入系统钥匙串。
- **[权限](bundled-skills/agenteam-docs/references/settings-safety.md)** · 规划模式、请求批准、智能批准、完全自主的实际权限取决于 Runtime。完全自主可能跳过文件修改确认。托管 Codex 的[顾问策略](src/shared/advisoryTeamPolicy.ts)使用非交互只读档。
- **HTML 预览** · 产物在独立不透明源的沙盒 iframe 中打开。预览文档首行设置静态内容安全策略（CSP）。
- **[桌面控制](specs/tech_docs/cuse_bundle.md)** · 桌面伴宠提示操作状态。Cuse 在支持时优先使用后台定向输入，避免抢焦。macOS 支持后台操作，Windows 仅支持前台操作。需要中止时，从系统托盘选择“急停桌面控制”。

## 开发

```mermaid
flowchart TD
  UI["React 19 · src/renderer"] --> Host["Tauri v2 / Rust · src-tauri"]
  CLI["agenteam CLI"] --> API["Admin / Management API"]
  API --> Host
  API --> Node["Node.js Sidecar · src/server"]
  Host --> Node
  Host --> Store["Local stores"]
  Node --> Engine["SessionEngine"]
  Engine --> SDK["Claude Agent SDK"]
  Engine --> Claude["Claude Code"]
  Engine --> Codex["Codex"]
  Engine --> AGY["Antigravity CLI"]
```

[架构说明](specs/ARCHITECTURE.md)涵盖进程边界。Rust 管理桌面生命周期和持久化，Sidecar 通过 SessionEngine 调度会话。[共享类型](src/shared/)定义跨进程契约。

准备 [Node.js ≥24.14 和 npm ≥11.15](package.json)，通过 rustup 使用[指定的 Rust 工具链](rust-toolchain.toml)。首次构建原生推理资源需要 CMake 3.28+ 和平台 C/C++ 工具链。

```bash
git clone https://github.com/yizhidianlu/AgenTeam.git
cd AgenTeam
```

| 平台 | 在仓库根目录依次运行 |
| --- | --- |
| Windows PowerShell · MSVC | `.\setup_windows.ps1` → `.\build_windows.ps1` |
| macOS · Apple Clang | `./setup.sh` → `./start_dev.sh` |
| [Ubuntu 24.04 x64](specs/guides/linux_build_guide.md) | `./setup.sh` → `./build_dev_linux.sh` |

| 命令 | 用途 |
| --- | --- |
| `npm run dev` | 通过 `start_dev.sh` 启动开发环境 |
| `npm run tauri:dev` | 准备原生资源并启动 Tauri 开发模式 |
| `npm test` | 测试分类、构建脚本、单元、DOM 和集成测试 |
| `npm run typecheck` · `npm run lint` | 检查类型、代码规范、依赖边界和文档 |

### 文档与贡献

[开发指南](DEVELOPMENT.md) · [产品指南](bundled-skills/agenteam-docs/references/) · [技术文档](specs/tech_docs/) · [Windows 发布流程](docs/release.md) · [贡献指南](CONTRIBUTING.md) · [安全报告](SECURITY.md)

## Star History

[Star History · yizhidianlu/AgenTeam](https://star-history.com/#yizhidianlu/AgenTeam&Date)

## 致谢与许可

感谢 Tauri、React、Node.js 和各 Runtime 的维护者。AgenTeam 采用 [AGPL-3.0-only](LICENSE) 许可。第三方组件与署名见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
