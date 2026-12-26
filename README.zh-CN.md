# AgentMesh 中文指南

把同一份 Git 改动交给多个命令行工具并行审查。报告会保留每条意见的来源，也会标记未完成的审查。

## 持久会话与协同开发 · v0.4.0

在受信任的项目目录中运行以下命令。前两行只做离线测试和配置预览，第三行会新增或更新两端名为 agentmesh 的 MCP 配置。

```sh
python3 mesh_check.py
python3 register_mesh.py
python3 register_mesh.py --apply
```

重启 Codex 和 Antigravity 后生效。默认共享当前目录，可用 `--root /项目绝对路径` 指定其他项目。两端独立注册，如果一端失败，请分别检查。卸载命令为 `codex mcp remove agentmesh` 和 `agy mcp remove agentmesh`。

**共享记录**只需要 Python 3.10+。用 mesh_post 发送消息、问题、决策或任务，用 mesh_read 的 after 参数从指定编号后读取，每页最多 100 条。需要主动读取，发消息不会自动唤醒对方。用 mesh_claim 批量预约文件，mesh_claims 查看占用，mesh_release 释放。每个角色建议只使用一个编辑器。

### 默认复用宿主已有的桥

标准安装升级后重启两个客户端即可。每个宿主管理自己的标准输入输出连接。默认模式下 AgentMesh 不再启动 Node 桥。

1. 调用 `mesh_prepare(text)` 准备只读任务。如需编辑，注册时加 `--edit`，先用 `mesh_claim` 预约，再把返回的规范路径传给 paths。
2. 返回值中的 `dispatched: false` 表示尚未派发。宿主按返回的 server、tool、arguments 调用已有工具。Codex 使用 `agy-agents`，反重力使用 `codex-bridge`。找不到桥时停止，派发结果不明时不要重复发送。
3. 宿主保留 worker 和 thread ID，通过 `agent_wait` 或 `agent_result` 查看结果，在宿主处理审批，用 `agent_send` 追问。用 `mesh_record(task, text)` 回写一条最终回复。重复提交相同结果返回原编号。回复由宿主报告，未经独立验证。
4. 用 `agent_archive` 归档空闲任务，确认任务停止后用 `mesh_release` 释放预约。准备次数按服务进程计数，独立调用宿主工具不受此限制。

### 兼容旧版的独立模式

升级前结束旧任务，或用 `python3 register_mesh.py --apply --standalone` 保留旧工具。显式指定 mesh.py 的 `--bridge-dir` 也会启用独立模式。下方私有任务流程和在线测试仅适用于独立模式。

**主动调度**还需要 Node 22+、已登录的两个 CLI，以及兼容的 agent-bridge-mcp 构建。默认读取 `~/.local/share/agent-bridge-mcp/dist` 下的 agy-mcp.js 和 codex-mcp.js。其他位置可在预览的命令末尾追加 `--bridge-dir /绝对路径/dist`。运行 `python3 mesh_check.py --live both` 会消耗模型额度，分别从两端发起两轮记忆测试。

| 操作 | 工具 |
|---|---|
| 发起任务、追加消息 | mesh_start、mesh_send |
| 查看回复、审批和事件 | mesh_status、mesh_events |
| 中途纠偏、中断 | mesh_steer、mesh_interrupt |
| 请求恢复已有线程、归档并释放文件 | mesh_resume、mesh_finish |
| 拒绝待处理的权限请求 | mesh_decline |

服务会在当前 MCP 进程内复用桥接连接，每个项目的每个角色最多同时控制一个对端线程。发送或纠偏前会自动记录上一轮已完成的回复，无需先查询状态。若要保留完整记录，请等每轮完成再追加消息，进行中的回复可能被底层服务中断或覆盖。线程恢复依赖底层服务保留记录。Antigravity 纠偏会取消当前轮再发送。默认每个服务进程最多调度 12 次，工作线程连续 180 秒未被读取会触发看门狗，禁止嵌套派发。

**异常退出后的预约恢复**。优先尝试 mesh_resume，再用 mesh_finish 正常结束。若已确认工作线程停止且无法恢复，从 `.agentmesh/codex-session.json` 读取 threadId，将下面的 THREAD_ID 换成完整编号。Gemini 端使用 gemini 角色和对应的会话文件。

```sh
python3 mesh.py --root . --role codex --recover-worker THREAD_ID
```

仅在会话文件缺失且确认工作线程已停止时，才可用 `orphan` 代替编号。命令会检查会话锁、释放该角色的工作线程预约并移除本地恢复记录，不能停止远端任务。手动预约仍由原角色使用 mesh_release 释放。

默认使用 Codex 只读或 Antigravity 规划模式。用 `python3 register_mesh.py --apply --standalone --edit` 注册后，给 mesh_start 指定 paths 才会启用工作区写入或接受编辑。预约只协调分工，无法从操作系统层面阻止越界修改。待审批的操作不会自动放行，需批准时请使用原客户端的审批流程。

请在每个项目中将 `.agentmesh/` 加入忽略列表。消息、任务回复、预约和线程编号以明文保存在本机，角色名不提供身份认证。请勿发送密钥。原有审查和讨论命令仍独立运行。

## 多轮讨论 · v0.2.0

克隆后进入项目目录，登录 Codex CLI 和 Gemini CLI，再运行以下命令。

```sh
python3 agentmesh.py --config discussion.json --discuss "只读请求超时后应该默认重试吗？" --timeout 180 --html debate.html
# 固定的离线重试案例，不调用模型
python3 agentmesh.py --demo --discuss "Retry timed-out reads?" --json
```

使用已有的 Antigravity 桥接时，改用 `--config reviewers.json`，模型由桥接配置决定。
使用 `--discuss -` 可从标准输入读取问题或补丁，最多 128,000 字节。省略讨论参数时仍执行原有补丁审查。

双方在每轮并行发言，只看到此前已完成的轮次。首轮独立给出主张和依据，中间轮回答上一轮质疑、挑战对方假设并追问，末轮分别说明观点变化、共识、分歧原因和验证办法。
`--rounds` 可设为 3 至 6，默认三轮，共调用六次。问题和历史发言会发送给双方，请先去除敏感信息。只使用可信命令，提示词无法强制限制工具权限。

末轮评价针对对方上一轮可见的主张。有一方反对就标记为有分歧，双方均赞同才显示双方自报一致，其余为不确定。双方无法提前看到彼此的末轮修订，请在 HTML 中并排核对。讨论完成返回 0，任一方失败则保留已有发言、停止后续轮次并返回 2。HTML 请指定新文件名，讨论报告与补丁审查面板分开使用。

## 离线试用

适用于 macOS 和 Linux，需要 Python 3.10 或更新版本，无需安装第三方 Python 包。

```sh
git clone https://github.com/joeyxuepython/AgentMesh.git
cd AgentMesh
python3 agentmesh.py --demo
```

示例使用两个本地规则检查器，不联网、不消耗模型额度。它们会发现 orders.py 第 2 行的调试断点，并共同指出 util.py 第 1 行的行尾空格。示例检查器仅处理简单的 Git 补丁。

## 可视化报告

执行 `python3 agentmesh.py --demo --html demo.html` 后双击 demo.html。可按审查器、严重程度和关键词筛选，切换中英文，或打开已有的 JSON 报告。报告可离线查看，包含完整审查意见，请妥善保管。每次生成时需使用新文件名。

## 真实模型联调

默认配置使用 Codex CLI 和已注册在 Codex 中的 agy-agents MCP 服务。项目不附带该服务。请确认两款 CLI 均已登录，并通过 `codex mcp get agy-agents` 检查可信的 stdio 配置。适配器会单独启动服务，继承环境并使用临时目录，不支持自定义服务环境变量和工作目录。需要允许 agent_start、agent_result 和 agent_wait。遇到审批请求时会报告未完成，不会自动批准。

```sh
# 使用虚构的折扣计算样例，会消耗模型额度
python3 live_check.py
# 请先确认暂存内容适合发送，再把下方路径替换为目标仓库
git -C /path/to/repo diff --cached --no-ext-diff --no-textconv | python3 agentmesh.py --config reviewers.json --timeout 180 --html review.html --json
```

没有安装 agy-agents 时，可以把 reviewers.json 复制为 reviewers.local.json，移除 antigravity 项或换成兼容命令，运行时指定新配置。占位符 `{python}` 和 `{agentmesh}` 分别代表当前 Python 解释器与项目目录。

配置可包含 1 至 12 个审查器，最多同时运行 4 个。每个命令在独立临时目录中运行，继承当前环境和用户权限。脚本请使用绝对路径。仅使用可信配置，避免把密钥和私有代码发给外部服务。模型调用可能产生费用。请人工核实报告中的位置和建议。

每个命令从标准输入读取提示和补丁，向标准输出写入 JSON 数组，无问题时返回 []。字段示例见[英文说明](README.md)。文件、行号和合并空白后的描述完全相同才会去重，取最高严重程度。

默认遇到 error 返回 1，可通过 --fail-on warning 降低门槛。未达到门槛返回 0。输入无效、超时或任一审查器失败时返回 2，保留其他审查结果。拒绝空补丁和超过 128000 字节的补丁。去掉 --json 可阅读文本报告。

在项目根目录运行 `python3 -m unittest -v` 执行离线测试。
