# PaperEditer 项目开发规则

本规则仅适用于 PaperEditer 软件开发。后端设计和运行配置见 `thesis-workbench/PE-TEX-DEVELOPMENT.md`。文档编写 Agent 仅需执行 `petex rules` 和文档所属项目规则，不需要阅读本开发规则。

## 开发方式

- 日常开发使用唯一长期主分支 `main`，当前源码工作树为 `.worktrees/latex-document-core`。并行开发时从 `main` 创建临时分支，完成后合并并删除；旧 JSON 架构归档为 `legacy-json-final` 标签。
- 开发分支及 worktree 的创建、合并和清理遵循 CCM 全局分支维护规则，以 `main` 为开发主分支。开始前检查 `git status`、`git worktree list` 和已有分支；不得覆盖、暂存、提交、重置或清理其他开发会话的未完成改动。独立分支开发期间不得擅自重启线上服务。
- 检查差异与公开仓库白名单，将完整改动提交至当前分支，报告提交号和实际测试结果。独立分支在验证通过后使用 `Ready-for-merge: yes` 标记，按下述流程合并与发布。

## 测试策略

- 测试使用虚构示例或独立临时数据，使用独立的 `PAPEREDITER_USER_DIR` 和端口，不接触线上真实论文。
- 编辑器交互问题应验证实际交互行为。
- 独立分支的测试结果可复用，无冲突合并且相关代码未变化时，不重复运行相同测试；存在冲突或关联模块变化时，验证受影响部分。
- 多个开发分支连续合并时，统一进行必要的集成验证和上线健康检查。
- 正式版本发布前执行全量回归测试。

## 合并与发布

- 合并目标为 `main`，范围为尚未合并的临时开发分支，不含发行及归档标签。以就绪标记、提交及测试结果判断开发完成状态；存在阻塞时报告原因。用户明确要求单独合并、暂不发布或指定发布范围时，以该指令为准。
- 所有开发分支均完成时，解决冲突并将全部临时开发分支合并至 `main`，删除已合并的临时分支和对应 worktree；仍有未完成开发时保留其分支与工作树。
- 逐个合并至 `main`，保留已上线功能与公开仓库配置，按测试策略验证合并结果；若验证失败，撤销本次未通过的合并或保持其未上线状态，不将失败改动发布。不得通过复制未提交工作区或强制覆盖来绕过完成条件。
- 直接维护 `main` 或合并分支后，相关测试通过且改动需要重启才能生效时，默认重启 PaperEditer 开发版服务并检查监听端口、网页及脚本 HTTP 响应，无需用户另发重启指令。仅文档规则等不影响运行的改动无需重启；没有可合并分支且没有需要上线的 `main` 改动时，不重启。验证或健康检查失败时不发布失败改动，并明确报告问题。
- 所有通过验证的 `main` 提交（含代码、配置、文档及分支合并）默认推送至 GitHub Public 仓库的 `origin/main`。如需重启，先完成上线健康检查；不需重启的改动验证后直接推送。检查待推送提交与公开仓库白名单，确认远程目标正确，再使用普通 `git push origin main` 推送，并核对远端提交与本地一致。不推送未完成分支、不强制推送、不改变仓库可见性。报告上线、推送及未合并分支状态，失败时如实说明。
- 内网及公网运行版本以实际部署提交为准，不建立长期运行分支。只有用户明确要求正式发行时，才从已验证的 `main` 提交统一版本号、验证、创建 `vMAJOR.MINOR.PATCH` 标签并发布 GitHub Release（源代码）。修复版递增 PATCH，向后兼容的新功能递增 MINOR，不兼容变更递增 MAJOR；日常提交不升级版本号。
- 未经用户明确要求，不删除历史记录或用户数据。

## 数据与公开仓库

仓库只维护编辑器代码、文档、测试和虚构示例。遵循 `.gitignore` 白名单、`CONTRIBUTING.md` 和 `SECURITY.md`；真实论文、工作区配置、私人路径、凭据、原图及历史快照不得进入 Git。保持 AGPL-3.0-only 项目许可证及第三方许可声明；发行二进制时提供对应源代码。

## 编辑器与运行边界

- 具体编辑器交互契约及回归行为见 [EDITOR-BEHAVIOR.md](thesis-workbench/EDITOR-BEHAVIOR.md)，修改相关功能时按需查阅；不要把已实现功能的逐项说明重复加入本文件。
- 本地管理服务仅监听回环地址；不得公开管理入口。保留同源检查、实例发现和用户数据目录的权限隔离；不修改转发工具。
- 使用当前 main 源码启动器及 [独立 PeTeX 用户配置](thesis-workbench/PE-TEX-DEVELOPMENT.md#native-git)。Windows 开发版通过 local_runtime.py 的 --stop 正常停服，再用 --background 启动。启动器自动通过资源管理器启动服务。核对服务和监测进程均未加入 Windows 作业。正常停服遇到未解决落盘错误时拒绝停止。
- PeTeX 公网协作必须使用独立 Windows AppContainer，低权限进程仅接收有界、验证后的便携文档投影及图片字节；禁止访问本体文件、凭据或执行来自公网的 Git 对象/命令。本地管理员和公网账户均使用独立持久化 TeX/Git 副本，原项目由 Agent 直接维护；保存、提交和同步相互独立。无冲突时自动同步，正文编辑者可处理自己与正本的冲突，本机管理员可管理所有账户冲突，确认合并前校验双方版本，保留原始历史及冲突记录。未绑定公网运行时的原生开发配置保持本地模式，不自动共享。旧实现归档于 [legacy-json-final 标签](https://github.com/beifangzhishi-ops/PaperEditer/blob/legacy-json-final/AGENTS.md)。

## PeTeX 文档后端

- PE 编译直接调用 LaTeX 工具链编译项目原始源码，可使用原样副本。编译阶段不处理源码，直接返回 LaTeX 的编译结果。
- 博论 PDF 的编译方式和排版以上游学校模板为准。PE 适配仅可新增用于承载编辑器标记的自定义宏，保持上游模板原文件不变。不得通过宏、钩子或附加文件改变模板的编译流程、版式、编号、目录、题注或分页行为。

- Keep PeTeX as the sole supported document architecture. Remove obsolete format compatibility rather than extending it; preserve user documents and Git history. Share validation across CLI, server and browser. Account synchronization uses the same trusted Git merge engine for local and public peers; portable public data is encoded on a proven common Git commit, never merged as editor JSON. Semantic merge for concurrent in-memory source saves is a separate operation. Background work must not extend browser residency or hold the global registry lock during document I/O.

- PE TeX projects use a project-local Git repository; TeX source is authoritative. Store only necessary document semantics as native TeX extensions; do not create a parallel JSON document. Preserve unsupported source or reject explicitly rather than lose information.

- PeTeX browser opening returns the document projection before Git history checks. Process Git history and automatic commits in the background; cache commit lists and node history incrementally by Git commit ID. Use Git status to detect uncommitted changes. Git owns image content history; do not maintain a separate image hash registry.

- 历史节点索引只记录相邻可见版本间已验证的变化。遇到无法解析的快照时保留已完成的比较，继续处理其余版本。后台轮询不得反复读取同一失败快照，临时读取错误恢复后从未完成的比较继续。
- Cache the resident projection and revision by live document identity; return dynamic persistence/history status separately. Version static scripts and styles by their contents; session and document responses remain uncached. Opening a document starts its request during application loading and defers the export job list. Existing pane activation preserves both DOM trees and updates only navigation selection when the directory source is unchanged. Activate native body inputs on demand for authorized users on all devices. Guests can edit their own annotations; historical snapshots remain read-only.

- PeTeX browser saves acknowledge the latest validated in-memory projection; the document instance remains alive after browser closure until 30 minutes without browser/request activity. Evict only clean instances without active request or background leases, source errors or pending Git history; stop their background scans and rebuild from TeX on next access. Coalesce source writes in the background independently of browser requests and Git history. Compare the saved base with current disk source before writing; merge nonconflicting external changes, retain both versions on conflict, and report source errors. File-dependent operations and normal service shutdown flush pending source writes. Do not add a persistent JSON document or automatic recovery journal for unflushed edits. Explicit local administrator memory snapshots are independent manual recovery files in the private profile; they must not require TeX persistence or alter source/history status.
