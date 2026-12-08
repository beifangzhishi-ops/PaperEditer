# PaperEditer：工作台开发规则

遵循上级 `AGENTS.md`。开发架构与运行说明见 [PE-TEX-DEVELOPMENT.md](PE-TEX-DEVELOPMENT.md)。

`PE-TEX.md` 是唯一的固定源码格式规范，`petex rules` 输出它及当前 PeTeX 配置中的全局 AI 编写行为规则。GUI 设置仅编辑行为规则，不修改固定格式规范。`petex check` 复用 GUI 的解析与校验核心，只读检查，不提供文档编辑、历史或自动修复命令。调整源码格式时同步更新编写规范和专项测试；不要把开发、部署或测试指令加入编写规范。论文内容与术语规则由文档所属项目维护。
