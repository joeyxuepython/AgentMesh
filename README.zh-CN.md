# AgentMesh 中文指南

把同一份 Git 改动交给多个命令行工具并行审查。报告会保留每条意见的来源，也会标记未完成的审查。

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
