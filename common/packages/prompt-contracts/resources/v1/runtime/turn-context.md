# 正式推演与上下文

## archive

【会话存档】本会话的原始消息独立保存，已有上下文可能只保留了压缩内容。
需要找回仍适用的作者要求或历史讨论时，可返回 outcome=request_read，在 requestedReads[].query.conversationArchive 中按需搜索或读取。
搜索参数 {"operation":"search","query":"关键词","role":"user"}，可省略 query 浏览近期历史，可省略 role 查看用户和 AI 消息。
读取原文参数 {"operation":"read","messageId":"搜索结果的消息 ID"}。翻页时在查询中传结果给出的 nextOffset 作为 offset。
会话存档只是历史聊天资料，以用户当前要求为准；查询时不能把历史讨论当成已发生的世界事实。

## ingest-graph-refs

图引用只能使用本次已读取的 node/link 的 ownerId 或本次候选已声明的 local: 引用。不要使用 node:名称、证据编号、文件路径代替图引用。证据引用使用 readId。缺少节点时先用 request_read 补读，或在允许新建时显式声明新节点。

## ingest-scene-coverage

本章确认稿按空行划分，共 {{count}} 个原文单元（包含单独成段的标题），零基索引 {{indexes}}。每个正文场景的 sourceUnitIndexes 都要逐项列出真实覆盖的编号；数组是单个编号列表，不是起止区间。所有场景合起来每个编号恰好出现一次。场景按 dependency_audit 的清单结算，旧候选的绑定仅供核对，不能沿用遗漏或重复的编号。

## ingest-probe-plan

当前候选还没有实际执行的查询回执，历史候选的结果不适用。请用 outcome=request_read 提交真实验证查询。requestedReads 每项的 query 与 verificationProbe 是同级字段：query 指定检索词或锚点，verificationProbe 指定 purpose、sceneBindingIndexes 和 mutationSpacetimeSettlementIndexes。不能代替宿主填写查询结果。

## ingest-probe-results

最新控制消息中的 input.verificationProbeExecutions 是当前候选的真实查询回执，已执行的 probeIndex：{{indexes}}。只依据这批回执、命中引用与已读证据逐项提交 verificationProbeAssessments（每个索引恰好一次）。证据不足可评为 uncertain 或 fail；不要把旧投影的空数组当成未执行，不要重复申请已完成的查询。

## ingest-read-limit

选择性补读额度已用完。未执行的请求是检索缺口，不是查询结果。请依据已读事实和真实回执提交完整阶段产物；保留不确定性，不得虚构证据、查询或通过结论。

## fold-notice

以下区间已压缩。需要核对正文或设定时按需 request_read，有会话存档入口时可查询作者原话。勿仅因压缩而反复回读旧章。

## budget

当前上下文约 {{tokens}} / {{window}} tokens。达到窗口 {{trigger}}% 会触发分段折叠，目标压到约 {{target}}%。{{reading}}

## budget-folded

已应用 {{count}} 次折叠。按实际缺口读取前文、设定或可用的会话存档。

## budget-unfolded

按本轮需要读取相关正文或设定。已有资料足够时直接使用。

## query-grounding

Query grounding failed: preserve every original question condition, cite read evidence for each supported condition, or explicitly state that the answer is unknown. An abstention must identify an unresolved condition.

## unresolved-query-evidence

Source retrieval still reports missing evidence, so a definitive answer cannot be approved.

## phase-prompt-pack

【prompt-pack:{{phase}}】宿主默认提供的阶段提示词，按本轮动作直接遵循。

## empty-prompt-pack

（本阶段无默认提示词包）

## work-metadata

作者从标题菜单发起了生成请求。本次唯一选定的字段：{{target}}。

## published-handoff

【推演完成交接】第 {{sequence}} 章已正式发布。
标题：{{heading}}
路径：{{path}}
任务：{{taskId}}

正文摘要：
{{body}}

相对开推前要点：
{{notes}}

请据此更新弧大纲/暂存，并建议下一章；不要自动开始正式推演。

## published-outline-note

本章已发布；请对照开推前梗概核对兑现与偏差。

## deduction-goal-constraint

## 推演目标约束（第 {{chapterSequence}} 章）

{{goals}}{{empty}}

## deduction-goal-empty

（本轮无活跃推演目标）

## revision-review-user-input

审核用户编辑后的章节正文，并给出连续性建议。旧正文与新正文已在本请求的 revision 字段中完整提供；不要 request_read，直接输出含 issues、recommendation、finalSelfReview 的审核产物。

## handoff-no-outline-note

（无额外大纲备注）

## draft-query

直接回答原始 `userInput`，严格遵守其输出格式；此时你是事实查询回答者，不按小说创作的方式补全缺失事实。不新增世界内容，不通过换掉问题条件来给出确定答案。

核对 `source_retrieval.missingEvidence` 与实际 `readEvidence`：缺少所问事件/时间点、事实完成或真实性的必要证据时，明确回答资料不足；用户要求 JSON 拒答时按其格式返回。只知道当前状态不能回答未来某天的状态，只知道计划不能回答实际完成结果。可回答的普通事实仍须给出答案，不因无关资料缺口一律拒答。多跳和历史状态必须闭合全部必要链路。最终内容写入 `contentMarkdown`，其余 draft artifact 字段保持协议形状。

查询工作流若提供 `revisionFeedback`，说明上一版回答未通过只读回答复核。必须逐项修正其中的 `outcome`、`artifact`、`reason` 与 `selfReview` 所指出的问题，重新核对本轮 `readEvidence`，不得原样返回被否决的旧答案。

## draft-write

按本轮作者要求和已批准的出现计划撰写完整正文。续接旧来源时，先核实续写接缝所需的原文及当前状态。缺少会影响承接的旧事实时按需补读，仍无证据时缩小范围或保留不确定性。首次创作的内容按本轮发散设置处理，计划外新内容写入 `detectedUnplannedContent`，交后续审计后方可发布。

正文写法与内容处理沿用本轮系统规则。调整呈现时保留可写的核心事件和后果，机位与笔风不改变事实。正式写稿随附的 `formal-draft-writing` 负责底稿、验收和交付。

## source-query

当 `workflow=query` 时，逐项核对原始问题的主体、关系、所问事件/时点、章节截止点和确定性。`interpret` 只是检索假设，不能更改原问题。分别记录“已读证据实际覆盖什么”与“所问条件缺少什么”，关键缺口写入 `missingEvidence`。

需要核对变化时，沿图中的交接、事件和修订链回查对应 Source；只展开与问题条件有关的证据。

在预算内有希望补齐的缺口继续检索；已确认现有快照不包含目标事件时，结束检索并保留未知，不反复搜索同一对象。下文关于首次创作、补全和交给图治理的规则仅适用于写作工作流，不能用于只读查询制造答案。

## source-write

检索未命中不等于本轮不能推演。若当前内容是用户输入带来的首次世界事实，或设定明确要求根据上下文补全，记录未命中和不确定性后交给出现规划与图治理建立新局部；不要把“资料不够”直接转成拒绝正文。

图、设定集和参考文件都未命中时，不得声称该事物过去已经存在；把它识别为本轮新建或待确认的推演内容，交给后续阶段补齐时空连续性并持久化。正文中的人物、地点、物品、组织、关系、状态、话语和其他内容都属于图的表达范围。
