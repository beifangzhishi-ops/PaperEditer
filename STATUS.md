# PeTeX 架构审查

**原项目的 TeX 决定文档内容和结构。Agent 直接改源码，PaperEditer 负责解释修改、维护身份、生成视图并安全写回。** 验收时先用普通文件编辑器改 TeX，再从命令行、网页和历史读取同一版本。新增一段文字不应要求作者了解编辑器的内部表示。

当前开发版使用 PeTeX 1，固定格式见 [编写规范](thesis-workbench/PE-TEX.md)，运行配置和事务机制见 [后端开发说明](thesis-workbench/PE-TEX-DEVELOPMENT.md)。新项目使用独立模板目录。打开项目和历史快照前，解码器核对 `metadata/document.tex` 的格式声明。已有项目和历史原样保留，迁移待单独决定。

## 一次源码修改经过哪里

```text
Agent 编辑原项目 ── 只读检查 ── Git 提交 ──────────┐
                                                  │
本机网页 ── 服务内存 ── 账户 TeX ── 账户 Git ─────┤ 原项目 Git
                                                  │ 按提交合并
公网网页 ── 隔离账户 ── 便携投影 ── 可信端构造提交 ─┘
```

1. **定位。** [petex.py](thesis-workbench/petex.py) 的 `project_outline` 读取入口、文档格式声明、各节前两行和编号规则。`outline --offline` 可查看原项目未提交的改动。[petex_live.py](thesis-workbench/petex_live.py) 的在线查询读取管理员账户当前内存版本。两个入口看到的提交和未保存内容可能不同。
2. **解析。** [TexStorage](thesis-workbench/tex_storage.py) 收集受管文件和图片清单。[tex_snapshot.py](thesis-workbench/tex_snapshot.py) 组装项目，[pe_tex_parser.py](thesis-workbench/pe_tex_parser.py) 扫描语法和源码范围，[tex_document.py](thesis-workbench/tex_document.py) 把正文转换为网页可用的文本和对象。公式内部保留 TeX。编辑器支持的命令和环境有明确范围。
3. **检查。** `petex check` 调用同一解码器和 [document_core.py](thesis-workbench/document_core.py) 的文档校验，另查换行、元数据语法、标签唯一性、交叉引用、批注目标与章节图片引用。成功结果按校验器和输入内容缓存在私有配置中。缓存命中只复用已做过的检查。
4. **提交与接收。** Agent 提交原项目。对已登记项目，`sync --project` 处理本机账户已接收的改动、提交和合并。[git_replica.py](thesis-workbench/git_replica.py) 核对双方版本、工作区和就绪状态。[account_replicas.py](thesis-workbench/account_replicas.py) 的 `_adopt` 将账户磁盘版本发布到驻留文档。未提交的原项目修改归 Agent 管理。
5. **呈现。** [document-index.js](thesis-workbench/document-index.js) 建立目录、编号和引用目标，[visual.js](thesis-workbench/visual.js) 分解正文，[editor-sync.js](thesis-workbench/editor-sync.js) 接收版本并恢复定位，[review.js](thesis-workbench/review.js) 比较版本。浏览器草稿、服务内存、账户磁盘、账户提交、正本提交各有自己的进度。
6. **写回。** [Document](thesis-workbench/document.py) 按修订号和恢复令牌接收网页编辑。本机管理员快速路径先检查请求结构。后台比较保存基线、内存和当前磁盘，[merge.py](thesis-workbench/merge.py) 处理同一副本内的并发修改。存储层复用未变文件，核对待替换字节，用可回滚事务落盘。之后再处理 Git 历史和账户同步。

### 四个容易混淆的结果

| 结果 | 能确认什么 | 还要看什么 |
| --- | --- | --- |
| 原项目检查通过 | 该次磁盘输入通过现有检查 | 编译警告、参考文献与排版 |
| 本机账户 `synced` | 本次本地 Git 同步完成 | 驻留投影诊断、公网账户进度、浏览器未发送草稿 |
| 网页保存获确认 | 服务接收了对应内存版本 | `sourcePending`、`sourceError`、`historyPending` 与同步状态 |
| PDF 编译成功 | LaTeX 工具链处理了该次编译输入 | 输入版本、引用警告、编辑器解析和定位结果 |

本地 Git 可以交换编辑器暂时无法解析的源码。驻留文档遇到解析失败时可保留上次可读片段并返回 `projectionError`。这保障其他章节继续编辑。任何使用保留片段的查询都需要标明实际来源。相关行为见 [账户同步测试](thesis-workbench/test_account_replicas.py) 的 `test_resident_error_preserves_other_edits_and_recovers_after_git_sync`。

## PeTeX 1 的数据归属

| 信息 | 保存位置 | 读取和写回 |
| --- | --- | --- |
| 章节 | 入口引用、标题命令和标签 | 按顺序、层级和星号计算目录。普通章节无需属性文件 |
| 正文与批注段落 | 紧贴段落的 `% PE-paragraph: para-…` | 从正文解析范围，指纹在内存生成。未标记段落按所属节点、内容和同文出现次数产生定位 ID，编辑器写回该段时保存标记 |
| 文字批注 | 实际起止锚点和批注文件 | 锚点决定归属，文件保存正文、浮窗偏移、作者、批注树和软删除状态。对象与自由批注保留各自的绑定 |
| 图表 | 图题、标签、行布局、图件路径、表格行列与单元格 | 子图从标签读取 ID，单元格顺序从表格读取。表格结构验证覆盖关系 |
| 源码与视图 | TeX 文件和内存中的编辑器文本 | 复用未变文件。对已改文件，按段落身份和内容复用原文，保留未改的公式与图表片段 |
| 资源 | 项目图片和本机附件 | Git 保存图件字节。附件引用进入历史，原件保存在接收上传的本机工作树 |
| 历史和协作 | 项目 Git、账户 Git、可信端合并记录 | 当前源码、账户接收与历史读取使用同一解码器。公网仅传递受限投影和图件，可信端按共同提交合并 |
| 编译 | 已落盘的账户源码 | 复制同一版本的编译输入，交给模板与 LaTeX 工具链 |

## 持续验证

- [直接改稿和账户同步](thesis-workbench/test_account_replicas.py) 覆盖带 ID 的段落换序、插入普通正文、按图和段落查询、历史快照和只读重开。
- [命令行检查](thesis-workbench/test_petex.py) 覆盖缺失目标、重复定义、无属性文件的新章节、字面星号和格式拒绝。
- [源码编解码](thesis-workbench/test_tex_document.py) 与 [存储测试](thesis-workbench/test_tex_storage.py) 覆盖图表、编号、模板、恢复和增量写回。

## 待验证边界

- 未标记的相同段落在插入、移动和改写后可能改变临时 ID。跨版本定位使用显式标记。重复标记和孤立标记需要先处理诊断。
- 同一段内的局部修改仍会重新编码该段。验证字面标点与行内格式混排时的源码保真度。
- 自定义模板需要按 PeTeX 1 声明表格宏。学校模板的版式、编号、分页和引用需用对应新项目验收。
