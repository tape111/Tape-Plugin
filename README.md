<p align="center"><img src="assets/tape-plugin.svg" width="100%" alt="Tape Plugin · Lead, Council, Meeting"></p>

<p align="center"><strong>留在当前 Codex 对话里，请其他编程助手一起看项目。</strong><br>成员只读检查，主代理负责审批、改动和验证。</p>

<p align="center"><a href="https://github.com/tape111/Tape-Plugin/releases/download/v0.6.0/Tape-Plugin-0.6.0.zip"><strong>下载 v0.6.0 · ZIP</strong></a> &nbsp;·&nbsp; <a href="docs/guide.md">使用手册</a> &nbsp;·&nbsp; <a href="https://github.com/tape111/Tape-Plugin/releases/tag/v0.6.0">校验值</a> &nbsp;·&nbsp; <a href="README.en.md">English</a></p>

> **需要独立的协作工作区？** [Tape Windows 客户端](https://github.com/tape111/Tape) 提供项目历史、直聊、完整会议和可视化工作台。[客户端手册](https://github.com/tape111/Tape/blob/main/docs/guide.md) · 需仓库访问权限。

## 协作轨道实拍

实机截图来自 v0.6.0 插件对真实任务的回放。展开各项切换视图，点击图片查看原图。

<details name="tape-plugin-screens" open>
  <summary><strong>Lead 分工</strong> &nbsp;·&nbsp; DeepSeek 提交两条边界测试，Codex 独立复核预期值。主代理写入后，11 项测试全部通过。</summary>
  <p align="center"><a href="assets/screens/lead.png"><img src="assets/screens/lead.png" width="100%" alt="Lead 分工 · DeepSeek 提交两条边界测试，Codex 独立复核预期值。主代理写入后，11 项测试全部通过。"></a></p>
</details>

<details name="tape-plugin-screens">
  <summary><strong>Council 议会</strong> &nbsp;·&nbsp; 两位 DeepSeek 成员交叉检查取色器。切换成员，就能对照首轮提案、次轮质询和最终立场。</summary>
  <p align="center"><a href="assets/screens/council.png"><img src="assets/screens/council.png" width="100%" alt="Council 议会 · 两位 DeepSeek 成员交叉检查取色器。切换成员，就能对照首轮提案、次轮质询和最终立场。"></a></p>
</details>

<details name="tape-plugin-screens">
  <summary><strong>Meeting 接力会议</strong> &nbsp;·&nbsp; 单人示例中，DeepSeek 发现还有两项测试未跑。主代理核算后，将结论写入同一条轨道。</summary>
  <p align="center"><a href="assets/screens/meeting.png"><img src="assets/screens/meeting.png" width="536" alt="Meeting 接力会议 · 单人示例中，DeepSeek 发现还有两项测试未跑。主代理核算后，将结论写入同一条轨道。"></a></p>
</details>

<details name="tape-plugin-screens">
  <summary><strong>文件差异</strong> &nbsp;·&nbsp; 取色器的色块边界落在小数像素上。主代理可在写入前核对成员提交的逐行修改。</summary>
  <p align="center"><a href="assets/screens/diff.png"><img src="assets/screens/diff.png" width="731" alt="文件差异 · 取色器的色块边界落在小数像素上。主代理可在写入前核对成员提交的逐行修改。"></a></p>
</details>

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
