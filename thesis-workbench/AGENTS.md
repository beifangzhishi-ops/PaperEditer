# PaperEditer：工作台开发规则

遵循上级 `AGENTS.md`。开发架构与运行说明见 [PE-TEX-DEVELOPMENT.md](PE-TEX-DEVELOPMENT.md)。

`PE-TEX.md` 是唯一的文档编写规范，`petex rules` 原样输出它。`petex check` 复用 GUI 的解析与校验核心，只读检查，不提供文档编辑、历史或自动修复命令。调整源码格式时同步更新编写规范和专项测试；不要把开发、部署或测试指令加入编写规范。论文内容与术语规则由文档所属项目维护。
