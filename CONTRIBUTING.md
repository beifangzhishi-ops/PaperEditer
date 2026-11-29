# 参与开发

贡献者须有权按 AGPL-3.0-only 提供其贡献，并保留第三方版权及许可声明。不得提交无权授权的代码。

PaperEditer 的 Git 仓库仅维护编辑器本身及虚构示例，不管理实际论文工程。

## 开发流程

1. 参考 [安装说明](README.md) 安装依赖。日常开发以 `dev` 为基线。主工作区有未完成的开发时，在新 Git worktree 中开发；主工作区无未完成开发时可直接在 `dev` 开发。外部贡献请向 `dev` 提交 PR。每次提交保持范围单一。完整规则见 [AGENTS.md](AGENTS.md)。
2. 使用 `thesis-workbench/example.json` 的副本及对应 `example-data/` 复现问题，不使用真实论文作为测试夹具。
3. 在 `thesis-workbench/` 中运行 `python -m unittest test_server` 和 `node test_ui.cjs`。浏览器路径可通过 `PAPEREDITER_CHROME_PATH` 指定；在非 Windows 系统上请指定已安装浏览器的可执行文件路径。
4. 提交前检查 `git diff --cached`、`git status --short`，确认修改与测试数据可以公开。新增源码或测试夹具时，按需更新 `.gitignore` 中的精确白名单，不要强制添加被忽略的文件。
5. 开发完成时，确保当前分支工作区干净，若所有分支开发完成，则合并所有分支。测试通过并完整提交后记录测试结果；独立分支完成提交的消息正文添加 `Ready-for-merge: yes`。合并、验证、上线和推送按 [AGENTS.md](AGENTS.md) 执行。

## 问题反馈

提供操作系统、浏览器版本、复现步骤、预期结果和实际结果。请先用虚构数据复现，移除截图、日志中的真实论文内容、个人路径、网络地址、凭据和阅读记录。安全问题请参阅 [SECURITY.md](SECURITY.md)。

## 仓库范围

不提交用户 `.json` 文件、正文、原图、备份、运行时配置、缓存、日志、依赖安装目录或本地部署脚本。新增公开示例必须完全虚构。项目采用 [AGPL-3.0-only](LICENSE)。
