<p align="center">
  <img src="src/renderer/assets/brand/agenteam-mark.svg" width="76" alt="AgenTeam">
</p>

<h1 align="center">AgenTeam</h1>

<p align="center"><b>One folder is a team.</b></p>

<p align="center"><a href="README.md">简体中文</a> · <b>English</b></p>

<p align="center">
  <a href="https://github.com/yizhidianlu/AgenTeam/stargazers"><img src="https://img.shields.io/github/stars/yizhidianlu/AgenTeam?label=Stars&labelColor=24292F&color=B8593A" alt="Stars"></a>
  <a href="https://github.com/yizhidianlu/AgenTeam/actions/workflows/test.yml"><img src="https://img.shields.io/github/actions/workflow/status/yizhidianlu/AgenTeam/test.yml?branch=main&label=Test&labelColor=24292F" alt="Test"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0--only-57606A?labelColor=24292F" alt="License: AGPL-3.0-only"></a>
  <img src="https://img.shields.io/badge/Desktop-Windows%20%7C%20macOS-57606A?labelColor=24292F" alt="Desktop: Windows | macOS">
  <img src="https://img.shields.io/badge/Node-%3E%3D24.14-2F6B4F?labelColor=24292F" alt="Node >=24.14">
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> · <a href="#collaboration">Collaboration</a> · <a href="#integrations">Integrations</a> · <a href="#security">Security</a> · <a href="#development">Development</a> · <a href="CHANGELOG.md">Changelog</a>
</p>

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/hero-geek-dark.svg">
  <img src="docs/assets/readme/hero-geek-light.svg" width="100%" alt="A project folder grows a persistent, multi-model agent team">
</picture>
</p>

Open a project folder, give every member a role and a model, and the team is still there when you come back.

## Quick start

| Platform | Get it |
| --- | --- |
| **Windows 10+ x64** | Stable · [Releases](https://github.com/yizhidianlu/AgenTeam/releases) |
| **macOS 13+** | Preview builds · [workflow](.github/workflows/macos-unsigned-dmg.yml) |

1. [Connect a model](bundled-skills/agenteam-docs/references/models-providers-runtimes.md) in Settings with a subscription or an API key.
2. Hit **+** in the sidebar to [create a team](bundled-skills/agenteam-docs/references/workspaces-sessions-files.md): blank, template, or an existing folder.
3. Hand over a first task in Plan mode, one you can verify.

> [!TIP]
> Read the docs in this folder and list three open decisions, each with a file path and a quote.

## Collaboration

| Capability | What it does |
| --- | --- |
| **[Mix four runtimes](specs/tech_docs/multi_agent_runtime.md)** | Claude Agent SDK, Claude Code, Codex and Antigravity CLI, chosen per member. |
| **[Blind multi-model review](CHANGELOG.md)** | Reviewers judge independently in read-only sessions; the host tallies votes into a decision card. |
| **[Matter ledger](src-tauri/src/matter/)** | The Rust host is the single writer; red dots only mark calls that need you. |
| **[TeamBoard](CHANGELOG.md)** | Members, decisions and artifacts on one screen. |
| **[Keep it moving](bundled-skills/agenteam-docs/references/automation.md)** | Goal mode runs multi-turn; a quiet command Detector costs zero tokens. |
| **[Quotas](specs/tech_docs/subscription_quota.md)** | Usage windows and resets for Claude, Codex and Antigravity. |

<details>
<summary><b>Team memory: three layers of plain Markdown</b></summary>

<br>

| Path | Holds |
| --- | --- |
| `.claude/rules/` | Identity, working style, user preferences, core memory |
| `memory/topics/` | Per-project decisions and next steps |
| `memory/YYYY-MM-DD.md` | The day's log |

Everything lives in `~/.agenteam` on your machine and survives a runtime switch. See the [bundled template](bundled-workspaces/atmer/CLAUDE.md).

</details>

## Integrations

| Integration | What it does |
| --- | --- |
| **[Knowledge base](specs/tech_docs/knowledge_base.md)** | A daily knowledge feed agents can search and cite once bound. |
| **[Recording](specs/tech_docs/recording_and_speech_recognition.md)** | Cloud transcription; [Plaud](specs/tech_docs/plaud_connector.md) transcripts sync into Records. |
| **[Literature v2](src/shared/literatureConfig.ts)** | Five sources; PDFs come back verified, unconfirmed or mismatched. |
| **[Messaging](bundled-skills/agenteam-docs/references/agents-channels.md)** | WeChat, Feishu, WeCom, DingTalk, QQ and Telegram, built in or via [OpenClaw](specs/tech_docs/plugin_bridge_architecture.md). |
| **[Mail](specs/tech_docs/mail_connector.md)** | Gmail and IMAP, read-only: no send, delete or move. |
| **[Plugin center](bundled-skills/agenteam-docs/references/tools-skills-plugins.md)** | Team and organization plugins; official skills update on their own. |
| **[AgenTeam Hub](specs/tech_docs/hub_account.md)** | Read-only `org:<slug>` model catalogs next to your own providers. |
| **[AgentNet](specs/tech_docs/agent_network.md) · [CLI](specs/tech_docs/cli_architecture.md)** | Reach agents across devices; let local programs call `agenteam` once allowed. |

## Security

- **Local first**: files stay on your machine; remote models, cloud transcription and channels get only what a request needs.
- **Credentials**: mail and Plaud secrets live in the OS keychain.
- **[Permissions](bundled-skills/agenteam-docs/references/settings-safety.md)**: Plan, request approval, smart approval, full autonomy; actual limits depend on the runtime.
- **Sandboxed previews**: HTML artifacts open in an opaque-origin iframe with a static CSP.
- **[Desktop control](specs/tech_docs/cuse_bundle.md)**: the desktop companion shows what is happening; emergency stop sits in the tray.

## Development

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/arch-geek-dark.svg">
  <img src="docs/assets/readme/arch-geek-light.svg" width="100%" alt="Architecture: Rust host and Node.js sidecar">
</picture>
</p>

The Rust host owns lifecycle, persistence and the gates; the sidecar routes sessions to four runtimes through SessionEngine. See the [architecture guide](specs/ARCHITECTURE.md).

```bash
git clone https://github.com/yizhidianlu/AgenTeam.git
cd AgenTeam
./setup.sh            # Windows: .\setup_windows.ps1
npm run tauri:dev
```

<details>
<summary><b>Toolchain, platform scripts and commands</b></summary>

<br>

Requires [Node.js ≥24.14 and npm ≥11.15](package.json) plus the [pinned Rust toolchain](rust-toolchain.toml). A cold native build also needs CMake 3.28+ and a platform C/C++ toolchain.

| Platform | Run in order |
| --- | --- |
| Windows · MSVC | `.\setup_windows.ps1` → `.\build_windows.ps1` |
| macOS · Apple Clang | `./setup.sh` → `./start_dev.sh` |
| [Ubuntu 24.04 x64](specs/guides/linux_build_guide.md) | `./setup.sh` → `./build_dev_linux.sh` |

| Command | Does |
| --- | --- |
| `npm run tauri:dev` | Tauri dev mode |
| `npm test` | Unit, DOM and integration suites |
| `npm run typecheck` · `npm run lint` | Types, lint and dependency boundaries |

</details>

[Development guide](DEVELOPMENT.md) · [Technical notes](specs/tech_docs/) · [Contributing](CONTRIBUTING.md) · [Security reports](SECURITY.md) · [Star History](https://star-history.com/#yizhidianlu/AgenTeam&Date)

## License

[AGPL-3.0-only](LICENSE). Thanks to the maintainers of Tauri, React, Node.js and every runtime we build on; third-party licenses are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
