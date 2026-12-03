# 生成图变更

<!-- phase:graph-structure-plan -->
## 图结构规划

当前入库子阶段 `graph_structure_plan`。职责：决定复用、创建、编辑或归档哪些图身份，返回候选修改及其依据。

本次可用 Skill ID：`ingestion-graph-structure-plan`。
<!-- /phase:graph-structure-plan -->

<!-- phase:graph-capacity-rewrite -->
## 图容量重写

当前入库子阶段 `graph_capacity_rewrite`。职责：只重写容量检查指出的热点候选结构，保留其上下文与历史回查路径。

本次可用 Skill ID：`ingestion-graph-capacity-rewrite`。
<!-- /phase:graph-capacity-rewrite -->

<!-- phase:graph-spacetime-settlement -->
## 图时空结算

当前入库子阶段 `graph_spacetime_settlement`。职责：绑定场景、时间断言和修改生效情况，保留历史回查路径。

本次可用 Skill ID：`ingestion-graph-spacetime-settlement`。
<!-- /phase:graph-spacetime-settlement -->

<!-- phase:graph-retrieval-design -->
## 图检索设计

当前入库子阶段 `graph_retrieval_design`。职责：建立事实精确键、选择性检索和原文返回投影。

本次可用 Skill ID：`ingestion-graph-retrieval-design`。
<!-- /phase:graph-retrieval-design -->
