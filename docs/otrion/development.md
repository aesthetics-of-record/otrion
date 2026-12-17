# Otrion development guide

Otrion tracks the Microsoft Code - OSS release tag `1.149.0`. The repository includes the upstream license and third-party notices in `LICENSE.txt` and `ThirdPartyNotices.txt`.

## Build and run on macOS

Install Git, Xcode and its Command Line Tools, Python 3, and nvm. Run `xcode-select -p` to check which Xcode installation will build the native modules. Run the following commands from the repository root with an internet connection.

```sh
nvm install
nvm use
npm install -g "$(node -p "require('./package.json').packageManager")"
PNPM_CONFIG_FROZEN_LOCKFILE=true pnpm install --frozen-lockfile
pnpm run build-fast
env -u ELECTRON_RUN_AS_NODE ./scripts/code.sh .
```

The repository pins Node.js 24.22.3 in `.nvmrc` and pnpm 12.16.0 in the root `package.json`. If you already have the pinned version of pnpm, skip the global install. The launch command clears an environment variable that some IDE terminals set to run Electron in Node.js mode. On first launch, the script downloads Electron and additional built-in extensions.

Run `pnpm run build-fast` for incremental development builds or `pnpm run compile` for a full build with type checking. For continuous builds, run `pnpm run watch` in one terminal. Once the first build finishes, run `nvm use` and `env -u ELECTRON_RUN_AS_NODE ./scripts/code.sh .` in a second terminal. Linux uses the same shell launcher. On Windows, use `scripts\code.bat`. [Platform-specific build prerequisites](https://github.com/microsoft/vscode/wiki/How-to-Contribute#prerequisites)

## Desktop defaults

On the first desktop launch, Otrion starts in Otrion Dark and opens a theme guide with screenshots of the editor. Select any theme card to apply it immediately. Switch between cards to compare themes, then select **Done** to close the guide. Later launches open directly in the editor. To reopen the guide, run **Otrion: Open Theme Guide** from the Command Palette. Use **Preferences: Color Theme** to change the selection later. The product disables core telemetry in development and packaged builds, turns off automatic crash reporting and experiments, and ships without the built-in Copilot Chat extension. The `defaultChatAgent.enabled` switch in `product.json` controls the bundled provider. The authentication API remains available to extensions that need a user-selected account. Third-party extensions can make their own network requests.

## Release packages

Update the version in a PR and merge to `main` to start the automatic release. [Release guide](release.md)

For a local build, run `bash scripts/otrion/package-release.sh` after installing dependencies on the target OS and CPU. The script writes packages under `dist/v<version>/`. Each target produces a desktop package and a Remote SSH server archive named `otrion-reh-<os>-<arch>.tar.gz`. The release version is tracked separately from the VS Code extension API version.

## Desktop updates

Packaged Otrion builds with the updater check GitHub Releases for a newer stable Otrion version. Open **Check for Updates** from the settings menu or Command Palette. Use `update.mode` in Editor Settings to control automatic checks.

| Installation | How updates are applied |
| --- | --- |
| Windows x64 user setup | Otrion verifies the installer and offers **Restart to Update**. Run the app as the installing user. |
| macOS Intel and Apple Silicon | Developer ID builds use Electron’s native updater and offer **Restart to Update**. Install the signed app in Applications. Ad hoc builds open the matching release ZIP for manual replacement. |
| Linux x64 and ARM64 | Extract the entire release archive into a writable directory and launch `Otrion/otrion`. Otrion verifies the SHA-256 digest and prepares the next version. **Restart to Update** switches the `current` link and reopens the app. Read-only, older flat, and administrator-managed sandbox installations open the release download. |

Install the first updater-enabled release from GitHub. Source runs through `scripts/code.sh` use the same Otrion display name and a separate development profile. Test the update flow with packaged builds. [GitHub Releases](https://github.com/aesthetics-of-record/otrion/releases)

An update stops every agent session and the background service. When sessions are still running, Otrion lists them and asks before it restarts or quits. **Not Now** keeps them running and postpones the update. The Windows installer and uninstaller show the same notice when the background service is running and stop it after you confirm. After an update that Otrion did not install itself, the first window of the new version asks before it stops sessions the earlier version left running.

On Linux, older payloads stay under `.otrion-versions/` so other running instances can finish using them. After closing all instances, you can remove unused versions. Keep the directory referenced by `current`. Portable user data lives in `Otrion/data/`.

## Remote SSH

Otrion Desktop bundles Otrion Remote SSH. In the Command Palette, run `Otrion Remote SSH: Connect to Host...` and select an SSH host or enter `user@host`. The extension reads your SSH configuration. Edit the built-in extension under `extensions/otrion-remote-ssh/`. Run `pnpm run gulp compile-extension:otrion-remote-ssh` from the repository root and reload the development window to try a change. The desktop build bundles the extension from the same sources. [Source layout and upstream revision](../../extensions/otrion-remote-ssh/README.md)

### Remote server for a desktop release

For first-time connections, publish an Otrion remote extension host archive for the target OS and architecture from the **same commit** as the packaged desktop client. The SSH extension reads that commit and the download URL template from the packaged client’s `product.json`. Source launches use the local Git release tag matching `otrionVersion` to identify the published server.

For example, on a Linux x64 build host, install the project dependencies and run these commands from the repository root:

```sh
pnpm run gulp vscode-reh-linux-x64-min
tar -czf otrion-reh-linux-x64.tar.gz -C .. vscode-reh-linux-x64
```

The release workflow attaches these archives to the matching GitHub Release. Keep the top-level directory in manually built archives because the installer strips it when extracting. For private builds, set `otrion.ssh.serverDownloadUrlTemplate` in User Settings to your own artifact endpoint. The remote installation uses `~/.otrion-server`. Otrion Remote SSH keeps its default strict commit validation.

## Dev Containers

Open a trusted project with a `.devcontainer/devcontainer.json` or `.devcontainer.json` file. Choose **Reopen in Container** in the notification, the remote status menu, or the Command Palette. You can start from a local folder or a folder already open through Otrion Remote SSH.

In **Remote Explorer**, use the selector beside the title to switch between **SSH (Otrion)** and **Dev Containers (Otrion)**. The container view lists containers on the current Docker host, including stopped ones. Hover over a row to open it or start it, or right-click to open it in a new window. Otrion reuses a known project folder and asks which folder to open on first attach. Use the refresh button after changing containers outside the editor.

Docker must be running on the machine that holds the project. For a Compose project, install the Docker Compose plugin on that machine as well. Windows Docker hosts must use Linux containers. The desktop includes the Dev Container CLI. On first connection, the Docker host downloads the matching Otrion server for the container architecture. Use a glibc-based Linux x64 or ARM64 image such as Debian or Ubuntu.

The editor opens the mounted project. Terminals, workspace extensions, and Otrion Chat agents run in the container. Use **Otrion Settings → Agents** there to configure an agent for that environment. Use **Reopen on Host** to return to the original folder, **Rebuild and Reopen in Container** after changing the configuration, or **Attach to Running Container** to choose an existing container and folder.

Edit the built-in integration in `extensions/otrion-dev-containers/`. Run `pnpm run gulp compile-extension:otrion-dev-containers compile-extension:otrion-remote-ssh` and reload the development window to try a change.

## Set up ACP agents

Open **Otrion → Preferences → Otrion Settings** on macOS or **File → Preferences → Otrion Settings** on Windows and Linux. **Editor Settings** opens the standard editor preferences and keeps the usual keyboard shortcut. It opens in an editor tab. Its **Otrion Settings** tab, beside **User** and **Workspace**, opens Otrion Settings. To open it in a centered overlay instead, set `workbench.editor.useModal` to `some`.

Editor Settings leaves out the settings that have no effect in Otrion: those of the built-in chat, MCP, telemetry, Settings Sync, Cloud Changes, experiments and release notes. `settings.json` still accepts them. The list is in `src/vs/workbench/services/preferences/common/otrionHiddenSettings.ts` and follows the services that `product.json` configures.

Otrion supports Antigravity, Claude Code, Codex and Grok Build over ACP. In a trusted workspace, open **Otrion Settings → Agents**. Choose **Install** for the latest stable release on the current host, then **Enable** to make it available in chat. If release metadata is unavailable during setup, Otrion uses a pinned fallback for that component. If an ACP executable is already on your PATH, choose **Enable** directly. Claude Code and Codex use Node.js and npm on your PATH. Use Node.js 24 LTS. The **…** menu includes the provider’s setup guide and the option to disable an agent.

Antigravity installs directly from Google’s platform releases for macOS, Linux and Windows on x64 and arm64. Otrion verifies the SHA-512 digest from the Google updater or the SHA-256 digest from the matching [GitHub release](https://github.com/google-antigravity/antigravity-cli/releases) for a specific version. Grok Build installs the 2.x build from xAI’s unified release feed, which includes Cursor’s agent, for macOS, glibc-based Linux and Windows on x64 and arm64. Otrion verifies the decompressed build against its published SHA-256 digest and starts managed installs with `--no-auto-update`. Grok Build 1.x installations from earlier Otrion versions are not used. [Antigravity installation](https://antigravity.google/docs/getting-started?tab=cli) · [Grok Build installation](https://docs.grok.com/build/overview) · [Grok Build ACP](https://docs.grok.com/build/cli/headless-scripting#acp)

Use **Sign in** for the provider’s CLI account. Grok Build offers device-code login on remote hosts. **API key** is available for every agent. Otrion stores the key in SecretStorage for that agent and host. Antigravity starts a dedicated Gemini provider profile with `GEMINI_API_KEY`. Grok Build uses a dedicated profile with `XAI_API_KEY`. Select **CLI account** to use the provider’s regular host configuration again. [Antigravity authentication](https://antigravity.google/docs/install?tab=cli) · [Grok Build authentication](https://docs.grok.com/build/enterprise#authentication)

Cursor is now Grok Build. When Otrion starts, it enables Grok Build where Cursor was enabled and moves saved Cursor conversations to Grok Build. A saved Cursor API key is removed because it does not work with Grok Build. Settings, saved keys, managed installations and conversations of the other agents that earlier versions offered are removed.

Open **Versions** under an agent to select releases before installing or to change them later. Choose **Latest**, a listed release, or **Other version…** and enter a stable version such as `1.5.27`. Only releases available for the current host can be installed.

- Codex and Claude Code install both a CLI and an ACP adapter. Otrion passes the selected CLI to the adapter through `CODEX_PATH` or `CLAUDE_CODE_EXECUTABLE`. On an older installation marked **Bundled**, choose **Install** in the CLI row to start managing it separately. Changing only the adapter keeps the existing CLI version.
- Antigravity and Grok Build include ACP in the CLI. Grok lists the current release and locally available builds. Enter another 2.x version directly if xAI still publishes the binary and checksum.

Otrion checks for updates after chat activation and hourly. Use **… → Check for updates** to refresh the listing. Select **Update** or **Switch** in the component’s row. Otrion checks the selected CLI through the adapter and verifies ACP initialization before saving the selection for new connections. Some features can require a newer CLI or adapter. Existing processes keep their original versions. Previous releases remain on disk for switching back. External installations keep their own update mechanism.

To override the Antigravity or Grok Build executable, set `otrion.chat.agentPaths` in User Settings, for example `{ "antigravity": "/opt/bin/agy" }`. Codex and Claude Code use their existing `otrion.chat.codexAcpPath` and `otrion.chat.claudeAcpPath` settings. A custom executable takes precedence over the managed installation. On Windows, Otrion can launch a native executable, the standard npm installation, or an absolute path to a Node.js entry point.

In a Remote SSH window, Otrion runs agents on the connected Windows, macOS, or Linux host. In the SSH window, open **Otrion Settings → Agents** and choose **Install**, then **Enable**. The connected Otrion server supplies Node.js and a private npm CLI. It downloads the selected components and keeps the npm cache in the remote user’s Otrion agent storage. The SSH account needs write access there and network access to its npm registry. Use the remote user settings for custom executable paths. Codex **Sign in** uses device-code authentication in SSH windows. [Codex authentication on headless hosts](https://learn.chatgpt.com/docs/auth#login-on-headless-devices)

## Chat in the right sidebar

Open a trusted local folder and run `Otrion: Open Agent Chat` from the Command Palette. Choose **New Session** (+) in the title bar, then select an enabled agent. Opening a new chat connects to the enabled agent and loads its current mode and model into the composer. Open the model menu to choose a model, reasoning level or Fast mode from the options the agent advertises for this session. Select the mode button to change the session mode. Changing models refreshes the available options. Select the context ring to see the workspace and the most recent token usage reported by the agent. Press Enter to send or Shift+Enter for a new line. A session works in one workspace folder: the folder of the file in the active editor, or the first folder. In a window with several folders, the folder name beside the model opens the workspace list, where you can choose another folder until you send the first message. An empty window uses a folder in Otrion Chat’s local storage.

Hover over the composer’s Git icon or focus it to see the branch (or detached commit), repository root and whether team tasks can use worktrees. A dot means the repository has no commits. A cross means the folder is outside a repository or Git is unavailable. The tooltip explains why. Select the icon to **Refresh** or, for a folder without a repository, choose **Initialize Repository…** when available.

When a workspace opens, the chat sidebar starts on its home screen. Previously open tabs with unsent drafts remain available and reconnect when selected. The home screen shows up to five recent conversations and a **New chat** button. Select a conversation to resume it, or choose an agent to start a new one.

Drop local files or folders from Explorer or your desktop file manager onto an open chat to insert context at the composer caret. Select **+** under the composer for **Files**, **Images**, **Folder**, **Mentions** and **Commands**, and to see the session workspace. The file picker and `@` search also insert inline references. Edit text around each reference, or use Backspace to remove it. Otrion sends text and ACP resource links in their displayed order. Type `@` in the composer to search files and folders, or enter a directory prefix such as `@src/`. At the start of a message, type `/` to see the active agent’s commands and the composer actions for files, folders, modes, and models. Use the arrow keys and Enter or Tab to pick an item. Agent commands go into the draft so you can add arguments before sending.

Select lines in a file and press Cmd+L on macOS or Ctrl+L on Windows and Linux, or select **Add to Chat** beside the selection, to add them to the composer as a reference such as `sample.ts (3-8)`. The editor context menu has the same **Add Selection to Chat** command. Without an open session, Otrion starts one with the agent used last. When you send, agents that accept embedded context receive the selected lines, as they read in the editor, as an ACP embedded resource. Other agents receive them as text. With nothing selected, Cmd+L or Ctrl+L shows the chat and focuses the composer. Press it again in the editor or the chat to hide the chat.

In **Otrion Settings → Agents**, choose **CLI account** to use the local CLI’s existing credentials and provider configuration, or **API key** (when offered) to use a provider key. Enter the key in the masked prompt. Otrion stores it in SecretStorage. Switching back to the CLI keeps the saved key available for later. Use **Remove key** to delete it. A running reply finishes with its original credentials, and the next connection uses the new selection.

New sessions restore the last used mode, model, reasoning level, and Fast mode for that agent when the adapter still offers those values. Reopening a conversation loads its own session settings.

The chat renders streamed Markdown with syntax-highlighted code blocks, tables, task lists, and links. Use **Copy** to copy a code block or select a file link such as `src/main.ts#L12` to open that line in the editor.

The transcript shows the reasoning summaries, plans, and tool activity each adapter reports. Each activity starts as a single collapsed row. Click it or focus it and press Enter to inspect the command, inputs, results, and file changes the adapter provides. A running command updates in place as output arrives. Reopening a conversation from **Session History** renders the activity included in the adapter’s replay.

The send button becomes **Stop response** while the agent is working. Use **New Session** (+) in the sidebar title bar to open additional agent tabs. Each tab has its own ACP connection. Scroll across the tab strip with the mouse wheel or trackpad. Drag a session tab into an editor group to continue the same conversation there, including its draft and any running reply. Right-click a sidebar tab for close actions. **Close Saved** closes sidebar sessions with no unsent draft or running reply. Closing a tab ends its connection. In a trusted workspace, **Session History**, recent conversations, and the sessions sidebar show only sessions whose working directory is an open workspace folder or one of its subfolders. This includes sessions started outside Otrion that an enabled agent reports. An empty window shows only sessions from Otrion Chat’s empty-window folder. Search by title, agent, or working directory. Opening a result loads its transcript and continues the original agent session in its recorded directory. Turning off an agent’s permission in Otrion Settings ends its active session. ACP permissions and questions appear in the conversation. If you are reading earlier messages, choose **Review** in the composer toolbar to jump to the request. Scroll horizontally to read long commands. Hover over a file label to see the full path. If the agent supplies a change, the preview shows it inline. Common choices are **Allow once**, a scoped grant and **Deny**. Agents can offer different scopes. Expand a grouped choice to see all of them. Otrion sends a decision only after you choose an option.

### Session actions and agent support

Open **Otrion Settings → Agents → Compare agent features** to query enabled agents on this host. The check initializes each agent without creating a conversation. Refresh after changing agents, credentials or versions. In chat, open **+ → Session actions** in the composer while idle. Fork, rename and removal become available after the first prompt. Open a history entry first to manage it.

| Feature | Codex ACP 2.14.0 | Claude ACP 0.117.1 | Antigravity 1.5.27 | Grok Build 2.0.15 |
|---|---|---|---|---|
| History, resume and images | ACP | ACP | ACP | ACP |
| Tool approvals | On request | On request | On request | On request |
| Form questions | On request | On request | On request | Unverified |
| Child transcripts and progress | ACP events | ACP events | Unverified | Unverified |
| Fork | New tab | New tab | New tab | CLI terminal only |
| Rename | Agent | Agent | Workspace alias | Workspace alias |
| Remove from history | Archive via ACP v1 | Delete via ACP | CLI account only | CLI |
| HTTP MCP servers | ACP | ACP | ACP | ACP |
| Local MCP programs | Configurable | Configurable | Configurable | Configurable |
| Steer active reply | Supported | Supported | Queue only | Queue only |

These versions describe the tested installation. ACP capabilities can vary by release. An agent can approve or reject a tool internally according to its mode. To review individual operations, choose a mode that asks for approval. “Needs input” on a tab indicates a pending tool decision or form. Check the proposed action and its scope before choosing an option, especially one that applies to future calls. Stop cancels pending requests. Form answers go back to the requesting agent. Otrion does not persist the form itself. URL elicitations are not enabled.

When the agent announces a child session, expand its **Subagent** row to follow messages, progress and tools. Child permissions appear in the parent chat with the child name. Other agents may only show ordinary tool calls. Agent-specific events, MCP acceptance and CLI fallbacks cannot all be verified by the initial handshake.

Fork leaves the original conversation in place. Codex releases its process first to avoid a writer conflict and reconnects when you return to the original tab. Grok's terminal fork requires the CLI account and a compatible session ID. Closing a tab keeps its saved conversation. Removing a conversation requires confirmation, including the working directory and agent session ID. The installed Codex v1 adapter archives the source. Other adapters or versions can permanently delete it. Otrion removes the workspace copy only after a successful response. Native deletion requires an exact UUID. Antigravity's isolated API key profile is excluded because its cleanup command cannot select that profile.

In the composer’s **+** menu, **Workspace** lists the folders of the window and marks the one the session works in. Choose another folder before the first message to move the session there. After that the folder is fixed, so start a new session to work elsewhere. Select **+** beside **Workspace** to run **Add Folder to Workspace**. To let one agent work across several repositories, add their parent folder and choose it. Open **+ → Plugins → Add MCP Server** to connect a trusted HTTP(S) endpoint for this session. Remove it with **×** under **This session**. This grants the agent additional access, reconnects the session and also applies to its forks. HTTP URLs are stored with workspace state. Use endpoints without secrets, embedded credentials, query strings or fragments.

**+ → Plugins** lists installed plugins and standalone MCP servers together. Open a plugin for its skills, servers and connection information. **Open in settings** shows the matching item for the agent. **Refresh** reads the CLI again. Only session-specific additions appear under **This session**.

- Codex lists enabled and disabled servers, including plugin contributions. The list describes configuration and does not check live tool availability.
- Claude Code checks server health when the list opens. The check can start approved local servers. If the adapter offers `/mcp`, open the plugin or standalone server in chat to insert a reconnect, enable or disable command into an empty composer. Review it before sending.
- Antigravity and Grok Build can enable or disable their own servers after confirmation. This changes the CLI configuration outside Otrion. Grok’s **Detected** entries come from Grok plugins and workspace `.mcp.json` files. Manage those at their source. The Antigravity CLI cannot select the separate API key profile for these commands.

### Orchestrators

Set up a team in **Otrion Settings → Orchestrators**. Choose the agent, model and permission mode for each role. Add up to eight worker profiles and briefly describe when to use each one. **Default** starts a role the way your own chats with that agent start. **Reload Options** refreshes the model and permission menus. A session keeps its original settings when you edit a preset.

| Role | What it does |
| --- | --- |
| Conductor | Talks to you, plans the work and hands tasks to the team. |
| Worker | Carries out a task. Several workers can run at once. |
| Reviewer | Checks finished work on request or after each worker finishes. Optional. Choose a read-only mode if supported. |

Choose the team under **New Session** (+). The sidebar header shows time, reported token usage or context occupancy, and outstanding decisions. Team time counts simultaneous turns once. Expand the header to see the task tree under the conductor. Reviews appear under the worker they check and dependent tasks under their first prerequisite. Badges show other dependencies, report batches and file scope.

Select a task to read the conversation, answer requests or send a follow-up. Open **…** to inspect changes, retry a failed, stopped or interrupted task in a fresh session, or reassign it to another profile. Expand earlier attempts to read them. **Stop Team** clears pending work and stops active turns.

Agents must accept local MCP programs. Claude Code reads role instructions from the `otrion-team` MCP server. Codex sees only about 247 characters of the first line, Antigravity ignores the instructions and Grok support is unverified. These three agents receive the full instructions in the first prompt and reminders in reports or follow-ups. Otrion uses the same fallback for Claude Code instructions over 3,000 characters.

The conductor calls `delegate` with a worker profile and assignment. Use `dependsOn` to name earlier tasks and `files` to list workspace-relative paths or globs the worker may edit. Omitting `files` claims the whole workspace. `files: []` declares read-only work. When an agent advertises reasoning levels, the team brief lists them per worker profile and the conductor can pass `reasoning` to choose one for a task. The conductor can also `stop` and `retry` tasks. Team members use `status` and `message` to coordinate.

Each worker’s final report must include **Summary**, **Changes** (what changed in each file), **Verification** (commands and results) and **Open issues / not verified**. If the reply has fewer than 80 non-whitespace characters, Otrion asks once for a complete report. Follow-ups retain earlier replies awaiting delivery.

**Changes detected by Otrion** lists edits reported by the agent and line counts from Git when available. The conductor can call `changes` with a worker’s name to inspect the summary and a size-limited diff.

By default (`report: 'batch'`), the conductor receives successful results together once all tasks assigned in the same turn finish, including automatic reviews and fixes. With `report: 'each'`, a task reports after its own review and fixes, without waiting for other tasks. Failures, interruptions, blockers and messages bypass the batch. Stopping a task alone does not start a conductor turn. Updates accumulate while the conductor is busy. Steering can deliver messages during a turn when supported. Approval requests stay with you.

**Parallel tasks** allows one to eight simultaneous assignments, with four by default and up to 24 member sessions per team. Queued work starts as slots and prerequisites become available. **Fix review findings automatically** sends findings back to the original worker and asks the reviewer to check again, up to the selected limit of one to three repairs. A failed or inconclusive review blocks dependent tasks.

| Workspace | Behavior |
| --- | --- |
| Shared folder (default) | Overlapping declared edit scopes run in sequence. Otrion also checks edit paths reported by ACP. This cannot prevent arbitrary writes by an external tool. Shared previews can include existing edits. |
| Automatic | Independent overlapping edits can run in separate Git worktrees. The conductor can explicitly request a shared or isolated folder. |
| Git worktrees | Workers use detached checkouts on the workspace host. Independent tasks start at HEAD. Dependent tasks also receive the current tracked and non-ignored untracked changes, including unrelated edits. Reviewers can inspect their worker’s checkout. |

Team prompts include the working folder and current Git status. If Otrion cannot verify a Git commit in that folder, it uses the shared folder and creates no worktrees. Tasks with overlapping or undeclared files run one at a time. With **Git worktrees** selected, this applies to all workers. Reports and `changes` list observed files without diffs or line counts.

Use **View changes** before **Apply changes**. Applying leaves unstaged edits in the project and releases dependent tasks. Conflicting edits require manual resolution. Use **Open folder** for large patches (over 16 MB) or submodules. **Discard worktree** removes the checkout including unapplied files after confirmation. Worktrees isolate edits but share Git history and host permissions.

For a sidebar smoke test after compiling the extension and bundling its webview, run `node scripts/otrion/check-team-ui.mjs` with Playwright Chromium installed. Pass a directory to save screenshots.

### Background sessions and notifications

Otrion runs agents in a background service, so a reply continues while a window reloads, switches workspace or closes. Reopen the workspace to continue the session, including a pending approval. Without a window, idle agents stop after five minutes and working or waiting agents after 24 hours. The service exits shortly after its last agent. Turn this off with **Otrion Settings → General → Keep sessions running in the background**.

Otrion notifies you when an agent needs an approval or an answer, finishes a reply or stops with an error. Choose when under **Otrion Settings → General → Notifications**, and use **Send Test Notification** to check the system permission. macOS asks for permission on the first notification. Windows and Linux show notifications without asking. Selecting a notification opens its session.

### Agent plugins

Open **Otrion Settings → Plugins** or choose **+ → Plugins → Manage plugins** in chat. Select an enabled agent in a trusted workspace. Search and actions apply to the selected agent and tab.

- **Plugins** lists installed plugins. Open one to see its version, source, links, MCP servers and skills when available. Select **+ Add** to browse the marketplace, enter a GitHub `owner/repository` or choose a local folder. Codex and Claude Code add a marketplace source first. Select a plugin from that source to install it. Grok Build and Antigravity install a plugin directly. Only install repositories you trust.
- **MCP** lists standalone and plugin servers. Expand a server for connection details and available actions. Codex can report saved credentials before connecting. **Check connection** queries the Codex app server for authentication and tools, runs Grok diagnostics or refreshes Claude Code’s health checks. A check may start a local server. **Sign in** opens the selected CLI in a terminal. Antigravity handles authentication in its interactive **/plugin** or **/mcp** menu.
- **Skills** lists plugin, user and project skills. Select a skill to open its `SKILL.md` when available. **New skill** creates a user skill in the selected profile. Shared skill directories are labeled separately.

**New MCP server** opens the agent’s user configuration beside settings. Save the file to reload the list. Existing files are preserved. On a default profile Codex uses `~/.codex/config.toml`, Grok uses `~/.grok/config.toml`, Claude Code uses the top-level `mcpServers` in `~/.claude.json`, and Antigravity uses `~/.gemini/config/mcp_config.json`. Profile overrides apply on the agent host. The editor can show unrelated private configuration. Avoid sharing its contents.

**Add by URL** writes a trusted HTTP(S) endpoint to the active CLI profile for future sessions. Review the name and URL before confirming. **Remove** targets a standalone server in the user configuration. For temporary access, use **Add MCP Server** from chat.

**Browse marketplace** searches the provider’s catalog. The source selector filters the catalog before pagination. **Install by ID** accepts `name@marketplace` directly. Use **Plugins → + Add → Manage marketplace sources** to add, update or remove marketplace repositories on Codex, Claude Code and Grok Build. Changes use the selected CLI on the current host and can affect other clients. Review the target before confirming and start a new connection to pick up changes.

| Agent | Plugin management |
|---|---|
| Codex | Install, remove and update from a marketplace. Update re-adds the selected plugin. Enable and disable use the CLI’s app-server configuration API. |
| Claude Code | Install at user scope. Existing entries use their reported scope. Built-in plugins only offer enable and disable. Uninstall keeps saved plugin data. |
| Grok Build | Browse CLI sources and the official Cursor repository. Install supported Cursor plugins by revision and subdirectory using Grok. Confirming installation grants the plugin trust in Grok. |
| Antigravity | Browse the Google and partner catalogs, install by ID, enable, disable or uninstall. Marketplace access requires a signed-in CLI that recognizes the source. Use **Google catalog** if the CLI cannot resolve the plugin. |

Cursor discovery requires Git on the agent host. Otrion reads a temporary shallow checkout of [cursor/plugins](https://github.com/cursor/plugins) and removes it after indexing. The CLI installs only a selected plugin from the reviewed revision. Entries requiring Cursor-specific features, custom credentials or execution settings are marked unavailable. Pinned Cursor entries have no generic update action. Antigravity discovery reads the public [Google marketplace](https://antigravity.google/docs/marketplace/) because the CLI lists installed plugins only. Public metadata is cached for ten minutes. Refresh forces a new lookup. Agent profiles and installed items are checked separately before installation.

Otrion starts Grok with a private home directory for plugin discovery. The CLI account keeps its existing `GROK_HOME` (normally `~/.grok`). API key sessions keep their separate Grok profile. Chat, terminal forks and plugin management use the same discovery settings. Child commands can also see this private home when looking up dotfiles. Standalone terminals keep their existing environment. Workspace `.mcp.json` files can still provide servers to multiple agents.

Available commands depend on the installed CLI. Marketplace refresh and source removal affect the agent’s configured sources. Removing a source can also remove its plugins.

To offer a local stdio MCP program, set `otrion.chat.stdioMcpServers` in **User Settings** on the host running the agent. For example, use `{ "docs": { "command": "/opt/tools/docs-mcp", "args": ["--stdio"] } }`. Select **docs** under **+ → Plugins → Add MCP Server → Available locally** and confirm the executable and arguments. Only the name is stored in the conversation. The agent launches the program under its own policies. A managed agent can restrict MCP servers.

## Where to add code

| Location | Purpose |
| --- | --- |
| `extensions/otrion-chat/` | The agent settings page, chat sidebar, and shared ACP client. `agentDaemon.ts` is the background service, `orchestration.ts` holds the team logic, and `teamMcp.ts` is the MCP program each team agent runs. The desktop build compiles its TypeScript sources. |
| `extensions/otrion-*/` | Add product features as extensions. For example, a model provider can live in its own extension, and a chat interface can use the VS Code Chat API. If an extension gains package dependencies, register it in the root `pnpm-workspace.yaml` and update the lockfile. |
| `product.json` | Configure the application name, data directories, URL scheme, and platform-specific application identifiers. |
| `src/vs/workbench/contrib/` | Add workbench UI that requires changes to the editor shell. Keep core changes in feature-specific commits so they are easier to review during upstream merges. |

## Git remotes and upstream updates

To set up a new checkout, clone Otrion and add Microsoft's Code - OSS repository as `upstream`. Git names the Otrion remote `origin` automatically.

```sh
git clone https://github.com/aesthetics-of-record/otrion.git
cd otrion
git remote add -t main upstream https://github.com/microsoft/vscode.git
```

To merge a new upstream release, start with a clean working tree. Replace the baseline tag below with the release you want to merge.

```sh
tag=1.147.0
git switch main
git fetch upstream tag "$tag"
git switch -c "sync/vscode-$tag"
git merge --no-ff "$tag"
```

If conflicts arise, preserve Otrion's product identifiers and incorporate new upstream settings. Stage the resolved files with `git add` and finish the merge with `git merge --continue`. Repeat the build steps with the Node.js and pnpm versions pinned by the new release. Launch Otrion and open the Otrion Chat sidebar before updating the baseline version in the README and this guide and merging the sync branch into `main`.

To review upstream development between releases, run `git fetch upstream main` followed by `git log --oneline HEAD..upstream/main`.

Otrion uses Open VSX for extension searches, downloads, and extension pages. Change both base URLs in **Otrion Settings → Extensions**, save, and reload the window. **Restore Open VSX defaults** clears the override. The agent marks bundled with the settings page come from the [ACP registry](https://github.com/agentclientprotocol/registry).

## Linux Debian packages

The release workflow builds `.deb` and `.tar.gz` desktop packages for x64 and ARM64 on Ubuntu 24.04. Pop!_OS and Ubuntu users can install the matching Debian package with `sudo apt install ./Otrion-0.3.10-linux-x64.deb`. Debian package versions follow `product.json`'s `otrionVersion`.

Run `bash scripts/otrion/package-release.sh` on Linux to generate both formats in `dist/v<version>/`. Install `dpkg-dev` in addition to the Linux build prerequisites. To package an existing desktop build, run `node scripts/otrion/package-deb.mts ../VSCode-linux-x64 dist/v0.3.10 x64`.

The Debian package registers the application menu entry, `otrion` command, workspace MIME type, and `otrion://` URL handler. It installs under `/usr/share/otrion` and leaves user profiles intact on removal. It does not register an APT repository. The application's update action downloads the next Debian package, which can be installed with `sudo apt install ./<package>.deb`. Archive installations retain their existing in-app update flow.

CI verifies the package metadata, installation, CLI startup, desktop entries, reinstallation, and removal on each Linux architecture before publishing. A version change merged into `main` builds all release targets and publishes the complete asset set, including both Debian packages and their download links.
