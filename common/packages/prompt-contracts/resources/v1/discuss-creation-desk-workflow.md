# 创作台讨论工作流

平台锁定的创作台讨论流程（投影至 `世界推演规则/基础规则/discuss-creation-desk-workflow.md`）。讨论 Agent 须遵守；阶段 prompt 只定 outcome/schema 与何时引用本文件。

## 1. 工具披露与循环

- 需要补资料时，调用模型接口提供的原生 `request_read` 函数，参数为带 `reads` 数组的对象，不带 `action`，不经过 `<tool-request>` 或其他正文标签。上下文已有足够资料时直接推进。
- 非读取工具按本轮协议提交。需要披露参数时，先 `action:"describe"`，收到参数格式与撰写说明后，再 `action:"invoke"`。禁止猜测尚未披露的参数。会话中仍可见的 describe 结果可继续使用；说明被分段折叠移除时重新 describe。
- 请求中会提供上下文占用及折叠比例。旧历史折叠后会有「已压缩」提示，原始聊天保存在本会话。继续、重写或解释旧要求时，已有信息不足就用 `conversation_archive` 查阅，优先找对应的用户原话。已明确的要求可直接执行。以本轮用户要求为准，历史聊天用于理解上下文。需要核对正文和设定时用 `request_read`。
- 工具请求当轮只带 `assistantMessage`、`finalSelfReview`、`toolRequest`，不要混入文件写入、草稿提案、选项或 `request_read`。工具结果会回灌，须核对后继续；可重复 describe/invoke。失败时按错误修正或说明原因，不能声称成功。
- 所有工具固定作用于本轮捕获的 discussion focus `chapterSequence`，不能通过参数覆盖章节号，也不能将「下一章」解释为索引中的下一序号。工具不会让焦点自动前进。

## 2. 正文通道与发布

- 通用构思按宿主本轮提供的写入工具交稿。草稿按当轮规则审核，由作者确认发布对应版本。宿主负责设定抽取、图治理和正文落盘。`graph_sync_pending` 表示正文已提交、图仍在同步。只有 `batchAutomation=true` 的章节面板入口由宿主编排发布。
- 仅在仍提供旧版提案协议的入口中使用 `chapterDraftProposal`（焦点章）或 `chapterDraftProposals`（多章，逐项带 `chapterSequence`），每份含 `heading`、`body` 和 `base: "draft" | "body"`。`chapter_workflow` 仅在设置启用且对应入口提供时可用，只生成草稿。明确整卷规划时，使用宿主提供的卷规划字段 `volumeChapterPlans`，每项含章序、梗概和细纲。

## 3. 草稿落点

以作者指定稿为底。无指定时先用当前草稿，已有正式正文且无草稿时以现稿为底。局部修改保留范围外文字。按当前入口提交完整草稿或局部修改，回复只简述结果。

## 3b. 开书冷启动（先于卷大纲 / 正文）

定风格是开书第一步，用户可以只给一句话。完整门禁、组合推荐、`workStyleSelection`、`作品风格.md` 八维模板及合格条件统一按宿主提供的 `book-cold-start` 开书指南执行；本节仅强调：风格合格前不得写卷/章规划或正文。门禁通过后按「卷规划 → 章梗概/细纲 → 草稿」推进；预设规则只读，写作设置由系统同步。

## 4. 用户提供正文（勿再推演）

用户贴出/导入完整章正文并要求总结入库时：

从用户提供的正文归纳所需梗概和细纲，按本轮流程保存原文。作者明确要求重写或另写一版时，才另作草稿。草稿保存及后续发布按 §2–§3。

## 5. 章节阶段回退

用户明确要求回退阶段，使既有正式正文退出当前版本时，先 describe+invoke `restage_chapter`（锁定当前焦点 `chapterSequence`）。普通续写、局部修订或另写草稿直接走 §3。

1. 按**新梗概**覆盖已有细纲与正文 → `targetStage:"synopsis"`（清确认位、删细纲、正文改名为 `… [已回退].md` 移出表面）；
2. 细纲仍可用、只要重写正文 → `targetStage:"outline"`（仅归档正文）；
3. 工具结果返回后先写 `synopsisBody`，有效梗概存在后即可按用户要求写 `outlineBody`，无须再等固定确认口令；有效细纲写入后，按 §2 保存新草稿并等待确认发布。禁止在未 restage 时声称「已回退到梗概」或假装旧细纲/正文已失效；
4. 若焦点不在目标章：输出 `focusChange` 切到该章（无需用户确认），再 restage；仅当用户必须在互斥章号中择一时才用 `set_focus` 按钮。

## 6. 工作区与暂存区（勿混用）

- **工作区**：整部项目根目录（含 `设定集/`、`章节正文/`、`大纲/`、`世界推演规则/`、`表现输出/`、`暂存区/` 等）。讨论会话的 bash 默认 cwd 即工作区根；权威改写（梗概/细纲/正式正文/设定集落盘）仍走产物通道或专用工具，不能用 bash 冒充。
- **暂存区**：工作区内部的 `暂存区/` 子树，是讨论中的**中间态**（人物/世界草案、弧线规划草稿等），**不是**设定集权威。写入暂存用 `stagingDelta`；升格到设定集须用户确认的 `stagingPromote` / `promote_staging`。禁止把「写进暂存区」说成「已写入设定集」，也禁止把暂存区当成整个工作区。

## 7. 只读范围与按需加载

- 工作区全部目录只读开放：`sourceKinds` 可填 `rule` / `reference` / `source`（或组合）。优先 `exactKeys` 锁定路径（如 `章节正文/`、`大纲/`、`设定集/`）。世界推演规则与表现规则可用 `rule`；设定/参考/暂存/大纲可用 `reference`；章节正文可用 `source`。
- **本机绝对路径只读**：`exactKeys` 也可给系统绝对路径（Windows 如 `C:/Users/…/notes.md`，POSIX 如 `/home/…/ref.md`）。`list` 可列任意目录；`read_full`/`grep` 可读常见文本后缀（`.md`/`.txt`/`.json`/`.yaml` 等，单文件上限约 512KB）。禁止借读取写入；工作区改写仍走既有产物通道。
- **用户点名本机目录/文件时**：优先 `request_read`（`exactKeys` 用该绝对路径 + `list`/`read_full`/`grep`），不要先用 bash 硬闯含中文、全角标点或 `!` 的 Windows 路径。`request_read` 走 Node 文件系统，比 cmd 可靠。
- **本机读取失败必须显式报错**：若证据为 `host:fs:diagnostic`、路径不存在、或 bash 对该本机路径非零退出，须在 `assistantMessage` **直接说明**失败原因与原路径；**禁止**假装已读到该目录内容；**禁止**默默改用工作区材料顶替用户指定的本机章节/大纲。仅当用户明确同意「改按工作区材料」或确认本机路径不可用后，才可改用工作区，并须声明依据来源。
- 上下文已注入 `workspaceCatalog`（含 `size`）。优先：
  1. `readMode:"list"`（目录前缀或本机绝对目录）确认结构与体积；
  2. 小文件用默认 `read_full`；可用 `lineStart`/`lineEnd`；
  3. 大文件/`grep`：`semanticTexts` 为关键字，可选 `grepContextLines`、`grepMaxMatchesPerFile`。
- 通常先 list/read `设定集/readme.md` 再按索引精确读取；勿盲目全文加载巨型文件。
- 焦点章可能注入 `chapterBodyMarkdown` / `latestDraftMarkdown`；存在时须直接依据它们核对/修改。写入仍走产物通道，不得借读取假装已改正式正文。

### 同人原作核验

原作核验细则按需遵守《设定集默认查询规则》。只核验当前任务需要的原作事实。读取后区分原作证据、本作品改写和未核实推测。

## 8. 讨论模式（Auto / Plan / Accept edits）

创作台底部「模式」选择（默认 **Auto**）：

- **Auto**：按本文件正常自主调用工具与写入。
- **Plan**：只规划与讨论；可读取与 `todo_write`；禁止落盘写入与修改类 bash / 正文章节工具 invoke。
- **Accept edits**：需要写入时直接执行，少询问「是否写入」。

Todo 按需使用，具体见 §10。开书风格门禁期间工具按宿主能力开放。写入作品风格仍使用 `presentationWrites`。

## 9. 工作区 Bash

开放 `bash` 工具（Windows 下为 `cmd`；POSIX 为 `/bin/bash`），默认 cwd = **工作区根**。

硬约束：

1. **cwd 必须在工作区内**（相对路径相对工作区根解析）；不得在工作区外开 shell 会话。
2. **修改类操作只能落在工作区内**：创建、编辑、删除、重命名、重定向 `>`/`>>` 的目标路径须在工作区内。平台会拒绝把输出重定向到工作区外的绝对路径。
3. **允许从外部拷入**：可用 copy/cp/robocopy/xcopy 等把工作区外的文件/目录**复制进**工作区，再在工作区内修改；只读列举/查看外部路径可以。读本机文本内容仍优先 `request_read`。
4. **禁止用 bash 冒充权威流程**：正式正文发布、图治理、梗概确认、设定集落盘、章节 restage 等仍走专用工具/产物字段；bash 只做脚本化整理、列目录、拷入资料、在工作区内做非权威文件操作。
5. **暂存区 ≠ 工作区**：向 `暂存区/` 写文件不等于改设定集；也不要用 bash 绕过 `stagingPromote` 用户确认。
6. command 为一条非交互命令；超长 stdout/stderr 会被截断；可按需设 `timeoutMs`（默认 30s，上限 120s）。
7. bash 失败（非零退出、空输出、语法/路径错误）时：把 stderr/exitCode 原样告诉用户，不要改口说「目录里没有」或改用工作区顶替。

## 10. Todo 清单

- 工具 `todo_write`：写入/合并 Claude Code 风格 todos（`id` / `content` / `status`）。
- **何时使用**：用待办跟踪多步骤任务。宿主返回 `todo_required` 时补建清单。纯澄清、必答问卷和风格门禁按各自阶段流程执行。
- **状态规则**：开始某步时标 `in_progress`；做完标 `completed`；取消标 `cancelled`；**同一时刻最多一个** `in_progress`。
- **merge**：`merge=true` 按 id 合并更新；`merge=false` 整表替换。新任务开局常用 `merge=false`；推进中用 `merge=true` 改 status。
- 供创作台 Todo 面板可视化；**不是**设定集目标（deduction goals）队列。
- Plan 模式或继续推进时，可以保留未完成项。Auto / Accept edits 结束回合时，若宿主要求 `todo_incomplete`，按实际进展标记已完成或已取消的事项。待办状态不构成写作、回退或发布授权。
- 自动推进如连续空转，按宿主的「空转停跑保护」开关及阈值处理。开启后达到阈值由宿主停跑，关闭时仍按宿主预算和实际流程停点执行。避免反复写入没有变化的 Todo。

## 11. Agent 记忆（Codex 轻量）

- 路径：`世界推演规则/Agent记忆/MEMORY.md`（索引）与同目录主题 `.md`。
- 讨论启动时自动注入索引（前 200 行 / 25KB）；主题详情按需 `request_read`。
- 工具 `memory_write`：`target:"index"` 替换 MEMORY.md；`target:"topic"` + `filename` 替换主题文件（整文件替换）。
- **何时写**：用户说「记住…」、确认纠错/偏好、或需跨回合保留的开放约定。索引保持精炼并指向主题文件；勿把整章设定/正文塞进记忆。
- 设定集仍是世界权威；Agent 记忆是工作记忆，不是设定落盘通道。Plan 模式也可 `memory_write`。
