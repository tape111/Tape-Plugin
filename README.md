# Tape Plugin

让当前的 Codex 会话邀请其他编程助手分工检查，或让它们读完彼此的意见再讨论一轮。**主代理负责汇总、审批与执行，子任务只读。**

**0.2.0 本地开发版** · [已发布的 v0.1.0](https://github.com/tape111/Tape-Plugin/releases/tag/v0.1.0) · [English](README.en.md) · [Apache-2.0](LICENSE)

**独立运行，无需安装 Tape 桌面版，也无需注册或登录 Tape。** 插件沿用本机引擎已有的授权。在线模型仍受服务商的权限、用量和计费规则约束。访问私有仓库及下载附件需要相应的 GitHub 权限。

## 在 Codex 中安装

准备 Node.js 22.13 或更高版本、支持 `codex plugin` 的 Codex CLI，以及至少一个可用的编程客户端。当前验证平台为 Windows x64。

1. 从此版本源码目录安装，或用 `Get-FileHash .\Tape-Plugin-0.2.0.zip` 核对随包的 `SHA256SUMS.txt`，再完整解压到固定目录。历史发行版 0.1.0 不包含内嵌轨道和建议预览。
2. 在含 `.agents` 和 `plugins` 的解压目录打开 PowerShell，执行以下命令。已克隆本仓库的用户可在仓库根目录执行相同命令。两个入口都已包含可运行脚本。

~~~powershell
codex plugin marketplace add (Get-Location).Path
codex plugin add tape@tape-local
codex plugin list --marketplace tape-local --json
~~~

3. 新开一个 Codex 对话，输入下面任意一句。保留插件所在目录。如果已经安装过本地预览版，先核对 `codex plugin marketplace list` 中的 `tape-local` 来源，避免加载旧路径。

### Lead · 分工检查

> 用 $tape:tape-review 检查这个项目的启动失败问题。让 Codex 看入口，让 OpenCode 看配置，先只读检查。你汇总证据，等我确认后再改。

主代理可以自己选人，也可以按你点名的引擎和模型分工。支持 1–5 个任务，同一引擎最多两个并发。主代理本身使用 Codex 时，仍可派 Codex 子任务。

### Discussion · 两轮讨论

> 用 $tape:tape-review 请两个可用的模型独立评估这次数据库迁移，再互相审阅。把共识、分歧和缺少的证据列给我。

支持 2–5 名成员。第二轮只邀请首轮成功且有回复的成员，每份回复最多分享前 1,800 个字符。成功成员不足两名时，结果会说明跳过原因。主代理直接汇总，无需配置另一个主持人。

### 先预检，再决定是否调用

> 用 $tape:tape-review 先预检 Codex 和 OpenCode 能不能参加讨论，告诉我最多派几次任务，不要调用模型。

预检会报告可见客户端、缺席成员、是否共享摘录和预计最多派发的任务数。两人讨论最多派发四次，服务商内部的单次请求次数和费用可能更多。可用成员不足两名时不发起讨论。运行超时默认 600 秒，已有结果可单独查看。汇总区分实际读取回执、成员自述、失败和跳过，读取回执本身不能证明结论正确。

### 看轨道，交给主代理改

> 用 $tape:tape-review 分工排查启动问题。只针对 src/main.ts 提出修改，展示轨道和冲突，先别写文件。

- **进度**　支持内嵌界面的宿主可以用 `tape_tracks` 读取正在进行的任务。卡片每三秒更新，可只看异常。宿主与脚本临时目录不同，可展示本轮最终快照。没有内嵌界面时用状态表和本地 HTML。轨道只收状态信息，不展示任务原文、源码或模型答复。
- **建议**　让主代理传入 `proposalFiles`，限定 1–8 个具体项目相对路径。插件核对原文、拒绝不明确或越界的建议、合并重复项，并标出同一文件上的不同方案。两轮讨论只收末轮建议。此选项限制建议目标，不限制引擎读取哪些文件。
- **执行**　建议不会自动写入。主代理需核实当前文件，按宿主权限处理必要的审批、修改和验证。回执缺失时不会自动重发或换人。

## 账号与数据

- **登录**　复用 Codex CLI、Antigravity、DeepSeek Harness、OpenCode 或 Claude Code 在本机的授权及配置。检测到客户端只代表程序可见，模型是否可用还取决于提供商和账户。
- **数据**　不同引擎可能共用原生历史、插件、记忆和配额。任务内容可能发往各自的服务商。讨论模式还会共享答复摘录，请先确认项目允许跨服务商处理。切勿在任务中提供密钥。
- **执行**　插件仅接受审阅任务。子任务返回建议、证据或受阻原因。主代理决定是否请求权限、执行修改并验证结果。插件不会代为点击授权，也不会自动改用别的引擎。
- **轨道**　使用 `--tracks` 可生成本地 HTML 状态页。运行中每两秒更新，结束后停止。页面和状态文件保留在系统临时目录，记录引擎、轮次、耗时和汇总计数，当前不提供停止、重试或拖动操作。

## 在其他宿主中使用

将入口路径设为已解压的脚本绝对路径，然后在待检查的项目目录调用。第一条只检测客户端，第二条预检，最后一条会实际调用模型并消耗额度。

~~~powershell
$entry = 'D:\Tape-Plugin\plugins\tape\skills\tape-review\scripts\review.mjs'
node $entry --engines
$plan = '{"mode":"lead","prompt":"Locate the test entry point","workers":[{"agent":"codex"}],"timeoutSeconds":120}'
$plan | node $entry --plan
$plan | node $entry --tracks
~~~

标准输入使用 UTF-8 JSON，标准输出返回 JSON。引擎 ID 为 `codex`、`anti`、`dsh`、`opencode`、`claude`。每个成员可指定 `model` 与单独的 `prompt`。调用方须逐项检查 `results` 中的 `status`、`outcome` 和 `evidence`，不能只看进程退出码。可选的 `timeoutSeconds` 为 10–3600 秒。`summary` 提供总览，`proposals` 列出待审和被拒建议。轨道路径在 `tracks` 字段和标准错误中。其他宿主可接入这个接口，暂未逐个验证原生插件安装。

## 开发和验证

独立源代码包含所需的引擎模块，无需桌面仓库。为支持直接安装，仓库保留由 `src/plugin` 生成的审阅、轨道服务和界面脚本。修改后请运行以下命令，提交对应的构建结果。

~~~powershell
npm.cmd ci --ignore-scripts
npm.cmd run verify
npm.cmd run package
~~~

安装包和校验表生成在 `dist`。验证覆盖任务编排、权限边界和独立入口。实机预览使用 Codex CLI 与本地模拟服务，五家真实账号的在线协作仍待验证。

## 卸载

~~~powershell
codex plugin remove tape@tape-local
codex plugin marketplace remove tape-local
~~~

仅在确认该市场不再使用时移除它。卸载插件不会撤销各服务商的登录授权。
