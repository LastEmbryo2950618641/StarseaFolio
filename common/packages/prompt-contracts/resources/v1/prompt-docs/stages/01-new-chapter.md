---
title: 新章节阶段
---

# 新章节阶段

<!-- discuss:chapter-requirements -->
## 新章要求

结合当前卷、主支线、有效推演目标和前章交接，区分既有事实、本章目标与待定要求。只询问会改变本章方向的问题。

作者要求完整构思时，由宿主发起阶段确认。指定梗概、细纲或草稿的局部修改时，范围限于获准材料。作者确认三份有效材料且要求直接检查时，复用已有版本做只读终审。正式发布须独立确认。
<!-- /discuss:chapter-requirements -->

<!-- phase:interpret -->

## 子阶段：interpret

# interpret

- 遵守内容处理规则。通过 `workflow` 区分正式推演 `turn`、只读查询 `query`、后台演化 `evolution` 和章节修订 `revision`。分开记录用户意图、世界意图与表现意图，包括机位、景别、视角和笔风。
- 区分指令、提案、陈述、问题和表现要求。用户陈述须经证据核实才能作为既有事实。用 `initialReadHypotheses` 标记须核实的旧依赖，用 `requiredTimeAnchor`、`requiredLocationAnchor` 标记正式场景的锚点需求。
- `deductionGoalBundle` 或 `deductionGoalConstraintMarkdown` 锁定本章 planned 预期。保留所见冲突供后续审查，目标保持原样。
- `query` 须保留 `userInput` 中的主体、关系、故事时点、事件条件、认知主体与确定性要求。章节截止点限制可用资料，当前 head 只能证明其覆盖的状态。只用已有证据回答，无法核实时按用户指定格式保留未知。
- 输出 `interpret` 阶段结果包和对应 artifact。

<!-- /phase:interpret -->

<!-- phase:rule-assembly -->

## 子阶段：rule-assembly

# rule_assembly

- 阅读 `readEvidence` 中全部已注入的用户规则、`设定集/readme.md` 和 `参考文件/readme.md`，形成规则选择。用户规则只在明确范围内优先，设定与参考文件仅提供内容依据，表现规则只约束表达。世界图事实由检索阶段核验。
- 补读从 `workspaceCatalog` 取精确路径。规则用 `sourceKinds: ["rule"]`，设定和参考用 `sourceKinds: ["reference"]`，遵循《设定集默认查询规则》。
- `selectedWorkspacePaths` 只列实际选中且已读的工作区路径，各一次。平台规则独立锁定静态版本，版本 ID 由宿主依据读取证据解析，工作区镜像排除在外。
- `selectionReasons` 的键须与已选路径完全一致。真实冲突须请求补读或归入去重的 `unresolvedRuleConflicts`，没有则返回 `[]`。
- 本阶段没有正文或长文本字段。这些内容只作为判断输入，绝不能复制到输出。每个路径和冲突各只出现一次，不要为了表示“已完整阅读”而重复路径。返回单个最小 `rule_assembly` JSON。无新选择时用 `selectedWorkspacePaths: []` 和 `selectionReasons: {}`，每条 `selectionReasons`、`reason`、`selfReview` 只写一句结论。

<!-- /phase:rule-assembly -->

<!-- phase:source-retrieval -->

## 子阶段：source-retrieval

# source_retrieval

- 只用实际返回并登入读取账本的证据。图及其修订链优先解释历史和当前状态，核对前置修订与当前 head。设定和参考文件补充未覆盖背景，网页资料仅作外部参考。
- 复用或延续旧对象须取得 `ownerKind=node|link` 的图证据，原文无法替代身份召回。已知身份直接以 `ownerId` 作为 `anchorIds`，由宿主检查当前 head 并复用或追加投影。`ownerId` 也用于后续图身份引用，read ID 只引用读取记录。
- 全局召回用短而稳定的身份词，按已有局部图自身形成的组织方式决定展开、换入口或停止。未命中时在预算内换表达。证据须足以在有限预算内恢复相关演化、有效状态与原文。
- 以 `workspaceCatalog` 的精确路径读取。`rule` 读取规则，`reference` 从设定与参考索引进入并按《设定集默认查询规则》补读。`graph`、`revision` 分别读取图和修订。`source` 读取应用内部已提交、不可变的原文单元投影，禁止读取工作区章节文件时也可使用。
- `sourceKinds: ["web"]` 查询现实或外部资料。搜索词放入 `semanticTexts` 或非 URL 的 `exactKeys`，待打开的 URL 放入 `exactKeys`，实际结果由宿主登记为 Evidence。
- 查询精确原话、标题或其他逐字内容时必须提供 `exactKeys`，若同查图或修订则同时包含 `source`。恢复原文上下文时先按 `relatedOwnerRefs` 及其图摘要核对，摘要充分即停止。
- 延续原文来源时若 `sourcePosition.isEnd` 为假，将 `sourcePosition.sourceRef` 填入 `sourceIds` 并用 `sourceBoundary: "end"` 取末端窗口。仅查开篇时用 `sourceBoundary: "start"`。
- 时态读每轮最多 2 次，须满足 `1 ≤ N < 当前推演章序`。在 `query` 中用 `asOfChapterSequence: N`，搭配 `purpose: "as_of_chapter"` + `sourceKinds: ["reference"]` 读取第 N 章视角设定，或搭配 `purpose: "past_chapter_text"` + `sourceKinds: ["source"]` 读取第 N 章定稿正文，优先使用 lineage 锁定的版本。`temporalRole: as_of` 证据只支持其指定时点。
- `missingEvidence` 和 `nextExpansionHints` 都必须是数组，无内容时返回 `[]`。

<!-- /phase:source-retrieval -->

<!-- phase:emergence-planning -->

## 子阶段：emergence-planning

# emergence_planning

- 依据已读证据判断哪些内容需要出现，并从 `reuse`、`extend`、`reveal`、`create_new`、`defer`、`reject` 中选择。按本轮需要决定，不设领域类别配额。可选内容受 `worldNovelty` 缩放，必要内容仍受总硬预算约束。
- `pressureEvidenceRefs` 引用本轮 `readId`。`existingAnchorRefs`、`timeAnchorRefs`、`locationAnchorRefs`、`informationBoundaryRefs` 引用真实图 `ownerId`。复用、延续或揭示旧对象前须完成身份召回，缺少图证据则请求补读。
- 首次出现且不依赖旧对象的新事物无需召回。在 `create_new` 中四类锚点引用留空，`reason` 说明正式场景所需的最小因果、时空及信息边界入口。本阶段不能声明 `local:*`，由图治理声明新局部身份。若新建提案涉及旧结构，说明现有结构为何不足。
- 给草稿提供可行方向，保持无证据旧事实的不确定性。具体图结构由后续图治理依据正文和证据确定。

<!-- /phase:emergence-planning -->

<!-- phase:emergence-review -->

## 子阶段：emergence-review

# emergence_review

- 独立审核身份复用、最小结构、因果、时空、信息边界、可见性、可发现性和预算。
- 复用、延续和揭示旧对象须验证 `existingAnchorRefs` 来自本轮已读图的 `ownerId`。身份依据不足返回 `source_retrieval`。超量或入口设计不充分返回 `emergence_planning`。首次出现的新事物只需核对本轮入口。
- 用 `approvedDecisionIndexes` 标出可进入草稿的决定，用 `revisionRequests` 标出需修订的索引、原因和返回阶段。

<!-- /phase:emergence-review -->
