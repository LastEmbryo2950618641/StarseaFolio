import { isWorkspaceSkillPath } from "@starseafolio/contracts"

import { isChapterPlanningMarkdownPath } from "./synopsis-path.js"

/** 平台技能、卷状态和正式章节正文不能在通用编辑器里修改。 */
export function isWorkspaceDocumentReadOnly(path: string | undefined): boolean {
  return path !== undefined
    && (isWorkspaceSkillPath(path)
      || /^大纲\/[^/]+\.卷状态\.md$/iu.test(path)
      || (path.startsWith("章节正文/") && !isChapterPlanningMarkdownPath(path)))
}
