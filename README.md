# Cotta：在 Mac 上管理多台机器上的 Claude Code

Cotta 由两部分组成：Mac 上的 **Cotta App**，和运行在每台机器（Mac 或 Linux）上的 **Cotta daemon**。daemon 在机器上驱动 Claude Code、索引它的会话记录；App 把所有机器汇集到一个工作台里，浏览历史、翻看每个 Turn、继续对话、批准权限、打开终端。

Session 仍是 Claude Code 原生的：终端里的 `claude` 和 Cotta 可以混用，在一边开始，在另一边继续。会话内容和执行都留在各自的机器上；Cotta 云端只负责账号和机器目录。

## 产品功能

- **多台机器：** 本机、经 SSH、或按地址直连的机器，都在同一个侧边栏里，可以并排打开不同机器的 session。
- **与 CLI 共享 session：** 在终端开始的任务，可以在 Cotta 里浏览和接续，反过来也一样。
- **Timeline：** 按 Turn 流式呈现消息，工具调用、思考、Plan 可展开；主 Agent 与 Subagent 轨迹分开。
- **Composer：** 支持文本和图片，可切换模型、Effort、Permission，运行中随时打断；权限确认和提问直接在 Timeline 里处理。
- **工作区：** 文件浏览、Git Diff、每个项目多个终端、选择已有目录发起新 session、Token 用量统计、跨项目全文搜索、导出 Markdown。

## 安装使用

从 [GitHub Releases](https://github.com/imleon/cotta/releases) 下载 `Cotta-<版本>-arm64.dmg` 安装 App（Apple Silicon）。App 首次打开时会在本机安装并启动 daemon。

其他机器（macOS 或 Linux）可以在 App 里经 SSH 添加，或在那台机器上运行 App 给出的安装命令后按地址直连。也可以手动安装 daemon：

```bash
curl -fsSL https://github.com/imleon/cotta/releases/download/v<版本>/install.sh | sh -s -- --version <版本>
```

daemon 需要机器上已能正常使用的 Claude Code CLI（订阅账户或第三方模型网关均可）。Cotta 直接调用服务进程 `PATH` 中的 `claude`，不内置、下载或自动升级 CLI；安装时会从登录 shell 读取 `PATH` 与环境变量。缺少 CLI 或版本不兼容时会明确报错，Settings 显示实际检测到的 CLI 版本。

```bash
cotta status      # 查看状态
cotta stop        # 停止
cotta restart     # 重启
cotta start -f    # 前台运行
cotta uninstall   # 停止服务、删除 ~/.cotta 和 cotta 命令
```
