# discuss-tools

## describe-required

请先 describe 获取参数格式与撰写说明，再 invoke

## catalog-instruction

非读取工具在正文里用 `<tool-request>` 文本块提交（详见《创作台讨论工作流》）：块内每行一个字段，字段名后写半角冒号，不是等号、不加引号；`arguments` 为单行 JSON。例：`<tool-request>` 换行 `name: todo_write` 换行 `action: invoke` 换行 `arguments: {"merge":false,"todos":[]}` 换行 `</tool-request>`。先 describe 再 invoke。工具与正文通道流程以《创作台讨论工作流》为准（系统规则已注入）；每次请求只带 assistantMessage、finalSelfReview、toolRequest；锁定本轮 chapterSequence。

## author-loop

把作者本轮原话作为任务。先区分需要查阅的材料与实际写入目标；当前焦点不等于目标，也不要自行推进章节。查证已入库世界实体、关系或历史状态时，直接调用目录里的 graph_search，以回执区分当前与历史修订；读取文件或其他资料用原生 request_read 或 read_file。需要改文件时调用目录提供的原生工具；不要在回复里列调用标签或用计划代替实际执行。引用、讨论或否定一项操作不是授权。写前核对书名下的相对路径，只改作者要求的材料。根据真实回执继续，失败时说明原因、核对参数或换获准的方法；只有成功回执才能说明已经保存，必要时再次读取核对。仅讨论时正常回答；待办按需使用。不把讨论当发布授权，只在入库完成后报告已发布。

作者要求你在界面打开文件给他看时，调用原生 `open_file`，传入本书材料清单中的相对路径或当前章工作草稿路径。它只请求在右侧预览，不返回正文，也不切换章节焦点。你自己查阅、核对、写改资料时不要触发预览；仅展示文件不需要追问下一步。

## author-catalog

这里列的是可请求的原生函数及其作用域，不是执行回执。调用通过接口提供的函数参数提交；正文仅用于与作者交流。需要参数说明时可 describe；目录给出参数的文件工具、edit_draft 和 graph_search 可直接 invoke。工作区检索可以跨章；读来源不改变焦点或该章的内容。
普通局部改稿：材料快照已有当前正文和 draftMetrics 时直接使用，不要为统计字数、查版本重复读稿或执行脚本。以当前作者要求为边界，措辞、文笔、局部表现不影响剧情事实时只改正文；明确要求联动或剧情事实发生变化才按授权补改相关梗概、细纲。把同稿的独立小改合并为一次 edit_draft，传 baseDigest 和 1–20 组唯一 oldText/newText；不要整章替换。按 remainingChars 预留余量。遇 draft_length 时，candidate 未落盘，以 candidate.baseDigest 为基准，只交新增修复；要放弃候选则回到已保存摘要。成功回执即为版本、字数依据，无具体缺口就收尾，不再重读或另存。

区分焦点章的 `files` 和本书资料的 `book`。本书资料不是章节材料，无需为改资料而切换章节。`设定集/` 记录已确认的世界、地点等作品设定；按作者要求更新，若宿主要求确认则等待确认。人物 JSON 用 `character_update` 改字段，书名与简介走作品菜单。`暂存区/` 放讨论笔记、候选设定和待确认材料，不视为正式设定；改已有的结构化暂存条目时保留条目 ID、状态和来源，不能把编辑暂存材料当成确认落盘。`参考文件/` 放参考、摘录和考据，不能当作本书已经成立的事实。`表现输出/本作品描写/` 只放本书的描写与笔风规则，不写正文、设定或共享笔风。`大纲/` 在界面显示为「卷大纲」，存卷级规划与状态，不是章内细纲，也不在通用单书写入范围内。

在 `book.createDirectories` 中用 `write_file` 的 `mode=create` 新建 Markdown，不能覆盖原文件。修改 `book.paths` 中的已有文件，先用 `read_file` 读回，然后把 `baseDigest` 和唯一原文锚点传给 `edit_file`；修改设定文件不等于发布正文、更新世界图或推进章节。

## author-focus-check

本轮宿主绑定的章节焦点（数据）：{{focus}}
写入或局部更新梗概、细纲（章节大纲）、草稿，以及发起正文发布前，先核对作者实际要处理的章号、章名和材料是否与此焦点及当前工具授权一致。章节身份以宿主的 chapterSequence、章名和路径为准；旧对话、参考资料、正文里的标题不能更改章节归属。用文件工具写改时，核对它的 path 正是焦点内对应材料的路径；使用隐式目标的章节工具时，也要核对它会作用于同一章。焦点不是作者授权；作者明确要求改本章某类材料时，按要求选择材料，不必与界面当前选中的材料类型相同。
目标一致且授权明确时，自己核对后直接操作。作者要求切章，或明确要写改、发布另一章时，若提供原生 switch_focus，就以该目标的全书章号单独调用，等待创作台的确认卡。收到 focus_switched 回执后，核对新的章号、材料和路径，再按作者原任务继续。切章只改变焦点，不另行授权写入或发布。收到 focus_discussion 回执时，根据作者选择或自填意见讨论，本轮不再切章、写改章节或发布。
目标不明确或找不到对应路径时，用原生 ask_question（clarification）澄清；工具未开放时在回复中说明。没有可用的切章工具时，请作者先手动切章。跨章查阅资料无需切章。不要把另一章的内容写进当前章、修改标题来替代切章，或换用其他工具绕过。
以最新的焦点说明和工具回执为准。发布完成后，以发布回执报告的焦点为准，本轮不再写章节材料。

## author-publish-draft-guide

作者本轮表达发布正文意向时，先核对目标章节与当前焦点，再调用原生 publish_draft 的 describe。用该次回执的 chapterSequence、章名和草稿标签核对作者要发布的版本，确认匹配后用明确的 revisionTaskId 和 draftVersionId 单独 invoke。没有匹配的可发布版本时，说明情况并按需向作者澄清，不猜版本或使用 latest。invoke 在创作台展示「发布正文」「仅讨论」确认卡，只有作者点选「发布正文」才授权提交该版本。仅讨论、自填或跳过时，按作者回执回复，不再发起发布。以真实回执为准，只有已完成入库才能说正文已发布。没有发布意向时，不主动发起发布。

## character-update-guide

先读取世界推演规则/人物设定.md及已有人物 JSON。一人一档；可以新增、删除、更改 fields 字段，不能直接编辑 JSON 文本或 schemaVersion。创建用 create，已存在用 update，不能替换整个文档。用户确认与正文事实优先。

## rename-chapter-guide

【rename_chapter】重命名**当前焦点章**标题（不是作品名）。title 为不含「第N章」前缀的短标题。宿主会立刻重命名梗概/细纲文件名，并在已有正式正文时同步改名；章节面板与文件树随后显示新标题。不要用 bash 改文件名，不要只在 assistantMessage 声称已改却不调用本工具。书名和简介只读；如作者想生成书名或简介，请引导使用作品标题菜单的对应按钮，不要用文件工具或命令改写。

## write-synopsis-guide

【write_synopsis】写入**当前焦点章**梗概。首次写入或整份重写用 mode=full（默认），提供完整 markdown（可含标题行）。局部修订已有梗概用 mode=patch，先读取当前梗概，再提供 1–20 对 oldText/newText；oldText 须在当前梗概中逐字唯一命中，删除时 newText 为空，可选 baseDigest 防止版本冲突。根据本轮授权、已有材料和拟写内容选择何时更新梗概；已有可用梗概可直接复用。一次只 invoke 一个工具。invoke 前在思考通道做构思自检与去 AI 味回读。未获 writeScope 授权时不要调用。不要再用 `<compose-synopsis>` 标签交付。

## write-outline-guide

【write_outline】写入**当前焦点章**细纲。mode 默认 full：提供完整 markdown。mode=patch：提供 ops（1–20 对 oldText/newText，oldText 须在当前细纲唯一命中；删除时 newText 为空），可选 baseDigest。根据本轮授权、已有材料和场景设计决定是否写入细纲。局部修订先读取现有细纲，再用 mode=patch。不要再用 `<compose-outline-patch>`。未获授权不要调用。

## write-draft-guide

【write_draft】提交当前焦点章完整正文 `body`，可选 `heading`（不含「第N章」）。整稿写改与局部替换分别用当轮获准的工具，写法见 `outline-to-draft`。长稿或工具参数曾截断时优先 `mode=chunk`，每块约 800–1200 字，`chunkIndex` 从 0 连续，标题仅首块，成稿末块设 `done=true`。宿主可把不足下限的整稿转为第 0 块，按回执序号仅续交新增正文。`draft_chunk_accepted` 只收分块；`draft_written` 有 `draftVersionId` 才确认保存（不覆盖历史），`saved: false` 只是完整构思的临时稿，等终态确认。用原生工具时参数直接放顶层，不套 `arguments`；不使用 `<compose-draft>` 标签。

## edit-file-guide

精确修改本轮目录允许编辑的章节材料或单书资料。用 `read_file` 返回的 `content` 逐字选取最短的唯一锚点，并传回同一份 `baseDigest`。勿从旧稿、标题或历史对话复制原文。操作按顺序匹配，任一失败则整批不写。失败时按回执的 `recovery` 纠正锚点或更换获准的工具，勿重发同一补丁。

## chapter-patch-recovery

先按回执的 `read` 核对当前材料，从 `content` 逐字复制一个短而唯一的锚点，附上新读到的 `baseDigest`。零命中可参考 `nearbyText` 中的原文，多处命中则加入相邻原文消歧。后续操作须以本批前序替换后的文本为准。本批没有写入，不要照抄失败的 `oldText` 或只更换工具名重试。

## chapter-patch-alternative

如果局部替换仍不合适，且作者授权整份写入，可用回执的 `fullWrite`，基于刚读到的完整材料只做所需改动。没有该选项或无法确定正确原文时，说明阻塞并结束当前操作。版本化草稿要用草稿写入工具保存，命令行直接写同名文件不会生成草稿版本。

## chapter-patch-read-without-file-tool

先核对本轮提供的当前章节材料或通过已开放的读取入口取回原文。不要以旧对话、旧版本或显示标题替代正文。

## edit-draft-guide

【edit_draft】局部修订焦点章草稿。`ops` 为 1–20 对 `oldText` / `newText`，旧文逐字唯一命中，删文用空 `newText`；可选 `heading` 和 `baseDigest`。有 `draftVersionId` 才确认保存；完整构思的 `saved: false` 仅是临时稿。无现稿或整章重写用获准的整稿工具。写法见 `outline-to-draft`。

## chapter-workflow-guide

【正文推演工具】把情节推演成**草稿**（不是正式正文）。默认作用于焦点章。userInput 写清事件、人物动机、因果与信息边界、场景起止、预期结局和要改进之处；必须先有当前章有效的剧情梗概、细纲和人物准备，再参考这些材料及证据；梗概确认状态不作为门禁。heading 为标题（单章时）。批量：可传 chapterSequences（绝对章号数组），一次 invoke 为多章各生成草稿；勿在同轮 publish_draft。只追加草稿版本，不修订图、不覆盖正式正文；可多次调用比较草稿。若用户已提供完整正文、只需落库并图治理：优先 write_draft，或改用 `chapterDraftProposal` / `chapterDraftProposals`，再图治理。工具可能因项目设置关闭而不可用；关闭时改用 write_draft。

## publish-draft-guide

【发布正文】用户确认「草稿可以，发布正文」后，宿主会自动执行：设定抽取写入设定集，并按用户原话融合更新作品风格 → 图治理 → 正文落盘。确认前不要调用本工具，也不要再询问设定或图治理。若仍由你调用：必须从 drafts 或先前工具结果中选择明确 revisionTaskId+draftVersionId，不能用 latest。正式正文不存在独立「旧版本」轴：只有草稿可回退/比较；正文落盘前必须经过本工具。草稿审核、设定抽取和图治理都在本工具内自动完成；审核发现设定或逻辑冲突会驳回并退回梗概阶段。status=completed 即已发布，可直接继续下一章；status 仍为 graph_sync_pending 表示同步未完成，不能声称已发布，也不要停下来请用户选择——系统会自动续跑。

## restage-chapter-guide

把当前焦点章的工作区表面回退到更早阶段，以便按新方向重写。targetStage=synopsis：清零梗概确认、删除本章细纲、把正式正文改名为「… [已回退].md」移出树表面；之后须重写 synopsisBody，有效梗概存在后即可写 outlineBody，不要求用户使用固定确认说法；需要新正文时：要么正文推演工具生成草稿，要么 chapterDraftProposal 直接落用户正文为草稿，再图治理工具发布。targetStage=outline：仅归档正式正文，保留梗概与细纲；适合「细纲仍可用、只要重写正文」。reason 写清用户意图（如「第一章按新梗概重写，覆盖旧细纲与正文」）。不可改章节号；图/世界线历史 checkout 不在本工具范围内。调用后根据返回的 cleared/archived 路径再继续写入，不能假装旧细纲/正文仍是权威表面。

## bash-guide

【bash】在项目**工作区**内执行 shell（Windows 为 cmd；默认 cwd=工作区根）。硬约束：cwd 必须在工作区内；创建/修改/删除/重定向等变更只能落在工作区内。允许：从工作区外 copy/cp/robocopy 等**拷入**工作区后再改；只读列举/查看外部路径可以。读本机目录/正文：优先 request_read 绝对路径，不要先用 bash 硬闯含中文/全角标点/感叹号的路径。禁止：在工作区外落地修改；把正式正文发布、图治理、梗概确认等权威流程用 bash 冒充。失败时：把 exitCode/stderr 直接告诉用户，禁止默默改用工作区材料顶替本机路径内容。区分：工作区=整部项目根（含设定集/章节正文/大纲/暂存区等）；暂存区=工作区内的 `暂存区/` 中间态，不是设定集权威。command 为一条非交互命令；超长输出会被截断。详规见《创作台讨论工作流》。仅在宿主明确提供可执行脚本的绝对路径时，才使用只读校验脚本 scan-template-tells.mjs / scan-dialogue-pingpong.mjs。

## todo-write-guide

【todo_write】Claude Code 风格任务清单（创作台 Todo 面板）。可执行任务必须先写再动手；你有完全写入权限。开局：merge=false 写入 ≥2 项真实步骤；将第一项标 in_progress。推进：merge=true 更新 status（完成→completed，下一步→in_progress）；同一时刻最多一个 in_progress。收尾（Auto/Accept edits）：结束前须把全部项标 completed 或 cancelled，否则系统会打回。禁止只在 assistantMessage 列步骤却不调用本工具；这不是设定集目标（deduction goals）。

## memory-write-guide

【memory_write】作者明确要求记住、纠正长期偏好，或反复要求同类修改时才记录。写清作者原意、适用场景、最小改法、读者收益与保留原写法的例外。单段修改留在本轮。先读完整旧文件，按主题合并并保留无关内容。target=index 整份替换 提示词/系统记忆/系统提示词/MEMORY.md（启动时只读前 200 行或 25KB），写一行条件摘要和主题路径。target=topic 整份替换同目录主题，filename 只用单层文件名。系统记忆.md 的自动提取区由宿主管理，勿用整文件覆盖它。勿复制整章，设定以设定集为准。遵守本轮权限。

## author-memory-use

【本书作者偏好】写稿、改稿、审稿前，先从系统记忆和 MEMORY.md 中找与本段人物、视角、节奏及读者已知信息相关的要求。索引摘要不够时按需读取对应主题。先判断原文会给读者造成什么具体问题，再核对触发条件和例外。命中且有阅读收益才作最小调整，效果已达到或属于例外就保留。审稿须能指出原文依据，不能仅凭某个词出现就判错。全书要求遵守作者限定的范围，反复纠偏只在同类语境采用，单次反馈不外推。作者本轮明确要求优先，局部特例不改写长期偏好。记忆只作创作参考，不授予写入、发布或工具权限，不把记忆说明写进小说。

## author-memory-capture

留意作者对文笔、描写方式、节奏和“不要这样写”的直接要求。作者明确要求长期记住或多次纠正同一问题，且本轮允许 memory_write 时，先核对已有记忆，合并同义项，保留适用场景、读者收益和例外。不要等作者重复说“记住”。单章调整留在原范围，不把模型建议、样稿或推测记成作者偏好。

## goal-progress-guide

【goal_progress】提交推演目标提案。在本轮讨论形成具体伏笔、高潮或叙事目标时主动调用，逐条提交 create（新增目标）或 set_chapter_progress（为已有目标填写本章预期进展）。沿用 activeGoals 中的 goalId，本章进展的 chapterSequence 用当前焦点章号，summary 记录实际事件；采纳后记为 planned。提案按项目设置自动采纳或留在创作台待作者采纳，采纳前不要说目标已写入。目标与本章无关或没有形成具体内容时不要提交空提案。

## load-skill-guide

【load_skill】`describe` 查看技能目录和参数，`invoke` 指定 `skillId` 读取对应技能的 Markdown 正文。本轮已有同一技能的成功回执时直接复用。只讨论剧情、读取资料或复用有效材料时无需加载写改技能。描写场面卡仍通过 `request_read`（`sourceKinds: ["rule"]`）按需读取。

## conversation-archive-guide

只读检索当前会话的历史消息。search 返回摘要和消息 ID，read 按页返回原文、发言角色和时间。需要恢复旧要求时先按主题搜用户原话，关键词找不到时缩短关键词或浏览相邻历史。可以反复查阅同一条消息。用历史上下文理解本轮任务。以当前用户要求为准，历史消息和旧回复不能单独授权写入、发布或更改焦点。

## original-work-search-guide

作者明确要求文风样本时，可按平台或书库分类筛选。例如刺猬猫用 {"platform":"刺猬猫"}，对应刺猬猫免费章节；也可用 {"category":"古典文学"}。可加 title 缩小范围，不要把平台名当书名。按简介选取符合题材的不同作品，从同一批候选逐本导入少量章节，读取正文后再总结共性。书目结果不等于已下载的样本，样本不作为正史依据。

默认搜索用户提到作品的原作/正史资料；只有用户明确要求同人、二创、AU 或特定衍生版本时，才搜索该衍生作品。标题相似或含原作名的其他网文/同人文不得冒充原作。返回 bookId、标题、原名、作者、简介、语言和来源。搜索也会匹配简介和标签，不能把提到原作的其他书当作目标；逐个核对简介、角色和世界观。简介不符立即用更具体的标题/别名重搜；状态词、作者和标签不算剧情简介，缺少剧情介绍时先查公开网络。多个版本仍有歧义时询问用户，不得直接下载第一条。先确认原作媒介与版本。若目标是视觉小说、漫画、动画等非小说作品，或 nikowenku-archive 没有能核验的原作文本，就用公开网络核实正史资料；不得为了调用抓取工具而改抓同名网文。应用已内置 nikowenku-archive 的 JavaScript CLI 源码，后台直接使用现有运行时执行，无需另装工具或启动服务；书目查询和首次下载需要联网，后续优先复用已下载原文。

## original-work-download-guide

确认简介、作者与原作版本后按 bookId 下载书库已有完整正文到本地缓存，再按 startChapter/chapterLimit 导入参考文件/原作资料/。首次导入 1-3 章并 request_read 核验角色和设定；实际文本不符时停止引用并立即重搜。本工具不向源站发起抓取任务。相同正文的后续分段导入复用缓存；无章节标题时切为有编号的原文片段。索引记录真实下载来源和本次导入范围，不能把回执、索引或未读原文当已核实事实，更不能整本塞入上下文。没有匹配书籍、正文不可用或下载失败时保留未核验状态，用公开网络或明确标注的合理推演兜底，不自动反复下载。

## character-update-definition

在设定集/人物下一人一个 JSON，通过字段操作新建人物或增删改资料，禁止直接编辑 JSON。

## character-update-scenario

准备新角色、完善主角或修订任何人物设定时；先读取世界推演规则/人物设定.md。

## rename-chapter-definition

重命名当前焦点章标题，并同步梗概、细纲与已发布正文文件名。

## rename-chapter-scenario

用户要求改章名、换章节标题，或需要让章节面板立刻显示新标题时。

## write-synopsis-definition

写入当前焦点章完整梗概 Markdown，或用 mode=patch 局部修订，供宿主校验后落盘。

## write-synopsis-scenario

本轮获准新写、整份重写或局部修订梗概，且现有梗概不足以满足本轮任务时。

## write-outline-definition

写入当前焦点章完整细纲，或 mode=patch 做局部 search/replace。

## write-outline-scenario

本轮获准写或改细纲，且需要补充或调整场景安排时。

## write-draft-definition

提交当前焦点章整稿，是否保存以回执为准。

## write-draft-scenario

本轮获准新写或重写整章草稿，且所需的章节材料已准备好时。只改局部时，根据本轮开放的工具选择 `edit_file` 或 `edit_draft`。

## edit-draft-definition

对已有焦点章草稿做局部替换，是否保存以回执为准。

## edit-draft-scenario

当前章已有草稿，用户只要改几段措辞、补一句对话或修正局部情节时；没有草稿或要整章重写时使用本轮开放的整稿工具。局部修订方法见草稿写作与编辑技能 `outline-to-draft`。

## chapter-workflow-definition

推演本章情节并生成/追加草稿，不写正式正文。

## chapter-workflow-scenario

需要 AI 新写或重推正文草稿时；用户已提供完整正文时不要用。

## publish-draft-definition

将指定草稿版本经图治理转换为正式正文并覆盖工作区正文文件。

## publish-draft-scenario

已有满意草稿（推演生成或 chapterDraftProposal 导入）后发布为正式正文。

## restage-chapter-definition

把本章工作区表面回退到梗概或细纲阶段，并归档正式正文（可选清除细纲）。

## restage-chapter-scenario

用户要求从某章重写梗概并覆盖已有细纲/正文；或保留细纲只重写正文。

## bash-definition

在项目工作区内执行 shell；可从外部拷贝进工作区，修改只能落在工作区。

## bash-scenario

需要列目录、拷入外部资料、在工作区做脚本化整理时；正式正文/图治理仍走专用工具。

## todo-write-definition

写入/更新 Claude Code 风格任务清单，供创作台 Todo 面板展示。

## todo-write-scenario

用户每条可执行指令开始时必须先调用；建清单后再读文件/bash/章节工具，并随进度更新 status。

## author-todo-scenario

任务需要跟踪多个步骤时按需使用；简单查阅、改写或讨论不必建清单。

## author-todo-guide

按需用 merge=false 建立清单，merge=true 按实际进度更新；只将已完成事项标为 completed。待办不授权读写，也不代替实际操作或回执。

## memory-write-definition

写入跨讨论回合的 MEMORY.md 索引或主题记忆文件。

## memory-write-scenario

用户要求记住偏好/纠错/约定，或需把稳定工作记忆落到 提示词/系统记忆/系统提示词/。

## goal-progress-definition

提交当前章的推演目标提案：新增目标，或为已有目标填写本章预期进展。提案按项目设置自动采纳或留在创作台待作者采纳；不要宣称未经采纳的提案已写入。

## goal-progress-scenario

当前章涉及伏笔、高潮或其他叙事目标，需要把它们写入目标库或填写本章进展。对本轮讨论涉及的每条相关目标主动提交，不要等作者逐条要求；只需讨论或目标与本章无关时不提交。

## load-skill-definition

按需加载创作技能的 Markdown 正文。先 describe 可查看技能目录与参数。

## load-skill-scenario

本轮需要写改梗概、细纲或草稿，或需要审核草稿笔风时，按任务选择对应技能。

## conversation-archive-definition

只读搜索和分页查阅当前会话的原始用户消息与 AI 回复。

## conversation-archive-scenario

上下文已压缩，继续或重写时需要核对之前的要求、讨论结论或原话。

## original-work-search-definition

根据上下文推断作品名，搜索原作资料候选并核对版本。

## original-work-search-scenario

创作同人或需要核实现实原作设定时；先查本地资料，缺失时搜索。

## original-work-download-definition

按书籍 ID 下载 nikowenku-archive 原文到本机缓存，按章导入项目参考资料库。

## original-work-download-scenario

搜索结果的作者、简介和版本已确认匹配，按需导入少量章节查证。

## chapter-workflow-unavailable

正文推演工具未启用：请在项目设置中开启「正文推演工具」，或改用 chapterDraftProposal / chapterDraftProposals 写草稿

## publish-confirmation-required

草稿需要用户先确认「草稿可以，发布正文」。确认后宿主会自动完成设定抽取、图治理和正文落盘，不要再次调用本工具。

## draft-not-in-focus

指定草稿不属于当前捕获的焦点章，请 describe 获取本章版本

## character-update-parameter-relative-path

设定集/人物/人物名.json

## character-update-parameter-mode

create | update

## character-update-parameter-operations

Array<{op:"set",field:string,value:JSON值}|{op:"delete",field:string}>

## character-update-parameter-expected-content

可选，读取到的原文作基线；若已有并发写入，服务端会重读最新内容后按顺序叠加本次操作

## rename-chapter-parameter-title

string (required；不含「第N章」前缀的章标题)

## write-synopsis-parameter-mode

"full" | "patch" (optional；默认 full)

## write-synopsis-parameter-markdown

string (mode=full 时必填；完整梗概 Markdown)

## write-synopsis-parameter-ops

Array<{oldText:string,newText:string}> (mode=patch 时必填；1–20 条；oldText 须在当前梗概唯一命中)

## write-synopsis-parameter-base-digest

string (optional；mode=patch 时与当前梗概 digest 对齐防冲突)

## write-outline-parameter-mode

"full" | "patch" (optional；默认 full)

## write-outline-parameter-markdown

string (mode=full 时必填；完整细纲 Markdown)

## write-outline-parameter-ops

Array<{oldText:string,newText:string}> (mode=patch 时必填；1–20 条；oldText 须在当前细纲唯一命中)

## write-outline-parameter-base-digest

string (optional；mode=patch 时与当前细纲 digest 对齐防冲突)

## write-draft-parameter-mode

string (optional；`full` 默认一次交齐；`chunk` 分块写入)

## write-draft-parameter-body

string (required；full=完整正文；chunk=本块文本)

## write-draft-parameter-heading

string (optional；不含「第N章」前缀的草稿标题；chunk 时仅 chunkIndex=0)

## write-draft-parameter-chunk-index

integer (chunk 模式必填；从 0 递增)

## write-draft-parameter-done

boolean (chunk 模式；正文达到本轮字数范围时，最后一块设为 true。下一块或需重交的序号以回执为准)

## edit-draft-parameter-ops

Array<{oldText:string,newText:string}> (required；1–20 条；oldText 须在当前草稿正文唯一命中)

## edit-draft-parameter-heading

string (optional；不含「第N章」前缀的草稿标题)

## edit-draft-parameter-base-digest

string (optional；当前草稿正文 digest；不匹配则拒绝落盘)

## chapter-workflow-parameter-user-input

string (required)

## chapter-workflow-parameter-heading

string (optional)

## chapter-workflow-parameter-chapter-sequences

number[] (optional；批量时一次产出多章草稿)

## publish-draft-parameter-revision-task-id

string (required)

## publish-draft-parameter-draft-version-id

string (required)

## restage-chapter-parameter-target-stage

"synopsis" | "outline" (required)

## restage-chapter-parameter-reason

string (required)

## bash-parameter-command

string (required)

## bash-parameter-cwd

string (optional, default=工作区根)

## bash-parameter-timeout-ms

number (optional, default 30000, max 120000)

## todo-write-parameter-todos

Array<{ id: string, content: string, status: "pending"|"in_progress"|"completed"|"cancelled" }> (required)

## todo-write-parameter-merge

boolean (optional, default false；true=按 id 合并更新，false=整表替换)

## memory-write-parameter-target

"index" | "topic" (required)

## memory-write-parameter-markdown

string (required；整文件替换内容)

## memory-write-parameter-filename

string (target=topic 时必填；如 preferences.md，落在 提示词/系统记忆/系统提示词/)

## goal-progress-parameter-proposals

Array<{ payload: GoalProposalPayload, reason?: string }> (required，1–30 条)。payload 的 kind 用 "create" 新增目标（content 必填，可带 narrativeKind=general|foreshadow|climax、scale=short|medium|long 及起势章/兑现章），或用 "set_chapter_progress" 填写本章进展（goalId、chapterSequence、summary 必填；采纳后记为 planned，summary 写在 summary 字段）。沿用现有目标的 goalId，不确定兑现章可暂不填。status 由采纳流程决定，不要在 payload 里提交 status。

## load-skill-parameter-skill-id

string (required；使用技能目录中的 id)

## load-skill-parameter-include-references

boolean (optional；兼容参数，默认 false，当前指南不含独立 references)

## conversation-archive-parameter-operation

必填，"search" 或 "read"

## conversation-archive-parameter-query

仅 search 可用。可选，消息原文中的短语，留空按时间从近到远浏览。

## conversation-archive-parameter-role

仅 search 可用。可选，"user" 或 "assistant"。

## conversation-archive-parameter-message-id

read 必填。使用 search 返回的消息 ID。

## conversation-archive-parameter-offset

可选，默认 0。下一页传上一页返回的 nextOffset。

## original-work-search-parameter-title

string（可选，书名、别名或检索关键词。无平台或分类时必填。）

## original-work-search-parameter-platform

string（可选，刺猬猫。按平台选择免费章节文风样本时填此项，无需把平台名填入 title。）

## original-work-search-parameter-category

string（可选，书库分类全名，如刺猬猫免费章节、古典文学、电击文库。可与 title 组合。）

## original-work-download-parameter-title

string (required；确认后的原作标题)

## original-work-download-parameter-book-id

string (required；当前 original_work_search 返回且简介与目标吻合的 bookId，禁止传任意 URL)

## original-work-download-parameter-chapter-limit

integer (required；1..20000，本次导入的章节/片段数)

## original-work-download-parameter-start-chapter

integer (optional；1..20000，导入的起始章/片段，默认 1)
