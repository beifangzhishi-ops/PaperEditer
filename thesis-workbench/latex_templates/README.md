# PaperEditer LaTeX 模板

内置模板仅包含排版入口和 JSON 映射，不包含真实论文、个人信息、参考文献库或私人路径。

| 模板 ID | 文档类 | 版式 | 一级标题 | 文献样式 |
|---|---|---|---|---|
| article | 标准 LaTeX article | A4、11pt、单栏、25mm 页边距，支持中英文 | section | 数字顺序编码 |
| sjtu-doctor | SJTUTeX 的 sjtuthesis（type=doctor） | 交大博士学位论文类定义的封面、目录、章标题和版心 | chapter | GB/T 7714—2015 |

Article 是通用学术论文排版，不指定期刊。交大模板依赖 [SJTUTeX](https://ctan.org/pkg/sjtutex)，遵循 LPPL 1.3c；参阅 [上游项目](https://github.com/sjtug/SJTUThesis) 和 TeX Live 中的 sjtutex 文档。PaperEditer 自有入口和转换代码使用仓库 AGPL-3.0-only 许可，不复制或修改第三方文档类。

## 安装

发行版与源码版均内置这两个模板。导出 LaTeX 压缩包不需要安装编译器。导出 PDF 需要 [TeX Live](https://tug.org/texlive/)，确保 latexmk、xelatex、biber、xdvipdfmx、kpsewhich 在运行 PaperEditer 的进程 PATH 中。推荐安装完整 TeX Live；精简安装可按需安装以下宏包：

```sh
tlmgr install latexmk collection-latexrecommended collection-latexextra collection-langchinese collection-fontsrecommended newtx biblatex biber biblatex-gb7714-2015 sjtutex
```

使用 TeX Live 同年度仓库安装；如果管理器要求自更新，执行 tlmgr update --self 后重试。安装后重启 PaperEditer。通过 kpsewhich article.cls、kpsewhich sjtuthesis.cls 检查文档类。

## 网页使用

1. 打开文档，选择右上「导出」中的 LaTeX 模板。
2. 展开「文档映射（JSON）」，填写 metadata 必填项，按实际目录节点 ID 配置 placements。默认正文全部参与导出。
3. 选择 PDF 或 LaTeX 包。后台任务固定已保存正文版本与该次映射。成功后下载；取消或失败保留上一版。
4. 提交导出时，服务端按文档保存选中的模板及其 JSON 映射；换浏览器、重启服务和 CLI 均可使用已保存配置。正文文件、协作文档包与正文历史不包含映射。

新文档默认选择 Article；每份文档记住上次提交导出时选择的模板。切换模板不会修改正文。

## 文档级映射

保存以下示例为 UTF-8 JSON。字段值和节点 ID 均为虚构示例，实际 ID 从 CLI 的 list --space thesis 返回值获取。未映射的所有目录节点均进入 body；特殊位置按正文顺序输出，映射的是精确节点 ID，不隐式移动子树。特殊位置的标题由模板产生，正文节点仍保留正文标题。

Article 示例：

```json
{
  "metadata": {
    "title": "Example research article",
    "author": "Example Author",
    "date": ""
  },
  "placements": {
    "abstract": ["demo-abstract"],
    "acknowledgements": ["demo-ack"]
  },
  "headings": ["section", "subsection", "subsubsection", "paragraph", "subparagraph"]
}
```

交大博士示例：

```json
{
  "metadata": {
    "title": "示例研究",
    "title_en": "Example research",
    "author": "示例作者",
    "author_en": "Example Author",
    "supervisor": "示例导师",
    "supervisor_en": "Example Supervisor",
    "student_id": "0000000000",
    "major": "示例专业",
    "major_en": "Example Major",
    "department": "示例学院",
    "department_en": "Example Department",
    "degree": "工学博士",
    "degree_en": "Doctor of Engineering"
  },
  "placements": {
    "abstract_zh": ["demo-abstract-zh"],
    "abstract_en": ["demo-abstract-en"],
    "acknowledgements": ["demo-ack"],
    "achievements": [],
    "resume": []
  },
  "headings": ["chapter", "section", "subsection", "subsubsection", "paragraph"]
}
```

关键词直接写在已映射的摘要正文最后一段，使用 `关键词：示例，研究` 或 `Keywords: example, research`。上交模板将其转为原生中英文关键词，Article 在摘要末尾排版。

metadata 的可用字段和 required 列表由各模板 mapping.json 定义。未提供 headings 时使用模板默认值。placements 可省略或为空，未知节点、重复分配、未知字段、超过支持层级和缺失必填信息都会拒绝导出。节点 ID 与交叉引用使用相同稳定标识；不根据中文标题猜测摘要或致谢。

CLI 与网页共享同一转换和后台任务：

```sh
paperedit list --space thesis
paperedit export latex --template article --mapping mapping.json --wait --output article.zip
paperedit export pdf --template sjtu-doctor --mapping mapping.json --wait --output dissertation.pdf
```

使用 --workspace 指定其他已登记文档。省略 --template 和 --mapping 时使用文档已保存的模板和映射。映射文件属于用户私有配置，不应提交到公开模板仓库。

## 模板级映射与生成物

模板目录中的 main.tex 是独立 LaTeX 入口；mapping.json 定义 ID、版本、标题命令、元数据对应字段、正文位置和依赖。通用转换核心 latex_provider.py 负责生成 metadata.tex、body.tex、特殊位置文件、refs.bib 和 figures/。当前内置模板列表固定为 article 和 sjtu-doctor；任意第三方 TeX 工程的导入管理器尚未实现。

| PaperEditer 内容 | LaTeX |
|---|---|
| 标题层级 | headings 中对应命令与稳定 label |
| 段落 | 转义文本、行内数学、粗体和斜体 |
| 独立公式 | equation / equation* |
| 图片对象 | figure、subfigure、includegraphics；按原图行、相对宽度居中 |
| 表格 | longtable、booktabs、multirow，保留结构化单元格合并及边框；矩形 Markdown 表格仅在导出时转换 |
| 交叉引用 | ref、eqref |
| 文献引用 | cite、登记的 BibTeX 来源 |
| 批注 | 不进入正式正文 |

同一图对象优先合并各行子图为一个浮动体，按模板实际排版的行与图题高度判断是否超过版心；超出单页高度时按行拆分为续图，子图编号连续，主图只进入一次插图目录。普通图组在正文页浮动，为正文预留约 20% 版心高度；超出混排容量的图组允许独立图页，章节结束时排出待排图组。超高图像按版心高度等比例缩放。未解析的对象、无法读取的资源和缺失文献键报错；悬空交叉引用作为导出警告。普通文字按文本处理；公式保留数学 TeX 语法。特殊原生 TeX 环境可以在导出后的 TeX 工程中调整。

LaTeX ZIP 包含完整生成的 TeX、文献与当前图片，以及 BUILD.txt。解压至新目录后按 BUILD.txt 中的 latexmk 命令编译，编译依赖由本机 TeX Live 提供。PDF 导出使用私有用户目录中的文档及模板独立编译缓存，按内容哈希复用图片，latexmk 按依赖变化决定编译轮次；失败或取消后的未完成缓存在下次导出时重建。

内置 PDF 编译禁用 shell escape，并设置受限 TeX 文件读取和写入选项。只编译可信文档与 BibTeX 资源；TeX 编译不是操作系统级隔离沙箱。网页不能指定可执行命令或外部模板路径。

## 可选映射字段

- `references`：JSON 对象，键为正文引用使用的标识符，值为当前实际生成的对象 ID。导出时将 ref/eqref 转到目标；目标不存在或试图覆盖现存标签时拒绝导出。
- 交大模板的 `placements.nomenclature` 可以指定符号表所在目录节点；也可使用独立的 `symbols` 对象（`label`、`rows`、可选 `note`）。rows 为两列数组，首行表头，其余行为符号和释义。单元格支持行内数学及正文格式，长表自动分页。
