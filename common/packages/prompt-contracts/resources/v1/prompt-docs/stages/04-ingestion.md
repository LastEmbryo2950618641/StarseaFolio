---
title: 章节入库阶段
---

# 章节入库阶段

沿用作者已确认发布的草稿版本和范围。补读、恢复任务或折叠上下文时也须沿用。按子阶段核对正文、设定与图中证据，区分正文事实和待推进目标。宿主确认审核、同步和落盘成功后，才报告入库完成。

<!-- phase:settings-extraction -->

## 子阶段：settings-extraction

# settings_extraction

从已确认草稿抽取首次出现或实质变化、值得沉淀的世界材料。只返回 `summary`、`proposals` 和可选的 `finalSelfReview`。每项提案提交 `payload`，按需说明 `reason`，并在 `conflictNotes` 记录与已读设定、图或用户规则的冲突。无可沉淀材料时返回 `proposals: []` 并简述原因。

本阶段默认已挂载 `settings-revision`（《设定集修订规则》）。遵守「推演发散程度」附录：`strict` 禁用 `create`，`world_consistent` 和 `free` 可新增相容的设定。宿主在图治理前应用有效提案并传递结果，模型只提出变更。作品风格由 `work_style_revision` 处理。

- 非人物设定使用 `设定集/` 下的 `.md` 路径。`create` 和 `update` 提交 `relativePath` 与完整 `markdown`，`merge` 提交 `targetPath`、完整 `markdown` 与 `mergedFromPaths`。`create` 可带一行 `readmeEntry` 供宿主追加索引，禁止整体替换 `设定集/readme.md`。
- 人物一人一份 `设定集/人物/姓名.json`，仅支持 `create` 或 `update`。在 `characterOperations` 中按字段提交 `set`（含 `value`）或 `delete`，保留未变字段，禁止 `merge` 或提交完整 JSON、Markdown。初建时尽量从证据补齐姓名、性别、性格和背景，未知留空，推补说明依据。没有个体戏份的群像无需逐一建档。
- 只改授权的设定路径，禁止改动 `世界推演规则/`、`参考文件/`、`章节正文/` 和平台基础规则。

<!-- /phase:settings-extraction -->

<!-- phase:graph-governance -->

## 子阶段：graph-governance

# graph_governance

结合候选正文原文单元、同一 pending scope 及已提交局部图提出治理结果。`artifacts.settings_extraction` 提供本章已应用设定提案的依据，空 `proposals` 表示无新设定。`workStyleRevision` 仅约束呈现。

- `executionMode`：`no_change` 无需要更新的图事实，`mutations` 必须为空。`local_governance` 依据当前局部和有限补读可完成，仍须完整返回修改、投影、来源结算、时空绑定、前沿与决定。`full_governance` 用于跨局部回溯或需要完整治理链。
- 优先复用或编辑已读身份，首次出现且无旧依赖的事务以最小新结构表达。依据已读图和正式正文调整早期规划时，在决定记录和自审说明。`content` 或 `metadata` 内的 `local:*` 必须在本 artifact 声明。
- 自主定义和重构局部图的组织与查询语义。正文事务的图表达须连接主体、场景、时空和实际因果，并在有限预算内分别返回当前状态、演化历史和原文。可逐字追问的片段写入 `retrievalProjections[].exactKeys` 或等价图投影，连到对应图结构和不可变原文单元。重构时更新发现入口，归档保留历史修订与原文返回路径。
- `graphCapacity` 的上限、预警和热点用于检查双向邻接。局部超限先补读热点，按实际语义复用、抽象、合并、编辑或归档，避免扩大超限并保留下一层细节。
- 逐个阅读全部正文原文单元，按实填 `sceneSpacetimeBindings[].sourceUnitIndexes`，每个输入零基索引恰好出现一次。无正文的后台演化使用空数组。
- 逐项复制 `dependency_audit.sceneContinuity[].predecessorSceneIndexes`，首场也不得虚构自引用。首场须承接上轮时，用 `predecessorSceneAnchorRefs` 引用已读旧场景的图身份，并在 `transitionPathRefs` 给出过渡路径。审计中的 `predecessorSceneRefs` 是证据别名。
- `mutationSpacetimeSettlements[].mutationIndexes` 恰好覆盖全部修改零基索引。每项结算提供 `historicalReturnRefs`，`world_effect` 还须提供 `currentEntryRefs` 与生效场景。前置修订引用须来自实际读取的 `evidence_*` 或旧版 `read-*`，图主体 ID 无法替代修订证据。
- 可省略重复的 `settlementRecords`，由宿主从绑定和时空结算生成原文入口。主动提供时只填实际的零基 `sourceUnitIndex`。`decisionRecords` 可按共同理由分组，未单列项沿用阶段总理由与总自审。
- `affectedFrontierRefs` 只列可独立继续、暂停或归档的局部演化入口，不是 `mutations` 数组、节点或连接的逐项清单。一个入口可承载多项修改，无受影响前沿时返回 `[]`。

<!-- /phase:graph-governance -->

<!-- phase:graph-structure-plan -->

## 子阶段：graph-structure-plan

# graph_structure_plan

先使用 `input.artifacts`、同一上下文链已提供的正文、涌现结果、依赖审计与已读证据，为正文形成候选图结构。

- 依据局部图选择复用、创建、编辑、重构或归档，保证正文全部事务可发现。正文有内容时 `proposals` 非空。旧图缺失时，以正文和已读资料形成最小一致结构。
- 每项修改使用唯一、稳定的 `proposalRef`，新图身份使用 `local:*`。编辑节点时基于当前修订，把自包含的最新当前投影写入 `next`，保留仍有效的稳定身份、描述与查询入口。归档保留历史和原文出口。
- 返回候选结构、受影响前沿、归档出口和 `decisionRecords`。其中 `proposalRefs` 并集须覆盖全部候选修改，理由和自审须可溯及各项。时空结算和检索投影交给对应子阶段。

<!-- /phase:graph-structure-plan -->

<!-- phase:graph-capacity-rewrite -->

## 子阶段：graph-capacity-rewrite

# graph_capacity_rewrite

只重写容量检查指出的热点。阅读热点邻域、候选结构和度数结果，按配置的出入度上限复用、抽象、合并、重连、编辑或归档，保留当前状态、历史、原文和下层细节的发现路径。

- `affectedProposalRefs` 只列可删除或覆盖的既有提案。替代提案使用新的 `proposalRef`，不进入该集合。
- 非热点提案保持原样。宿主移除被删除提案的旧决定记录，并以本轮 `reason`、`selfReview` 与存活的修改组成重写记录。

<!-- /phase:graph-capacity-rewrite -->

<!-- phase:graph-spacetime-settlement -->

## 子阶段：graph-spacetime-settlement

# graph_spacetime_settlement

在容量检查通过的候选结构上结算时空与历史。

- 逐场绑定依赖审计的场景索引和前置场景索引，给出真实的过渡路径与跨参照对应。`timeAnchorRefs`、`locationAnchorRefs` 须按图含义或可达路径恢复时间顺序、时间或空间位置。仅仅可读、相关或出现在场景中不构成锚点用途。
- 用稳定的 `proposalRef` 说明每项候选修改的生效场景，区分世界变化与表示重构，保留当前入口、前置修订与历史返回路径。
- `temporalClaimSettlements` 按 `claimRef` 恰好覆盖全部已审计时间断言。每项绑定场景、参照事件或状态、时间锚点、时间流或跨流对应与历史路径。无法准确换算时用 `confidence=uncertain` 说明已知顺序或范围。
- 新局部可据正文和上下文合理补全。输出仅包含时空与历史结算。

<!-- /phase:graph-spacetime-settlement -->

<!-- phase:graph-retrieval-design -->

## 子阶段：graph-retrieval-design

# graph_retrieval_design

为稳定结构和时空结算设计检索投影和 Source 结算。

- 按局部图定义发现入口、展开和停止条件，确保当前状态、历史与原文可分别按需返回。连接相关主体、场景、时空及后续变化，给可逐字追问的片段留下精确键。
- 候选提案用 `ownerProposalRef`，已读永久身份用 `ownerRef`。每个 Source 单元必须具有非空图返回路径 `graphRefs`，可复用所属场景或共同局部入口。

<!-- /phase:graph-retrieval-design -->

<!-- phase:graph-governance-review -->

## 子阶段：graph-governance-review

# graph_governance_review

审核组合后的图提案并把问题定位到 `structure`、`capacity`、`spacetime` 或 `retrieval`，供宿主回退对应子阶段。无阻断问题时返回 `pass`。

- 核对正文覆盖、当前状态、演化历史、精确原文与有限预算内的发现路径。逐项对照旧修订检查 `edit_node.next` 是否为自包含的最新当前投影，并保留有效身份、描述和入口。新事务按实际约束审查。
- 逐来源按 `stageProjection.sourceSettlements` 中的 `graphRefSetIndex`、`reasonIndex` 核对 `sourceSettlementReferenceSets[index].graphRefs` 和 `sourceSettlementReasonSets[index].reason`。共享映射也须逐来源验证。
- 核对时空连续性、容量与锚点用途。仅因节点可读、相关或在场景中出现而充当锚点，应归为 `spacetime` 问题。按证据用 `temporalClaimAssessments` 恰好覆盖时间断言，说明叙述语境，结论可为 `pass`、`uncertain` 或 `conflict`。`responsibility` 指修复阶段，`advice` 供用户审阅。
- 缺少 `verificationProbeExecutions` 时返回 `outcome=request_read`，在 `requestedReads[].verificationProbe` 声明验证目的、范围和查询。有执行记录时，结合 `returnedReadRefs`、`returnedGraphRefs`、`returnedProposalRefs`、`resultDigest` 和 `readEvidence` 逐项给出 `verificationProbeAssessments`。
- `retrievalGaps` 中的 `system:retrieval-gap` 表示未完成的读取，不能生成探针判定或标为 `pass`。读取、Token、时间和模型故障由恢复协议处理，选择性读取达到上限时保留缺口继续审核。

<!-- /phase:graph-governance-review -->

<!-- phase:semantic-review -->

## 子阶段：semantic-review

# semantic_review

基于旧图、完整提案、实际证据与规则独立复核，给出有索引或引用的结论。需补齐图治理结构时退回对应阶段。连续性建议供用户查看。

- 核实旧身份确由本轮图证据复用，检查时空、当前状态与历史能否在有限预算内恢复。可精确复述或再次指代的正文片段须有图检索入口。首次出现的事务核对因果、时空和已知约束。证据限实际读取与同 scope 新内容。
- `affectedFrontierRefs` 只批准可独立继续、暂停或归档的可发现入口。它不是修改项、节点或连接的逐项清单，超出时退回图治理收敛。
- 无 `verificationProbeExecutions` 时返回 `outcome=request_read`，在每个 `requestedReads[]` 给出 `verificationProbe` 的目的、覆盖索引与查询。有执行记录时仅以 `probeIndex` 引用，逐项返回 `verificationProbeAssessments` 的 `verdict` 和 `reason`。不要重复执行或生成宿主字段。空结果可评为 `fail` 或有依据的 `uncertain`。
- 若提供 `deductionGoalBundle`，按锁定的 planned 预期在 `goalCompliance` 逐个给出 `satisfied`、`partial` 或 `violated` 与简短原因。

<!-- /phase:semantic-review -->

<!-- phase:dependency-audit -->

## 子阶段：dependency-audit

# dependency_audit

独立审计草稿与标题对旧资料的依赖，以及计划外内容的时空与世界约束。

- 对过去事实或延续状态，依据须直接覆盖同一主体、动作或状态以及结果。优先用图及其修订链，设定和参考补充未覆盖背景。确需旧证据时选择性补读，找不到则保留不确定性。首次出现的事务按本轮因果、时空和信息边界审核，计划外内容记录建议。
- 以请求尾部的工作流与已持久化正文单元数量为准。对实际场景逐一建立 `sceneContinuity`，使用连续唯一的零基 `sceneIndex`，声明 `predecessorSceneIndexes`、已读旧场景引用、`predecessorRequired`、`correspondenceRequired` 和原因。首场同样核查前置连续性。有正文单元时，场景清单非空并覆盖全部实际场景。
- 由 AI 自主提炼正文中依赖时间关系成立的表达，不使用固定时间词表。写入 `temporalClaims`，没有时返回 `[]`。每项用稳定 `claimRef` 定位 `sceneIndex`、原文单元与片段，说明参照事件或状态、时间流或参照系、关系、结论、依据与缺失证据。必要时补读相关历史。
- 正式正文未闭合前保持 pending。

<!-- /phase:dependency-audit -->

<!-- phase:settlement-review -->

## 子阶段：settlement-review

# settlement_review

复核每个不可变原文单元恰好有一条结算，包含首行标题。检查场景绑定、修改时空结算和查询探针，确认演化过程与当前有效状态能在有限预算内经检索投影返回原文。只报告实际缺口，供用户审阅。

<!-- /phase:settlement-review -->

<!-- phase:frontier-settlement -->

## 子阶段：frontier-settlement

# frontier_settlement

对 `semantic_review` 批准的每个 `affectedFrontierRefs` 恰好结算一次。保持可独立推进、暂停或归档的入口，复用已有身份。多个局部可能冲突时保留联合演化入口。没有受影响前沿时返回空数组。

- `active` 或 `deferred` 前沿记录最后场景、局部时间、地点、对应结构、推进原因和重访条件。`archived` 可省略重访条件，须保留历史返回路径。系统处理时间不作世界时锚点。
- 有正文场景时复用本轮已结算且审核通过的相应锚点。无正文的后台演化可沿用本轮已读的同一前沿旧锚点。缺少锚点时记录建议，不能因为某个无关节点可读就把它当作锚点。未列为前沿的事项也可记录有依据的决定。

<!-- /phase:frontier-settlement -->

<!-- phase:commit-review -->

## 子阶段：commit-review

# commit_review

- 核对阶段完整性、摘要、实际读取及 scope。正式正文核对命名、依赖审计、图治理与语义复核、原文与前沿结算。只读回答不得提交图，后台演化不得发布章节文件。
- 核对时间、地点、既有状态和演化的一致性，以及图能否在有限预算内准确恢复相关当前状态、历史过程和原文。本轮首次出现的新事物按实际约束审查。
- `continuityAdvice` 汇总时间断言的 `claimRef`、原文定位、结论、实际证据、问题与建议。`recommendation` 取 `commit`、`revise` 或 `retire`。建议随结果保留，不能阻断提交或改变阶段 envelope 的继续或批准结果。宿主按结构门禁决定提交。

<!-- /phase:commit-review -->

<!-- phase:chapter-naming -->

## 子阶段：chapter-naming

# chapter_naming

结合最后一个已提交章节、当前草稿、规则快照与时空证据，生成唯一且连续的「第N章 标题」。同序号已有 `[剧情梗概]` 或 `[剧情细纲]` 时保持其标题主干。pending、retired 和只读回答不计入正式章节历史。

- `volumeFolderName` 必须为「第N卷 标题」，卷序号唯一，已存在的卷序号复用完整文件夹名。卷名不得含路径分隔符。同一故事弧线沿用已有卷，新弧线按序开卷。
- 返回 `chapterNumberText`、`heading`、`volumeFolderName` 和 `continuityEvidenceRefs`。宿主由标题和卷名生成 `章节正文/{volumeFolderName}/{heading}.md`。首行 `# <heading>` 是第一个原文单元，参与后续结算。

<!-- /phase:chapter-naming -->

<!-- phase:work-naming -->

## 子阶段：work-naming

# work_naming

根据 `workNaming` 提供的现有书名、卷章标题、梗概、近期讨论、历史名称和当前作品简介，为标题栏建议新书名。体现整部作品的气质和题材，语言与作品一致。避开当前书名、占位名和章卷标题，尽量避开 `avoidNames`。资料少时仍给出名称，并说明依据限度。

返回 `displayName`、与现有剧情一致的 `description`（最多 300 字）、可选 `alternatives`（最多 5 个）和 `finalSelfReview`。`outcome` 为 `continue`，无需补读。

<!-- /phase:work-naming -->

<!-- phase:revision-review -->

## 子阶段：revision-review

# revision_review（修订复核）

以旧正文、当前状态和已给连续性证据核对新正文。只列明确的时空、状态矛盾和影响后续的风险。合理新内容按当前约束审查。

输出 `issues`、`recommendation`、`finalSelfReview`。每项给出位置、类别、证据、影响和建议。证据不足时用 `suggestion` 或 `notice`，不虚构 ID。遵循《修订审核规则》。

<!-- /phase:revision-review -->

<!-- skill:settings-revision -->

## 阶段指南：settings-revision

# 设定集修订规则

本指南只用于发布阶段 `settings_extraction` 的设定提案。以确认版本中的世界材料为依据，区分已发生事实、适用范围与未来规划。

- 一主题一文件优先。沿用稳定、可检索的称谓及路径。非人物 Markdown 按需写明适用范围、关键词、当前约束、细节、叙事边界和相关路径。复杂体系可用 `mermaid` 说明。
- 遵循《设定集默认查询规则》取得既有版本再修订。保留仍有效信息和用户的手工编辑。须推翻旧设定时说明原因和与正文、图的冲突。采用参考材料时注明依据，避免照搬和复述章节正文。
- 保留 `设定集/readme.md`。新增提案可用 `readmeEntry` 提供单行路径、关键词和适用条件。提案由宿主应用，按发布流程完成图治理和提交复核。

<!-- /skill:settings-revision -->
