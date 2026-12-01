# discuss-messages

## focus-changed-resume

焦点已切换到第{{focusSequence}}章。继续完成用户本次原始请求：
{{userMessage}}
先读取当前焦点章的已保存材料；只完成本次请求。未入库前不要进入下一阶段材料，也不要自动跳章。推进模式仍保持原设置。

## style-approved

继续：作品风格已由用户选定并通过审核，现在进入主角罗盘，逐项询问并等待用户确认核心设定，再询问本卷主线与支线。

## volume-story-required

继续：当前卷必须先由用户确认主线与支线。请依次询问开场场景、一个或多个高潮、卷末结局及支线事件与时机，给出贴合主题的选项并等待用户发送。

## volume-planning-complete

继续：当前卷首次规划已通过写入门禁。从第一章新章要求阶段开始讨论；梗概入库前不要把本轮当成梗概讨论，也不要越级写细纲或草稿。

## published-focus-changed

继续：第{{chapterSequence}}章正文已发布且图治理已完成，焦点已切换到第{{focusSequence}}章。进入该章新章要求阶段；先对齐本章要写什么，梗概入库前不要写入细纲或草稿。

## published-advance

继续：第{{chapterSequence}}章正文已发布且图治理已完成。若当前卷仍有未完成章节，本轮只切换焦点到第{{nextSequence}}章并设置 continueTurn=true，下一回合从新章要求阶段开始；不要同轮向旧焦点写入新章材料。若当前卷已完成则结束任务或开新卷。

## draft-saved

继续：当前章草稿已保存（{{draftLabel}}）。完整构思时，核对当前三份材料，有实际缺漏时仅在授权范围内处理，再完成独立终审。若只获准改草稿，按本轮授权收尾。发布需作者另行确认，留在当前焦点章。

## synopsis-saved

继续：第{{chapterSequence}}章剧情梗概已保存。依据本轮授权判断是否还需补写或修改其他材料。可复用现有有效材料。完整构思材料齐备后终审，单改梗概时只交付该项。

## outline-saved

继续：第{{chapterSequence}}章细纲已保存。依据本轮授权判断是否还需调整其他材料。可复用现有有效草稿。完整构思材料齐备后终审，单改细纲时只交付该项。

## compose-review

本轮只做目标章的独立终审。只使用目标章当前有效的梗概、细纲和草稿，结合上下文中仍生效的作者要求。依次核对梗概是否覆盖章末结果和必达项、细纲是否承接梗概并提供可写的场景安排、草稿是否兑现二者并符合连续性和人物设定。审阅草稿时显式调用 `load_skill`（`skillId=draft-style-review`），按指南检查笔风与正文表现。最终只输出审阅结论和建议，标出问题位置与可核对的依据；不输出或调用任何写入、编辑、补丁、改阶段、切焦点或发布动作。

## workflow-synopsis-appendix

---

## 剧情梗概（附录·冲突以细纲为准，用户合同仍须覆盖）

{{synopsis}}

## workflow-continue-from-archive

继续当前章的正文推演。需要前情或旧要求时查阅会话存档。

## advance-after-publication

继续：第{{chapterSequence}}章正文已发布且图治理已完成。若当前卷仍有未完成章节，本轮只切换焦点到第{{nextSequence}}章并设置 continueTurn=true，下一回合从新章要求阶段开始讨论；梗概入库前不要把本轮当成梗概讨论，也不要越级写细纲或草稿。若当前卷已完成则结束任务或开新卷。

## stay-in-chapter-requirements

继续：仍在{{stageLabel}}阶段。与用户对齐本章要求。只在获得某项明确授权时写入对应材料，完整构思和直接终审由宿主按各自流程处理。

## stay-in-synopsis

继续：仍在{{stageLabel}}阶段。根据现有梗概与本轮授权开展讨论或修订，不主动扩大写入范围。

## stay-in-outline

继续：仍在{{stageLabel}}阶段。根据现有细纲与本轮授权开展讨论或修订，不主动扩大写入范围。

## stay-in-draft

继续：仍在{{stageLabel}}阶段。针对已入库草稿讨论修改；用户确认「草稿可以，发布正文」前不要发布。

## stay-in-body

继续：仍在{{stageLabel}}阶段。请用户确认「草稿可以，发布正文」；确认前不要进入下一章。

## carried-todos

【上轮未完成 Todo 已带入本轮】
{{todos}}
处理完本条用户消息（如岔路选择）后，继续推进这些项；用 todo_write merge=true 更新状态。
要放弃某项须显式标 cancelled，不能用新列表把它覆盖丢掉。仍有未完成项而本轮做不完时设 continueTurn=true。

## todo-settled

- 当前 Todo 已全部结清。请交付当前阶段的结构化 artifact；无需再次调用 todo_write 结清清单。

## write-scope

【本轮写入范围】{{writeScope}}
按以上范围交付。只改指定材料，旧文件与 Todo 完成状态不计入本轮写入。已有前置材料仅供引用。批量规划保留用户手改材料，先读这些文件并以其内容为准。只有 advance=true 才可按推进模式主动延伸。草稿发布、卷首写及必答问答由宿主管理。

## discussion-only-scope

【本轮写入范围】{}。本轮仅讨论，未授权写入或发布章节材料。可按现有工具目录读取所需资料，再给出分析、建议或明确询问用户下一步。历史回执、阶段示例和未完成 Todo 都不会开放写入权限。

## react-reminder

创作台 ReAct 提醒：
- 当前已可见 readEvidence {{evidenceCount}} 条；优先基于这些证据给出正式结论。
- 若仍缺文件，使用 outcome=request_read；工具调用用 outcome=continue + artifact.toolRequest；否则返回最终 artifact。artifact 至少含 assistantMessage 与 finalSelfReview。
- 禁止把「我先去读设定/索引」写进 assistantMessage 当作最终回复。

## post-turn-handoff

正式推演已完成，请根据系统交接消息分析正文落成情况。
更新弧大纲/暂存区笔记，并建议下一章梗概修订；禁止开始正式推演。

{{handoff}}

## refresh-choices

请换一批决策选项。
要求：
1. 新选项的含义不得与下列已有选项重复，也避免同义改写：
{{labels}}
2. 仍用 choices 返回可点选按钮；方向类用 continue_discuss，结构性动作（如 confirm_synopsis / confirm_arc_plan / start_turn / promote_staging）仅在仍适用时保留。
3. assistantMessage 一两句说明换了什么方向即可，不要长篇铺垫，也不要改写梗概文件，除非为支撑新选项所必需。
4. 这是静默刷新：只产出新 choices，不要假设用户会看到完整对话气泡。
