<div align="center">

# QQ Bridge Nexus

[简体中文](README.md) · **English**

**Beyond QQ**

A modular, open-source chat platform that connects messaging networks to AI agents and lets you extend both with plugins.

Windows · macOS · Linux

</div>

## Why Nexus?

The original qq-bridge connected QQ to DeepSeek Harness (DSH). Most tools available to the AI were built into the bridge. Adding a tool meant changing the bridge itself. Sharing that feature often meant asking someone else to run your fork.

**Nexus is the meeting point for chat platforms, AI agents and plugins.** We rebuilt qq-bridge around a common conversation system. A new chat adapter can reuse the existing scheduler and character system. A new tool can ship with its own permissions, settings and management page, independently of the bridge.

We also redesigned how an AI decides when to join a group conversation, whose replies to follow and when to step away. For long-term companions, we built a character memory system on **Soulkit**, an independent framework for organizing and retrieving knowledge.

> **What ships today**　Nexus supports multiple connected chat platform instances. The included chat adapter is QQ, with NapCat and SnowLuma as backend options. The agent adapters are DSH and ACP. Other messaging networks require their own adapters.

## Deploy with an agent

Paste this into a coding agent with local terminal access, such as Codex, Claude Code or DSH. If you already have the source, open that directory first.

```text
Deploy https://github.com/XingXuan-Sivan/qq-bridge-nexus locally using docs/guides/DSH_DEPLOYMENT.md.
Keep existing settings and data, then start and verify the console. I'll handle QQ login and credentials. Restrict access to a test chat before connecting.
```

Have a working model and a QQ backend available. You handle account access and sign-in. This page describes 0.5.0. If the latest stable release is older, follow the instructions bundled with that release. Prefer the terminal? See [Manual installation](#manual-installation).

## One core, three ways to extend it

```mermaid
flowchart LR
    A["Chat platforms and accounts"] <--> B["Chat adapters"]
    B <--> C["Nexus · conversations, scheduling and permissions"]
    C <--> D["Agent adapters"]
    D <--> E["DSH or an ACP agent"]
    F["Plugins · tools, prompts and pages"] <--> C
    G["Web console"] --> C
```

### Connect a chat platform

An adapter handles connections, messages, identities, quotes, mentions and media. Nexus routes each event to a conversation, checks access, decides when to respond and returns the reply through the right account.

For example, a live chat adapter would need to understand rooms, viewers and the network's messaging protocol. It can reuse the existing logic for grouping bursts of messages, deciding who can wake the agent and selecting the right persona. The adapter declares its capabilities so unavailable actions can be left out of the agent's tools.

### Choose an agent host

With **DeepSeek Harness**, you can install the Nexus preset and tools and choose a model, reasoning effort and permissions in the console. The **Agent Client Protocol (ACP)** adapter can start and manage a compatible agent using the modes that agent provides.

Each adapter translates session activity, tool use and approval requests. Available capabilities depend on the host and the permissions you grant.

### Ship an entire feature as a plugin

Nexus declares each bridge action once and uses those declarations and platform capabilities to generate tool entries and instructions for the model. Plugins can participate in the same system.

A plugin can be as small as a chat command or as large as a standalone application. Soulkit receives conversations and delivery receipts, retrieves relevant memories before a reply, registers tools the agent can call and adds a character manager and interactive graph to the console.

| Extension point | What you can build |
| --- | --- |
| Messages, delivery, membership and connection events | Track arrivals, departures and which replies actually reached the conversation |
| Inbound filters and outbound transforms | Select messages or adapt the response format |
| Commands, actions and tools | Add commands people can invoke and operations agents can perform |
| Prompt nodes | Retrieve context for the current message when it is needed |
| Settings, storage and pages | Keep separate state and provide forms, editors or a full interactive interface |

The plugin manager shows permissions, support information, documentation and audit records. It supports enabling, reloading, updating and uninstalling plugins. The marketplace accepts custom indexes and direct installation links. New installations enable **Soulkit Memory** and **Audio & Video Processing** by default and leave the **slang dictionary** off. The default index currently has no additional third-party listings. Only install code you trust.

## What changed from qq-bridge?

The original already supported custom characters, group chat simulation, approvals and usage tracking. This comparison covers the evolution of Nexus since the fork, using the archived upstream project as the reference.

| Area | Original qq-bridge | Nexus |
| --- | --- | --- |
| Extending the agent | QQ tools shipped with bridge code, MCP services and DSH presets | Plugins can add tools, commands, settings, data and pages and ship their own updates. |
| Connectivity | The main path linked SnowLuma, QQ and DSH | Chat and agent adapters are independent. Conversations include platform and account identity. |
| Characters and access | Chat modes bundled behavior and presets | Persona, workspace, conversation behavior and host permissions can be assigned separately. |
| Group participation | Two generations of simulation handled participation and waiting separately | Two pacing presets share one scheduler, with brief follow-up windows for a speaker or reply target. |
| Long-term memory | Role cards and chat history supplied background | Soulkit maintains a library per character with links back to events and original dialogue. |
| Prompt inspection | Presets, prompt text and runtime logs | A tree shows which core and plugin sections were delivered, folded, empty or late. |
| Approvals | Owner identity, mode, preset and chat lists governed access | Reactive and proactive access are separate. Workspaces, host permissions and individual approvals have distinct controls. |
| Operations | Local console and launch scripts | A control center manages processes and backends. The bridge console manages chats, plugins, scheduled tasks and usage. |

## Group chat that leaves room for people

A convincing character needs time to listen. The scheduler makes separate decisions about when to read, when to speak and how long to keep following a conversation.

- **Someone sends three short messages.** A brief pause lets related messages arrive together. Direct questions, mentions and quotes retain priority over subsequent chatter.
- **The same person adds a detail without mentioning the bot.** A character can briefly follow that speaker or reply target and then return to its usual pace.
- **A request changes while the agent works.** The inbox keeps new messages available so the agent can check for corrections before finishing.
- **Two people are talking to each other.** The agent can stay quiet. Messages clearly meant for someone else are treated separately.
- **The room goes quiet.** A follow-up after a recent exchange and a fresh conversation opener have separate settings. The time of day, recent activity and unanswered openers can all reduce the chance of speaking.

The first preset favors immediate reactions. The second leaves more time for follow-up messages. Tune timing under **平台配置 → 调度机制** and triggers and style under **行为表现**. The model can reply in short bursts, send a sticker or keep a long explanation together. There is no forced split at a character limit.

To prevent unsolicited conversation starters, disable proactive behavior for that chat. A scheduled check is an opportunity to speak, and the agent can choose silence.

## Soulkit memory

The Soulkit plugin can run a local service or connect to a standalone instance. Basic retrieval works without a separate vector database.

Character memory separates **what happened**, **what the character understood** and **what might change next time**. A request to let someone finish speaking is a piece of dialogue. A preference for sharing thoughts first is an interpretation. Waiting before offering suggestions is a possible change in behavior. Each can be checked against the original conversation.

Every character has a portable Markdown vault. Authorized chats can share the same character's experiences. Retrieval considers the current speaker, topic and recent events. The agent can also request the original wording.

Use the library to inspect or edit cards. Search the graph, zoom, drag nodes and click to read the linked evidence. You can also open the character folder in Obsidian. The service runs with the plugin or on a separate host.

### Create your first character

**Soulkit Memory is on by default.** The local service starts with Nexus. If Python 3.11 or later is unavailable, the first launch needs internet access to download a runtime.

1. Choose **记忆 → 角色管理 → 新建角色**. Save a name and persona to create a library and its matching Nexus persona card.
2. Assign that persona under **会话与审批 → 会话映射 → 管理**. Existing standalone personas are not enrolled automatically.
3. Ask the character to remember a date. Later, ask about it. Check **提示词结构** to see whether memory reached the model.

Capture, retrieval and memory tools are enabled by default in built-in mode. Ordinary chat is archived first. Explicit requests can create long-term memories. Automatic extraction from ordinary chat requires a configured processing model. Use separate characters for conversations that must remain private from one another.

## Everyday controls

| Console page | What you can do |
| --- | --- |
| 会话与审批 | Assign personas, workspaces and permissions, handle tool approvals and answer agent questions. |
| 提示词结构 | Preview prompts and inspect actual delivery for the past 24 hours, including timeouts and unchanged content. |
| 定时任务 | Schedule a fixed message or ask an agent to work at a particular time. Pause tasks and inspect execution history. |
| 技能 · MCP · 命令 | Manage external tools and skills. Edit several command permissions in one save. `/help` reflects the caller's access. |
| 运行总览 · 调试与运维 | Check connectivity, usage, cost estimates and logs. Git installations can check for updates and restart after a safe fast-forward. |

## Manual installation

### 1. Prepare QQ and DSH

Run `node -v` and `npm -v`. Nexus needs Node.js 22.13 or later. Other components may have higher requirements. Configure a model in [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) and verify a reply there first. Prepare NapCat or an existing SnowLuma installation. Keep OneBot disconnected until you have set access rules.

### 2. Get the code

Extract a [release](https://github.com/XingXuan-Sivan/qq-bridge-nexus/releases) and open the directory containing `package.json`. Alternatively, clone the stable branch.

```bash
git clone https://github.com/XingXuan-Sivan/qq-bridge-nexus.git
cd qq-bridge-nexus
```

Install dependencies and create a configuration only if one does not already exist.

```bash
npm ci
node -e "const fs = require('node:fs'); if (fs.existsSync('config.json') === false) fs.copyFileSync('config.example.json', 'config.json')"
```

### 3. Configure connections

| In `config.json` | What to check |
| --- | --- |
| `owner` | Set the administrator's account. For a single QQ account, replace the sample ID in `{"platform":"qq","account":"","id":"12345678"}`. |
| `platforms.agents.dsh.options` | Match `provider` and `model` to the working DSH configuration. |
| `platforms.agents.dsh.endpoint.baseUrl` | Usually empty on the same machine. Nexus discovers DSH locally. |
| `platforms.users.qq.transport` | For a direct connection, match `wsUrl`, `httpUrl` and `accessToken` to your backend. The example uses ports 3001 and 3000 respectively. |

If using the bundled gateway, choose **接口平台 → 设置 → 桥接接入 → 接入桥接** in the control center to configure the connection.

Install the DSH preset and tools, then restart DSH.

```bash
node scripts/install-agent-platform.mjs dsh
```

The installer detects the profile. Append `desktop` or `web` to choose explicitly. Run the installer again after moving the project directory.

### 4. Start Nexus

```bash
npm run control-center
```

Open the [control center](http://127.0.0.1:3099/), start the bridge, then open the [bridge console](http://127.0.0.1:3100/). The default login token files are `state/control-center-token` and `state/console-token` respectively.

| Launch option | Entry point |
| --- | --- |
| Foreground bridge | `npm start` when the control center is not already running the bridge |
| Windows background | Double-click `control-center-hidden.vbs` |
| macOS | Open `control-center.command` or build the app with `npm run mac-app` |
| Linux user service | `npm run linux-service -- --enable` for automatic startup with systemd |

### 5. Verify a single conversation

> [!IMPORTANT]
> A fresh installation uses empty blocklists for both passive and proactive access. Ordinary chats are allowed by default. Use allowlists to limit participation.

1. Under **全局配置 → 准入**, allow passive access only for a test chat. Set the proactive allowlist to empty.
2. Start your QQ backend, sign in and check that QQ and DSH are connected.
3. Mention the bot in the test group. Verify the persona, workspace and permissions in **会话与审批**.
4. If the bot stays silent, check connectivity, access rules, the model and logs. The second preset allows a pause before responding.

## FAQ

**Can I add another chat network?** You need an adapter that understands that network's identities, messages and endpoints.

**How do I restrict replies to mentions?** Disable unsolicited messages first. Then review ordinary message sampling, backlog checks and other triggers in the behavior settings. Disabling proactive openers still allows follow-ups.

**What about video and voice?** The [audio and video plugin](builtin-plugins/media-av/GUIDE.md) extracts frames, subtitles and audio. By default, it only checks for FFmpeg and FFprobe on your machine. On Windows and Linux (x64 and ARM64), open the plugin from Global Settings → Media Processing to install, reinstall or remove a verified build. Other systems can use a local installation. You can ask what happens at a particular time in a video. For a shared page, the agent first needs to obtain the video with its own tools. It can then request frames or subtitles from a workspace file or a public direct file URL. Transcription requires a configured provider. Voice sending is off by default.

**Does everything stay local?** Configuration, conversation state and built-in vaults live locally by default. Remote models, services and plugins can process content sent to them. Keep credentials and runtime data private.

## Upgrades and documentation

Before upgrading from 0.4.x, back up configuration, state, roles, plugins, workspaces and external memory data. Version 0.5.0 requires plugin API 4. Legacy people and memory modules have retired. Their data is not imported automatically.

| Topic | Guides |
| --- | --- |
| Releases | [0.5.0 upgrade notes](docs/release/RELEASE_NOTES_v0.5.0.md) · [Changelog](CHANGELOG.md) |
| Installation | [Deployment](docs/guides/DSH_DEPLOYMENT.md) · [DSH setup](docs/guides/DSH_SETUP.md) · [Control center](docs/guides/CONTROL_CENTER.md) |
| Conversation design | [How the presets differ](docs/guides/SCHEDULING_CONVERSATION.md) · [Scheduling](docs/spec/SCHEDULING_SPEC.md) · [Soulkit](builtin-plugins/soulkit-memory/GUIDE.md) |
| Access | [Workspaces](docs/spec/WORKSPACE_MODEL.md) · [Presets and permissions](docs/spec/PERMISSION_PRESET_MODEL.md) · [Project rules](RULES.md) |
| Extensions | [Write a plugin](docs/guides/PLUGIN_AUTHORING.md) · [Add a platform](docs/guides/ADD_USER_PLATFORM.md) · [Actions](docs/spec/ACTION_MODEL.md) |
| Development | [Docs](docs/README.md) · [Testing](docs/guides/TESTING.md) · [Issues](https://github.com/XingXuan-Sivan/qq-bridge-nexus/issues) |

## Related projects and credits

[Soulkit](https://github.com/XingXuan-Sivan/soulkit) powers character memory in Nexus. Its repository covers standalone deployment, integration with other applications and the structure of Markdown vaults.

Nexus grew out of [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge) `v0.2.0-r3`. We thank the original project for its work on QQ messaging, DSH tools and group simulation.

[qq-bridge-enhanced (dsh-qq)](https://github.com/h-D-ACE/dsh-qq) informed the gateway and control center. [AstrBot](https://github.com/AstrBotDevs/AstrBot) inspired the multi-platform, workspace and plugin design.

Nexus is independently maintained and has no official affiliation with Tencent, QQ, DeepSeek or the backend projects. [MIT license](LICENSE) · [Attribution and third-party notices](NOTICE.md)
