# PaperEditer 项目开发规则

本规则适用于仓库内所有开发会话及子目录。数据读写另遵循 `thesis-workbench/AGENTS.md`。

## 开发方式（默认 main）

- 默认直接在 `main` 上开发、修复问题和修改文档或配置，不为普通任务自动创建分支或 Git worktree。只有用户明确要求分支开发、指定分支或要求在已有分支继续开发时，才使用独立分支；新分支从最新 `main` 创建，并使用独立 worktree 和 `feature/`、`fix/`、`chore/` 等前缀。
- 开始前检查 `git status`、`git worktree list` 和已有分支；不得覆盖、暂存、提交、重置或清理其他开发会话的未完成改动。测试使用虚构示例或独立临时数据，不接触线上真实论文；独立分支开发期间不得擅自重启线上服务。
- 开发完成后运行相关测试，检查差异与公开仓库白名单，将完整改动提交至当前分支，保证工作区干净，报告提交号、实际测试结果及已知限制。直接在 `main` 开发无需合并或就绪标记，验证通过后默认按下述发布流程重启（如需）并推送，无需用户另行授权；用户明确要求暂不发布时除外。明确要求的独立分支在测试通过后使用 `Ready-for-merge: yes` 标记，未完成或测试失败时不标记就绪。

## 合并与发布

- 每轮开发结束时检查所有尚未合并的开发分支及 worktree。若全部已完成、已提交、工作区干净且通过相关测试，则自动合并至 `main`、验证、按需重启上线并推送，无需再次询问。若任何分支未完成、测试失败或状态不明，则保留分支、不自动合并上线，并说明阻塞原因；用户明确要求单独合并、暂不发布或指定发布范围时，以该指令为准。已合并的旧分支不计入待合并范围，不自动清理。
- 用户说“合并”时，检查所有开发分支、worktree、提交及测试状态。只合并已完成、已提交、工作区干净且相关测试通过的分支；新分支以就绪标记作为完成信号，旧分支可结合提交、测试和明确的完成报告判断。已合并分支不重复合并；未完成或状态不明的分支保留原样。
- 逐个合并至 `main`，保留已上线功能与公开仓库配置。处理冲突后验证新增功能和受影响的回归测试；若验证失败，撤销本次未通过的合并或保持其未上线状态，不将失败改动发布。不得通过复制未提交工作区或强制覆盖来绕过完成条件。
- 直接维护 `main` 或合并分支后，相关测试通过且改动需要重启才能生效时，默认重启 PaperEditer 服务并检查监听端口、网页及脚本 HTTP 响应，无需用户另发重启指令。仅文档规则等不影响运行的改动无需重启；没有可合并分支且没有需要发布的 `main` 改动时，不重启。验证或健康检查失败时不发布失败改动，并明确报告问题。
- 所有通过验证的 `main` 维护提交（含代码、配置、文档及分支合并）默认推送至现有 GitHub Public 仓库的 `origin/main`。如需重启，先完成上线健康检查；不需重启的改动验证后直接推送。检查待推送提交与公开仓库白名单，确认远程目标正确，再使用普通 `git push origin main` 推送，并核对远端提交与本地一致。只推送 `main`，不推送未完成分支、不强制推送、不改变仓库可见性。若无新分支可合并，但存在此前验证通过且未推送的 `main` 提交，可补推；否则不重复推送。报告上线、推送及未合并分支状态，失败时如实说明。
- 不自动删除分支、worktree、历史记录或用户数据，除非用户明确要求。

## 数据与公开仓库

仓库只维护编辑器代码、文档、测试和虚构示例。遵循 `.gitignore` 白名单、`CONTRIBUTING.md` 和 `SECURITY.md`；真实论文、工作区配置、私人路径、凭据、原图及历史快照不得进入 Git。保持 AGPL-3.0-only 项目许可证及第三方许可声明；发行二进制时提供对应源代码。

## Local application runtime

Use the source launcher for the owner's daily running instance. After a verified main update, stop the current service with paperedit stop and launch the source checkout with python local_runtime.py --background (from thesis-workbench). Do not rebuild or install the distribution unless the user requests it. Both entry points use the same user profile, so a running release must be stopped before starting the new source code. Development tests use an isolated PAPEREDITER_USER_DIR and port. Preserve the user's data and avoid forwarding-tool changes.
