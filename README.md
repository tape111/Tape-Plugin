<p align="center"><img src="assets/tape-plugin.svg" width="100%" alt="Tape Plugin · Lead, Council, Meeting"></p>

<p align="center">
  <strong>在当前 Codex 对话里，让多个编程助手分工、互审、开会。</strong><br>
  你可以点名成员，也可以让 Codex 选。成员只读检查，主代理负责审批、写入和验证。<br>
  <strong>无需安装 Tape 桌面版，也无需注册或登录 Tape。</strong>
</p>

<p align="center">
  <a href="https://github.com/tape111/Tape-Plugin/releases/download/v0.6.1/Tape-Plugin-0.6.1.zip"><strong>下载 v0.6.1 · ZIP</strong></a> &nbsp;·&nbsp;
  <a href="#安装与首次使用">安装</a> &nbsp;·&nbsp;
  <a href="docs/guide.md">使用手册</a> &nbsp;·&nbsp;
  <a href="https://github.com/tape111/Tape-Plugin/releases/download/v0.6.1/SHA256SUMS.txt">SHA-256</a> &nbsp;·&nbsp;
  <a href="README.en.md" lang="en">English</a>
</p>

> **想按项目管理对话和历史？** [Tape Windows 客户端](https://github.com/tape111/Tape) 提供独立工作区、多人自由讨论和任务重试。[客户端手册](https://github.com/tape111/Tape/blob/main/docs/guide.md)

## 引擎适配

| 引擎 | 状态 | 可以怎么用 |
| --- | --- | --- |
| Codex | **已适配** | 在当前对话中统筹任务，也可派另一个 Codex 独立复核。 |
| Antigravity | **已适配** | 从本机客户端选择模型，参与分工或评审。 |
| DeepSeek Harness | **已适配** | 检查代码、提出文件修改建议，或参与议会和接力会议。 |
| OpenCode | **已适配** | 使用已配置的模型服务，可点名提供商和模型。 |
| Claude Code | **待验证** | 已接入 CLI，完整协作流程待验证。 |

插件沿用本机客户端的授权。[查看接入要求与引擎 ID](docs/guide.md#引擎适配)

## 协作轨道实拍

以下是 v0.6.0 面板回放的真实任务。点击标题切换视图，点击图片查看原图。

<details name="tape-plugin-screens" open>
  <summary><strong>Lead 分工</strong> &nbsp;·&nbsp; 在同一条主轨上查看测试提案、独立复核意见和验证结果。</summary>
  <p align="center"><a href="assets/screens/lead.png"><img src="assets/screens/lead.png" width="100%" alt="Lead 分工 · 在同一条主轨上查看测试提案、独立复核意见和验证结果。"></a></p>
</details>

<details name="tape-plugin-screens">
  <summary><strong>Council 议会</strong> &nbsp;·&nbsp; 切换成员，对照首轮提案、次轮质询和最终立场。</summary>
  <p align="center"><a href="assets/screens/council.png"><img src="assets/screens/council.png" width="100%" alt="Council 议会 · 切换成员，对照首轮提案、次轮质询和最终立场。"></a></p>
</details>

<details name="tape-plugin-screens">
  <summary><strong>Meeting 接力会议</strong> &nbsp;·&nbsp; 按发言顺序回看讨论，查看主代理整理的结论和待办。</summary>
  <p align="center"><a href="assets/screens/meeting.png"><img src="assets/screens/meeting.png" width="536" alt="Meeting 接力会议 · 按发言顺序回看讨论，查看主代理整理的结论和待办。"></a></p>
</details>

<details name="tape-plugin-screens">
  <summary><strong>文件差异</strong> &nbsp;·&nbsp; 在写入前逐行对照原文与建议，查看改动来源。</summary>
  <p align="center"><a href="assets/screens/diff.png"><img src="assets/screens/diff.png" width="731" alt="文件差异 · 在写入前逐行对照原文与建议，查看改动来源。"></a></p>
</details>

## 选一种协作方式

| 模式 | 适合做什么 | 可以直接发给 Codex |
| --- | --- | --- |
| Lead · 分工 | 并行核对不同文件 | 用 Tape 让 Codex 查启动入口，OpenCode 查配置。只读，给出文件路径。 |
| Council · 议会 | 对同一方案做两轮评审 | 用 Tape 议会让两位成员独立评估迁移风险，再互相质询。说明哪些证据改变了判断，哪些分歧还在。 |
| Meeting · 接力会议 | 让下一位接着上一位的结论发言 | 用 Tape 开会。先让 DeepSeek 找一个失败案例，再让 Codex 据此设计测试，最后整理纪要。 |

## 安装与首次使用

在 Windows 上准备 Git、Node.js 22.13+、支持插件的 Codex CLI 和至少一个已授权的引擎。打开 PowerShell，直接从 GitHub 添加 Tape 插件源。

~~~powershell
codex plugin marketplace add https://github.com/tape111/Tape-Plugin.git
codex plugin add tape@tape-local
codex plugin list --marketplace tape-local --json
~~~

已经添加过 `tape-local`？先用 `codex plugin marketplace list` 核对来源。也可[通过 ZIP 安装](docs/guide.md#在-codex-中安装)。

安装或升级后，新开一个 Codex 对话。先试一次不调用模型的预检。

> 用 `$tape:tape-review` 预检 Codex 和 DeepSeek 能否参加两轮议会。告诉我最多会调用几次，先不要派发。

运行时可在轨道里查看每位成员的答复和文件差异。第二轮被跳过时，面板会显示首轮完成数和原因。面板没有展开时，用同一条回执中的 `sidebar` 查看，无需重复派发。[轨道与审批](docs/guide.md#看轨道交给主代理改)

只读成员仍可能把项目片段发送给所选服务商。详细轨道在本机临时目录保存任务和答复，只需状态时可用 `--tracks`。[账号与数据](docs/guide.md#账号与数据) · [其他宿主](docs/guide.md#在其他宿主中使用) · [许可证](LICENSE)
