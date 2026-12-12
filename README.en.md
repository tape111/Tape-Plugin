<p align="center"><img src="assets/tape-plugin.svg" width="100%" alt="Tape Plugin · Lead, Council, Meeting"></p>

<p align="center"><strong>Bring a second opinion into the Codex chat you already use.</strong><br>Workers read and report. The host handles changes, approvals and verification.</p>

<p align="center"><a href="https://github.com/tape111/Tape-Plugin/releases/download/v0.6.0/Tape-Plugin-0.6.0.zip"><strong>Download v0.6.0 · ZIP</strong></a> &nbsp;·&nbsp; <a href="docs/guide.en.md">User guide</a> &nbsp;·&nbsp; <a href="https://github.com/tape111/Tape-Plugin/releases/tag/v0.6.0">Checksums</a> &nbsp;·&nbsp; <a href="README.md">中文</a></p>

> **Prefer a dedicated workspace?** [Tape for Windows](https://github.com/tape111/Tape) adds persistent projects, chat, full meetings and a visual workbench. [Desktop guide](https://github.com/tape111/Tape/blob/main/docs/guide.en.md) · Private repository.

## Try it in Codex

| Mode | Ask your host |
| --- | --- |
| Lead | Use Tape to have DeepSeek check startup and Codex review configuration. List findings by file. |
| Council | Ask two reviewers to assess this migration independently, then challenge each other’s findings. |
| Meeting | Open Tape meeting tracks. Have DeepSeek identify a failure, then ask Codex to design a test for it. Summarize the decision. |

## Install on Windows

**No Tape account or desktop app required.** You need Node.js 22.13+, a plugin-capable Codex CLI and a signed-in local engine. Download the private ZIP, verify its SHA-256 and extract it to a permanent location. Open PowerShell in the folder containing `.agents` and `plugins`.

~~~powershell
codex plugin marketplace add (Get-Location).Path
codex plugin add tape@tape-local
codex plugin list --marketplace tape-local --json
~~~

Start a new chat and mention `$tape:tape-review`. Pick members or let the host choose. The panel follows the current run. [The guide](docs/guide.en.md) covers panel fallbacks, approvals and the JSON entry for other hosts.

Codex, DeepSeek Harness, Antigravity, OpenCode and Claude Code use provider credentials and quotas. Selected providers may receive project excerpts. The detailed workbench keeps temporary files. Use `--tracks` for status only. [License](LICENSE)
