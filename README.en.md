<div align="center">

<img src="src/renderer/assets/brand/agenteam-mark.svg" width="76" alt="AgenTeam">

# AgenTeam

**One folder, one team.**

[简体中文](README.md) · **English**

[![Stars](https://img.shields.io/github/stars/yizhidianlu/AgenTeam)](https://github.com/yizhidianlu/AgenTeam/stargazers) [![Test](https://img.shields.io/github/actions/workflow/status/yizhidianlu/AgenTeam/test.yml?branch=main&label=Test)](https://github.com/yizhidianlu/AgenTeam/actions/workflows/test.yml) [![License](https://img.shields.io/badge/license-AGPL--3.0--only-blue)](LICENSE) ![Desktop](https://img.shields.io/badge/desktop-Windows%20%7C%20macOS-555) ![Node](https://img.shields.io/badge/node-%3E%3D24.14-339933)

[Quick start](#quick-start) · [Collaboration](#collaboration) · [Integrations](#integrations) · [Security](#security) · [Development](#development) · [Changelog](CHANGELOG.md)

</div>

AgenTeam is a local-first desktop app for working with a team of AI agents. Open a project folder, pick different models for research, writing and review, and come back to the same roster, roles and work history.

## Quick start

| Platform | Installation and builds |
| --- | --- |
| Windows 10+ x64 | Primary release platform. Check [Releases](https://github.com/yizhidianlu/AgenTeam/releases) for installers. If none are listed, follow the [Windows build guide](specs/guides/windows_build_guide.md). |
| macOS 13+ · Apple Silicon / Intel | Separate test builds. See the [build workflow](.github/workflows/macos-unsigned-dmg.yml) and [development guide](DEVELOPMENT.md). |

Packaged builds include Node.js. This page describes the main branch. Check Unreleased in the [changelog](CHANGELOG.md) for changes pending release.

1. [Connect a model provider](bundled-skills/agenteam-docs/references/models-providers-runtimes.md) in Settings. Sign in or supply an API key as prompted.
2. Use **+** in the sidebar to [create a team](bundled-skills/agenteam-docs/references/workspaces-sessions-files.md). Start with a blank folder, choose a project or advisory template, or import a local directory.
3. Choose an agent and try a request in Plan mode that you can check against the files.

> Read the project docs in this folder. Identify three open decisions. Cite a file path and a passage for each, and flag any gaps in the evidence.

## Collaboration

| Stage | What you can do |
| --- | --- |
| [Assign roles](specs/tech_docs/multi_agent_runtime.md) | Give each persistent agent a runtime of its own. Choose the built-in Claude Agent SDK, Claude Code, Codex or Antigravity CLI. Switch compatible models in a session or fork the conversation to carry context across runtimes. |
| [Review a proposal](CHANGELOG.md) | Reviewers work in read-only sessions. Each gives a first opinion without seeing the others’ replies. Allow additional rounds for discussion. The host counts votes and presents a decision card. |
| [Inspect the work](CHANGELOG.md) | TeamBoard shows active members and past decisions. Open files from artifact cards at the end of a turn, or switch between HTML preview and source. |
| [Track delivery](src-tauri/src/matter/) | Project management tracks deliverables as Matters. The Rust host is the sole writer to the ledger. Red dots flag decisions that need your input. |
| [Check quotas](specs/tech_docs/subscription_quota.md) | See reported usage windows, reset times and quota alerts for Claude, Codex and Antigravity subscriptions. |

### Team memory

App data and default team folders live under `~/.agenteam` on your machine. Imported projects can keep team settings separate from working files. The [bundled template](bundled-workspaces/atmer/CLAUDE.md) uses plain Markdown for the team’s identity, working conventions and three layers of memory.

| Location | What belongs here |
| --- | --- |
| `.claude/rules/` | Identity, working style, user preferences and core memory in `04-MEMORY.md` |
| `memory/topics/` | Project decisions, rationale and next steps |
| `memory/YYYY-MM-DD.md` | A chronological journal of the day’s work |

### Keeping work moving

- [Goal mode](bundled-skills/agenteam-docs/references/automation.md) keeps a session working toward one objective until paused or a stop condition is met. Use scheduled tasks for recurring work.
- A [command detector](specs/tech_docs/task_center.md) runs a local check first. A `quiet` result uses zero model tokens. An `activate` result passes evidence of the change to the agent.
- After [connectivity returns](specs/tech_docs/network_interruption_resume.md), eligible interrupted desktop chats get one automatic attempt to resume.

## Integrations

| Entry point | Capabilities and limits |
| --- | --- |
| [Knowledge bases](specs/tech_docs/knowledge_base.md) | On main, the knowledge feed groups material by day. Choose what to include and bind a knowledge base to agents so they can search and cite it. |
| [Recording and transcription](specs/tech_docs/recording_and_speech_recognition.md) | Send recordings for cloud transcription or use the [Plaud connector](specs/tech_docs/plaud_connector.md) to sync transcripts into Records. You control knowledge base inclusion separately. |
| [Literature search](src/shared/literatureConfig.ts) | The v2 downloader supports Crossref, PubMed, Europe PMC, arXiv and OpenAlex. It looks for open or institutionally authorized full text. [PDF checks](src/server/plugins/literature-verifier.ts) distinguish verified, unconfirmed and mismatched papers. |
| [Messaging](bundled-skills/agenteam-docs/references/agents-channels.md) | Connect WeChat, Feishu, WeCom, DingTalk, QQ and Telegram through built-in channels or the [OpenClaw bridge](specs/tech_docs/plugin_bridge_architecture.md). |
| [Mail](specs/tech_docs/mail_connector.md) | Connect Gmail or IMAP. Delegate read-only search and reading one hop within a team from desktop chat. Only direct desktop chats can save reply drafts. Agents cannot send, delete or move mail. |
| [Plugin center](bundled-skills/agenteam-docs/references/tools-skills-plugins.md) | Team plugins include official tools and community extensions. Join an organization to unlock its plugins and skill packs. Official skills can update independently of the app. |
| [AgenTeam Hub](specs/tech_docs/hub_account.md) | Each organization can expose a read-only `org:<slug>` model catalog alongside personal providers. The gateway checks access and quotas per organization. |
| [AgentNet](specs/tech_docs/agent_network.md) · [CLI](specs/tech_docs/cli_architecture.md) | Reach agents on connected devices. Local programs can call the public subset of `agenteam` commands once you enable external access. |

## Security

- **Data flow** · Files live on your machine. Remote models, cloud transcription and messaging channels receive the content needed for each request. Mail and Plaud credentials use the OS keychain.
- **[Permissions](bundled-skills/agenteam-docs/references/settings-safety.md)** · Plan, request approval, smart approval and full autonomy map to runtime-specific controls. Full autonomy can skip confirmation for file changes. Managed Codex uses unattended read-only access under the [advisory policy](src/shared/advisoryTeamPolicy.ts).
- **HTML previews** · Artifacts open in a sandboxed iframe with an opaque origin. The first line of the preview document sets a static Content Security Policy (CSP).
- **[Desktop control](specs/tech_docs/cuse_bundle.md)** · The desktop companion shows activity. Cuse favors background input where available to preserve focus. macOS supports background targeting. Windows requires foreground control. Use the system tray’s emergency stop to halt desktop control.

## Development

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

The [architecture guide](specs/ARCHITECTURE.md) covers process boundaries. Rust owns the desktop lifecycle and persistence. The sidecar routes sessions through SessionEngine. [Shared types](src/shared/) define cross-process contracts.

Install [Node.js ≥24.14 and npm ≥11.15](package.json) and use rustup for the [pinned Rust toolchain](rust-toolchain.toml). A cold build of native inference resources requires CMake 3.28+ and a platform C/C++ toolchain.

```bash
git clone https://github.com/yizhidianlu/AgenTeam.git
cd AgenTeam
```

| Platform | Run in order from the repository root |
| --- | --- |
| Windows PowerShell · MSVC | `.\setup_windows.ps1` → `.\build_windows.ps1` |
| macOS · Apple Clang | `./setup.sh` → `./start_dev.sh` |
| [Ubuntu 24.04 x64](specs/guides/linux_build_guide.md) | `./setup.sh` → `./build_dev_linux.sh` |

| Command | Purpose |
| --- | --- |
| `npm run dev` | Launch the development environment via `start_dev.sh` |
| `npm run tauri:dev` | Prepare native resources and start Tauri in development mode |
| `npm test` | Run test classification, build script, unit, DOM and integration suites |
| `npm run typecheck` · `npm run lint` | Check types, lint rules, dependency boundaries and documentation |

### Documentation and contributions

[Development guide](DEVELOPMENT.md) · [Product guides](bundled-skills/agenteam-docs/references/) · [Technical notes](specs/tech_docs/) · [Windows release pipeline](docs/release.md) · [Contributing](CONTRIBUTING.md) · [Security reports](SECURITY.md)

The development guide includes an English section. Most product and architecture references are in Chinese.

## Star History

[Star History · yizhidianlu/AgenTeam](https://star-history.com/#yizhidianlu/AgenTeam&Date)

## Acknowledgements and license

Thanks to the maintainers of Tauri, React, Node.js and the runtimes that power AgenTeam. AgenTeam is licensed under [AGPL-3.0-only](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for third-party licenses and credits.
