# Tape Plugin 使用手册

[回到主页](../README.md) · [v0.6.1](https://github.com/tape111/Tape-Plugin/releases/tag/v0.6.1) · [English](guide.en.md)

> **需要独立的协作工作区？** [Tape Windows 客户端](https://github.com/tape111/Tape) 提供项目历史、直聊、完整会议和可视化工作台。[客户端手册](https://github.com/tape111/Tape/blob/main/docs/guide.md) · 需仓库访问权限。

**独立运行，无需安装 Tape 桌面版，也无需注册或登录 Tape。** 插件沿用本机引擎已有的授权。在线模型仍受服务商的权限、用量和计费规则约束。访问私有仓库及下载附件需要相应的 GitHub 权限。

## 引擎适配

在 Windows x64 上，主代理可以按下表的引擎 ID 派发任务。**已适配**表示插件能对接该引擎。账号能否使用某个模型、当前额度是否足够，需要在对应客户端确认。

| 引擎 | ID | 状态 | 如何选用 |
| --- | --- | --- | --- |
| Codex | `codex` | 已适配 | 当前对话负责统筹时，也可派另一个 Codex 成员做独立复核。 |
| Antigravity | `anti` | 已适配 | 传入客户端提供的完整模型 ID 和支持的强度。限额或不支持的组合会返回错误。 |
| DeepSeek Harness | `dsh` | 已适配 | 默认 `deepseek-flash` 和低强度，可选 `low` 或 `high`。 |
| OpenCode | `opencode` | 已适配 | 需支持 ACP 会话删除的 OpenCode 2.x（2.4 起）。建议指定完整的 `提供商/模型` ID。 |
| Claude Code | `claude` | 待验证 | 已接入 CLI，真实账号下的完整任务流程仍需验证。 |

**如何看回执。** 一次两人 DeepSeek 议会收齐了 4 份答复，单人 OpenCode 分工则收到了 Big Pickle 的结论和 3 次成功的原生 `read` 事件。后者没有附逐文件的独立读取记录，因此显示 `reported`。需要确认读了哪些文件时，请核对具体路径、引用和主代理的复查结果。`verified` 表示记录到成功的读取，结论仍需核验。

## 在 Codex 中安装

准备 Node.js 22.13 或更高版本、支持 `codex plugin` 的 Codex CLI，以及至少一个可用的编程客户端。当前验证平台为 Windows x64。

1. 从此版本源码目录安装，或用 `Get-FileHash .\Tape-Plugin-0.6.1.zip` 核对[发布页校验文件](https://github.com/tape111/Tape-Plugin/releases/download/v0.6.1/SHA256SUMS.txt)，再完整解压到固定目录。
2. 在含 `.agents` 和 `plugins` 的解压目录打开 PowerShell，执行以下命令。已克隆本仓库的用户可在仓库根目录执行相同命令。两个入口都已包含可运行脚本。

~~~powershell
codex plugin marketplace add (Get-Location).Path
codex plugin add tape@tape-local
codex plugin list --marketplace tape-local --json
~~~

3. 新开一个 Codex 对话，输入下面任意一句。保留插件所在目录。如果已经安装过本地预览版，先核对 `codex plugin marketplace list` 中的 `tape-local` 来源，避免加载旧路径。

升级后请新开 Codex 对话，旧对话可能仍在使用不识别会议模式的面板，持续显示“等待派发”。下图为 v0.6.0 插件回放真实任务时的截图。

### Lead · 分工检查

> 用 $tape:tape-review 检查这个项目的启动失败问题。让 Codex 看入口，让 OpenCode 看配置，先只读检查。你汇总证据，等我确认后再改。

主代理可以自己选人，也可以按你点名的引擎和模型分工。支持 1–5 个任务，同一引擎最多两个并发。主代理本身使用 Codex 时，仍可派 Codex 子任务。默认互相独立。需要后一个成员依据前一个成员的结果工作时，给后者加 `dependsOn: [1]`。编号从 1 开始，只能引用排在前面的成员。前置任务失败会跳过依赖项，成功时只传递有限摘录。

Lead 分工 · DeepSeek 提交两条边界测试，Codex 独立复核预期值。主代理写入后，11 项测试全部通过。

<p align="center"><a href="../assets/screens/lead.png"><img src="../assets/screens/lead.png" width="100%" alt="Lead 分工 · DeepSeek 提交两条边界测试，Codex 独立复核预期值。主代理写入后，11 项测试全部通过。"></a></p>

### Meeting · 接力会议

> 用 $tape:tape-review 开会。先让 DeepSeek 找一个失败案例，再让 Codex 根据这个例子给出回归测试。打开本次会议轨道，最后给我结论和分歧。

以 `meeting` 发起，1–5 名成员按指定顺序各说一次。每位成员可看到前面每条成功答复的前 1,800 个字符。预检时先核实成员是否可用。开会后某人失败，后面的人仍可继续。主代理用 `--record` 记录结论、分歧和待办。需要多轮自由发言时请用桌面版。

**找不到本次会议轨道时**，让主代理用预检返回的 `panel.arguments.runId` 重开 `tape_panel`，或打开本次回执的 `sidebar`。宿主决定面板在哪里显示、是否自动展开。桌面版会议有独立编号，插件「最近运行」可能指向别的任务。不要为了找回轨道重复派发。

Meeting 接力会议 · 单人示例中，DeepSeek 发现还有两项测试未跑。主代理核算后，将结论写入同一条轨道。

<p align="center"><a href="../assets/screens/meeting.png"><img src="../assets/screens/meeting.png" width="536" alt="Meeting 接力会议 · 单人示例中，DeepSeek 发现还有两项测试未跑。主代理核算后，将结论写入同一条轨道。"></a></p>

### Council · 两轮议会

> 用 $tape:tape-review 请两个可用的模型独立评估这次数据库迁移，再互相审阅。把共识、分歧和缺少的证据列给我。

`council` 与原有的 `discussion` 均可用，支持 2–5 名成员。第二轮只邀请首轮成功且有回复的成员，每份回复最多分享前 1,800 个字符。成功成员不足两名时，结果会说明跳过原因。第二轮只统计明确的赞成、修订和反对，未表态不计票。立场与执行权限分开。主代理直接汇总，无需配置另一个主持人。

Council 议会 · 两位 DeepSeek 成员交叉检查取色器。切换成员，就能对照首轮提案、次轮质询和最终立场。

<p align="center"><a href="../assets/screens/council.png"><img src="../assets/screens/council.png" width="100%" alt="Council 议会 · 两位 DeepSeek 成员交叉检查取色器。切换成员，就能对照首轮提案、次轮质询和最终立场。"></a></p>

**第二轮被跳过时**，轨道会列出首轮完成数和跳过原因。交叉质询至少需要两份完整答复。只读核算按本轮分工验收，明确禁止的操作、留给主代理的验证和下一轮工作都不算缺项。成员明确报告缺少必要证据时，即使已有部分分析，也不会进入下一轮。

主代理可在 `summary.council` 查看首轮完成数、最低人数和跳过的轨道编号。`results` 和 `summary.attention` 保留成员声明 `declaredOutcome`、插件判定 `reasonCode` 和成员提供的缺项说明 `missingRequirement`。仅状态面板不传递缺项原文。

### 让主代理交付小项目

> 用 $tape:tape-review 请 DeepSeek 做色卡的 PNG 导出，你接入页面并验证 1 到 8 色的边距。只允许改 app.js 和 postcard.js，展示轨道。

DeepSeek Harness 未指定模型时选用 `deepseek-flash`，Flash 默认低强度。可以显式指定 `model` 和 `effort`（`low` 或 `high`）。主代理先核对任务和现有文件，安排子任务，再负责集成和验证。模型超时后，已通过工具提交的草稿保留在 `proposals.held`，单独标为暂存。

### 先预检，再决定是否调用

> 用 $tape:tape-review 先预检 Codex 和 OpenCode 能不能参加讨论，告诉我最多派几次任务，不要调用模型。

预检会报告可见客户端、缺席成员、是否共享摘录和预计最多派发的任务数。两人讨论最多派发四次，服务商内部的单次请求次数和费用可能更多。可用成员不足两名时不发起讨论。运行超时默认 600 秒，已有结果可单独查看。汇总区分实际读取回执、成员自述、失败和跳过，读取回执本身不能证明结论正确。

### 看轨道，交给主代理改

> 用 $tape:tape-review 分工排查启动问题。只针对 src/main.ts 提出修改，展示轨道和冲突，先别写文件。

- **面板**　单人和多人任务都可使用 Codex 的对话面板。预检返回 `ticket` 后，主代理先用它调用 `tape_panel`，再带相同编号派发一次。支持该入口的宿主可以先显示等待状态。全局入口 `tape_open` 可查看本机临时目录中最近的 12 次运行。显示位置和自动展开由宿主决定。
- **布局**　Lead 显示主轨、子轨与依赖，Council 可切换独立提案和交叉质询，展开结果对照。支持单轨、上下、左右和多格布局，可聚焦成员、只看异常。Lead 可按文件定位差异和来源，Council 可逐轮对照、选取并复制答复片段。复制和切换视图不调用模型。用量和实际读取以回执为准。
- **备用入口**　需要内嵌时调用 `tape_tracks`。面板不可用时可将本轮 `sidebar.html` 打开在右侧浏览器。两者与主面板共用同一套 Tape 组件。不同临时目录可传回最终 `board` 快照。无脚本环境可查看 `tracks.html`。
- **文件改动**　纯只读任务可省略顶层 `proposalFiles` 或传 `[]`，两种写法都会禁用文件提案。需要改动时，主代理用 `proposalFiles` 限定 1–8 个项目相对路径。给每个成员再列一个子集可缩小范围，填 `[]` 禁用该成员的提议工具，省略则继承全局列表。这只限定建议目标。子任务优先调用只读工具提交改动，插件核对原文，合并重复项，标明冲突。议会只接收末轮建议。旧版结构化文本仅作兼容，工具拒绝后不会再从正文取同一批建议。

文件差异 · 取色器的色块边界落在小数像素上。主代理可在写入前核对成员提交的逐行修改。

<p align="center"><a href="../assets/screens/diff.png"><img src="../assets/screens/diff.png" width="731" alt="文件差异 · 取色器的色块边界落在小数像素上。主代理可在写入前核对成员提交的逐行修改。"></a></p>

- **授权**　已明确允许的常规任务由主代理直接核对、执行和验证。需要决定时，主代理先检查差异，再将本轮 `confirmation.handle` 交给 `tape_confirm`。支持 MCP 表单的宿主可一次选择全部、部分或拒绝。句柄 15 分钟有效，限一次，等待选择最多 120 秒。取消、超时和拒绝均不产生授权。插件不会写项目文件。宿主的沙盒授权独立生效。本机 Codex 在 `on-request` 下能转交表单，在 `never` 下可能直接返回取消。未收到明确选择时保持待处理。
- **验收**　主代理完成验证后，可向 `node $entry --record <runId>` 发送 `{"summary":"实际完成的修改","checks":"检查结果与限制"}`，将本轮结论写入详细轨道一次。回执内容由主代理提供。刷新面板查看。

## 账号与数据

- **登录**　复用 Codex CLI、Antigravity、DeepSeek Harness、OpenCode 或 Claude Code 在本机的授权及配置。检测到客户端只代表程序可见，模型是否可用还取决于提供商和账户。
- **数据**　Codex 子任务使用临时线程并关闭原生记忆，宿主对话仍按宿主设置保存。默认 DSH 另存历史，Anti 使用独立目录并尝试复用系统凭据，Claude 请求关闭会话保存与自动记忆。OpenCode 沿用原数据库，结束时只删除本轮新会话，异常中断可能残留。自定义配置、缓存、插件和额度仍可能共用。任务内容可能发往各自的服务商。会议、议会和带依赖的分工还会共享答复摘录，请先确认项目允许跨服务商处理。切勿在任务中提供密钥。
- **执行**　插件仅接受审阅任务。子任务返回建议、证据或受阻原因。主代理决定是否请求权限、执行修改并验证结果。插件不会代为点击授权，也不会自动改用别的引擎。
- **额度与回执**　Anti 可传入准确模型 ID 和 `effort: "low"`，可用值以本机模型目录为准。遇到额度不足或强度不支持，查看回执后再决定是否换模型。工具未完成、只返回开场白等情况应先核实，不能据此交付。
- **轨道与隐私**　`--workbench` 在系统临时目录保留 `details.json` 和交互式 `sidebar.html`，含有长度限制的任务、工具记录、答复、文件路径、改动和主代理回执。面板通过工具结果的 `_meta` 读取详情。自动脱敏可能不完整。敏感任务请用 `--tracks` 仅生成状态轨道。两种模式的 `tracks.html`、历史列表与 `board` 只含摘要。若有可确认的批次，会另存加密的操作标签和摘要值。请勿分享含句柄的原始命令输出。当前不提供停止、重试或拖动操作。

## 在其他宿主中使用

将入口路径设为已解压的脚本绝对路径，然后在待检查的项目目录调用。第一条只检测客户端，第二条预检，最后一条会实际调用模型并消耗额度。

~~~powershell
$entry = 'C:\Tools\Tape-Plugin\plugins\tape\skills\tape-review\scripts\review.mjs'
node $entry --engines
$plan = '{"mode":"lead","prompt":"Locate the test entry point","workers":[{"agent":"codex"}],"timeoutSeconds":120}'
$preview = $plan | node $entry --plan | ConvertFrom-Json
if ($preview.canStart) { $plan | node $entry --workbench $preview.ticket }
~~~

标准输入使用 UTF-8 JSON，标准输出返回 JSON。引擎 ID 为 `codex`、`anti`、`dsh`、`opencode`、`claude`。同一临时目录内已有轨道编号时拒绝重复启动。调用结果不明时请查看原进程，切勿重新预检并重发。每个成员可指定 `model` 与单独的 `prompt`。调用方须逐项检查 `results` 中的 `status`、`outcome` 和 `evidence`，不能只看进程退出码。可选的 `timeoutSeconds` 为 10–3600 秒。`summary` 提供总览，`proposals` 列出待审和被拒建议。`tracks` 为本地轨道路径，`sidebar` 为右侧轨道文件 URL。标准错误也会在启动时输出两者。其他宿主可接入这个接口，暂未逐个验证原生插件安装。

## 开发和验证

独立源代码包含所需的引擎模块和界面组件，无需桌面仓库。维护者可选用 `node scripts/sync-desktop.mjs ../Tape` 同步客户端图标、卷轴、任务信号、议会字段与相关样式。同步后请检查差异并重新验证。为支持直接安装，仓库保留由 `src/plugin` 生成的审阅、轨道服务和界面脚本。修改后请运行以下命令，提交对应的构建结果。

~~~powershell
npm.cmd ci --ignore-scripts
npm.cmd run verify
npm.cmd run package
~~~

安装包和校验表生成在 `dist`。v0.6.1 的 77 项自动化测试覆盖任务编排、权限边界、回执和轨道刷新。实机验证包括 Codex 与 DeepSeek 协作分工、DeepSeek 文件提案和单人会议，以及上面的议会与 OpenCode 示例。Antigravity 的模型和强度选择、多人接力顺序、审批表单的部分选择使用模拟响应测试。

## 卸载

~~~powershell
codex plugin remove tape@tape-local
codex plugin marketplace remove tape-local
~~~

仅在确认该市场不再使用时移除它。卸载插件不会撤销各服务商的登录授权。
