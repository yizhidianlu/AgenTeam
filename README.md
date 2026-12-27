<p align="center">
  <img src="src/renderer/assets/brand/agenteam-mark.svg" width="76" alt="AgenTeam">
</p>

<h1 align="center">AgenTeam</h1>

<p align="center"><b>一个文件夹就是一支团队。</b></p>

<p align="center"><b>简体中文</b> · <a href="README.en.md">English</a></p>

<p align="center">
  <a href="https://github.com/yizhidianlu/AgenTeam/stargazers"><img src="https://img.shields.io/github/stars/yizhidianlu/AgenTeam?label=Stars&labelColor=24292F&color=B8593A" alt="Stars"></a>
  <a href="https://github.com/yizhidianlu/AgenTeam/actions/workflows/test.yml"><img src="https://img.shields.io/github/actions/workflow/status/yizhidianlu/AgenTeam/test.yml?branch=main&label=Test&labelColor=24292F" alt="Test"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0--only-57606A?labelColor=24292F" alt="License: AGPL-3.0-only"></a>
  <img src="https://img.shields.io/badge/Desktop-Windows%20%7C%20macOS-57606A?labelColor=24292F" alt="Desktop: Windows | macOS">
  <img src="https://img.shields.io/badge/Node-%3E%3D24.14-2F6B4F?labelColor=24292F" alt="Node >=24.14">
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> · <a href="#协作">协作</a> · <a href="#扩展">扩展</a> · <a href="#安全">安全</a> · <a href="#开发">开发</a> · <a href="CHANGELOG.md">更新日志</a>
</p>

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/hero-geek-dark.svg">
  <img src="docs/assets/readme/hero-geek-light.svg" width="100%" alt="一个项目文件夹，长出一支持久的多模型智能体团队">
</picture>
</p>

打开一个项目文件夹，给每位成员指定岗位和模型。下次回来，团队还在。

## 快速开始

| 平台 | 获取 |
| --- | --- |
| **Windows 10+ x64** | 正式版 · [Releases](https://github.com/yizhidianlu/AgenTeam/releases) |
| **macOS 13+** | 内测构建 · [工作流](.github/workflows/macos-unsigned-dmg.yml) |

1. 设置里[连接模型](bundled-skills/agenteam-docs/references/models-providers-runtimes.md)：订阅登录或 API 密钥。
2. 侧栏 **+** [新建团队](bundled-skills/agenteam-docs/references/workspaces-sessions-files.md)：空白、模板或导入已有目录。
3. 用规划模式交出第一个可核对的任务。

> [!TIP]
> 读这个目录里的文档，列出三件尚未决定的事，每件附文件路径和原文。

## 协作

| 能力 | 做什么 |
| --- | --- |
| **[四引擎混编](specs/tech_docs/multi_agent_runtime.md)** | Claude Agent SDK、Claude Code、Codex、Antigravity CLI，按成员指定。 |
| **[多模型盲审](CHANGELOG.md)** | 顾问在只读会话里独立初审，宿主计票，结论进决策卡。 |
| **[事项台账](src-tauri/src/matter/)** | Rust 单写 Matter 台账，红点只留给需要你拍板的事。 |
| **[团队看板](CHANGELOG.md)** | 成员、决策、产物卡集中在一屏。 |
| **[持续推进](bundled-skills/agenteam-docs/references/automation.md)** | 目标模式连续多轮；command Detector 静默时零 Token。 |
| **[订阅额度](specs/tech_docs/subscription_quota.md)** | Claude、Codex、Antigravity 的用量窗口与重置时间。 |

<details>
<summary><b>团队记忆：三层纯 Markdown</b></summary>

<br>

| 位置 | 内容 |
| --- | --- |
| `.claude/rules/` | 身份、协作风格、用户偏好、核心记忆 |
| `memory/topics/` | 按项目沉淀的决策与下一步 |
| `memory/YYYY-MM-DD.md` | 当天工作日志 |

数据在本机 `~/.agenteam`，换 Runtime 不丢。详见[内置模板](bundled-workspaces/atmer/CLAUDE.md)。

</details>

## 扩展

| 入口 | 做什么 |
| --- | --- |
| **[知识库](specs/tech_docs/knowledge_base.md)** | 按天的知识流，绑定后可检索、可引用。 |
| **[录音](specs/tech_docs/recording_and_speech_recognition.md)** | 云端转写；[Plaud](specs/tech_docs/plaud_connector.md) 录音文本同步到记录。 |
| **[文献 v2](src/shared/literatureConfig.ts)** | 五源检索，PDF 校验分已核实、未确认、不匹配。 |
| **[聊天机器人](bundled-skills/agenteam-docs/references/agents-channels.md)** | 内置渠道或 [OpenClaw](specs/tech_docs/plugin_bridge_architecture.md) 接入微信、飞书、企微、钉钉、QQ、Telegram。 |
| **[邮箱](specs/tech_docs/mail_connector.md)** | Gmail / IMAP 只读，不发信、不删信、不移动。 |
| **[插件中心](bundled-skills/agenteam-docs/references/tools-skills-plugins.md)** | 团队插件与组织插件，官方技能独立更新。 |
| **[AgenTeam Hub](specs/tech_docs/hub_account.md)** | 多组织只读 `org:<slug>` 模型目录，与个人供应商并存。 |
| **[AgentNet](specs/tech_docs/agent_network.md) · [CLI](specs/tech_docs/cli_architecture.md)** | 跨设备联络智能体；授权后本机程序可调用 `agenteam`。 |

## 安全

- **本机优先**：文件留在本机，只有远程模型、云转写和消息渠道会收到所需内容。
- **凭据**：邮箱与 Plaud 凭据存系统钥匙串。
- **[权限](bundled-skills/agenteam-docs/references/settings-safety.md)**：规划、请求批准、智能批准、完全自主，实际边界随 Runtime。
- **沙盒预览**：HTML 产物在不透明源 iframe 中打开，带静态 CSP。
- **[桌面控制](specs/tech_docs/cuse_bundle.md)**：伴宠显示操作状态，托盘一键急停。

## 开发

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/arch-geek-dark.svg">
  <img src="docs/assets/readme/arch-geek-light.svg" width="100%" alt="架构：Rust 宿主与 Node.js Sidecar">
</picture>
</p>

Rust 宿主负责生命周期、持久化和门禁，Sidecar 经 SessionEngine 调度四个 Runtime。见[架构说明](specs/ARCHITECTURE.md)。

```bash
git clone https://github.com/yizhidianlu/AgenTeam.git
cd AgenTeam
./setup.sh            # Windows：.\setup_windows.ps1
npm run tauri:dev
```

<details>
<summary><b>环境、平台脚本与常用命令</b></summary>

<br>

需要 [Node.js ≥24.14、npm ≥11.15](package.json)、[锁定的 Rust 工具链](rust-toolchain.toml)；首次构建原生资源需 CMake 3.28+ 与平台 C/C++ 工具链。

| 平台 | 依次运行 |
| --- | --- |
| Windows · MSVC | `.\setup_windows.ps1` → `.\build_windows.ps1` |
| macOS · Apple Clang | `./setup.sh` → `./start_dev.sh` |
| [Ubuntu 24.04 x64](specs/guides/linux_build_guide.md) | `./setup.sh` → `./build_dev_linux.sh` |

| 命令 | 用途 |
| --- | --- |
| `npm run tauri:dev` | Tauri 开发模式 |
| `npm test` | 单元、DOM、集成测试 |
| `npm run typecheck` · `npm run lint` | 类型、规范与依赖边界 |

</details>

[开发指南](DEVELOPMENT.md) · [技术文档](specs/tech_docs/) · [贡献](CONTRIBUTING.md) · [安全报告](SECURITY.md) · [Star History](https://star-history.com/#yizhidianlu/AgenTeam&Date)

## 许可

[AGPL-3.0-only](LICENSE)。感谢 Tauri、React、Node.js 与各 Runtime 的维护者，第三方许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
