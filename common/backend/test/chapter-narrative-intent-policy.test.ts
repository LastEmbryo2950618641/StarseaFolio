import { describe, expect, it } from "vitest"

import {
  chapterNarrativeIntentPhaseAppendix,
  chapterPresentationPhaseAppendix,
  DEFAULT_CHAPTER_NARRATIVE_INTENT,
  resolveChapterNarrativeIntent,
} from "../src/application/settings/chapter-narrative-intent-policy.js"

describe("chapter narrative intent policy", () => {
  it("defaults to advance_allowed + auto", () => {
    expect(resolveChapterNarrativeIntent(undefined)).toEqual(DEFAULT_CHAPTER_NARRATIVE_INTENT)
  })

  it("injects appendix for synopsis_discuss and draft only", () => {
    const hold = chapterNarrativeIntentPhaseAppendix({
      boundaryPace: "hold_without_resolution",
      causalityFocus: "payoff",
    }, "draft")
    expect(hold).toContain("压而不决")
    expect(hold).toContain("不可逆")
    expect(hold).toContain("落点")
    expect(hold).toContain("过程性选择")
    expect(hold).toContain("可详写局部反应与余波，不提前结清本章争点")
    expect(hold).toContain("不管设定能否新造")

    const discuss = chapterNarrativeIntentPhaseAppendix(undefined, "synopsis_discuss")
    expect(discuss).toContain("可推进")
    expect(discuss).toContain("自动")

    expect(chapterNarrativeIntentPhaseAppendix(undefined, "rule_assembly")).toBeUndefined()
    expect(chapterNarrativeIntentPhaseAppendix(undefined, "settings_extraction")).toBeUndefined()
  })

  it("injects the configured prose range into discussion and draft phases", () => {
    const appendix = chapterPresentationPhaseAppendix({
      minimumWordCount: 2000,
      maximumWordCount: 3000,
      proseStyleRulePath: "表现输出/笔风规则/吞心萌动.md",
    }, "synopsis_discuss")
    expect(appendix).toContain("2000–3000")
    expect(appendix).toContain("不得改用自拟")
    expect(appendix).toContain("吞心萌动.md")
    expect(appendix).toContain("描写：自动")
    expect(appendix).toContain("自动.md")
    expect(appendix).toContain("本作品描写")
    expect(appendix).toContain("presentationWrites")
    expect(appendix).toContain("移除正文中的全部空白字符后计数")
    expect(appendix).toContain("落入本轮范围")
    expect(appendix).toContain("区间中段约 2500 字为篇幅参考")
    const locked = chapterPresentationPhaseAppendix({
      minimumWordCount: 2000,
      maximumWordCount: 3000,
      descriptionRulePath: "表现输出/描写规则/近景跟随.md",
    }, "synopsis_discuss")
    expect(locked).toContain("近景跟随.md")
    expect(locked).toContain("本轮锁定")
    expect(locked).toContain("感官描写.md")
    expect(locked).toContain("去AI味.md")
    expect(locked).not.toContain("描写：自动")
    expect(appendix).toContain("感官描写.md")
    expect(appendix).toContain("去AI味.md")
    const draft = chapterPresentationPhaseAppendix({
      minimumWordCount: 2000,
      maximumWordCount: 4500,
    }, "draft")
    expect(draft).toContain("2000–4500")
    expect(draft).toContain("区间中段约 3250 字为篇幅参考")
    expect(draft).toContain("移除正文中的全部空白字符后计数")
    expect(draft).toContain("按口径报告实数，不能用估算代替")
    expect(draft).toContain("已进入正式草稿则按阶段协议说明冲突，不删减或推迟必达情节")
    expect(draft).toContain("明确要求原样保存的全文保持原文")
  })
})
