import { z } from "zod"

import { idSchema } from "./ids.js"

export const WORLD_RULES_OVERVIEW_PATH = "世界推演规则/总览.md"
export const WORKSPACE_SKILLS_DIRECTORY = "技能"

/** Read-only paths projected from the platform skill registry into the workspace tree. */
export function isWorkspaceSkillPath(path: string): boolean {
  const normalized = path.replaceAll("\\", "/").replace(/^\.\//u, "").replace(/\/+$/u, "")
  return normalized === WORKSPACE_SKILLS_DIRECTORY || normalized.startsWith(`${WORKSPACE_SKILLS_DIRECTORY}/`)
}

export const workspaceOperationStatusValues = ["queued", "running", "completed", "failed"] as const
export const workspaceOperationStatusSchema = z.enum(workspaceOperationStatusValues)

export const workspaceOperationSchema = z.object({
  operationId: idSchema,
  projectId: idSchema,
  kind: z.enum(["save", "import_files", "import_folder", "archive", "restore", "publish"]),
  status: workspaceOperationStatusSchema,
  completedItems: z.number().int().nonnegative(),
  totalItems: z.number().int().nonnegative(),
  currentPath: z.string().optional(),
  errorCode: z.string().optional(),
})
export type WorkspaceOperation = z.infer<typeof workspaceOperationSchema>
