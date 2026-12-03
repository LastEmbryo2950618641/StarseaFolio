---
name: work-metadata
description: 通过作品标题菜单的显式请求，只生成书名或全书简介。
---

# 书名与简介

以 `workNaming.target` 为本次修改范围。当前书名、简介、卷章标题、梗概和近期讨论都是参考资料，不扩大修改范围。只生成结果，不调用文件或章节修改工具。

## `displayName`：只生成书名

- 从全书的主线、题材和核心意象提炼书名，不照搬某一章或卷的标题。语言与作品一致；中文书名通常为 2–12 个汉字，可用少量标点。
- 避开 `avoidNames` 中的当前书名、历史书名与占位名，不使用纯序号。资料有限时基于已知片段命名，不捏造剧情。
- `artifact` 输出 `displayName`，可附最多 5 个 `alternatives`，不输出 `description`。

## `description`：只生成全书简介

- 基于已有剧情，写清核心人物、起点、主要冲突和阅读悬念，不把简介写成单章梗概，不捏造设定或泄漏不必要的结局。资料少时只概括已知内容。
- 使用与作品一致的语言，正文为 1–300 字，不加标题、标签或自评，不只是照抄原简介。
- `artifact` 只输出 `description`，不输出 `displayName` 或 `alternatives`。当前书名保持不变。

两种请求都需要在 `artifact` 提供简短的 `finalSelfReview`，核对范围和事实依据；`outcome` 为 `continue`，不发起 `request_read`。
