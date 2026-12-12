# Tape Plugin

让当前的 Codex 会话邀请其他编程助手分工检查，或让它们读完彼此的意见再讨论一轮。**主代理负责汇总、审批与执行，子任务只读。**

[下载 v0.1.0 预览版](https://github.com/tape111/Tape-Plugin/releases/tag/v0.1.0) · [English](README.en.md) · [Apache-2.0](LICENSE)

**独立运行，无需安装 Tape 桌面版，也无需注册或登录 Tape。** 插件沿用本机引擎已有的授权。在线模型仍受服务商的权限、用量和计费规则约束。访问私有仓库及下载附件需要相应的 GitHub 权限。

## 在 Codex 中安装

准备 Node.js 22.13 或更高版本、支持 `codex plugin` 的 Codex CLI，以及至少一个可用的编程客户端。当前验证平台为 Windows x64。

1. 下载发行页中的 `Tape-Plugin-0.1.0.zip`，完整解压到固定目录。可用 `Get-FileHash .\Tape-Plugin-0.1.0.zip` 对照同页的 `SHA256SUMS.txt`。
2. 在含 `.agents` 和 `plugins` 的解压目录打开 PowerShell，执行以下命令。已克隆本仓库的用户可在仓库根目录执行相同命令。两个入口都已包含可运行脚本。

~~~powershell
codex plugin marketplace add (Get-Location).Path
codex plugin add tape@tape-local
codex plugin list --marketplace tape-local --json
~~~

3. 新开一个 Codex 对话，输入下面任意一句。保留插件所在目录。如果已经安装过本地预览版，先核对 `codex plugin marketplace list` 中的 `tape-local` 来源，避免加载旧路径。

### Lead · 分工检查

> 用 $tape-review 检查这个项目的启动失败问题。让 Codex 看入口，让 OpenCode 看配置，先只读检查。你汇总证据，等我确认后再改。

主代理可以自己选人，也可以按你点名的引擎和模型分工。支持 1–5 个任务，同一引擎最多两个并发。主代理本身使用 Codex 时，仍可派 Codex 子任务。

### Discussion · 两轮讨论

> 用 $tape-review 请两个可用的模型独立评估这次数据库迁移，再互相审阅。把共识、分歧和缺少的证据列给我。

支持 2–5 名成员。第二轮只邀请首轮成功且有回复的成员，每份回复最多分享前 1,800 个字符。成功成员不足两名时，结果会说明跳过原因。主代理直接汇总，无需配置另一个主持人。

## 账号与数据

- **登录**　复用 Codex CLI、Antigravity、DeepSeek Harness、OpenCode 或 Claude Code 在本机的授权及配置。检测到客户端只代表程序可见，模型是否可用还取决于提供商和账户。
- **数据**　不同引擎可能共用原生历史、插件、记忆和配额。任务内容可能发往各自的服务商。讨论模式还会共享答复摘录，请先确认项目允许跨服务商处理。切勿在任务中提供密钥。
- **执行**　插件仅接受审阅任务。子任务返回建议、证据或受阻原因。主代理决定是否请求权限、执行修改并验证结果。插件不会代为点击授权，也不会自动改用别的引擎。
- **轨道**　使用 `--tracks` 可生成本地 HTML 状态页。运行中每两秒更新，结束后停止。页面保留在系统临时目录，仅列引擎、轮次和状态，当前不提供停止、重试或拖动操作。

## 在其他宿主中使用

将入口路径设为已解压的脚本绝对路径，然后在待检查的项目目录调用。第一条只检测客户端，第二条会实际调用模型并消耗额度。

~~~powershell
$entry = 'D:\Tape-Plugin\plugins\tape\skills\tape-review\scripts\review.mjs'
node $entry --engines
'{"mode":"lead","prompt":"Locate the test entry point","workers":[{"agent":"codex"}]}' | node $entry --tracks
~~~

标准输入使用 UTF-8 JSON，标准输出返回 JSON。引擎 ID 为 `codex`、`anti`、`dsh`、`opencode`、`claude`。每个成员可指定 `model` 与单独的 `prompt`。调用方须逐项检查 `results` 中的 `status`、`outcome` 和 `evidence`，不能只看进程退出码。轨道路径在 `tracks` 字段和标准错误中。其他宿主可接入这个接口，暂未逐个验证原生插件安装。

## 开发和验证

独立源代码包含所需的引擎模块，无需桌面仓库。为支持直接安装，仓库保留由 `src/plugin/review.ts` 生成的脚本。修改后请运行以下命令，提交对应的构建结果。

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
