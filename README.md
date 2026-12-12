<p align="center"><img src="assets/tape-plugin.svg" width="100%" alt="Tape Plugin · Lead, Council, Meeting"></p>

<p align="center"><strong>留在当前 Codex 对话里，请其他编程助手一起看项目。</strong><br>成员只读检查，主代理负责审批、改动和验证。</p>

<p align="center"><a href="https://github.com/tape111/Tape-Plugin/releases/download/v0.6.0/Tape-Plugin-0.6.0.zip"><strong>下载 v0.6.0 · ZIP</strong></a> &nbsp;·&nbsp; <a href="docs/guide.md">使用手册</a> &nbsp;·&nbsp; <a href="https://github.com/tape111/Tape-Plugin/releases/tag/v0.6.0">校验值</a> &nbsp;·&nbsp; <a href="README.en.md">English</a></p>

> **需要独立的协作工作区？** [Tape Windows 客户端](https://github.com/tape111/Tape) 提供项目历史、直聊、完整会议和可视化工作台。[客户端手册](https://github.com/tape111/Tape/blob/main/docs/guide.md) · 需仓库访问权限。

## 在 Codex 里试一句

| 模式 | 可以这样说 |
| --- | --- |
| Lead · 分工 | 用 Tape 让 DeepSeek 查启动入口，Codex 查配置，按文件列出证据。 |
| Council · 议会 | 用 Tape 找两位成员独立评估迁移方案，再互相质询。把还有分歧的地方列出来。 |
| Meeting · 接力会议 | 用 Tape 开会，打开本次轨道。先让 DeepSeek 找失败案例，再让 Codex 据此设计测试，最后给我纪要。 |

## 在 Windows 上安装

**无需安装桌面版，也无需注册或登录 Tape。** 准备 Node.js 22.13+、支持插件的 Codex CLI 和至少一个已授权的本机引擎。下载私有发行包，核对 SHA-256，完整解压到固定位置。在包含 `.agents` 和 `plugins` 的目录打开 PowerShell。

~~~powershell
codex plugin marketplace add (Get-Location).Path
codex plugin add tape@tape-local
codex plugin list --marketplace tape-local --json
~~~

新开 Codex 对话，输入 `$tape:tape-review` 和任务。可以点名成员，也可以让主代理选择。轨道跟随本次任务。面板没展开、需要合并审批或想接其他宿主时，请看[使用手册](docs/guide.md)。

支持 Codex、DeepSeek Harness、Antigravity、OpenCode 和 Claude Code。模型沿用各服务商的授权和额度。项目片段可能发给指定的服务商，详细轨道会暂存本机文件。只需状态时可用 `--tracks`。[许可证](LICENSE)
