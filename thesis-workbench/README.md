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

默认首次启动不打开任何文档，通过顶部「打开文件」输入 .json 文件绝对路径，打开已有文档或新建包含各类对象示例的文件。可通过 PAPEREDITER_PORT 指定端口；显式设置 PAPEREDITER_DATA_DIR 可启用旧的独立目录模式（用于测试与迁移）。服务仅监听回环地址，不应直接暴露公网。

## 后台导出

Export API: GET listing and download links carry the document ID in the query; POST start and cancel use document/workspace request headers.

整页加载时，顶部栏先显示统一加载提示；首次工作区响应同时包含导出能力与已有任务，待本地控件和工作区布局准备好后一次显示全部适用按钮。公式组件准备和快捷键请求并行，不再等待下一轮导出查询才显示入口。
单文件文档在右上角显示「导入」与「导出」；所有文档可导出 PaperEditer 文档包、PDF 或 LaTeX 压缩包。内置 Article 通用期刊和上海交通大学博士学位论文模板，安装 TeX Live 后即可编译 PDF；LaTeX 包生成不要求本机安装 TeX。模板与文档映射见 [LaTeX 模板说明](latex_templates/README.md)。提交前保存当前编辑内容；服务端核对 revision 并生成只读快照，后台子进程编译或压缩。关闭下拉面板后仍可编辑、保存，顶部显示进度；重新打开面板可查看阶段、错误、版本和下载文件。刷新网页不会中断同一服务内的任务。一次只运行一个导出任务，避免同时编译争用资源。

正文、文档导航、批注及批注导航使用编辑器的对象和范围操作；其他界面的文字选区与剪贴板快捷键由浏览器处理。导出面板轮询不会清除已选文字，其他任务继续刷新。面板显示在正文工具栏和选区把手上方。

服务使用内置 LaTeX 转换核心。每份文档的模板选择与各模板的映射保存在用户数据目录 `latex-mappings/`，提交导出时保存，网页和 CLI 共用；配置不进入论文文件、文档包、正文历史或 Git。临时快照在进程退出后清理。已结束任务的记录和结果保存在本地 exports 目录，服务重启后仍可查看及下载。

## 学术表格

正文或批注右键「插入表格」，在行列网格选择初始尺寸。点击单元格选中，拖选或 Shift 点击扩展矩形；双击、Enter 或直接键入编辑，Tab 切换到下一单元格，末格 Tab 新增行。Esc 返回单元格选择，再按 Esc 选中整个表格对象。未选中时显示正式论文样式；选中后显示工具栏、辅助网格及行列手柄，点击其他内容收起工具。拖动列右边界只调整该列，其他列实际宽度不变，表宽同步变化；总宽滑块等比缩放所有列，总宽范围为 10%–100%。拖动横向分隔线调整行的最小高度。行列手柄支持选择和拖动排序；工具栏使用统一菜单，提供合并、拆分、行列增删、平均分布、表头范围、水平/垂直对齐和边框。合并保留原内容，拆分后内容位于左上格。矩形复制、剪切和 TSV 粘贴使用单元格选区；整表复制使用原对象剪贴板。查看模式隐藏辅助网格和编辑控件。表格排版使用 800px 的标准内容宽度乘以表宽百分比，不随视口压缩列宽。窄屏只滚动表格内容，表题、表注和工具栏保留响应式布局；溢出时显示滑动提示。手机横拉滚动、纵拉阅读，点按选中单元格或编辑公式，键盘换格时将目标格滚动到可见区域。正文、批注、历史和 Diff 共用排版规则。

表格正文首行为表题，随后为 `wb-table:` 加一行 JSON（版本 `v:1`、`rows`、`cols`、`cells`、`header`、`width`、`style`、`note`）。行列有稳定 ID，单元格记录稳定 ID、零基坐标 `r/c`、跨行列 `rs/cs`、Markdown 内容 `text`、`align/valign` 和可选 `edges`。表宽是正文百分比，列宽是相对权重，行高是最小 CSS 像素高度，边框线宽为 pt。`tables.py` 提供校验、显式旧表转换及 LaTeX `longtable` 生成函数；提供器使用其文档专用正文转换函数处理单元格内公式与引用。当前正文升级由 CLI 一次保存，历史原样保留。相同结构的 Diff 在单元格内比较内容；结构修改以表对象为比较单位。

CLI 与网页共享后台任务。以下命令默认操作当前已保存文档，也可使用 `--workspace` 指定服务端绝对路径，不切换网页：

~~~sh
paperedit export pdf --template article --mapping mapping.json
paperedit export latex --template sjtu-doctor --mapping mapping.json --wait --output ./thesis.zip
paperedit export bundle --wait --output .
paperedit export-status
paperedit export-status JOB_ID
paperedit export-cancel JOB_ID
paperedit export-download JOB_ID --output ./thesis.pdf
~~~

默认提交任务后立即返回 JSON；`--wait` 持续查询并将阶段进度写入 stderr，`--output` 隐含等待并下载。下载不覆盖已有文件。需要运行服务，不能使用离线模式导出。

网页进度条下方的「取消导出」和 CLI 的 `export-cancel` 共同终止后台提供器及其子编译进程。取消完成后网页恢复导出前的状态，原有成功导出的文件仍可直接下载；CLI 可查询已取消的任务记录。PDF 和 LaTeX 压缩包按文档及格式分别显示最新成功结果；新结果成功保存后清理同格式旧结果，失败或取消保留上一版。PaperEditer 文档包按导出版本保留。下载使用稳定的原生链接和流式响应，支持字节范围续传。

## 文档包与离线协作

导出 PaperEditer 文档包使用 ZIP，包含正文、公式、图表、批注、段落及对象 ID、交叉引用标签和活跃内容需要的图片及源资源。资源以 SHA-256 命名，包内登记使用相对资源路径；导入校验资源摘要，并在目标文档资源目录生成内容寻址副本，自动转换成服务端绝对路径。回收站、历史库、本机设置及原始资源的绝对路径不进入包。

导出自动保存并锁定版本快照；成功后给对应 Git 提交添加独立的「导出文档包 · YYYY-MM-DD HH:mm:ss」标记。文件名默认为「文档名_YYYY-MM-DD_HH-mm-ss.zip」，与标记使用同一时间。重复导出同一提交保留每次标记，失败或取消不生成标记。文档包导出不需要 LaTeX 提供器。

导入前自动保存当前文档。覆盖导入期间使用模态界面禁止当前网页继续编辑，确认后以新提交保存导入内容，旧版本仍可恢复；同名不同内容的图片自动改用内容寻址名称，不覆盖旧资源。合并导入选择历史基准，支持全部、命名、导出版本筛选与查看基准 Diff。非模态合并窗口允许继续编辑、收起、取消、重新选择基准；不重叠修改自动合并，冲突可逐项选择或批量保留一侧。确认前重新保存并校验预览的 revision；版本变化时重新计算，确认事务短暂禁止编辑。成功后自动打开导入前版本与当前版本的 Diff。独立文档导入写入新的 JSON 和资源目录并打开。导入不会删除原有资源或历史。

CLI 示例（预览输出包含 revision 和 conflicts；选择文件中以冲突 key 对应 local 或 remote）：

~~~sh
paperedit import review.zip --mode merge --base COMMIT
paperedit import review.zip --mode merge --base COMMIT --choices choices.json --revision REVISION --apply
paperedit import review.zip --mode replace
paperedit import review.zip --mode replace --revision REVISION --apply
paperedit import review.zip --mode new --target ABSOLUTE_JSON_PATH --apply
~~~

快捷键设置由服务端保存在本地配置 用户数据目录的 `settings.json`，同一服务的所有设备和文档共享，不进入论文文件或 Git。已打开的网页会自动同步，旧浏览器的自定义配置仅在服务端尚无配置时迁移一次；同时修改时拒绝过期配置，重新打开设置后即可编辑。

文档树的双页布局、历史差异与滚动位置独立保存；切换到批注一览时使用单页，返回文档树时恢复原布局。批注导航和批注一览同步提供「正文顺序」「修改时间」两种排序，默认正文顺序，按章节及文字或对象锚点位置排列；自由放置批注在所属章节的锚定批注之后按纵坐标排列，未放置批注在末尾。修改时间由共享历史索引提供，最近修改优先；未保存的修改先显示。排序选择保存在浏览器，不改变文档。桌面布局支持拖动导航栏右边界和双页之间的分割线，双击分割线恢复默认宽度；宽度保存在当前浏览器。手机保持单页切换与抽屉导航。视窗行号按每页渲染的文字行与对象从 1 连续计算，跨章节累加，折叠的章节正文不计入；切换页面、展开折叠或调整宽度后重新计算，不进入文档。历史查看仅使用差异页。历史差异绿色为新增，红色为删除；与当前正文对比时沿用当前正文行号，折叠章节的差异仍显示但不标数字，附加批注从正文末尾继续编号。历史版本之间的差异按较新版本页面独立连续编号，删除内容以短横线标记，差异页换行与正文不同时可合并显示对应的行号范围。

目录与正文标题菜单提供「复制章节」「粘贴章节」，目录聚焦时复用复制／粘贴快捷键。选中目标章节后粘贴，在目标章节及其子树之后创建同级章节，保留复制章节的相对父子结构、正文、公式、图表及排版。章节和对象分配新 ID，树内交叉引用同步重映射，编号自动计算，不复制批注及历史。历史目录及历史标题可复制，粘贴到最新正文。跨文档粘贴复用图片资源映射，保留文献键及外部引用，提示核对目标文献及未解析引用。一次粘贴作为一次撤销操作，新章节自动选中，可用现有拖拽调整层级。

正文图片、图组、表格、独立公式及混合选区可在不同文档标签页间直接 Ctrl+C / Ctrl+V，即时插入，剪贴板携带原图绝对路径，目标文档随正文保存登记路径，无需查找源文档，无法访问时直接显示裂图，不中转图片，粘贴的对象分配新 ID 并重映射同批内部交叉引用，保留图题、子图题和表格布局。跨文档不复制批注，文献键保留并提示核对，未解析引用提示检查。粘贴一次撤销。

正文导航搜索支持章节标题、正文、交叉引用的显示编号，以及当前章节、图、子图、表和公式的编号。编号对象结果显示对象类型、编号及所属章节；点击搜索结果将首个命中文字或编号对象定位到当前阅读页可滚动区域中央，黄色高亮持续 2.5 秒。搜索框右侧 × 清空搜索、恢复目录并取消高亮。编号变化后搜索结果同步更新。

顶部后退／前进按钮（Alt+←／Alt+→）在当前网页会话中记录交叉引用、目录、搜索结果、批注定位和上一处／下一处差异的跳转来源。返回恢复所属页、版本、阅读锚点和可恢复的编辑光标；未锁定双页保留另一页，锁定时同步定位。普通滚动、编辑、撤销／重做、手动换页和折叠不入栈；新的跳转清空前进路径，最多保留 100 个位置，切换文档或刷新页面清空导航历史，不写入文档和服务端。手机顶部直接提供两个按钮。

双页查看同一目标版本时可点击「翻页锁定」，开启时右页对齐左页的章节及阅读锚点。此后目录切换、对象和批注定位、差异导航双向同步；滚动、显示模式和非定位所需的折叠保持独立。未锁定时各页独立切章和定位，目录作用于当前页，单次历史同样独立导航。切换至不同目标版本或单页时解锁，切换批注一览及刷新时保留各页章节和正文双页锁定状态。手机在更多页面操作中切换锁定。

单击历史版本查看该历史与前一版本的只读 Diff（自动版本组与组前版本比较），优先复用历史页、其次复用非激活页，两页都是历史时使用激活页。单页正文自动打开右页，保留原正文；历史定位原激活页章节。右键「查看差异」在激活页比较该页目标版本与所选历史：最新版本保持可编辑正文；两个历史版本按提交顺序自动以较新版本为目标、较旧版本为基准，只读显示。每页工具栏只显示较新目标版本：正文为「最新版本」，历史为版本名称（如有）及短提交号。目录跟随激活页的目标版本；历史目录只读，采用历史章节与编号，Diff 补列删除章节，增量隐藏删除项。双页时左右页均有「关闭本页」，仅关闭该页，保留另一页；「退出 Diff」不关闭分页，返回最新版本正常正文并尽量保留当前章节与阅读位置，不恢复旧页面。Diff 与增量共用一个切换按钮；双页可独立选择比较基准和显示模式，正常页可使用另一页基准快捷进入 Diff。页面使用统一的目标版本、比较基准、显示模式和阅读位置状态，正文编辑器与历史只读渲染器分别读取对应上下文。正常隐藏差异，Diff 显示全部差异，增量仅在目标版本上保留绿色新增标记并隐藏删除片段及已删除批注；段内删除内容在原位置以隔离的只读红色片段呈现，整段删除显示在编辑区外，新输入即时使用独立绿色高亮，删除片段与导航标记在停笔约 2200 ms 后刷新。上一处／下一处按当前页的光标、选中差异或可见阅读位置，定位相邻段落、完整对象或整章；连续增删正文作为一个变化块。跳转只保留一处蓝色选中框，手动切换章节后重新计算。默认快捷键为 Page Up／Page Down，可在设置中修改或清除，在差异页接管按键，正常页保持浏览器翻页。

导入前集中解决冲突，冲突双方分别与共同基准比较，确认导入后直接进入 Diff。逐项审阅入口暂时隐藏，保留原有审阅实现和已保存进度。

**已知问题（2026-12-01）：**打开审阅时出现「审阅进度尚未同步」提示。审阅状态通过 `POST /api/review` 独立保存；当时服务日志未记录对应失败请求，根因待查。暂不修复，日常使用 Diff 与增量视图。

Diff / 增量的全文差异索引按目标和基准版本复用，编辑时失效，未改动章节的批注锚点对齐结果保留。拉选后在选区绘制之后更新差异导航；打开批注浮窗仅增加其差异高亮范围，关闭时释放这些范围。

Diff／增量中的原生正文输入与批注草稿输入按显示帧合并局部高亮计算，保留未变化卡片的差异渲染和高亮范围；正文差异导航在停笔约 650 ms 或主动跳转时更新，删除投影与导航标记在停笔约 2200 ms 后刷新。编辑内容、撤销记录和自动保存仍按原有流程更新。

差异页末尾的本页批注保留新增、删除、修改和未修改的批注，定位按钮跳转并高亮对应的正文批注标记或绑定对象。位置移动显示红色旧记录和绿色新记录，分别定位旧、新位置，批注 ID 不变；跨页面移动时各页显示本页对应的记录。仅因正文增删造成的锚点偏移和浮窗偏移不视为位置移动。当前版本的自由放置批注定位到首页原批注；历史自由放置批注定位到所在章节。编辑型 Diff 的已删除批注按历史绑定恢复标签位置，支持正文锚点、对象（含子图）及自由放置坐标，点击标签打开只读差异浮窗。

查看模式、历史差异及批注差异均支持选中和复制公式、图片、表格等对象；历史公式复制 LaTeX，历史图表复制对象源码，文字仍支持拉选复制。历史差异中删除的完整对象复制旧版本，新增或内部修改的完整对象复制新版本。选中只读对象不开放剪切、删除或编辑操作。任一页历史差异中的批注标记打开非模态浮窗，跟随标记定位并支持拖动，内容保持只读差异显示。

历史图片差异以子图容器显示红绿背景和边线，删除图片半透明，新增图片保持原清晰度。同一位置替换的子图上下排列，保持其所在列及相邻未改子图；图片行排版改变时分别呈现旧行和新行。蓝色选中框独立于差异标记，选中旧图或新图可分别复制对应版本的子图源码。

选中图片后按 Ctrl+C（macOS 为 Command+C）复制图片对象；双击放大预览后，同一快捷键复制原始像素尺寸的 PNG 图像到系统剪贴板，与「复制图像」按钮一致。关闭预览后恢复对象复制。

子图题：在编辑模式下点击子图编号或其后空白即可直接输入，实际输入才创建子图题；也可在子图上右键选择「添加子图题」。回车结束输入。图组的字母编号按从左到右、从上到下自动生成，可选择「仅显示子图编号」或「删除子图题」。单张图添加子图题后也显示 (a)；多张图默认显示子图编号。图题文字作为图片标记的 `wb-caption:` 元数据以 UTF-8 百分号编码保存，空值表示仅显示编号。子图题随子图 ID、复制、剪切、拖动与缩放一起保存，交叉引用仍使用原 ID，历史差异比较图题文字。PDF/LaTeX 提供器将该字段解码后生成子图的 `\\caption`；总图题使用独立的图对象首行。

## 单文件文档（v3）

桌面鼠标拖选、Shift 延伸选区和手机长按拖动选区支持跨段落与整公式、图片、表格、批注。范围批注使用起止锚点，区间内新增文字、段落、公式、图片及表格自动纳入范围；正文拉选只选中实际内容，不选中范围批注或复制其锚点。剪切、删除文字缩小范围，清空范围退化为位置批注。位置批注标签与选中对象的绑定批注随选区操作；当前页面上处于选区纵向范围内的自由放置批注也随之选中。绑定对象的批注随对象保留绑定，自由放置批注批量粘贴为正文内标签。删除批注进入回收站，撤销恢复整个选区。

桌面段落内拖选使用浏览器原生选区，跨对象拖选按显示帧更新高亮，松手时精确落定终点并刷新浮动工具栏和 Diff 导航状态。拖选过程中只计算选区及相关批注、公式的显示状态。

现有文档中准确匹配的旧文字绑定在打开时转换为起止锚点，其余保留为位置批注。历史快照不改写；旧版本只显示原有位置标记，新版本历史显示双锚点之间的范围。CLI 更新正文时同步映射省略的范围锚点。

剪切、复制、粘贴均保留当前页面滚动位置，光标随内容更新，不自动跳转。公式粘贴到正文中自动采用行内形式，光标停在公式右侧正文；粘贴到独立空行采用独立公式形式，光标停在公式下方正文。剪切独立公式后粘贴为行内公式时，文档中指向原公式 ID 的交叉引用同步转换为对应的行内数学表达式；粘贴为独立公式时保留原 ID 和引用，复制不改变原公式的引用。公式转换与引用更新可一起撤销和重做。

选中正文或批注同一行的普通文字，按 Alt+=（「添加公式」的默认快捷键）将选区作为 TeX 原位转换为公式；完整独占正文行转换为独立公式，局部文字转换为行内公式。转换后焦点位于公式末尾，立即撤销恢复原文字；后续公式内部编辑使用公式自身的撤销。Diff 与增量转换当前版本文字，跨段落或包含公式、图表、引用的选区保持不变。无选区时继续使用原有空公式插入行为。

公式清空后再次按 Backspace 删除整个行内或独立公式对象，新插入的空公式占位框可直接删除。删除后光标回到原位置附近的正文，文档撤销恢复公式对象。非空公式的字符、选区和内部空行继续由公式组件处理；桌面键盘及手机系统键盘采用同一规则。

独立公式首尾通过左右方向键与相邻正文或公式双向衔接；相邻图表选中整个对象而不进入图表题注，章节边界使用临时正文输入位置。公式内部保留原生方向键行为。正文在首末可视行按上／下方向键时，独立公式参与相邻编辑位置的导航顺序；进入公式后，公式内部移动仍由原生公式组件处理。

正文和批注撤销与重做恢复本次变更位置，光标或对象可见时保留原页面滚动位置，不可见时仅滚动至可见区域，跨章节时切换至对应章节，文字变更定位光标，完整对象变更选中对应对象。双页翻页锁定时另一页同步定位。

正文和批注中的显式空段落采用独立的 `<br>` 行保存，普通 Markdown 段落分隔不产生额外空行。正文空行在查看和编辑模式下均可创建位置批注；正文回车和 Shift+Enter 创建段落，Backspace / Delete 删除空行，连续空行按实际点击行定位。章节标题回车进入正文首部，选中整图、独立公式或表格后回车进入对象后的正文，↓ 优先进入紧邻正文；点击章节末尾块级对象下方空白也可继续输入。未编辑的临时输入位置失焦即收起，不写入文档。手机批注回车换行，桌面批注 Shift+Enter 换行、Enter 保存。行内公式回车保留完整公式并在其后开始正文新行；图表标题、表格单元格保持单行。独立公式内部回车新增公式行，空行可用 Backspace / Delete 删除。选中子图在行末回车、图片行间回车或菜单「插入空行」创建显式空白图片行，聚焦空行后按 Backspace / Delete 或菜单「删除空行」移除；拖入图片或粘贴图片可填充空行。图内空行和独立公式内部的批注绑定整个所属对象。图片对象的空行同样采用 `<br>` 行表示，常规图行分隔不创建额外空行。

正文和批注中的连续反斜杠（例如 `\\` 和 UNC 路径）原样显示和保存，预览和历史差异采用同一规则。公式中的反斜杠按 TeX 语法解析。

全部可编辑文本、结构和回收站内联在单个 UTF-8 JSON 中，保留对象 ID，不再要求文档级 UUID。历史统一放入编辑器私有 `history/`（可通过 `PAPEREDITER_HISTORY_DIR` 指定），`index.json` 保存路径、内部记录 ID、当前与历史版本的规范化 JSON SHA-256。原 v2 多文件索引仍在打开时迁移并保留原 manifest 和旧数据目录；旧 v3 文档在打开时迁移其同级 Git 仓库，验证对象和引用后移除旧仓库，旧提交和标签保留。旧工具仍可用于 v2/SQLite 导入，不用于 v3 的直接编辑。

图片和原始资源记录绝对路径（服务端视角，包括 UNC），不嵌入二进制；上传目录可用 CLI `upload-directory` 操作指定，默认文档同级的 `<文档名>-assets`。外部资源不改变权限。移动资源可用 `repath` 批量替换绝对路径前缀。移动或重命名后，唯一匹配且原路径确定不存在的最新版本自动继承历史；原路径仍存在则作为独立副本。旧版本、多个匹配或不可访问的路径需要手动选择「重新定位」或「作为新副本打开」。移动后再外部修改可手动关联。无需携带历史仓库，图片路径不自动修复。备份当前 JSON、编辑器整个 history/（包括索引）及必要外部资源。锁文件不存业务数据。Windows 只读属性用于防误操作，不是账户级安全隔离；跨进程锁协调 CLI 和服务，外部绕过权限的修改由扫描检测，非法内容不会被静默覆盖。

批注及其内部图、公式、表不参与论文编号或 TeX 交叉引用索引。正式章节、公式、图、子图、表等仍可交叉引用。批注一览取代原关联图；每条批注最多一个正文位置（文字、对象或自由放置）。编辑模式下单击标签选中，再次点击打开；浮窗顶部或边框可选中整条批注，点击正文则编辑内容。复制粘贴创建新 ID，剪切粘贴移动原 ID，Delete 删除整条批注并移入回收站。批注一览中，单击批注卡片或左侧批注导航后按 Delete 也可删除；正文和搜索框内的 Delete 保留原输入行为。剪切后暂未粘贴的批注保留在一览中为未放置状态。旧多位置批注在打开时拆为独立批注，原始版本留在文档 Git 历史；旧交叉引用保留兼容显示但不可新建指向批注的引用。复制图片到正文时创建正式图对象（复用资源路径），复制到批注时保持内部对象语义。旧批注中的本地 Markdown 图片在编辑时转换成内部图对象，打开而未修改不会改写文件。

桌面端左侧批注导航单击查看批注内容，双击定位到对应正文位置并打开批注；未放置批注仍显示批注内容。
批注导航与批注一览的文字预览保留交叉引用显示编号（含子图编号、公式括号和文献引用键），与批注正文同步更新。

需要系统安装 Git。每次有效修改生成一个 Git Commit，不产生空提交；服务每约两秒扫描活动文档和已登记图片，补记外部变化，定期压缩历史。Git 仓库没有远程地址。常规外部图片历史记录路径和指纹；文档包导入资源采用独立内容寻址副本，历史恢复保留导入图片的资源登记。网页保存和 Ctrl+S 立即给当前提交添加时间名称（Tag），不弹窗；历史默认折叠连续自动版本，支持右键命名/清除、差异和恢复。普通段落通过文本匹配维护 ID，重复文本、复杂重排等无法唯一判断的修改可能产生新 ID。

历史列表统一显示全文历史，支持修改者筛选和自动版本组折叠；恢复版本作用于整个文档。分页使用打开列表时的提交链。打开文档后，服务在后台从新到旧分批索引章节和批注的 Git 变更，并将已完成的索引原子保存于私有历史库，供按对象查询使用；服务重启时复用已有提交的索引，包括离线修改在内的新提交增量补齐。提交元数据和近期其他对象的索引在服务内缓存，命名和导出标签实时读取。

### CLI

Windows 用户配置目录仅授权当前 Windows 用户 SID、SYSTEM 和 Administrators；PaperEditer 启动时将既有私有目录的 OWNER RIGHTS 授权迁移到当前用户 SID，子文件继承相同权限。这与 Windows Restricted Token 的只读访问兼容，不改变调用者的沙箱写入限制。

首次安装在本目录执行 `python install_cli.py`。Windows 默认在当前 Python 的 Scripts 目录安装原生 `paperedit.exe`（需要 pip 自带的 distlib 或独立 distlib），Linux/macOS 默认为 `~/.local/bin`；如未在 PATH 中，按提示添加即可。安装后在任意目录执行 `paperedit`（无参显示帮助），命令自动使用原代码仓库的最新版本；相对批量文件路径仍相对于调用者当前目录。Python 可直接用 `subprocess.run(["paperedit", "status"], capture_output=True, check=True)`，无需 shell。默认操作当前文档；指定绝对路径 `--workspace` 可操作独立文档，不切换网页，也不依赖当前打开的文件。服务关闭可用 `--offline`。仅本机连接被拒绝时允许自动回退到本地核心；远程 API 失败、超时、服务器内部错误不会静默回退。所有日常命令输出 JSON，Windows 管道输出使用兼容旧 PowerShell 的 ASCII 转义（JSON 解码后仍为原始 Unicode）。`edit --file -` 支持 UTF-8 JSON 字节输入；文件输入支持 UTF-8 和 UTF-8 BOM。

只读命令 `list`、`search`、`read`、`status`、`history`、`diff` 与写入、管理命令分别初始化。未指定 `--url` 时，显式 `--workspace` 的只读命令直接读取已保存的 v3 JSON；当前正文和批注查询只需文档文件读取权限，不读取用户配置、不创建锁、不写入文档或历史。`status`、`history`、`diff` 和 `read --version` 另外读取既有历史库；`status` 的 `mode` 为 `snapshot`。未指定文档路径时，从现有本机服务或用户配置确定当前文档。指定 `--url` 使用相应 API；`export-status` 查询运行中的服务。写入、导出和管理操作仍通过原有服务及事务核心。

~~~sh
paperedit new [ABSOLUTE_PATH]
paperedit new ABSOLUTE_PATH --background --blank
paperedit register ABSOLUTE_PATH
paperedit forget ABSOLUTE_PATH
paperedit status
paperedit list --space thesis
paperedit --workspace ABSOLUTE_PATH list --space blocks
paperedit search "关键词"
paperedit read OBJECT_ID
paperedit edit --file changes.json -m "修改说明"
paperedit history OBJECT_ID
paperedit diff COMMIT --object OBJECT_ID
paperedit tag --name "初稿"
paperedit restore COMMIT --revision REVISION
~~~

Agent 读写约定见 [AGENTS.md](AGENTS.md)。设置 → AI 规则可编辑全局自由文本，默认包含批注反馈、主动插图和公式正体写法。CLI 使用 `paperedit rules` 读取，`paperedit rules --file RULES.txt`（UTF-8，`-` 为标准输入）修改，`paperedit rules --reset` 恢复默认。公网 MCP 通过 `get_rules` 只读获取；管理员保存后通过配置控制通道同步至公网副本。所有文档共用规则，文档所属项目维护其专属要求。接口格式、引用语法与资源登记示例保留在工具帮助中。

批量编辑文件示例：

~~~json
{
  "revision": "read/status 返回的 revision",
  "operations": [
    {"op": "update", "id": "demo-start", "body": "修改后的正文"},
    {"op": "create", "space": "blocks", "id": "note-new", "title": "笔记", "body": "内容"},
    {"op": "bind", "id": "note-new", "target": "demo-start"}
  ]
}
~~~

支持 `update`、`create`、`move`、`delete`、`bind`、`resource`（name、path、type=image/source）、`upload-directory`（path）、`repath`（old、new）等操作。过期 revision 自动合并不重叠修改，冲突返回 409 和差异，不覆盖数据。损坏或缺失的 v3 文档可用 `paperedit --workspace ABSOLUTE_PATH recover [--version COMMIT]` 显式恢复，保留损坏原件；恢复正常文档请使用 restore。

## 旧 v2 JSON 工程索引（迁移兼容）

.json 是 UTF-8 JSON 文本，包含格式版本、files（逻辑路径到工程相对路径的映射）、objects（对象路径与定位信息），不存储数据库或二进制内容。路径以 .json 所在目录为基准。正文、批注和批注继续使用 Markdown；公式、表格等对象用所属 Markdown 路径及永久 ID 定位，普通段落用行号定位。图片可直接引用原项目内已有文件。绘图源文件和原始完整 LaTeX 工程独立维护，不自动覆盖。

~~~sh
python workspace.py pack data /path/to/project/thesis.json
python workspace.py list /path/to/project/thesis.json
python workspace.py unpack /path/to/project/thesis.json /path/to/empty-export
python workspace.py refresh /path/to/project/thesis.json
python workspace.py migrate /path/to/old.json /path/to/new.json
~~~

pack 会创建普通文件目录与索引，不覆盖已有文件；migrate 从旧 SQLite 工作区迁出内容，并在图片/参考文献与现有原件字节一致时直接引用。外部修改 Markdown 后可用 refresh 重建对象索引。files 是文件定位的权威映射；objects 是派生索引。保存使用 revision 校验、逐文件原子替换与历史快照；多个普通文件并非一个数据库事务，意外断电时应通过备份或历史恢复。备份时请停止编辑并复制索引及其引用文件。

桌面和手机通过网页顶部「打开文件」输入服务器可访问的 .json 文件绝对路径，例如 `C:\Projects\demo.json` 或 `\\server\share\project\demo.json`（UNC 网络共享，须具备服务器进程的读写权限）。服务不绑定项目目录、不扫描磁盘、不管理文件，直接解析并编辑原件。也可从最近成功打开的记录中选择文件。`PAPEREDITER_WORKSPACE` 可显式指定启动文件。

最近打开、当前工作区及每份文档的阅读位置、导航和页面折叠状态由服务端记录在 用户数据目录的 `settings.json`（不提交到 Git），所有设备共享。切换前保存当前浏览器的修改；其他客户端须刷新后再编辑。刷新或再次打开文档时恢复共享阅读位置，正在阅读的页面不会实时被其他设备滚动位置打断。文件缺失时提示重新选择。备份时须包含 .json 及其引用的文件。

「新建文件」可留空，自动创建用户数据目录下的 `workspaces/` 目录，并生成唯一的 `Untitled-<UUID>.json` 文件。指定路径时仍要求完整的 .json 绝对路径，父目录必须已存在，不覆盖任何现存文档或历史仓库。每次生成独立的 v3 示例文档和 Git 历史并打开；`paperedit new [ABSOLUTE_PATH]` 行为相同，`paperedit --offline new [ABSOLUTE_PATH]` 仅创建文件而不切换网页；`paperedit new ABSOLUTE_PATH --background --blank` 创建空白交付文档并登记，不切换用户当前文档；`paperedit register ABSOLUTE_PATH` 登记既有文档。

每份新文档从仓库内的 `example.json` 和 `example-data/` 模板生成，包含章节、子章节、段落、粗斜体、行内及独立公式、图和子图、表格、交叉引用、文本、对象、独立标签批注及自由放置标记。模板不被改写，工作文件及其历史不进入 Git。示例图可通过跨文档复制粘贴直接复用到其他文档，交叉引用和图片资源属于各自文档。没有独立的打开示例入口。

打开文件窗口支持按名称和绝对路径搜索、收藏置顶、上下按钮排序，文件名和路径可选中复制，收藏及完整最近记录跨端共用。最近打开记录旁的「删除记录」仅移除共享的路径及收藏记录，不关闭当前文件、不删除文件、历史版本或阅读位置。重启不会自动恢复已删除的当前记录；主动再次打开文件会重新加入记录。CLI `paperedit forget ABSOLUTE_PATH` 使用记录中的完整路径执行相同操作。

## 多设备同步与并发编辑

前台网页每约 1.5 秒检查一次版本，返回页面时也会立即检查；其他网页或 Agent 修改正文后无需手动刷新。阅读位置仍独立共享，不实时改变其他正在阅读的页面。正在输入或打开批注弹窗时，可能影响当前编辑器的更新会暂缓至退出输入焦点或关闭弹窗；也可点击刷新主动同步。

保存仍通过服务端整份文档 revision 校验。网页以最近同步的版本进行三方合并：不同章节、批注、独立字段及互不重叠的 Markdown 段落/显式对象可自动合并；重叠修改需在冲突面板中逐项选择。目录结构、删除/恢复和重复 ID 风险按操作整体处理，不盲目覆盖。选择前可以导出本地与服务端版本。冲突与待保存草稿存入当前浏览器 IndexedDB，原标签页刷新可恢复；清除站点数据或浏览器禁止存储时无法保证恢复。外部更新导致文档内容变化时清空旧的整份快照撤销/重做栈，防止撤销别人的修改。

## 编辑与存储

- 论文树：data/outline.json 和 data/thesis/。
- 批注：data/blocks.json 和 data/blocks/。
- 图片：data/assets/。
- 历史快照：data/history/。
- 原始导入片段及标签：data/original/ 和 data/original_labels.json。

正文支持可视化编辑、MathLive 公式、图表、交叉引用、批注及批注。内部用文本和永久 ID 存储，网页不会自动写回 LaTeX 源文件。备份请复制完整的数据目录。

公式中输入 `\vec`、`\bar`、`\hat` 等修饰符命令后，按回车或空格会插入已选中的内部占位框；直接输入变量即可保留修饰符，右方向键退出修饰结构。也可直接输入完整的 `\vec{x}`。

公式括号输入与智能配对由 MathLive 原生处理。

桌面端右键菜单支持剪切、复制、粘贴。顶部工具栏图标控制底部浮动工具栏的显示与隐藏，手机默认显示，状态记忆在浏览器中。浮动工具栏仅显示图标，按当前光标、选中文字或对象操作，提供新建批注、删除批注、撤销和重做；编辑模式下可删除当前批注。触屏长按仍可访问上下文菜单。手机每次加载默认关闭数学虚拟键盘，公式使用系统键盘和公式输入工具；编辑时可从浮动工具栏的更多操作开启或关闭公式键盘。剪贴板权限不可用时，使用编辑器内剪贴板。删除批注时移入批注一览回收站，并清理相关交叉引用；可从回收站恢复。

浮动工具栏首个图标切换查看／编辑模式（默认快捷键 Ctrl+Alt+E，可自定义）。手机每次加载默认查看模式，桌面默认编辑模式。查看模式下正文、章节标题、公式和表格只读，仍可定位光标、拉选文字（包括跨段落）、复制、查看引用以及创建和编辑批注。手机查看和编辑模式下均可拖动正文单光标下方的把手，包括移入批注高亮范围；拖动只移动光标，点击高亮打开批注的行为保留。手机切到编辑模式时直接聚焦正文以唤起系统键盘，优先沿用当前光标，拉选时保留选区，无光标时聚焦当前可见正文。编辑模式长按选词或拖动选区手柄后松手唤起系统键盘，保留选区，输入替换选区；查看模式拉选不唤起键盘。切回查看模式将取消编辑焦点并收起数学键盘。

手机查看模式短按行内公式、独立公式、图片或表格即可选中对象并复制源码；滑动及长按继续用于滚动和范围选择。行内公式与独立公式使用一致的查看模式选中边框，手机行内公式的触摸区域在查看、编辑和聚焦时保持稳定。编辑模式点按公式进入公式编辑。

## 导入现有论文（可选）

~~~sh
python -m pip install -r requirements-import.txt
python import_thesis.py --source "/path/to/latex-project" --data-dir "/path/to/new-data"
~~~

当前导入器适配包含 main.aux、main.pdf、contents/abstract.tex、contents/chapter*.tex 和 refs.bib 的论文结构，不是通用 LaTeX 解析器。导入必须使用新目录，已有数据不会被覆盖。复杂图表、公式和文献引用需要人工复核。

## 测试

~~~sh
python -m unittest test_server
~~~

服务端测试使用临时数据目录，不访问真实论文。仓库中不包含私人数据、原始绘图文件、截图、日志或特定本地环境的验收脚本。

浏览器回归测试：安装 Chrome 或 Chromium，然后执行 `node test_ui.cjs`。Windows 默认使用常见 Chrome 安装路径；其他系统或自定义安装位置请通过环境变量 `PAPEREDITER_CHROME_PATH` 指定浏览器可执行文件路径。测试使用仓库中的虚构示例，模拟保存接口，不改动任何实际工作区。

## 已知限制

手机和桌面顶部常驻栏的全屏图标优先进入浏览器原生全屏；浏览器不支持或拒绝时进入沉浸模式。两种模式均支持正文上滑隐藏完整顶部栏、下滑恢复，鼠标滚轮也可操作；隐藏时右上角保留小型恢复按钮。普通模式不自动隐藏。沉浸模式无法强制隐藏系统或浏览器导航栏。

顶部「安装」按钮会调用支持的浏览器安装提示，其他浏览器显示添加到主屏幕的操作说明。PWA 使用独立窗口（standalone），适配手机刘海和底部安全区，安装能力取决于浏览器及访问地址（通常需 HTTPS 或 localhost）。部分手机 Edge 可能只创建普通网页快捷方式，可尝试 Android Chrome 或 iOS Safari。不缓存论文数据，不提供离线编辑，仍需连接服务器。部署更新后如 manifest 或图标路由尚未生效，需重启服务。

### 网络服务与账号

管理服务与本地 CLI 使用固定管理员身份，无需登录。设置中的「网络服务」管理两个监听端口与服务状态；管理服务和协作服务均固定监听 127.0.0.1。直接访问管理服务或经独立代理访问管理服务的权限完全一致，可配置端口和停止服务。修改管理监听设置后重启生效；协作服务默认关闭，修改协作设置即时生效。反向代理独立配置，管理端口只可转发到受信任的访问范围，不可公开。设置中的「账号管理」管理管理员名称、协作账号及密码。协作账号平等访问已共享文档；网页与 MCP 共用身份、并发保存和 Git 历史。公网登录后的右上角「AI 协作入口」提供一键复制邀请、实际访问地址对应的 MCP 地址、配置和可轮换的 Bearer 密钥。窄屏入口归入右上角更多菜单。

管理员在文档「分享」面板选择协作账号后可复制 AI 协作邀请。接收者将文本直接发给 Codex 等具备终端网络能力的 Agent，Agent 可登录并使用现有 MCP 接口，无需手动安装插件或更改全局配置。公网登录用户也可通过「AI 协作入口」复制含当前文档 ID 和 MCP 配置的邀请。邀请包含账号凭据，应仅发送给受信任的协作者；目标文档 ID 指定操作对象，授权范围仍由账号决定。匿名访问不提供 MCP。 邀请与 MCP 配置统一提供 `User-Agent: PaperEditer-Agent/1.0`，Agent 的登录、账号查询及 JSON-RPC 请求均使用该客户端标识。

文本配置为用户数据目录下的 `collaboration.json`，服务启动时读取：

```json
{"enabled": false, "port": 8766, "publicUrl": "", "adminName": "管理员", "anonymousEnabled": false}
```

外部访问地址用于分享登录信息，手动填写优先，留空时使用最近一次有效同源 HTTPS 页面访问自动记录的地址。未识别地址不影响协作服务或账号创建。反向代理使用 `http://127.0.0.1:<port>`，子路径部署时保持请求 Host 和路径，例如 `/paperediter/`；网页、API、MCP、静态资源及会话 Cookie 自动适配请求路径。MCP 地址由当前访问地址加 `/mcp`。密码至少八个字符，账号凭据、会话及个人阅读状态保存在用户数据目录下的 SQLite 数据库，不进入文档或 Git 历史。管理员直接编辑账号与密码，修改后保存，随机生成按钮位于密码框旁；每个账号均可随时复制已保存的网址、用户名和密码，未识别网址时仅复制用户名和密码。密码默认遮盖，校验仍使用 PBKDF2 哈希；另以 AES-256-GCM 加密保存可复制的密码副本，密钥独立存放在同一用户配置目录的 `credentials.key`。旧账号的哈希不能反解，首次成功登录或管理员保存密码后自动补齐可复制副本，不重置原密码。普通账号列表及协作/MCP 接口不返回密码，只有管理入口的显式凭据接口返回密码。备份和访问控制须同时保护账号数据库与密钥文件。

匿名访问默认关闭。开启「允许匿名查看及批注」后，访客可查看及切换所有已共享文档，登录浮层显示访客当前文档，关闭浮层进入查看模式；首页关闭浮层直接打开文档列表。文档顶部「分享」复制文档公网链接，本地管理员可选择启用的协作账号附上登录信息。自动识别地址使用最近一次有效公网 HTTPS 访问，手动地址优先。访客可创建、修改自己的批注，不能修改正文或他人批注、删除内容、访问历史与回收站、使用 MCP 或管理功能。匿名批注使用独立浏览器会话身份写入文档和 Git 历史。旧的单文档匿名配置升级时默认关闭，管理员需明确开启新的共享范围。

「分享」弹窗提供文档共享开关。升级时已有登记文档为已共享，新文档默认未共享；复制分享信息或 AI 协作邀请时自动开启共享。已共享文档在本地文档列表显示共享标记。关闭时若有公网尚未同步的修改，先选择合并（有冲突时逐项选择）或丢弃；随后撤销公网访问，移除公网副本及其独立历史，本体和内网历史保留。重新开启共享从当前本体建立新副本。

CLI 使用已发现的本地管理服务，输出 JSON；创建和重置账号默认生成随机密码，也可通过 UTF-8 标准输入指定密码。

```sh
paperedit service status
paperedit service config --collab-enabled true --collab-port 18866 --public-url auto
paperedit service config --admin-port 8191 --restart
paperedit service config --anonymous-enabled true
paperedit service config --anonymous-enabled false
paperedit service restart
paperedit account list
paperedit account credentials ACCOUNT_ID
paperedit account create NAME
paperedit account rename ACCOUNT_ID NEW_NAME
paperedit account reset-password ACCOUNT_ID
paperedit account disable ACCOUNT_ID
paperedit account enable ACCOUNT_ID
paperedit account admin-name NAME
```

公网编辑器和 MCP 均不提供 PDF、LaTeX 或文档包的导入、导出及下载接口。管理员通过本地编辑器或 CLI 导出；包含公网修改的文档在 LaTeX 转换时检查数学命令白名单及公式结构。详见根目录安全说明。

工程索引按内容识别，旧 `.paper` 文件仍可打开。


## Local-first source application

The source application uses the default browser and runs a local
Python service in the background. Double-click `start_local.pyw` on Windows,
run `python local_runtime.py`, or use the installed `paperedit launch`.
For login/startup tasks use `paperedit launch --background`.
The service discovers a free port, remembers the last working port, and
advertises the actual port in its user-local runtime record. Use Settings >
Network services from a locally launched browser to choose automatic or fixed port.
A changed setting takes effect after saving all open documents, selecting
Settings > Network services > Exit or running `paperedit stop`, and launching again.
Reverse proxies are configured independently of the application.

Default user data: `%LOCALAPPDATA%/PaperEditer` on Windows,
`~/.local/share/PaperEditer` (or XDG_DATA_HOME) on Linux, and
`~/Library/Application Support/PaperEditer` on macOS.
Use `PAPEREDITER_USER_DIR` for a separate profile, especially in tests.
Settings, history, runtime record and logs live there. Existing documents
and external images retain their original absolute paths. Blank-path new
documents use the user data workspaces folder. No source checkout data is
published. `PAPEREDITER_HISTORY_DIR`, `PAPEREDITER_DATA_DIR`,
`PAPEREDITER_PORT` and `PAPEREDITER_URL` remain explicit overrides.

Before upgrading a legacy source installation, **stop its service and
offline CLI writers**, then run `python local_runtime.py --migrate-legacy`
from the original checkout. This copies the legacy settings, central history
and optional legacy directory data to a new profile, never deletes originals
or merges into an existing profile. Do not resume the legacy service after
migration; retain its files as a rollback snapshot. Launch from the same
checkout after migration. Git >= 2.28 is reused if available; otherwise the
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

The developer entry is `start_local.pyw` (create a shortcut named PaperEditer Dev).
The release entry is `PaperEditer.exe`. Both use the same default user profile,
runtime discovery and OS service lock; only one background service runs per
profile. On Windows its executable name is PaperEditer.exe in both modes.
The CLI works without the service for document operations. Set
PAPEREDITER_USER_DIR to an isolated directory for tests. Exit from Settings >
Service or use paperedit stop before switching which implementation runs.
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
data directory on uninstall, and ships paperedit.exe in the installation
directory. It does not change PATH or Tailscale configuration. The unsigned
trial installer may trigger Windows SmartScreen.

编辑型 Diff 中，批注变化在原批注标签上标记；打开当前批注浮窗即可查看红绿差异并直接编辑，与正文共用实时新增着色和停笔后的删除投影。未修改批注也支持直接输入并显示差异。已删除的批注使用单独的紧凑标签打开只读历史内容，历史版本的批注仍然只读。正文和历史差异导航计数预留当前总数对应的最大显示宽度，避免选中差异时工具栏换行导致正文和批注点击目标移动。

关闭当前批注浮窗后，上一处／下一处从正文批注锚点继续定位；从批注一览返回正文时恢复原页的逻辑光标位置，正文重新渲染后仍可按当前位置导航。

文档标题与文件路径独立，CLI 通过 `paperedit edit --file changes.json` 提交 `{ "op": "rename-document", "title": "新标题" }` 操作（同样需要 revision）；`paperedit status` 返回标题。未设置标题时显示文件名去掉 .json。

`read` 默认在 `value` 之外返回 `annotations` 数组，按正文位置排列，含批注 ID、类型、完整 Markdown 正文和定位信息。段落返回相交的范围批注及段内位置批注；对象返回范围批注和对象绑定批注（图组含子图绑定）；章节及批注正文返回自身范围内的批注，包含标题绑定和自由放置批注。文字批注的 `start`、`end` 是所属节点原始正文中包含锚点的 Unicode 字符偏移（左闭右开），`anchor` 为范围内文字。历史读取使用所选快照。无批注返回空数组。CLI 与 MCP 行为一致。

公式右键菜单提供「复制为 MathML」，将完整公式或公式内选区转换为带 MathML 命名空间的 XML，写入系统剪贴板；普通复制仍采用 PE 公式格式。

### Annotation recycle bin

Annotations are soft-deleted in place by setting `deletedAt` on their original `blocks` node. Anchors and bindings remain in the document; ordinary annotation views and CLI/MCP reads omit deleted annotations. The recycle bin supports restore (remove the timestamp) and permanent deletion from the current version (remove the node and references). Legacy `trash` records are retired on opening a writable document, after recording its previous state in Git; the v3 API retains only an empty array for protocol compatibility. No historical Git commits are rewritten. CLI/MCP edit operations `restore-annotation` and `purge-annotation` take the annotation ID. Collaboration snapshots preserve the deletion marker; portable document bundles omit deleted annotations. Git history is unchanged.
