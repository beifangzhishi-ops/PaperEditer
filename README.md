# PaperEditer

**正式发行版 v1.0.0** · [正式发行版 / Releases](https://github.com/beifangzhishi-ops/PaperEditer/releases) · [开发主分支 / main](https://github.com/beifangzhishi-ops/PaperEditer/tree/main)

面向论文写作和知识整理的本地可视化工作台。Local-first visual thesis and knowledge editor.

## PeTeX

PeTeX 以项目目录中的 LaTeX 源文件与图片为权威数据，Agent 直接编辑原项目，各 GUI 账户使用独立、持久化的 TeX 与 Git 副本。保存、历史提交与后台同步分别处理；无冲突时自动合并，有冲突时由管理员处理。编写前运行 `petex rules`，在原项目根目录运行 `petex sync --project .` 后读取源码，直接编辑文件并运行 `petex check`，通过后使用 Git 提交，再运行 `petex sync --project .`。使用 `petex sync` 查询及处理同步冲突。空参 `petex` 显示帮助并确保 PE 后台运行，输出访问地址；`petex --help` 仅显示帮助。设置中的「AI 规则」可编辑全局编写行为，保存后 `petex rules` 同时输出固定源码规范和这些行为规则。源码环境可通过 `thesis-workbench/petex.py` 执行相同命令，使用与 GUI 相同的用户配置目录。详见 [编写规范](thesis-workbench/PE-TEX.md)；软件开发和运行配置见 [开发文档](thesis-workbench/PE-TEX-DEVELOPMENT.md)。

## 功能

- 可编辑的论文目录树、独立批注与关联网。每页工具栏可切换全文模式和章节模式；全文模式中目录只负责跳转并跟随光标、对象点击或滚动高亮当前章节，切换模式保留编辑或阅读位置（包括失焦），点击目录顶部文档标题进入全文或回到全文顶部；全文顶部可编辑文档标题（与文件名独立），支持历史、Diff／增量、双页和阅读位置同步。正文全文按需分帧加载。编辑模式下目录选中且聚焦时，Enter 新建同级章节（文档根节点新建一级章节），Backspace／Delete 删除章节；右键菜单支持新建子级。
- 直接编辑正文、数学公式、图表；使用永久 ID 维护交叉引用。
- 目录及正文的章节标题菜单支持复制交叉引用，选中目录章节后也可使用复制交叉引用快捷键（默认 Ctrl+Alt+R）；粘贴到正文后自动显示章节编号并可点击跳转。
- 正文、对象、目录和批注可「复制上下文」（默认 Ctrl+Alt+C），包含目录树、稳定引用、目标及相关上下文，供 Agent 直接阅读。
- 编辑模式选中目录章节后，按 Delete 删除整章及子章节，仅在其他节点的交叉引用将失效时弹窗确认，支持撤销。
- 目录及章节标题菜单支持整章复制粘贴（目录聚焦时 Ctrl+C／Ctrl+V）：保留子章节结构，插到目标章节之后并同级，自动重建内部 ID 与引用，可从历史复制，也可跨文档复制并复用图片资源路径；粘贴支持一次撤销。
- 跨文档即时复制粘贴图片、图组、表格、独立公式和混合正文选区，剪贴板直接保留图片绝对路径，不中转图片，无法访问则显示裂图，重建 ID 及内部交叉引用，一次撤销。
- 选中正文或批注中的普通文字，按 Alt+= 原位转换为行内公式；独占一行的文字转换为独立公式，转换后可继续编辑或一次撤销。
- 学术表格默认采用三线表，未选中时显示正式排版，选中后显示编辑工具；支持矩形单元格选区、合并拆分、行列编辑、直接拖动分隔线调整行高列宽、对齐、独立边框及表注，使用统一的编辑器菜单。单列调整带动总宽变化，其他列宽不变；调整总宽等比缩放各列。PeTeX 编译 PDF 时按预计高度为短表预留空间。跨页表格在首页登记表题和标签，续页显示“续表”、原编号和可独立重复的表头。表格按标准文档宽度排版，手机、双页及窄窗口中超出视口的部分可横向滚动，表题和表注随正文自然换行。
- PeTeX 新建项目使用 Article 或 Book 模板，项目内维护 LaTeX 源码与参考文献；后台直接编译 PDF。 编译日志（Latexmk、XeLaTeX、Biber）保存在私有导出任务目录，不在编辑器显示。
- 正文、批注和历史差异中的文献引用可独立换行，不把紧邻的英文作者名挤到下一行。
- 批注浮窗及批注详情中的正式交叉引用与正文统一显示，点击定位到文档目标，浮窗跳转前保存批注内容。
- 正文空行可保存、定位、插入批注和删除；首行空白同样可用 Backspace / Delete 删除，零段正文的章节不占正文行高或行号，编辑时可用标题旁的 + 添加正文。行内公式回车结束公式并在正文换行，独立公式内回车新增一行，空行支持 Backspace / Delete 删除。
- 图片对象支持插入、删除和拖入图片填充空行；图内空行及公式内空行的批注绑定所属对象。
- 章节标题及块级对象选中后可通过 Enter 在边界继续输入正文，子图 Enter 保留图内换行；点击末尾对象下方空白可进入正文，未输入的临时位置不保存。
- 子图题可在图片下方独立编辑，按图组顺序自动编号，随图片移动、复制和缩放；空子图题未聚焦时只占单行高度，总图题独立保留。
- 章节标题开头按 Backspace 取消自动编号，右键「自动编号」恢复；不占用同级序号，下级继承无编号状态，仍保留目录及交叉引用。
- 手机系统键盘支持删除公式字符和选区。
- 手机系统键盘升降时，正文阅读区随实际可视高度调整，正文同步等量上移或下移；在光标与滚动边界处限制位移，连续输入保持光标可见。
- 行内和独立公式清空后按 Backspace 删除公式对象，光标回到正文，支持撤销；新插入的空公式占位框也可直接删除。
- 手机公式键盘默认关闭，可在浮动工具栏的更多操作中开启或关闭。
- 公式输入工具栏的「正/斜」按钮切换选中公式字符或后续输入的正体与斜体，样式保存在 LaTeX 中。
- 行内代码中的范围批注支持撤销与重做，正文和历史视图保留代码样式与批注锚点。
- 批注可以关联文字、图表对象，也可以独立保留在页面位置。公式内部新建批注时，行内公式在公式末尾创建位置批注，独立公式绑定整个对象。正文拉选不选中范围批注，剪切与删除文字保留批注。批注仅存储正文及位置等元数据，列表展示正文摘要；导航和批注一览同步支持正文顺序与修改时间排序。
- 手机批注浮窗回车换行，点击窗外保存；桌面端 Enter 保存关闭，Shift+Enter 换行，图内分行、空行及块级对象后续正文均遵循所在编辑器的换行键。
- 手机顶部常驻栏支持一键进入和退出全屏。
- 右键菜单与浮动工具栏更多菜单采用宽松的点击区域，手机页面缩放时保持菜单操作尺寸，长菜单可滚动。
- 双页独立阅读编辑与历史定位、同一目标版本翻页锁定、目录和正文折叠、浏览位置记忆。顶部后退／前进（Alt+←／Alt+→）支持交叉引用、目录、搜索、批注定位和差异跳转，恢复原页、版本和阅读位置。
- 手机、平板和桌面共用自适应布局：窄窗口使用抽屉目录和单页可切换视图，宽窗口支持可折叠目录及双页并排；触屏工具栏独立于布局，横竖屏切换保留阅读页和编辑状态。
- 手机查看和编辑模式均支持拖动单光标把手精确定位正文，高亮批注仍可点击打开。
- 查看与编辑模式仅控制正文修改权限，按需启用当前正文输入控件，切换不遍历或重绘全文。两种模式均可创建、编辑、删除和恢复批注；查看模式支持批注撤销重做，历史快照保持只读。
- 手机正文长按后可连续拖选跨段落及公式、图表的内容；抓取、拖动和松手保持选区及阅读位置，仅在可视边缘自动滚动。编辑模式保留输入键盘，支持直接替换选区。
- 手机查看模式支持横向滑动长公式，点按公式可选中对象；行内公式扩大触摸区域，并与独立公式统一选中边框。
- 历史 Diff 行内公式自然排版，不显示独立滚动条；长独立公式支持横向滚动。
- 自动保存、断线草稿保留与重连补存、对象级并发合并、撤销与重做并定位修改处；批注回收站与交叉引用清理。
- 项目级 Git 历史、命名版本、可编辑 Diff 与历史恢复；历史页与 Diff 页支持选中文字复制，页工具栏版本 ID 支持原生文本复制；Agent 直接读写 TeX。
- 历史列表展示全文版本，支持按修改者筛选和请求失败后重试。后台索引独立于正文读写，逐对比较相邻版本并保存已完成的结果。遇到无法解析的版本时，索引跳过涉及它的比较，继续处理其余版本。历史列表保留全部版本，打开异常版本时显示解析错误。
- Diff 和审阅忽略纯排版修改（图片尺寸、图片行布局、正文换行、表格尺寸、边框及对齐），仍按当前版本显示排版并正常保存历史。

- 查看模式切换到编辑模式时，保留正文选区并支持直接替换。

- Diff / 增量复用同版本组合的差异索引和未变化章节的批注锚点对齐；拉选优先显示选区，批注打开时仅渲染浮窗差异。
- Diff／增量使用单个按钮切换，增量仅显示当前版本的绿色新增标记，隐藏红色删除内容；退出 Diff 返回正常视图。
- 实时及历史 Diff／增量的上一处、下一处按全文差异顺序首尾循环，保持当前页的比较基准及显示模式。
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

启动器会自动打开默认浏览器，服务默认仅监听 localhost。运行 PeTeX 时先按 [PeTeX 配置](thesis-workbench/PE-TEX-DEVELOPMENT.md#native-git) 设置独立的本地配置和 `PAPEREDITER_NATIVE_LOCAL_ONLY=1`，再启动源码服务。

桌面和手机均可通过顶部「打开文件」输入服务器上的项目目录或 `main.tex` 的绝对路径，打开已有 PeTeX 项目或创建新的 Article / Book 项目。支持按名称或路径搜索、收藏置顶与排序，删除记录不删除文件或历史。

详见 [工作台文档](thesis-workbench/README.md)、[PeTeX 规范](thesis-workbench/PE-TEX.md) 和 [安全说明](SECURITY.md)。PeTeX 支持本地编辑及隔离的公网协作。管理服务只供受信任的本机及私有网络使用。

## 开发与测试

在 `thesis-workbench/` 目录安装依赖后运行：

~~~sh
python -m unittest test_server test_document
node test_ui.cjs
~~~

浏览器测试需要 Chrome 或 Chromium，具体配置见工作台文档。GitHub Actions 在提交及 PR 时运行回归测试。开发流程、反馈要求和数据隔离规范见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 数据与代码

程序代码位于 thesis-workbench。用户的正文、批注、图片、历史记录和原始绘图文件均为本地私有资料，不属于公开代码；默认 Git 忽略这些内容。PeTeX 使用项目自己的 Git 历史。GUI 账户在服务端私有副本中编辑，Agent 在原项目中编辑，自动同步保留各自的历史。打开原项目不要求额外的本地元数据文件。

PaperEditer 采用 [GNU AGPL-3.0-only](LICENSE) 开源许可证。第三方依赖保留各自的许可条款。用户使用软件创作的独立文档不受本软件许可证约束。分发二进制或通过网络提供修改版时，应按许可证提供对应源代码。源代码仓库：https://github.com/beifangzhishi-ops/PaperEditer 。

Windows user data defaults to `%LOCALAPPDATA%/PaperEditer`, outside the checkout. See [PeTeX profile](thesis-workbench/PE-TEX-DEVELOPMENT.md) and [local-first source application](thesis-workbench/README.md#local-first-source-application) for profile and port configuration.

中文等输入法组词期间由浏览器维护候选文本，确认上屏后更新正文、标题和自动保存数据；Diff、高亮、行号和工具栏在组词结束后刷新。

每篇文档具有独立网址 `/?doc=ID`，首页自动恢复同一账号最近打开的可访问文档，尚无记录或文档不可访问时打开文档选择界面；访问文档链接直接打开目标文档，`/?list=1` 直接进入文档列表。在文档列表普通单击打开当前标签页，Ctrl+单击、中键和浏览器右键菜单支持新标签页。同一账号按文档同步章节、阅读位置、双页布局、历史与 Diff 模式，不同步打开的标签页。已打开的页面不跟随其他设备跳转，下次打开文档时恢复最近阅读进度。

### 旧 JSON 后端

原 JSON 开发线及旧写作工具、文档包、公网隔离协作等说明保存在 [legacy-json-final](https://github.com/beifangzhishi-ops/PaperEditer/tree/legacy-json-final) 标签；正式发行版见 Releases 及版本标签。日常开发使用唯一长期主分支 `main`，内网和公网按提交部署。

- 批注采用软删除：原位保留锚点和绑定，恢复无需重新定位。原 Git 历史保留。

### PeTeX 运行与保存

PeTeX browser opening reuses the latest in-memory document projection and its revision; cold loading is serialized per document rather than across the service. Static scripts and styles use content-versioned browser caching; document requests start while the application loads, and export job lists load separately. Switching existing panes preserves their DOM and directory selection; mobile editing mode updates hidden pane controls when the pane becomes visible. Browser edits are acknowledged in server memory before TeX persistence; background source writes and Git history continue after the browser closes. Clean documents are evicted after 30 minutes without an active browser connection or document request; pending source writes, conflicts and Git history prevent eviction. Normal service shutdown flushes pending source changes. Whole-document history restoration commits the restored source and browser restore token together, preserving drafts when restoration fails. Git history is checked and cached incrementally, and Git tracks image contents. The history dialog reads background-maintained list metadata, caches recent immutable snapshots, and lazily renders automatic version groups without blocking on Git commits.

On narrow screens (up to 760 px), Save and PDF compilation/export are in the top More menu. Desktop retains the direct buttons.

PeTeX SJTU doctoral cover fields are editable at the full-document root: the Chinese and English titles appear above the body; other cover values are grouped under document properties. Changes write the native TeX fields, participate in Git history and account synchronization, and leave the rest of the template unchanged.
