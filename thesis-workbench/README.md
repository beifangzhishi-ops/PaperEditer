# PaperEditer 工作台

大章节采用视口优先、分帧渐进渲染：正文、子章节、公式、表格及历史差异分批挂载，已显示内容可立即编辑，尚未显示的正文仍参与保存与差异导航。定位按需加载目标，图片延迟解码并预留布局空间，双页单侧切换保留另一页。

## 安装与运行

Python 3.10+、Node.js 22.12+、npm：

~~~sh
python -m pip install -r requirements.txt
npm ci
python local_runtime.py
~~~

启动器自动打开默认浏览器，日志保存在用户数据 logs/。Windows 可双击 start_local.pyw。

按 [PeTeX 配置](PE-TEX-DEVELOPMENT.md#native-git) 设置独立配置后启动源码服务。PeTeX 服务首页为文档选择界面，通过「打开文件」输入项目目录或 `main.tex` 的绝对路径；新建项目从用户模板目录选择模板，初始提供 Article 和 Book。运行 `petex template` 查看模板目录路径。独立 PeTeX 配置见 [PE-TEX-DEVELOPMENT.md](PE-TEX-DEVELOPMENT.md)。服务仅监听回环地址，不应直接暴露公网。

## 后台导出与编译

Export API: GET listing and download links carry the document ID in the query; POST start and cancel use document/workspace request headers.

整页加载时，顶部栏先显示统一加载提示；首次工作区响应提供导出能力，待本地控件和工作区布局准备好后一次显示全部适用按钮。PeTeX 的导出任务列表独立加载。
PeTeX 直接编译项目 PDF，详见 [开发说明](PE-TEX-DEVELOPMENT.md#native-templates-and-compilation)。编译先完成源码落盘，再将项目编译源文件原样复制到独立快照交给后台任务，不生成或改写入口、参考文献及正文；关闭面板、刷新网页不终止编译。

正文、文档导航、批注及批注导航使用编辑器的对象和范围操作；其他界面的文字选区与剪贴板快捷键由浏览器处理。导出面板轮询不会清除已选文字，其他任务继续刷新。面板显示在正文工具栏和选区把手上方。

后台任务的进度、错误和结果由导出面板展示。已完成结果存入独立的用户数据目录。

## 符号表

符号表作为普通无编号正文章节维护；符号和释义分别使用行内公式与正文，网页与 PDF 两列对齐，沿用正文批注、编辑及历史机制，不创建表格对象。Article、Book 和用户自定义模板统一使用 [对齐释义源码格式](PE-TEX.md#符号表与对齐释义)，由 `petex check` 校验。

## 学术表格

正文或批注右键「插入表格」，在行列网格选择初始尺寸。点击单元格选中，拖选或 Shift 点击扩展矩形；双击、Enter 或直接键入编辑，Tab 切换到下一单元格，末格 Tab 新增行。Esc 返回单元格选择，再按 Esc 选中整个表格对象。未选中时显示正式论文样式；选中后显示工具栏、辅助网格及行列手柄，点击其他内容收起工具。拖动列右边界只调整该列，其他列实际宽度不变，表宽同步变化；总宽滑块等比缩放所有列，总宽范围为 10%–100%。拖动横向分隔线调整行的最小高度。行列手柄支持选择和拖动排序；工具栏使用统一菜单，提供合并、拆分、行列增删、平均分布、表头范围、水平/垂直对齐和边框。合并保留原内容，拆分后内容位于左上格。矩形复制、剪切和 TSV 粘贴使用单元格选区；整表复制使用原对象剪贴板。查看模式隐藏辅助网格和编辑控件。表格排版以当前正文可用宽度乘以表宽百分比，列宽按相对权重分配；仅当内容实际溢出时显示横向滑动提示。表题、表注和工具栏保留响应式布局。手机横拉滚动、纵拉阅读，点按选中单元格或编辑公式，键盘换格时将目标格滚动到可见区域。正文、批注、历史和 Diff 共用排版规则。

表格正文首行为表题，随后为 `wb-table:` 加一行 JSON（版本 `v:1`、`rows`、`cols`、`cells`、`header`、`width`、`style`、`note`）。行列有稳定 ID，单元格记录稳定 ID、零基坐标 `r/c`、跨行列 `rs/cs`、Markdown 内容 `text`、`align/valign` 和可选 `edges`。表宽是正文百分比，列宽是相对权重，行高是最小 CSS 像素高度，边框线宽为 pt。`tables.py` 提供校验、显式旧表转换及 LaTeX `longtable` 生成函数；提供器使用其文档专用正文转换函数处理单元格内公式与引用。当前正文升级后历史原样保留。相同结构的 Diff 在单元格内比较内容；结构修改以表对象为比较单位。

网页进度条下方的「取消导出」终止后台提供器及其子编译进程。取消完成后网页恢复导出前的状态，原有成功导出的文件仍可直接下载。每个项目仅显示最近一次成功编译的 PDF；新结果保存成功后替换旧结果，失败或取消保留上一版。下载支持字节范围续传。

## 编辑器交互与阅读状态

快捷键设置由服务端保存在本地配置 用户数据目录的 `settings.json`，同一服务的所有设备和文档共享，不进入论文文件或 Git。已打开的网页会自动同步，旧浏览器的自定义配置仅在服务端尚无配置时迁移一次；同时修改时拒绝过期配置，重新打开设置后即可编辑。

正文、对象、目录和批注菜单中的「复制上下文」（默认 Ctrl+Alt+C，macOS 为 Command+Alt+C）将文档身份、目录树、目标和适量相关内容复制为可直接发给 Agent 的文本，不修改文档。

文档树的双页布局、历史差异与滚动位置独立保存；切换到批注一览时使用单页，返回文档树时恢复原布局。批注导航和批注一览同步提供「正文顺序」「修改时间」两种排序，默认正文顺序，按章节及文字或对象锚点位置排列；自由放置批注在所属章节的锚定批注之后按纵坐标排列，未放置批注在末尾。修改时间由 Git 中批注源码及元数据文件的最近变更记录提供，最近修改优先；未保存的修改先显示。排序选择保存在浏览器，不改变文档。桌面布局支持拖动导航栏右边界和双页之间的分割线，双击分割线恢复默认宽度；宽度保存在当前浏览器。手机保持单页切换与抽屉导航。视窗行号按每页渲染的文字行与对象从 1 连续计算，跨章节累加，折叠的章节正文不计入；切换页面、展开折叠或调整宽度后重新计算，不进入文档。历史查看仅使用差异页。历史差异绿色为新增，红色为删除；与当前正文对比时沿用当前正文行号，折叠章节的差异仍显示但不标数字，附加批注从正文末尾继续编号。历史版本之间的差异按较新版本页面独立连续编号，删除内容以短横线标记，差异页换行与正文不同时可合并显示对应的行号范围。

目录与正文标题菜单提供「复制章节」「粘贴章节」，目录聚焦时复用复制／粘贴快捷键。选中目标章节后粘贴，在目标章节及其子树之后创建同级章节，保留复制章节的相对父子结构、正文、公式、图表及排版。章节和对象分配新 ID，树内交叉引用同步重映射，编号自动计算，不复制批注及历史。历史目录及历史标题可复制，粘贴到最新正文。跨文档粘贴复用图片资源映射，保留文献键及外部引用，提示核对目标文献及未解析引用。一次粘贴作为一次撤销操作，新章节自动选中，可用现有拖拽调整层级。

正文图片、图组、表格、独立公式及混合选区可在不同文档标签页间直接 Ctrl+C / Ctrl+V，即时插入，剪贴板携带原图绝对路径，目标文档随正文保存登记路径，无需查找源文档，无法访问时直接显示裂图，不中转图片，粘贴的对象分配新 ID 并重映射同批内部交叉引用，保留图题、子图题和表格布局。跨文档不复制批注，文献键保留并提示核对，未解析引用提示检查。粘贴一次撤销。

正文导航搜索支持章节标题、正文、交叉引用的显示编号，以及当前章节、图、子图、表和公式的编号。编号对象结果显示对象类型、编号及所属章节；点击搜索结果将首个命中文字或编号对象定位到当前阅读页可滚动区域中央，黄色高亮持续 2.5 秒。搜索框右侧 × 清空搜索、恢复目录并取消高亮。编号变化后搜索结果同步更新。搜索只匹配实际文稿内容，摘要展示可读文本，不包含表格布局、图像路径或对象内部参数。

顶部后退／前进按钮（Alt+←／Alt+→）在当前网页会话中记录交叉引用、目录、搜索结果、批注定位和上一处／下一处差异的跳转来源。返回恢复所属页、版本、阅读锚点和可恢复的编辑光标；未锁定双页保留另一页，锁定时同步定位。普通滚动、编辑、撤销／重做、手动换页和折叠不入栈；新的跳转清空前进路径，最多保留 100 个位置，切换文档或刷新页面清空导航历史，不写入文档和服务端。手机顶部直接提供两个按钮。

双页查看同一目标版本时可点击「翻页锁定」，开启时右页对齐左页的章节及阅读锚点。此后目录切换、对象和批注定位、差异导航双向同步；滚动、显示模式和非定位所需的折叠保持独立。未锁定时各页独立切章和定位，目录作用于当前页，单次历史同样独立导航。切换至不同目标版本或单页时解锁，切换批注一览及刷新时保留各页章节和正文双页锁定状态。手机在更多页面操作中切换锁定。

单击历史版本查看该历史与前一版本的只读 Diff（自动版本组与组前版本比较），默认在激活页打开；「分屏打开」在另一页打开，单页自动建立双页，双页复用另一页。目录、交叉引用、搜索和批注定位共用该操作，解除翻页锁定；历史定位原激活页章节。右键「查看差异」在激活页比较该页目标版本与所选历史：最新版本保持可编辑正文；两个历史版本按提交顺序自动以较新版本为目标、较旧版本为基准，只读显示。每页工具栏只显示较新目标版本：正文为「最新版本」，历史为版本名称（如有）及短提交号。目录跟随激活页的目标版本；历史目录只读，采用历史章节与编号，Diff 补列删除章节，增量隐藏删除项。双页时左右页均有「关闭本页」，仅关闭该页，保留另一页；「退出 Diff」不关闭分页，返回最新版本正常正文并尽量保留当前章节与阅读位置，不恢复旧页面。Diff 与增量共用一个切换按钮；双页可独立选择比较基准和显示模式，正常页可使用另一页基准快捷进入 Diff。页面使用统一的目标版本、比较基准、显示模式和阅读位置状态，正文编辑器与历史只读渲染器分别读取对应上下文。正常隐藏差异，Diff 显示全部差异，增量仅在目标版本上保留绿色新增标记并隐藏删除片段及已删除批注；段内删除内容在原位置以隔离的只读红色片段呈现，整段删除显示在编辑区外，新输入即时使用独立绿色高亮，删除片段与导航标记在停笔约 2200 ms 后刷新。上一处／下一处按当前页的光标、选中差异或可见阅读位置，定位相邻段落、完整对象或整章；连续增删正文作为一个变化块。跳转只保留一处蓝色选中框，手动切换章节后重新计算。默认快捷键为 Page Up／Page Down，可在设置中修改或清除，在差异页接管按键，正常页保持浏览器翻页。

逐项审阅入口暂时隐藏，保留原有审阅实现和已保存进度。

**已知问题（2026-12-01）：**打开审阅时出现「审阅进度尚未同步」提示。审阅状态通过 `POST /api/review` 独立保存；当时服务日志未记录对应失败请求，根因待查。暂不修复，日常使用 Diff 与增量视图。

Diff / 增量的全文差异索引按目标和基准版本复用，编辑时失效，未改动章节的批注锚点对齐结果保留。拉选后在选区绘制之后更新差异导航；打开批注浮窗仅增加其差异高亮范围，关闭时释放这些范围。

Diff／增量中的原生正文输入与批注草稿输入按显示帧合并局部高亮计算，保留未变化卡片的差异渲染和高亮范围；正文差异导航在停笔约 650 ms 或主动跳转时更新，删除投影与导航标记在停笔约 2200 ms 后刷新。编辑内容、撤销记录和自动保存仍按原有流程更新。

差异页末尾的本页批注保留新增、删除、修改和未修改的批注，定位按钮跳转并高亮对应的正文批注标记或绑定对象。位置移动显示红色旧记录和绿色新记录，分别定位旧、新位置，批注 ID 不变；跨页面移动时各页显示本页对应的记录。仅因正文增删造成的锚点偏移和浮窗偏移不视为位置移动。当前版本的自由放置批注定位到首页原批注；历史自由放置批注定位到所在章节。编辑型 Diff 的已删除批注按历史绑定恢复标签位置，支持正文锚点、对象（含子图）及自由放置坐标，点击标签打开只读差异浮窗。

查看模式、历史差异及批注差异均支持选中和复制公式、图片、表格等对象；历史公式复制 LaTeX，历史图表复制对象源码，文字仍支持拉选复制。历史差异中删除的完整对象复制旧版本，新增或内部修改的完整对象复制新版本。选中只读对象不开放剪切、删除或编辑操作。任一页历史差异中的批注标记打开非模态浮窗，跟随标记定位并支持拖动，内容保持只读差异显示。

历史图片差异以子图容器显示红绿背景和边线，删除图片半透明，新增图片保持原清晰度。同一位置替换的子图上下排列，保持其所在列及相邻未改子图；图片行排版改变时分别呈现旧行和新行。蓝色选中框独立于差异标记，选中旧图或新图可分别复制对应版本的子图源码。

选中图片后按 Ctrl+C（macOS 为 Command+C）复制图片对象；双击放大预览后，同一快捷键复制原始像素尺寸的 PNG 图像到系统剪贴板，与「复制图像」按钮一致。关闭预览后恢复对象复制。

子图题：在编辑模式下点击子图编号或其后空白即可直接输入，实际输入才创建子图题；也可在子图上右键选择「添加子图题」。回车结束输入。图组的字母编号按从左到右、从上到下自动生成，可选择「仅显示子图编号」或「删除子图题」。单张图添加子图题后也显示 (a)；多张图默认显示子图编号。图题文字作为图片标记的 `wb-caption:` 元数据以 UTF-8 百分号编码保存，空值表示仅显示编号。子图题随子图 ID、复制、剪切、拖动与缩放一起保存，交叉引用仍使用原 ID，历史差异比较图题文字。PDF/LaTeX 提供器将该字段解码后生成子图的 `\\caption`；总图题使用独立的图对象首行。

## 多设备同步与并发编辑

前台网页每约 1.5 秒检查一次版本，返回页面时也会立即检查；其他网页或 Agent 修改正文后无需手动刷新。阅读位置仍独立共享，不实时改变其他正在阅读的页面。正在输入或打开批注弹窗时，可能影响当前编辑器的更新会暂缓至退出输入焦点或关闭弹窗；也可点击刷新主动同步。

网页提交修改时校验内存投影 revision；不同章节、批注和互不重叠的正文或对象修改自动合并，重叠修改由冲突面板选择。后台落盘会另行比较已保存基线与当前磁盘源码；冲突时保留内存和磁盘版本，通过状态栏、刷新按钮或手机更多菜单进入冲突 Diff，逐项选择后重新校验版本并落盘。普通停服必须先完成所有待落盘修改。

## 编辑与存储

PeTeX 项目目录内的 LaTeX 文件、图片和参考文献是权威源，Git 记录历史。服务内存中的结构投影用于可视化编辑，后台增量保存源码。备份完整项目目录及其 Git 仓库。编写规范见 [PE-TEX.md](PE-TEX.md)，编辑器具体交互见 [EDITOR-BEHAVIOR.md](EDITOR-BEHAVIOR.md)。

公式中输入 `\vec`、`\bar`、`\hat` 等修饰符命令后，按回车或空格会插入已选中的内部占位框；直接输入变量即可保留修饰符，右方向键退出修饰结构。也可直接输入完整的 `\vec{x}`。

公式括号输入与智能配对由 MathLive 原生处理。

桌面端右键菜单支持剪切、复制、粘贴。顶部工具栏图标控制底部浮动工具栏的显示与隐藏，手机默认显示，状态记忆在浏览器中。浮动工具栏仅显示图标，按当前光标、选中文字或对象操作，提供新建批注、删除批注、撤销和重做；编辑模式下可删除当前批注。触屏长按仍可访问上下文菜单。手机每次加载默认关闭数学虚拟键盘，公式使用系统键盘和公式输入工具；编辑时可从浮动工具栏的更多操作开启或关闭公式键盘。剪贴板权限不可用时，使用编辑器内剪贴板。删除批注时移入批注一览回收站，并清理相关交叉引用；可从回收站恢复。

浮动工具栏首个图标切换查看／编辑模式（默认快捷键 Ctrl+Alt+E，可自定义）。手机每次加载默认查看模式，桌面默认编辑模式。查看模式下正文、章节标题、公式和表格只读，仍可定位光标、拉选文字（包括跨段落）、复制、查看引用以及创建和编辑批注。手机查看和编辑模式下均可拖动正文单光标下方的把手，包括移入批注高亮范围；拖动只移动光标，点击高亮打开批注的行为保留。手机切到编辑模式时直接聚焦正文以唤起系统键盘，优先沿用当前光标，拉选时保留选区，无光标时聚焦当前可见正文。编辑模式长按选词或拖动选区手柄后松手唤起系统键盘，保留选区，输入替换选区；查看模式拉选不唤起键盘。切回查看模式将取消编辑焦点并收起数学键盘。

手机查看模式短按行内公式、独立公式、图片或表格即可选中对象并复制源码；滑动及长按继续用于滚动和范围选择。行内公式与独立公式使用一致的查看模式选中边框，手机行内公式的触摸区域在查看、编辑和聚焦时保持稳定。编辑模式点按公式进入公式编辑。

## 测试

~~~sh
python -m unittest test_tex_document test_tex_snapshot test_tex_storage test_petex
~~~

服务端测试使用临时数据目录，不访问真实论文。仓库中不包含私人数据、原始绘图文件、截图、日志或特定本地环境的验收脚本。

浏览器回归测试：安装 Chrome 或 Chromium，然后执行 `node test_ui.cjs`。Windows 默认使用常见 Chrome 安装路径；其他系统或自定义安装位置请通过环境变量 `PAPEREDITER_CHROME_PATH` 指定浏览器可执行文件路径。测试使用仓库中的虚构示例，模拟保存接口，不改动任何实际工作区。

## 已知限制

手机和桌面顶部常驻栏的全屏图标优先进入浏览器原生全屏；浏览器不支持或拒绝时进入沉浸模式。两种模式均支持正文上滑隐藏完整顶部栏、下滑恢复，鼠标滚轮也可操作；隐藏时右上角保留小型恢复按钮。普通模式不自动隐藏。沉浸模式无法强制隐藏系统或浏览器导航栏。

顶部「安装」按钮会调用支持的浏览器安装提示，其他浏览器显示添加到主屏幕的操作说明。PWA 使用独立窗口（standalone），适配手机刘海和底部安全区，安装能力取决于浏览器及访问地址（通常需 HTTPS 或 localhost）。部分手机 Edge 可能只创建普通网页快捷方式，可尝试 Android Chrome 或 iOS Safari。不缓存论文数据，不提供离线编辑，仍需连接服务器。部署更新后如 manifest 或图标路由尚未生效，需重启服务。

## 旧 JSON 服务

旧文档包、JSON 持久化、导入器和公网协作的旧架构实现归档于 [legacy-json-final 标签](https://github.com/beifangzhishi-ops/PaperEditer/tree/legacy-json-final)；PeTeX 本地配置不打开 JSON 文档，不启动或配置公网副本。

## Local-first source application

The source application uses the default browser and runs a local
Python service in the background. Double-click `start_local.pyw` on Windows,
run `python local_runtime.py`, or launch PaperEditer.exe.
On Windows, the launcher asks the signed-in user's Explorer desktop to start
the service. The service keeps running when the starting terminal closes.
Use `--background` to keep the browser closed. The command line, shortcuts
and `petex` reuse the same verified instance for each profile.

Document bootstrap requests write a single `Document open:` timing record to `logs/server.log` in the active user profile. It reports cold/resident cache status, elapsed milliseconds per phase, HTTP status and response size; ordinary polling is not traced.
The service discovers a free port, remembers the last working port, and
advertises the actual port in its user-local runtime record. Use Settings >
Network services from a locally launched browser to choose automatic or fixed port.
A changed setting takes effect after saving all open documents, selecting
Settings > Network services > Exit or running `python local_runtime.py --stop`, and launching again.
Reverse proxies are configured independently of the application.

Default user data: `%LOCALAPPDATA%/PaperEditer` on Windows,
`~/.local/share/PaperEditer` (or XDG_DATA_HOME) on Linux, and
`~/Library/Application Support/PaperEditer` on macOS.
Use `PAPEREDITER_USER_DIR` for a separate profile, especially in tests.
Settings, history, runtime record and logs live there. Existing documents
and external images retain their original absolute paths.
`PAPEREDITER_HISTORY_DIR`, `PAPEREDITER_PORT` and `PAPEREDITER_URL` remain explicit overrides.

Git >= 2.28 is reused if available; otherwise the
Windows launcher downloads the official matching Portable Git asset,
verifies the GitHub release SHA-256 digest and extracts into the user runtime
directory. On other platforms install Git separately. No global PATH changes.

## Windows release build

PaperEditer is licensed under [AGPL-3.0-only](../LICENSE).
When distributing a binary, provide its exact corresponding source (including
build scripts) under the license, for example by publishing a source archive
alongside the installer at the same download location. Preserve third-party
license notices. Modified network-accessible versions must offer corresponding
source to remote users as required by section 13.

The developer entry is `start_local.pyw` and the release entry is `PaperEditer.exe`. The service uses profile-specific runtime discovery and OS service locks. The running PeTeX source service uses an isolated profile, as described in [PE-TEX-DEVELOPMENT.md](PE-TEX-DEVELOPMENT.md). On Windows the executable is named PaperEditer.exe in both modes. Set PAPEREDITER_USER_DIR to an isolated directory for tests. Stop the corresponding profile before switching implementations.
Forced termination leaves a stale runtime record, but the next launch verifies
the service identity and starts fresh. Unsent browser edits are not guaranteed
to survive forced termination.

Build a Windows x64 trial release with Python, the normal project dependencies,
PyInstaller 6.22.3 and Inno Setup 6.3+:

    npm ci
    python -m pip install pyinstaller==6.22.3
    python -m PyInstaller --noconfirm PaperEditer.spec
    python test_process_runtime.py
    # PowerShell, optional: run the same tests against the frozen distribution
    $env:PAPEREDITER_RELEASE_DIR = (Resolve-Path dist/PaperEditer).Path
    python test_process_runtime.py
    ISCC.exe PaperEditer.iss

The installer name includes the release version. Keep the installer version
and npm package version in sync with the release tag.
Only program resources are included; no user settings, history, documents,
logs or test outputs are packaged. The installer creates a user-level
shortcut and optionally starts the service on sign-in, preserves the user
data directory on uninstall, and includes a private LaTeX worker. It does not change PATH or Tailscale configuration. The unsigned
trial installer may trigger Windows SmartScreen.

编辑型 Diff 中，批注变化在原批注标签上标记；打开当前批注浮窗即可查看红绿差异并直接编辑，与正文共用实时新增着色和停笔后的删除投影。未修改批注也支持直接输入并显示差异。已删除的批注使用单独的紧凑标签打开只读历史内容，历史版本的批注仍然只读。正文和历史差异导航计数预留当前总数对应的最大显示宽度，避免选中差异时工具栏换行导致正文和批注点击目标移动。

关闭当前批注浮窗后，上一处／下一处从正文批注锚点继续定位；从批注一览返回正文时恢复原页的逻辑光标位置，正文重新渲染后仍可按当前位置导航。

文档标题与文件路径独立；PeTeX 项目通过项目源码维护标题。


公式右键菜单提供「复制为图片」，将完整公式或公式内部选区渲染为透明背景高清 PNG 并写入系统剪贴板；普通复制仍采用 PE 公式格式。

### Annotation recycle bin

Annotations are soft-deleted in place with a PEdeleted marker. Anchors and bindings remain; restoring removes the marker. Permanent deletion only changes the current source; Git history remains intact.

### History performance

The history list reads cached Git metadata while background persistence and history maintenance continue. Recent immutable history projections are cached per resident document; collapsed automatic version groups render their entries on demand.
