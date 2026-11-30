# PaperEditer 项目开发规则

本规则适用于仓库内所有开发会话及子目录。数据读写另遵循 `thesis-workbench/AGENTS.md`。

## 开发方式

- 日常开发默认在 `dev`；用户指定分支时按指定分支开发。新分支从最新 `dev` 创建，并使用 `feature/`、`fix/`、`chore/` 等前缀。
- 开始前检查 `git status`、`git worktree list` 和已有分支；不得覆盖、暂存、提交、重置或清理其他开发会话的未完成改动。测试使用虚构示例或独立临时数据，不接触线上真实论文；独立分支开发期间不得擅自重启线上服务。
- 运行相关测试，检查差异与公开仓库白名单，将完整改动提交至当前分支，报告提交号和实际测试结果。独立分支在测试通过后使用 `Ready-for-merge: yes` 标记，按下述流程合并与发布。

## 合并与发布

- 合并目标为 `dev`，待合并范围为尚未合并至 `dev` 的开发分支。以就绪标记、提交及测试结果判断开发完成状态；存在阻塞时报告原因。用户明确要求单独合并、暂不发布或指定发布范围时，以该指令为准。
- 用户说“合并”时，只合并已完成、已提交、工作区干净且通过相关测试的开发分支。
- 逐个合并至 `dev`，保留已上线功能与公开仓库配置。处理冲突后验证新增功能和受影响的回归测试；若验证失败，撤销本次未通过的合并或保持其未上线状态，不将失败改动发布。不得通过复制未提交工作区或强制覆盖来绕过完成条件。
- 直接维护 `dev` 或合并分支后，相关测试通过且改动需要重启才能生效时，默认重启 PaperEditer 开发版服务并检查监听端口、网页及脚本 HTTP 响应，无需用户另发重启指令。仅文档规则等不影响运行的改动无需重启；没有可合并分支且没有需要上线的 `dev` 改动时，不重启。验证或健康检查失败时不发布失败改动，并明确报告问题。
- 所有通过验证的 `dev` 提交（含代码、配置、文档及分支合并）默认推送至 GitHub Public 仓库的 `origin/dev`。如需重启，先完成上线健康检查；不需重启的改动验证后直接推送。检查待推送提交与公开仓库白名单，确认远程目标正确，再使用普通 `git push origin dev` 推送，并核对远端提交与本地一致。不推送未完成分支、不强制推送、不改变仓库可见性。报告上线、推送及未合并分支状态，失败时如实说明。
- `main` 只维护正式稳定发行版，默认分支保持 `main`。只有用户明确要求正式发行时，才将已验证的 `dev` 合并至 `main`、统一版本号、验证、构建安装包、创建 `vMAJOR.MINOR.PATCH` 标签并发布 GitHub Release（安装包与对应源代码）。修复版递增 PATCH，向后兼容的新功能递增 MINOR，不兼容变更递增 MAJOR。日常提交不升级版本号。正式版紧急修复须经用户明确指定，发布后同步回 `dev`。正式发行后将 `main` 同步回 `dev` 并回到开发工作区。
- 未经用户明确要求，不删除历史记录或用户数据。

## 数据与公开仓库

仓库只维护编辑器代码、文档、测试和虚构示例。遵循 `.gitignore` 白名单、`CONTRIBUTING.md` 和 `SECURITY.md`；真实论文、工作区配置、私人路径、凭据、原图及历史快照不得进入 Git。保持 AGPL-3.0-only 项目许可证及第三方许可声明；发行二进制时提供对应源代码。

## 界面交互边界

- 历史差异中的子图使用独立红绿容器标记增删，删除图半透明；同一排版位置的替换图上下排列，保持相邻未改子图的布局。红绿边线与蓝色选中框独立，新旧子图分别复制对应版本的源码。

- 批注导航及批注一览的摘要使用正文交叉引用显示编号，重新编号后同步刷新；不得直接删除引用标记导致摘要缺字。

- 文献引用是独立的行内排版单元；紧邻英文时允许在引用前自然断行，不向文档插入空格或换行。正文、批注、历史差异使用一致的断行行为，保留引用原子编辑与实际视窗行号。

- 自定义右键菜单与浮动工具栏更多菜单共用样式：桌面菜单项至少 40px 高，触屏至少 48px 高；手机页面缩放时保持屏幕操作尺寸，长菜单限制在可视区域内并支持滚动。

- 网页初次加载或浏览器整页刷新时，顶部栏的本地控件和工作区相关控件必须在同一帧呈现；首次工作区响应一次提供历史和导出能力，不依赖后续轮询逐个显示按钮。保持顶部栏高度稳定，加载中仅显示统一提示。
- 编辑器自定义的选区、剪贴板及编辑快捷键只作用于正文、文档导航、批注和批注导航。其他界面（导出面板、设置等）使用浏览器原生文字选区和剪贴板，不得被正文对象选中状态拦截；后台刷新不得破坏用户正在使用的选区。

## 文档包协作

- 导出文档包固定已保存快照，成功才创建精确到秒且与默认文件名一致的历史标记；回收站不导出，资源绝对路径由核心转换。导入前自动保存，覆盖流程禁止编辑，合并预览允许编辑、选择历史基准及取消，最终写入校验 revision。合并和覆盖均保留旧历史与资源，网页和 CLI 共用核心。

## Local application runtime

Use the dev source launcher for the owner's daily running instance. After a verified dev update, stop the current service with paperedit stop and launch the source checkout with python local_runtime.py --background (from thesis-workbench). Do not rebuild or install the distribution unless the user requests a formal release or installation. Both entry points use the same user profile, so a running release must be stopped before starting the new source code. Development tests use an isolated PAPEREDITER_USER_DIR and port. Preserve the user's data and avoid forwarding-tool changes.
