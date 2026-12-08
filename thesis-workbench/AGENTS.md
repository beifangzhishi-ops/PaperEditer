# PaperEditer：Agent 读写约定

## PeTeX 文档（main.tex）

Agent 直接读取和修改项目内的 TeX、图片及其他项目文件，遵循 [PeTeX 规范](PE-TEX.md)，使用标准 Git 命令维护历史，不使用 PE CLI 编辑 PeTeX。GUI 自动保存会提交项目中未忽略的变更；已有暂存变更时 GUI 保存正文但暂缓记录历史。需要独立提交时先暂存自己的修改；长时间并行编辑使用独立 Git worktree，避免同时覆盖同一源文件。

## 旧 JSON 文档

旧 JSON 文档的 CLI/API 读写约定见 [legacy-json 分支](https://github.com/beifangzhishi-ops/PaperEditer/blob/legacy-json/thesis-workbench/AGENTS.md)。

具体文档的术语和写作要求由其所属项目规则承担。
