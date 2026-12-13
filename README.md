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

> **想按项目管理对话和历史？** [Tape Windows 客户端](https://github.com/tape111/Tape) 提供独立工作区、多人自由讨论和任务重试。[客户端手册](https://github.com/tape111/Tape/blob/main/docs/guide.md) · 两个项目均需相应的 GitHub 访问权限。

## 引擎适配

| 引擎 | 状态 | 使用与验证情况 |
| --- | --- | --- |
| Codex | **已适配** | 可作主代理，也能作为成员独立复核。已与 DeepSeek 完成分工。 |
| Antigravity | **已适配** | 可指定模型和推理强度。遇到限额会报告原因，保留原选择。 |
| DeepSeek Harness | **已适配** | 已实测分工、文件提案、两轮议会和单人会议。默认使用 Flash 低强度。 |
| OpenCode | **已适配** | 已用 Big Pickle 完成只读分工。原生读取可能只计入工具调用。 |
| Claude Code | **待验证** | 已有接入入口，仍需用真实账号完成端到端验证。 |

插件沿用本机引擎的授权。可用模型和费用取决于服务商。[查看接入要求和验证范围](docs/guide.md#引擎适配)

## 协作轨道实拍

以下是 v0.6.0 面板回放的真实任务。点击标题切换视图，点击图片查看原图。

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

## 选一种协作方式

| 模式 | 适合做什么 | 可以直接发给 Codex |
| --- | --- | --- |
| Lead · 分工 | 并行核对不同文件 | 用 Tape 让 Codex 查启动入口，OpenCode 查配置。只读，给出文件路径。 |
| Council · 议会 | 对同一方案做两轮评审 | 用 Tape 议会让两位成员独立评估迁移风险，再互相质询。说明哪些证据改变了判断，哪些分歧还在。 |
| Meeting · 接力会议 | 让下一位接着上一位的结论发言 | 用 Tape 开会。先让 DeepSeek 找一个失败案例，再让 Codex 据此设计测试，最后整理纪要。 |

## 安装与首次使用

在 Windows 上准备 Node.js 22.13+、支持插件的 Codex CLI 和至少一个已授权的引擎。核对 ZIP 的 SHA-256，完整解压到固定目录。在包含 `.agents` 和 `plugins` 的目录打开 PowerShell。

~~~powershell
codex plugin marketplace add (Get-Location).Path
codex plugin add tape@tape-local
codex plugin list --marketplace tape-local --json
~~~

安装或升级后，新开一个 Codex 对话。先试一次不调用模型的预检。

> 用 `$tape:tape-review` 预检 Codex 和 DeepSeek 能否参加两轮议会。告诉我最多会调用几次，先不要派发。

运行时可在轨道里查看每位成员的答复和文件差异。第二轮被跳过时，面板会显示首轮完成数和原因。面板没有展开时，用同一条回执中的 `sidebar` 查看，无需重复派发。[轨道与审批](docs/guide.md#看轨道交给主代理改)

只读成员仍可能把项目片段发送给所选服务商。详细轨道在本机临时目录保存任务和答复，只需状态时可用 `--tracks`。[账号与数据](docs/guide.md#账号与数据) · [其他宿主](docs/guide.md#在其他宿主中使用) · [许可证](LICENSE)
