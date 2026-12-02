# PaperEditer

**v1.0.0** · [正式发行版 / Releases](https://github.com/beifangzhishi-ops/PaperEditer/releases) · [开发分支 / dev](https://github.com/beifangzhishi-ops/PaperEditer/tree/dev)

面向论文写作和知识整理的本地可视化工作台。Local-first visual thesis and knowledge editor.

## 功能

- 可编辑的论文目录树、独立批注与关联网。
- 直接编辑正文、数学公式、图表；使用永久 ID 维护交叉引用。
- 目录及正文的章节标题菜单支持复制交叉引用，粘贴到正文后自动显示章节编号并可点击跳转。
- 选中正文或批注中的普通文字，按 Alt+= 原位转换为行内公式；独占一行的文字转换为独立公式，转换后可继续编辑或一次撤销。
- 学术表格默认采用三线表，未选中时显示正式排版，选中后显示编辑工具；支持矩形单元格选区、合并拆分、行列编辑、直接拖动分隔线调整行高列宽、对齐、独立边框及表注，使用统一的编辑器菜单；PDF/LaTeX 生成可分页的正式表格。
- 内置 [Article 通用期刊与上海交通大学博士论文 LaTeX 模板](thesis-workbench/latex_templates/README.md)，通过独立 JSON 映射配置标题层级、正文位置和个人元数据，后台导出 PDF 或完整 LaTeX 工程。
- 正文、批注和历史差异中的文献引用可独立换行，不把紧邻的英文作者名挤到下一行。
- 批注浮窗及批注详情中的正式交叉引用与正文统一显示，点击定位到文档目标，浮窗跳转前保存批注内容。
- 正文空行可保存、定位、插入批注和删除；行内公式回车结束公式并在正文换行，独立公式内回车新增一行，空行支持 Backspace / Delete 删除。
- 图片对象支持插入、删除和拖入图片填充空行；图内空行及公式内空行的批注绑定所属对象。
- 子图题可在图片下方独立编辑，按图组顺序自动编号，随图片移动、复制和缩放；总图题独立保留。
- 手机系统键盘支持删除公式字符和选区。
- 行内和独立公式清空后按 Backspace 删除公式对象，光标回到正文，支持撤销；新插入的空公式占位框也可直接删除。
- 手机公式键盘默认关闭，可在浮动工具栏的更多操作中开启或关闭。
- 批注可以关联文字、图表对象，也可以独立保留在页面位置。批注仅存储正文及位置等元数据，列表展示正文摘要。
- 手机批注浮窗回车换行，点击窗外保存；桌面端 Enter 保存，Shift+Enter 换行。
- 手机顶部常驻栏支持一键进入和退出全屏。
- 右键菜单与浮动工具栏更多菜单采用宽松的点击区域，手机页面缩放时保持菜单操作尺寸，长菜单可滚动。
- 双页独立阅读编辑与历史定位、同一目标版本翻页锁定、目录和正文折叠、浏览位置记忆。
- 手机查看和编辑模式均支持拖动单光标把手精确定位正文，高亮批注仍可点击打开。
- 手机正文长按后可连续拖选跨段落及公式、图表的内容，松手保留选区；编辑模式同时唤起输入键盘。
- 手机查看模式支持横向滑动长公式，点按公式可选中对象；行内公式扩大触摸区域，并与独立公式统一选中边框。
- 自动保存、断线草稿保留与重连补存、对象级并发合并、撤销与重做并定位修改处；批注回收站与交叉引用清理。
- 单文件文档、独立本地 Git 长期历史、命名版本、可编辑 Diff 与历史恢复；历史页与 Diff 页支持选中文字复制；Agent CLI。
- Diff 和审阅忽略纯排版修改（图片尺寸、图片行布局、正文换行、表格尺寸、边框及对齐），仍按当前版本显示排版并正常保存历史。
- PaperEditer ZIP 文档包用于离线审阅：后台导出自动命名历史版本，跨设备转换资源路径，导入支持新建独立文档、覆盖或手动选择历史基准三方合并。

- 查看模式切换到编辑模式时，保留正文选区并支持直接替换。

- Diff／增量使用单个按钮切换，增量仅显示当前版本的绿色新增标记，隐藏红色删除内容；退出 Diff 返回正常视图。
- 编辑型 Diff／增量输入时局部更新绿色高亮，保留已有红色删除片段，停笔后刷新差异导航与删除投影。
- 左右页对等、独立选择目标版本和 Diff 基准，单击历史及右键比较作用于激活页，支持任意两历史版本差异；关闭分页保留另一页，退出 Diff 保留当前页并返回最新版本，目录和工具栏显示目标版本。

## 快速启动

需要 Python 3.10+、Git、Node.js 22.12+（推荐当前 LTS）、npm，以及现代浏览器。

在项目根目录执行：

~~~sh
cd thesis-workbench
python -m pip install -r requirements.txt
npm ci
python local_runtime.py
~~~

启动器会自动打开默认浏览器，服务默认仅监听 localhost。初次启动不绑定任何项目，不需要私人论文文件。

桌面和手机均可通过顶部「打开文件」输入服务器上的绝对路径（包括 UNC 网络共享路径），打开已有文件或选择「新建文件」创建包含各类对象示例的独立 JSON（不覆盖已有文件）。新建时留空则自动在用户数据目录下的 `workspaces/` 中生成唯一文件名。支持按文件名或路径搜索、收藏置顶与排序，删除记录不删除文件或历史。Agent 可用 `paperedit new ABSOLUTE_PATH --background --blank` 创建并登记交付文档而不切换网页。

详见 [工作台文档](thesis-workbench/README.md) 和 [安全说明](SECURITY.md)。服务默认只监听本机回环地址，不是可直接部署到公网的多用户服务。

## 开发与测试

在 `thesis-workbench/` 目录安装依赖后运行：

~~~sh
python -m unittest test_server test_document
node test_ui.cjs
~~~

浏览器测试需要 Chrome 或 Chromium，具体配置见工作台文档。GitHub Actions 在提交及 PR 时运行回归测试。开发流程、反馈要求和数据隔离规范见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 数据与代码

程序代码位于 thesis-workbench。用户的正文、批注、图片、历史记录和原始绘图文件均为本地私有资料，不属于公开代码；默认 Git 忽略这些内容。正式文档为单个 UTF-8 JSON（v3），直接存储编辑文本和结构，以绝对路径引用外部文件，历史存放在同级独立裸 Git 仓库。旧格式首次打开时自动迁移并保留备份。编辑器记住上次打开的文档，Agent 通过 CLI 或 API 编辑。

PaperEditer 采用 [GNU AGPL-3.0-only](LICENSE) 开源许可证。第三方依赖保留各自的许可条款。用户使用软件创作的独立文档不受本软件许可证约束。分发二进制或通过网络提供修改版时，应按许可证提供对应源代码。源代码仓库：https://github.com/beifangzhishi-ops/PaperEditer 。

Windows user data defaults to `%LOCALAPPDATA%/PaperEditer`, outside the checkout. See [local-first source application](thesis-workbench/README.md#local-first-source-application) for migration and port configuration.

中文等输入法组词期间由浏览器维护候选文本，确认上屏后更新正文、标题和自动保存数据；Diff、高亮、行号和工具栏在组词结束后刷新。
