<p align="center"><img src="assets/tape-plugin.svg" width="100%" alt="Tape Plugin · Lead, Council, Meeting"></p>

<p align="center"><strong>Bring a second opinion into the Codex chat you already use.</strong><br>Workers read and report. The host handles changes, approvals and verification.</p>

<p align="center"><a href="https://github.com/tape111/Tape-Plugin/releases/download/v0.6.1/Tape-Plugin-0.6.1.zip"><strong>Download v0.6.1 · ZIP</strong></a> &nbsp;·&nbsp; <a href="docs/guide.en.md">User guide</a> &nbsp;·&nbsp; <a href="https://github.com/tape111/Tape-Plugin/releases/tag/v0.6.1">Checksums</a> &nbsp;·&nbsp; <a href="README.md">中文</a></p>

> **Prefer a dedicated workspace?** [Tape for Windows](https://github.com/tape111/Tape) adds persistent projects, chat, full meetings and a visual workbench. [Desktop guide](https://github.com/tape111/Tape/blob/main/docs/guide.en.md) · Private repository.

## Inside the tracks panel

Screenshots from real runs replayed in the v0.6.0 panel. Expand a view or click an image for full size. The interface shown is in Chinese.

<details name="tape-plugin-screens" open>
  <summary><strong>Lead</strong> &nbsp;·&nbsp; DeepSeek proposed two boundary tests. Codex checked the expected values. The host applied the change and all 11 tests passed.</summary>
  <p align="center"><a href="assets/screens/lead.png"><img src="assets/screens/lead.png" width="100%" alt="Lead · DeepSeek proposed two boundary tests. Codex checked the expected values. The host applied the change and all 11 tests passed."></a></p>
</details>

<details name="tape-plugin-screens">
  <summary><strong>Council</strong> &nbsp;·&nbsp; Two DeepSeek reviewers compared their first answers with the peer review. Both recommended changes to the color picker.</summary>
  <p align="center"><a href="assets/screens/council.png"><img src="assets/screens/council.png" width="100%" alt="Council · Two DeepSeek reviewers compared their first answers with the peer review. Both recommended changes to the color picker."></a></p>
</details>

<details name="tape-plugin-screens">
  <summary><strong>Meeting</strong> &nbsp;·&nbsp; One DeepSeek speaker checked a sample test report. The host recorded the decision and the two outstanding tests.</summary>
  <p align="center"><a href="assets/screens/meeting.png"><img src="assets/screens/meeting.png" width="536" alt="Meeting · One DeepSeek speaker checked a sample test report. The host recorded the decision and the two outstanding tests."></a></p>
</details>

<details name="tape-plugin-screens">
  <summary><strong>File review</strong> &nbsp;·&nbsp; The host inspects a proposed fix for fractional pixel boundaries before writing the file.</summary>
  <p align="center"><a href="assets/screens/diff.png"><img src="assets/screens/diff.png" width="731" alt="File review · The host inspects a proposed fix for fractional pixel boundaries before writing the file."></a></p>
</details>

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
