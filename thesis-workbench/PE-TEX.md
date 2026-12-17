# PeTeX 文档编写规范

本规范仅约定 PeTeX 文档的读写方式和源码格式。论文内容、术语及写作风格由文档所属项目决定。

## 工作流程

1. 阅读文档项目自身的 `AGENTS.md`。
2. 以项目 `main.tex` 和它引用的章节、批注、图件、参考文献为权威源。可直接编辑文件，也可通过 CLI 编辑管理员网页的实时文档。用章节号定位时先运行 `petex outline`，不要从文件名猜章节号。不要修改 PaperEditer 软件源码、服务配置或运行数据来编辑论文。
3. 直接编辑文件后在项目根目录运行 `petex check`，修正全部报错，再检查 Git diff、受影响引用及批注。检查通过后提交自己的修改。`check` 不写文件、不修改 Git、不编译 PDF。
4. 保留原有稳定 ID、批注与图表结构，不重写无关文件。文件编码为 UTF-8（无 BOM），原生 TeX 源使用 LF 换行，保留有意义的空行。
5. 使用文档目录自己的 Git 仓库；暂存自己的修改后独立提交。GUI 也会自动保存和提交；已有暂存修改时暂缓 GUI 历史提交。长时间并行编辑用独立 worktree，不覆盖他人改动。
6. 使用 `petex sync` 查询和处理同步冲突，保留双方有效修改。

## 在线读写

在已登记的原项目根目录运行，也可用 `--project 目录` 或 `--doc 文档ID` 明确指定。在线命令访问本机管理员网页的同一份内存文档。用 `--json` 获取结构化结果，读取时留存完整的 `revision`。直接编辑原项目文件时用 `petex outline --offline` 查看磁盘目录。未登记或服务未启动时，普通目录可回退到磁盘，编辑不会回退。

- `petex outline --depth 2` 查看前两级目录。`petex outline 2.1` 按正文顺序列出该节及下级对象。可用 `--objects`、`--equations`、`--figures`、`--tables`。
- `petex read 2.1 --recursive` 读取整节及下级。`petex read ID1 ID2 --context 2 --refs` 查看对象、邻文、关联批注及反向引用。`--raw` 只返回单个对象正文。编辑使用返回的 `body` 表示法，保留对象边界和引用标记，不要填入整份 TeX 文件或显示摘要。
- `petex search 关键词 --section 2` 查找相关对象。`petex search --refs ID` 查看直接引用。`petex notes` 列出全部有效批注，`--section 2 --context 1` 限定章节并附邻文，`--brief` 省略关联正文。批注按普通正文编辑，保留原文和此前讨论。
- `petex edit 稳定ID --body "新正文" --revision 读取版本 -m "补充低频近似的适用条件"` 修改单个对象。先检查关联批注及引用。版本冲突时重新阅读并合并，禁止只换版本强行覆盖。
- 每次编辑必须用 `-m` 或文件内的 `message` 填写单行中文标题，写明修改对象与实际变化。每次产生修改的调用对应一条独立 AI 历史记录。将同一任务的相关操作合并到一个批次。
- `petex edit --file 操作.json` 原子提交一批修改。文件为 UTF-8，支持 `update`、`replace`（唯一匹配）、`insert`（段落或对象前后，`side` 为 `before` 或 `after`）、`create`（章节或批注）、`move`（章节或批注）、`bind`、`delete`、`rename-document`。

```json
{"revision":"读取版本","message":"补充低频近似假设并回复批注","operations":[{"op":"replace","id":"段落ID","old":"原文","body":"新正文"},{"op":"update","id":"批注ID","body":"AI：已补充低频近似假设。\n原批注全文"}]}
```

成功表示内存接受了修改。用 `petex read 稳定ID --json` 复核正文与 `sourcePending`、`sourceError`、`historyPending`、`syncStatus`。后台负责管理员副本的落盘、提交与同步，无需对同一修改再手工写原项目。不要把内存确认当作已经落盘或同步完成。

## 模板

运行 `petex template` 获取用户模板目录的绝对路径。每个子目录是一个普通 PeTeX 项目，自定义模板和论文共用 `petex check`。新建项目复制模板的源码及图件，不复制 Git 历史、文档 ID 或私有元数据。

自定义 `main.tex` 使用以下管理区域（标题层级按模板声明）：

```latex
% PE-headings: section,subsection,subsubsection,paragraph,subparagraph
\title{Example}
\maketitle
% PE-layout: stable-v1
\input{sections/sec-example.tex}
% PE-end-body
```

导言区和末尾排版源码由模板维护，编辑器更新上述管理区内的标题和章节列表。交大博论模板使用 `main.tex` 的 `\title{...}` 作为中文题目；`template/cover.tex` 中独立的 `\sjtusetup{info={...}}` 记录英文题目及封面属性，属性值使用单行花括号参数，支持 en/title、中英文作者、导师、专业、院系、学位、学号和 date。日期使用 YYYY-MM 或 YYYY-MM-DD，省略时由模板采用默认编译日期。GUI 直接编辑这些源码字段，保留其他模板代码。保留 PeTeX 结构宏和 figure-layout.tex。使用已安装的 LaTeX 文档类和宏包，或将项目自有的 UTF-8 排版源码（.cls、.sty、.tex 等）放入 `template/`，在 main.tex 中使用项目相对路径引用。

## 项目结构

| 文件 | 职责 |
| --- | --- |
| `main.tex` | 模板入口、文档标题、按阅读顺序展开的章节 `\input` 列表 |
| `sections/` | 按稳定 ID 命名的扁平章节 TeX 文件，每章一份 |
| `annotations/` | 每条批注一份独立 TeX 文件，不参与论文 PDF 正文 |
| `metadata/document.tex` | 文档 ID、模式及全局元数据 |
| `metadata/sec-*.tex` | 章节 ID 对应元数据，每节必须存在 |
| `metadata/note-*.tex` | 批注段落元数据（存在时保留） |
| `figures/` | PNG、JPEG、GIF、WebP 图片资源 |
| `refs.bib` | BibTeX 文献库 |
| `figure-layout.tex` | 项目模板使用的排版宏定义 |

保留现有模板、`figure-layout.tex`、文档 ID 和已有元数据。不得把绝对图片路径、机器私有信息或另一个 JSON 正文放进可移植源码。`.pe-local/` 和 `.git/` 由工具管理，不手工编辑。

## 章节与目录

Book 的一级标题是 `\chapter`，Article 的一级标题是 `\section`。下级使用相应的 `\section`、`\subsection`、`\subsubsection`、`\paragraph`、`\subparagraph`；不能跳级。无编号标题使用星号，例如 `\section*{致谢}`。

每个章节文件的第一条命令是标题，下一行必须紧接稳定标签，后续才是正文。例如 Book 的第一级：

```latex
\chapter{实验方法}
\label{sec-methods}
正文第一段。
```

ID 使用 1–160 个 ASCII 字符 `[A-Za-z0-9_.:-]`，文档内唯一。既有 ID 不随标题、位置或编号改变。新章节建议用 `sec-` 加 UUID，不使用当前章节编号作为身份。

章节顺序和父子关系由 `main.tex` 的输入顺序与标题级别共同决定，编号按大纲动态计算。使用 `petex outline` 查看当前编号、标题、路径；无编号章节显示 `-`，`petex outline --json` 还输出 ID、层级及父节点。两个命令均只读。

新建、删除、移动和重命名章节时，同时维护：

- 章节源文件的标题和稳定标签，标题命令决定层级；
- `main.tex` 中的 `\input{sections/sec-<encoded-id>.tex}` 列表。路径相对项目根目录、使用 `/`、每个 `\input` 单独一行；不在章节文件内嵌套 `\input`；
- `metadata/sec-<encoded-id>.tex`。新章节创建对应文件（无额外元数据时为空）；保留已存在的段落 ID、指纹和其他有效元数据。不写章节顺序 `order` 或派生 Markdown 路径 `file`。ID 文件名编码规则：小写 ASCII 字母、数字、连字符和点原样，其余字符用下划线加两位小写十六进制 ASCII 编码。例如 `sec:c03` 对应 `sections/sec-sec_3ac03.tex` 和 `metadata/sec-sec_3ac03.tex`；
- 批注所有者、正文锚点和引用。移除有绑定的对象前先检查关联；不能遗留悬空批注父节点。删除章节移除不再使用的章节元数据；不要为了重排章节而重新生成已有 ID。

`% PE-layout: stable-v1` 标记的项目采用稳定 ID 路径。修改标题、移动章节或调整层级不改变文件路径；变更顺序只调整主文件的引用顺序。现有编号目录由 PE 在保存时迁移，迁移前使用 outline 输出的实际路径，不自行批量改名。

例如：

```text
sections/sec-intro.tex
sections/sec-background.tex
sections/sec-methods.tex
```

## 正文、公式、引用

正文及批注正文使用普通文本、空行、`\textbf{...}`、`\emph{...}` 和原生数学公式。不要在正文插入普通 LaTeX 注释、任意宏、列表环境、额外 `\section` 或不受支持的布局命令。

数学模式外的字面特殊字符必须转义：`\%`、`\&`、`\#`、`\_`、`\$`、`\{`、`\}`、`\textbackslash{}`、`\textasciitilde{}`、`\textasciicircum{}`。例如批注中的 `4.81%` 应写成 `4.81\%`。数学模式内部遵循 LaTeX 数学语法。

行内公式使用 `$...$` 或 `\(...\)`。独立公式使用固定结构，首行环境、第二行稳定 ID，表达式和结束环境各自独立行：

```latex
\begin{equation}
\label{eq-energy}
E=mc^2
\end{equation}
```

不编号的独立公式使用 `equation*` 和 `\PEid{eq-unique-id}`，仍保留稳定 ID。多行公式在公式内部使用 `aligned` 等数学环境。

章节、图、表和子图引用用 `\ref{稳定ID}`，公式用 `\eqref{稳定ID}`，文献用 `\cite{bibkey}` 并在 `refs.bib` 中保留对应条目。不手工写死自动编号，不重新分配既有引用 ID。

## 符号表与对齐释义

符号表是正文中的普通无编号章节，主符号、上标、下标等可用普通下级标题分组。每个条目为一个普通段落：左列为一个行内公式，右列为释义、单位及其他普通正文。例如：

```latex
\chapter*{主要符号表}
\label{sec-symbols}
\noindent\makebox[.25\linewidth][l]{$A$}\parbox[t]{.75\linewidth}{面积，$\mathrm{m^2}$。}

\noindent\makebox[.25\linewidth][l]{$\rho$}\parbox[t]{.75\linewidth}{密度，$\mathrm{kg/m^3}$。}
```

Article 模板使用 `\section*`。条目之间保留空行；符号与释义各自复用行内公式、正文及批注锚点，不需要条目 ID、表格对象、额外宏包或独立符号数据文件。标准 LaTeX `makebox` 与 `parbox` 负责 PDF 两列排版。GUI 将其投影为普通段落，首个公式后的 em space（U+2003）为对齐分隔符；不要用该分隔符表达普通正文中的其他含义。自定义模板与内置 Article/Book 模板使用同一格式。`petex check` 检查条目结构；符号完整性由文档项目编写规则负责。

## 图件与表格

图和表具有 PeTeX 编辑语义，不能仅用裸 `figure`、`tabular` 或 `longtable` 替换。

- 图使用 `\PEfigure{题注}{标签}{内容}`，图内保留 `\PEfigurerow{...}`、`\PEimage{alt}{布局元数据}{元数据存在标记}{图像布局}`、`\PEfigshape{形状}`、子图标签、`\PEsubcaption{...}` 和 `\PEfignote{...}`。空图是合法编辑状态，保留图题、标签、编号及 `\PEfigshape`，无图像时不生成 `\includegraphics`。`\includegraphics` 路径形如 `figures/diagram.png`。沿用当前文件或 GUI 创建的同类图件结构，不自行简化宏。图文件名使用 ASCII 字母、数字、点、连字符或下划线。添加图片后保留实体文件；GUI 会发现 `figures/` 中的新资源。
- 表使用 `\begin{PEtable}`、`\PEtablemeta{表头行数}{宽度}{样式}{单元格ID顺序}`、`\PErow{行ID}{高度}`、`\PEcol{列ID}{宽度}`、带题注和标签的原生 `longtable` 以及 `\PEcell{ID}{行}{列}{跨行数}{跨列数}{水平对齐}{垂直对齐}{边线}{内容}`，最后 `\end{PEtable}`。保留行、列、单元格 ID 和布局；增删行列时同步调整单元格序号、跨行跨列及 ID 顺序。单元格内换行用 `\PEcellbreak{}`，表注用 `\PEtablenote{...}`。新增复杂图表可先通过 GUI 生成可验证的同类结构。无竖线时列内容宽度按版心占比扣除两侧的 `\tabcolsep`；含竖线时每列另留 2 pt，跨列按所跨列数累计。

## 批注

批注文件名为 `annotations/note-<encoded-id>.tex`，使用与章节相同的 ID 编码规则。头部记录身份、父批注、顺序和级别，空父批注用 `{}`；偏移未设定用 `{-}{-}`；`\PEbody{}` 后才是普通正文。例如一个文字范围批注：

```latex
\PEannotation{note-example}{}{0}{1}
\PElegacyfield{file}{blocks/note-example.md}
\PEtextplacement{sec-methods}{-}{-}
\PEbody{}
这里需要补充数据来源。
```

对应章节或批注正文中使用 `\PEanchor{note-example}被批注的文字\PEendanchor{note-example}`；位置批注只用 `\PEanchor`。移动带批注的正文要一起维护锚点和所有者。修改批注正文只编辑 `\PEbody{}` 之后的内容，保留原身份、归属、偏移和作者信息。

### 批注定位与章节归属

批注文件独立于章节文件，通过稳定 ID 与正文建立关联。`\PEannotation` 的父批注 ID、顺序和级别描述批注树；正文归属由实际放置位置确定。每条批注最多有一个实际放置位置，也可以尚未放置。三种放置方式为：

- 文字绑定：`\PEtextplacement{所有者ID}{偏移X}{偏移Y}` 记录文字所在章节或批注的 ID 及偏移；实际文字范围或位置由所有者正文中的 `\PEanchor{批注ID}` 和可选的 `\PEendanchor{批注ID}` 确定。
- 对象绑定：`\PEobjectplacement{对象ID}{偏移X}{偏移Y}` 的首参数为被绑定对象的稳定 ID。目标可以是章节、图、子图、独立公式或表等对象。对象所属章节由其在章节源码中的位置确定；对象 ID 来自对应的 `\label`、`\PEid`，子图还保存在 `\PEimage` 的布局元数据 `wb-id:子图ID` 中。
- 自由位置绑定使用 `\PEfreeplacement{放置ID}{页面}{X}{Y}{偏移X}{偏移Y}`。首参数标识这条放置记录。第二个参数填章节 ID、批注 ID 或全文页面标记 `@document`。全文自由批注的坐标相对于全文页面，`@document` 专用于这个参数。

指定章节及其下级章节的关联批注集合，包括这些章节正文中的文字锚点所指批注、绑定这些章节自身或其内部对象 ID 的批注，以及页面 ID 指向这些章节的自由位置批注。批注正文也可以包含文字锚点、对象及自由位置关联；其内部关联按相同机制解析。父批注关系本身不是放置记录。文件首行带 `\PEdeleted` 的批注属于回收站，不计入当前有效批注集合。

其他批注头部宏：

- `\PEauthor{created或modified}{账号ID}{姓名}`：创建和修改归属；两种记录成对保留。
- `\PEfloatsize{宽度}{高度}`：批注浮窗尺寸，正整数 CSS 像素。
- `\PEdeleted{时间戳}`：放在文件首行，软删除标记；恢复时移除该行。保留原锚点和对象。
- `\PEemptyplacement{objectBindings或freePlacements}`：保留明确的空放置集合；`\PElegacyfield{file}{blocks/note-example.md}`：批注的唯一 GUI 逻辑路径，不创建实际 Markdown 文件；其他已有来源元数据保留。

## 检查与提交

`petex check main.tex` 对磁盘源码执行格式、章节和批注解析、元数据与完整文档结构检查。返回 0 才表示检查通过；错误返回 1，并给出文件和可定位时的行号。该命令不替代 PDF 编译、文献与交叉引用核对或学术内容审阅。检查失败时直接修复对应源码，不更改 PE 程序绕过检查。
