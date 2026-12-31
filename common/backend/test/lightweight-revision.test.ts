import { randomUUID } from "node:crypto"
import { rm } from "node:fs/promises"
import { expect, it } from "vitest"
import { PROTOCOL_VERSION } from "@starseafolio/contracts"
import { FakeAiModelAdapter } from "../src/infrastructure/models/fake-ai-model-adapter.js"
import { openChapterHarness, prepareChapterPlanning, waitForRevisionGraphSync } from "./helpers/chapter-coordination-harness.js"

it("publishes without graph phases and exposes only source-backed prior events", async () => {
  const model = new FakeAiModelAdapter(randomUUID)
  const execute = model.execute.bind(model)
  const phases: string[] = []
  model.execute = async (request, options) => {
    phases.push(request.phase)
    const answer = await execute(request, options)
    if (request.phase !== "settings_extraction") return answer
    return { ...answer, result: { ...answer.result, artifact: { summary: "钥匙交接", proposals: [], events: [
      { change: "钥匙换手", witnesses: ["林舟"], quote: "林舟把钥匙交给了船长" },
      { change: "虚构线索", witnesses: [], quote: "站长已经知情" },
    ] } } }
  }
  const h = await openChapterHarness("连续性检查", { model })
  try {
    await prepareChapterPlanning(h)
    const runtime = h.container.getCurrentRuntime()
    if (!runtime) throw new Error("未打开作品")
    const { projectId, workspaceRootRef } = h
    const {revisionTaskId} = await runtime.createChapterRevisionService().startForChapterSequence({ projectId, workspaceRootRef, chapterSequence: 1, heading: "第一章 交接", body: "林舟把钥匙交给了船长。渡船离开了码头。", source: "manual" })
    phases.length = 0
    const submitted = await h.facade.handle({protocolVersion: PROTOCOL_VERSION,requestId:randomUUID(),method:"chapter.submitRevision",payload:{projectId,workspaceRootRef,revisionTaskId,mode:"direct",forced:true}})
    if (!submitted.ok) throw new Error(submitted.error.message)
    await waitForRevisionGraphSync(h.facade, projectId, workspaceRootRef, revisionTaskId)
    expect(phases).toContain("settings_extraction")
    expect(phases.filter(p=>p.startsWith("graph_"))).toEqual([])
    expect(await runtime.continuityEvidence(1)).toBe("")
    const evidence = await runtime.continuityEvidence(2)
    expect(evidence).toContain("钥匙换手")
    expect(evidence).toContain("渡船离开了码头")
    expect(evidence).not.toContain("虚构线索")
  } finally {
    await h.facade.close()
    await rm(h.root,{recursive:true,force:true})
  }
},30000)
