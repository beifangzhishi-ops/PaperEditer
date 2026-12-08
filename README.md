# PaperEditer

**v1.0.0** · [正式发行版 / Releases](https://github.com/beifangzhishi-ops/PaperEditer/releases) · [开发分支 / dev](https://github.com/beifangzhishi-ops/PaperEditer/tree/dev)

面向论文写作和知识整理的本地可视化工作台。Local-first visual thesis and knowledge editor.

## PeTeX 开发分支

PeTeX 以项目目录中的 LaTeX 源文件与图片为权威数据，Agent 直接编辑项目文件，GUI 使用同一 Git 仓库记录历史。正常保存增量提交；存在 Agent 暂存、索引锁或 Git 合并/变基时保存文件并暂缓记录历史。详见 [PeTeX 规范](thesis-workbench/PE-TEX.md)。


## 功能

- 可编辑的论文目录树、独立批注与关联网。点击目录顶部文档标题进入连续全文视角，点击章节恢复章节视角；全文顶部可编辑文档标题（与文件名独立），支持历史、Diff／增量、双页和阅读位置同步。正文全文按需分帧加载。编辑模式下目录选中且聚焦时，Enter 新建同级章节（文档根节点新建一级章节），Backspace／Delete 删除章节；右键菜单支持新建子级。
- 直接编辑正文、数学公式、图表；使用永久 ID 维护交叉引用。
- 目录及正文的章节标题菜单支持复制交叉引用，选中目录章节后也可使用复制交叉引用快捷键（默认 Ctrl+Alt+R）；粘贴到正文后自动显示章节编号并可点击跳转。
- 编辑模式选中目录章节后，按 Delete 删除整章及子章节，仅在其他节点的交叉引用将失效时弹窗确认，支持撤销。
- 目录及章节标题菜单支持整章复制粘贴（目录聚焦时 Ctrl+C／Ctrl+V）：保留子章节结构，插到目标章节之后并同级，自动重建内部 ID 与引用，可从历史复制，也可跨文档复制并复用图片资源路径；粘贴支持一次撤销。
- 跨文档即时复制粘贴图片、图组、表格、独立公式和混合正文选区，剪贴板直接保留图片绝对路径，不中转图片，无法访问则显示裂图，重建 ID 及内部交叉引用，一次撤销。
- 选中正文或批注中的普通文字，按 Alt+= 原位转换为行内公式；独占一行的文字转换为独立公式，转换后可继续编辑或一次撤销。
- 学术表格默认采用三线表，未选中时显示正式排版，选中后显示编辑工具；支持矩形单元格选区、合并拆分、行列编辑、直接拖动分隔线调整行高列宽、对齐、独立边框及表注，使用统一的编辑器菜单。单列调整带动总宽变化，其他列宽不变；调整总宽等比缩放各列。PDF/LaTeX 生成可分页的正式表格。表格按标准文档宽度排版，手机、双页及窄窗口中超出视口的部分可横向滚动，表题和表注随正文自然换行。
- 内置 [Article 通用期刊与上海交通大学博士论文 LaTeX 模板](thesis-workbench/latex_templates/README.md)，通过独立 JSON 映射配置标题层级、正文位置和个人元数据，后台导出 PDF 或完整 LaTeX 工程。关键词直接在摘要正文末尾编辑，导出时按模板排版。同一图对象优先完整排版，按实际高度跨页时才生成续图；普通图组优先与正文混排，超大图组可独立成页。PDF 按文档与模板复用图片和编译缓存，使用 latexmk 按需运行 XeLaTeX、Biber 和 PDF 生成器。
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
- 手机查看和编辑模式均支持拖动单光标把手精确定位正文，高亮批注仍可点击打开。
- 手机正文长按后可连续拖选跨段落及公式、图表的内容，松手保留选区；编辑模式同时唤起输入键盘。
- 手机查看模式支持横向滑动长公式，点按公式可选中对象；行内公式扩大触摸区域，并与独立公式统一选中边框。
- 历史 Diff 行内公式自然排版，不显示独立滚动条；长独立公式支持横向滚动。
- 自动保存、断线草稿保留与重连补存、对象级并发合并、撤销与重做并定位修改处；批注回收站与交叉引用清理。
- 单文件文档、独立本地 Git 长期历史、命名版本、可编辑 Diff 与历史恢复；历史页与 Diff 页支持选中文字复制，页工具栏版本 ID 支持原生文本复制；Agent CLI。
- 历史列表统一显示全文版本，支持修改者筛选；后台历史索引不阻塞正文读写，历史请求失败或超时可在列表内重试。
- Diff 和审阅忽略纯排版修改（图片尺寸、图片行布局、正文换行、表格尺寸、边框及对齐），仍按当前版本显示排版并正常保存历史。
- PaperEditer ZIP 文档包用于离线审阅：后台导出自动命名历史版本，跨设备转换资源路径，导入支持新建独立文档、覆盖或手动选择历史基准三方合并。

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

启动器会自动打开默认浏览器，服务默认仅监听 localhost。初次启动不绑定任何项目，不需要私人论文文件。

桌面和手机均可通过顶部「打开文件」输入服务器上的绝对路径（包括 UNC 网络共享路径），打开已有文件或选择「新建文件」创建包含各类对象示例的独立 JSON（不覆盖已有文件）。新建时留空则自动在用户数据目录下的 `workspaces/` 中生成唯一文件名。支持按文件名或路径搜索、收藏置顶与排序，删除记录不删除文件或历史。Agent 可用 `paperedit new ABSOLUTE_PATH --background --blank` 创建并登记交付文档而不切换网页。

详见 [工作台文档](thesis-workbench/README.md) 和 [安全说明](SECURITY.md)。管理服务只供受信任的本机及私有网络使用。独立协作服务默认关闭，支持账号登录、多人编辑、MCP 和可选的匿名查看与批注；导入、导出及服务管理仅限管理入口。网络服务和账号管理均支持 GUI 与本地 CLI，反向代理独立配置。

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

每篇文档具有独立网址 `/?doc=ID`，首页在登录或匿名进入后直接打开文档选择界面；访问文档链接则直接打开目标文档。顶部「分享」复制文档公网链接，管理员可选协作账号附上已保存的登录信息。自动公网地址随有效 HTTPS 访问更新，手动地址优先。在文档列表普通单击打开当前标签页，Ctrl+单击、中键和浏览器右键菜单支持新标签页。同一账号按文档同步章节、阅读位置、双页布局、历史与 Diff 模式，不同步打开的标签页。已打开的页面不跟随其他设备跳转，下次打开文档时恢复最近阅读进度。CLI 的默认文档由 `paperedit open` 独立设定，命令可通过 `--workspace` 显式指定文档路径。

文档默认不共享，升级时已登记的文档默认共享。管理员在「分享」中开启或关闭共享，复制分享信息或 AI 协作邀请会自动开启共享。首次共享创建当前快照；关闭共享仅撤销网页及 MCP 访问，保留公网副本、历史和同步状态，后台仍双向同步；再次开启直接复用。

### Windows 公网协作隔离

公网协作采用独立的低权限 Runtime，文档本体由管理服务及本地 CLI 操作。公网历史从首次共享时的当前版本开始，不补传此前的本地历史；两端原生历史不重写，通过内网确定的逻辑版本序列实现双向镜像，保留原始版本 ID、作者、时间、版本名称与正文快照。升级时保留已经公开的历史及已回传的公网编辑，不继续未完成的私有历史补传。内网服务默认每 10 秒同步有效修改及新增历史，无冲突时自动双向合并；独立新增批注自动合并，并发写入自动重试。真正存在冲突时暂停对应文档的同步，两端仍可保存，修改后重新检查冲突并自动恢复可合并的同步。需要内容取舍或上次写入结果无法确认时，管理端提示处理；持续 30 秒的同步异常才提示，历史同步进度在服务设置查看。历史图片沿用文档资源沙盒范围。详见 [安全说明](SECURITY.md)。

多人协作采用独立个人版本，不自动合并不同账号的修改。普通用户（包括匿名访客）未编辑时跟随共享版本，首次实际修改建立个人分支，刷新及继续编辑均使用自己的版本；状态栏显示「已保存 · 独立版本」。每个文档在同一服务内每个账号最多一个活动分支，同账号网页和 MCP 自动合并无冲突的修改，真实冲突由本人处理；管理员与本地 CLI 默认直接编辑共享主版本。管理员可在设置 → 网络服务 → 用户独立版本查看、预览并确认发布，导出原始提交及异常复现资料。未发布的其他分支不变；发布后对应用户回归共享版本，原始历史与归档保留。内外网只同步共享主版本，不自动发布个人分支。

本地 CLI 可使用 `paperedit service status` 查看同步状态，`paperedit service sync-now` 立即同步，`paperedit service sync-pause`／`sync-resume` 暂停或恢复，`paperedit service sync-review ID` 预览文档冲突。确认合并时提交预览返回的 versions 与 choices JSON 文件，防止覆盖之后的新编辑。

同步图片范围为文档所在目录及该文档专用的公网回传资源目录；其他绝对路径仍可在内网使用，公网仅保留正文图片引用。

- 批注采用软删除：原位保留锚点和绑定，恢复无需重新定位。回收站仅展示新软删除记录；旧记录不再迁移，原 Git 历史保留。

### PE TeX backend development

The independent native LaTeX codec milestone and architecture are described in [PE-TEX.md](thesis-workbench/PE-TEX.md).

The development native backend accepts an explicit absolute path to a PE project's main.tex in the existing local document interface. See thesis-workbench/PE-TEX.md for its temporary history and local-only constraints.

PeTeX browser opening reuses the latest in-memory document projection and its revision. Static scripts and styles use content-versioned browser caching; document requests start while the application loads, and export job lists load separately. Switching existing panes preserves their DOM and directory selection; mobile editing mode updates hidden pane controls when the pane becomes visible. Browser edits are acknowledged in server memory before TeX persistence; background source writes and Git history continue after the browser closes. Normal service shutdown flushes pending source changes. Git history is checked and cached incrementally, and Git tracks image contents.

On narrow screens (up to 760 px), Save and PDF compilation/export are in the top More menu. Desktop retains the direct buttons.
