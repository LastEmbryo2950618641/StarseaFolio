import type { DiscussProceedStage } from "@starseafolio/contracts"

/** 将后端阶段映射到创作台的章节进度。 */
export type ProceedDisplayStage = "chapter_requirements" | "compose_discuss" | "body_discuss"

export const PROCEED_DISPLAY_STAGE_ORDER: readonly ProceedDisplayStage[] = [
  "chapter_requirements",
  "compose_discuss",
  "body_discuss",
]

export const PROCEED_DISPLAY_STAGE_LABELS: Record<ProceedDisplayStage, string> = {
  chapter_requirements: "新章要求",
  compose_discuss: "构思",
  body_discuss: "正文确认",
}

export function displayStageForProceedStage(stage: DiscussProceedStage): ProceedDisplayStage {
  if (stage === "chapter_requirements") return stage
  if (stage === "synopsis_discuss" || stage === "outline_discuss") return "compose_discuss"
  return "body_discuss"
}
