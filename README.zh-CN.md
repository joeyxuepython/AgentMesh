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

## 审查已暂存的改动

先安装并登录要用的命令行工具。检查 reviewers.json，复制到可信位置后按需修改。Codex 和 Antigravity 配置属于实验性示例，请先用无敏感信息的小补丁确认本机版本能从标准输入接收内容并返回 JSON。

在 AgentMesh 目录运行以下命令，把路径换成目标仓库的实际路径。

```sh
git -C /path/to/repo diff --cached --no-ext-diff --no-textconv | python3 agentmesh.py --config reviewers.json --timeout 120 --json
```

配置可包含 1 至 12 个审查器，最多同时运行 4 个。每个命令在独立临时目录中运行，继承当前环境和用户权限。脚本请使用绝对路径。仅使用可信配置，避免把密钥和私有代码发给外部服务。模型调用可能产生费用。请人工核实报告中的位置和建议。

每个命令从标准输入读取提示和补丁，向标准输出写入 JSON 数组，无问题时返回 []。字段示例见[英文说明](README.md)。文件、行号和合并空白后的描述完全相同才会去重，取最高严重程度。

默认遇到 error 返回 1，可通过 --fail-on warning 降低门槛。未达到门槛返回 0。输入无效、超时或任一审查器失败时返回 2，保留其他审查结果。拒绝空补丁和超过 128000 字节的补丁。去掉 --json 可阅读文本报告。

在项目根目录运行 `python3 -m unittest -v` 执行离线测试。
