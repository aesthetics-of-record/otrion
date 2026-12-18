# Otrion

<img src="resources/server/code-192.png" width="96" height="96" alt="Otrion orbit logo">

Otrion is an open-source IDE built on Code - OSS, the open-source project behind Visual Studio Code. Chat alongside your editor with Codex, Claude Code, Grok Build, or Antigravity through the Agent Client Protocol (ACP). The selected agent runs where your project lives, on your computer, an SSH host, or in a development container.

## Get started

1. Download the desktop app for macOS, Windows, or Linux from [Otrion Releases](https://github.com/aesthetics-of-record/otrion/releases/latest).
2. Open a project and go to **Otrion Settings → Agents** to install and enable your preferred agent.
3. Open the chat sidebar and select **+** to start a session.

Use **+** in the composer to [request a review, hand off a task, or compare answers](docs/otrion/development.md#working-with-more-than-one-agent). Reviews and comparisons use separate Git worktrees automatically. **Continue with** keeps the current files. Expand a **Subagent** row to follow native agent activity.

To build Otrion from source or work on its built-in extensions, see the [development guide](docs/otrion/development.md). For bug reports and pull requests, see [Contributing](CONTRIBUTING.md).

## License

Otrion uses the MIT license. The repository includes the upstream copyright notice and third-party attributions. [License](LICENSE.txt) · [Third-party notices](ThirdPartyNotices.txt)
