/* global document, innerHeight, innerWidth, console */
import assert from "node:assert/strict"
import process from "node:process"
import { existsSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { chromium } from "playwright-core"

// Start `corepack pnpm dev:android` first, or point WORLDSEED_ANDROID_APK_PREVIEW_URL
// at a local android-apk mode session to check the native shell's discussion layout.
// This check never submits model work.
const apkPreviewUrl = process.env.WORLDSEED_ANDROID_APK_PREVIEW_URL
const executablePath = [
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE, chromium.executablePath(),
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
].find((candidate) => candidate !== undefined && existsSync(candidate))
assert.ok(executablePath, "Chromium or Edge is required")
const browser = await chromium.launch({ executablePath, headless: true })
const output = resolve(process.env.WORLDSEED_MOBILE_TEST_OUTPUT ?? "output/mobile-workbench")
await mkdir(output, { recursive: true })
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, ...(apkPreviewUrl === undefined ? {} : { isMobile: true, hasTouch: true }) })
const errors = []
const forbiddenCalls = []
let chapterDetailsChecked = false
let useLongHistory = false
page.on("pageerror", (error) => { errors.push(error.message) })
page.on("console", (entry) => { if (entry.type() === "error") errors.push(entry.text()) })
await page.route(apkPreviewUrl === undefined ? "**/api/rpc" : "**/rpc", async (route) => {
  const { method } = route.request().postDataJSON()
  const allowed = /(?:\.get|\.read|\.list|\.resolve|\.resolveByPath|\.findActiveRevision|\.contextUsage|\.streamPeek|\.headMeta|\.paths|\.readAsOf|\.branches|\.neighborhood|\.search|\.open|\.readRevision)$/.test(method)
    || method === "synopsis.conversation.start"
  if (!allowed) {
    forbiddenCalls.push(method)
    await route.abort()
    return
  }
  if (apkPreviewUrl !== undefined && method === "synopsis.conversation.list") {
    const response = await route.fetch()
    const result = await response.json()
    if (result.ok) {
      const { projectId } = route.request().postDataJSON().payload
      result.data.messages = useLongHistory ? Array.from({ length: 20 }, (_, index) => ({
        messageId: `layout-message-${index}`,
        projectId,
        sessionId: result.data.session?.sessionId ?? "layout-session",
        role: index % 2 === 0 ? "user" : "assistant",
        content: `布局测试消息 ${index + 1}：${"历史对话用于验证消息区独立滚动。".repeat(10)}`,
        createdAtMs: index,
      })) : []
    }
    await route.fulfill({ response, json: result })
    return
  }
  await route.continue()
})
const nav = (name) => page.getByRole("navigation", { name: "手机工作台" }).getByRole("button", { name, exact: true })
async function visible(locator) { await locator.waitFor({ state: "visible" }) }
async function insideViewport(locator) {
  const box = await locator.boundingBox()
  assert.ok(box, "control has a bounding box")
  const viewport = page.viewportSize()
  assert.ok(box.x >= -1 && box.y >= -1 && box.x + box.width <= viewport.width + 1 && box.y + box.height <= viewport.height + 1,
    `control fits viewport: ${JSON.stringify(box)}`)
}
async function settingsPages(width) {
  const workbench = await page.locator(".app-shell").elementHandle()
  const originalPane = await page.locator(".app-shell").getAttribute("data-mobile-pane")
  const composer = page.locator(".creation-desk-composer textarea")
  const canEditComposer = await composer.isVisible()
  const previousText = canEditComposer ? await composer.inputValue() : undefined
  if (canEditComposer) await composer.fill("设置页面往返测试：这段未发送内容应保留。")
  if (canEditComposer) assert.equal(await composer.inputValue(), "设置页面往返测试：这段未发送内容应保留。", "draft after typing")
  async function wholePage(settingsPage) {
    await visible(settingsPage)
    assert.equal(await page.locator(".workbench-screen").isVisible(), false)
    assert.equal(await page.locator(".workbench-screen").evaluate((el) => el.inert), true)
    assert.equal(await page.locator(".dialog-backdrop:visible").count(), 0)
    assert.equal(await settingsPage.getAttribute("role"), "region")
    const box = await settingsPage.boundingBox()
    assert.equal(box.x, 0)
    assert.equal(box.y, 0)
    assert.equal(box.width, width)
    assert.equal(box.height, page.viewportSize().height)
  }
  await page.getByTestId("project-settings-trigger").click()
  const settings = page.getByTestId("project-settings-dialog")
  await wholePage(settings)
  assert.equal(await settings.getAttribute("data-view"), "list")
  await page.screenshot({ path: resolve(output, `settings-list-${width}.png`) })
  await settings.getByPlaceholder("搜索设置").fill("世界图")
  assert.equal(await settings.locator(".settings-section-group button").count(), 1)
  await settings.getByPlaceholder("搜索设置").fill("")
  let savedDraft
  for (const section of ["推演执行", "资料检索", "世界图", "推演历史", "模型服务", "工作目录", "关于"]) {
    await settings.getByRole("button", { name: section, exact: true }).click()
    assert.equal(await settings.getAttribute("data-view"), "detail")
    assert.equal(await settings.locator(".settings-navigation").isVisible(), false)
    const editor = settings.locator(".settings-editor")
    assert.ok(await editor.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), `${section}/${width} has no horizontal overflow`)
    if (section === "推演执行") {
      const calls = editor.locator("label").filter({ hasText: "最大模型调用次数" }).locator("input")
      savedDraft = await calls.inputValue()
      await calls.fill("123")
      await page.screenshot({ path: resolve(output, `settings-detail-${width}.png`) })
    }
    await settings.getByRole("button", { name: "返回设置列表", exact: true }).click()
  }
  await settings.getByRole("button", { name: "推演执行", exact: true }).click()
  const calls = settings.locator("label").filter({ hasText: "最大模型调用次数" }).locator("input")
  assert.equal(await calls.inputValue(), "123")
  await calls.fill(savedDraft)
  await settings.getByRole("button", { name: "返回设置列表", exact: true }).click()
  await settings.getByRole("button", { name: "返回创作界面", exact: true }).click()
  assert.equal(await workbench.evaluate((el) => el.isConnected), true)
  assert.equal(await page.locator(".app-shell").getAttribute("data-mobile-pane"), originalPane)
  if (canEditComposer) assert.equal(await composer.inputValue(), "设置页面往返测试：这段未发送内容应保留。", "draft after project settings")
  await page.getByTestId("model-config-trigger").click()
  const models = page.getByTestId("model-configuration-dialog")
  await wholePage(models)
  await page.screenshot({ path: resolve(output, `models-list-${width}.png`) })
  await models.getByRole("button", { name: /添加配置/ }).click()
  const selector = models.getByTestId("model-profile-selector")
  assert.equal(await models.locator("label.model-field").filter({ hasText: "配置名称" }).locator("input").inputValue(), "")
  assert.notEqual(await selector.inputValue(), "__add_profile__")
  await models.getByRole("button", { name: "删除所选模型配置", exact: true }).click()
  await models.getByRole("button", { name: "返回模型配置列表", exact: true }).click()
  await models.locator(".settings-option-row").nth(1).click()
  assert.equal(await models.locator(".settings-options-page").isVisible(), false)
  assert.ok(await models.locator(".model-editor").evaluate((el) => el.scrollWidth <= el.clientWidth + 1), `model fields/${width} have no horizontal overflow`)
  const name = models.locator("label.model-field").filter({ hasText: "配置名称" }).locator("input")
  const previous = await name.inputValue()
  await name.fill("尚未保存的测试配置")
  await models.getByRole("button", { name: "返回模型配置列表", exact: true }).click()
  await models.getByRole("button", { name: /尚未保存的测试配置/ }).click()
  assert.equal(await name.inputValue(), "尚未保存的测试配置")
  await name.fill(previous)
  if (canEditComposer) assert.equal(await composer.inputValue(), "设置页面往返测试：这段未发送内容应保留。", "draft during model settings")
  await page.screenshot({ path: resolve(output, `models-detail-${width}.png`) })
  await page.keyboard.press("Escape")
  assert.equal(await models.getAttribute("data-view"), "list")
  await models.getByRole("button", { name: "返回创作界面", exact: true }).click()
  assert.equal(await workbench.evaluate((el) => el.isConnected), true)
  assert.equal(await page.locator(".app-shell").getAttribute("data-mobile-pane"), originalPane)
  assert.equal(await page.getByTestId("model-config-trigger").evaluate((el) => el === document.activeElement), true)
  if (canEditComposer) {
    assert.equal(await composer.inputValue(), "设置页面往返测试：这段未发送内容应保留。")
    await composer.fill(previousText)
  }
}
async function openApkDiscussion() {
  const cards = page.getByTestId("launcher-book-card")
  const book = process.env.WORLDSEED_MOBILE_TEST_BOOK === undefined ? cards.first() : cards.filter({ hasText: process.env.WORLDSEED_MOBILE_TEST_BOOK }).first()
  await book.click()
  await page.getByRole("dialog", { name: "书籍操作", exact: true }).getByRole("button", { name: "打开", exact: true }).click()
  await visible(page.getByTestId("synopsis-conversation"))
  assert.equal(await nav("写作设置").count(), 0, "uses the APK's compact navigation")
  assert.equal(await page.locator(".editor-area > .editor-tabs").count(), 0)
}

async function checkApkDiscussion() {
  const thread = page.locator(".creation-desk-thread")
  const footer = page.locator(".creation-desk-footer")
  const composer = footer.locator("textarea")
  const send = footer.getByTestId("creation-desk-send")
  async function checkLayout() {
    await insideViewport(composer)
    await insideViewport(send)
    const [panelBox, threadBox, footerBox, sendBox] = await Promise.all([
      page.locator("#workbench-editor").boundingBox(), thread.boundingBox(), footer.boundingBox(), send.boundingBox(),
    ])
    assert.ok(threadBox.height >= 48, `discussion needs a usable message area: ${JSON.stringify(threadBox)}`)
    assert.ok(threadBox.y >= panelBox.y - 1 && threadBox.y + threadBox.height <= footerBox.y + 1, "messages are between navigation and input")
    assert.ok(Math.abs(footerBox.y + footerBox.height - panelBox.y - panelBox.height) <= 1, "input footer reaches the bottom of the discussion pane")
    assert.ok(sendBox.y >= footerBox.y && sendBox.y + sendBox.height <= footerBox.y + footerBox.height, "send is not clipped")
    assert.equal(await send.evaluate((button) => {
      const box = button.getBoundingClientRect()
      return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
    }), true, "send button is in the visible hit-test area")
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    return footerBox
  }
  await page.goto(apkPreviewUrl)
  await openApkDiscussion()
  await visible(thread.locator(".creation-desk-empty"))
  await checkLayout()
  await page.screenshot({ path: resolve(output, "android-discussion-empty.png") })

  useLongHistory = true
  await page.getByRole("button", { name: "返回书库", exact: true }).click()
  await openApkDiscussion()
  await visible(thread.locator(".creation-desk-message").first())
  for (const [width, height] of [[320, 844], [390, 844], [840, 844], [390, 460]]) {
    await page.setViewportSize({ width, height })
    await composer.fill("这段测试文字不会发送。")
    const before = await checkLayout()
    const scrollDistance = await thread.evaluate((el) => {
      el.scrollTop = 0
      const start = el.scrollTop
      el.scrollTop = el.scrollHeight
      return el.scrollTop - start
    })
    assert.ok(scrollDistance > 0, "long history scrolls inside the message area")
    assert.deepEqual(await checkLayout(), before, "scrolling history does not move the input footer")
    assert.equal(await composer.inputValue(), "这段测试文字不会发送。")
    if (height === 460) assert.equal(await footer.locator(".creation-desk-control-stack").isVisible(), false)
    await page.screenshot({ path: resolve(output, `android-discussion-${width}x${height}.png`) })
  }
  await composer.blur()
  await page.setViewportSize({ width: 390, height: 844 })
  await visible(footer.locator(".creation-desk-control-stack"))
  await checkLayout()
  await page.setViewportSize({ width: 1366, height: 900 })
  await visible(page.locator(".editor-area > .editor-tabs"))
  await insideViewport(send)
  assert.equal(await page.getByRole("navigation", { name: "手机工作台" }).count(), 0)
  assert.deepEqual(forbiddenCalls, [])
  assert.deepEqual(errors, [])
  console.log("Android APK discussion layout passed: empty and long history, independent scroll, and reduced viewport; no model work submitted.")
}

async function checkWebWorkbench() {
  await page.goto(process.env.WORLDSEED_MOBILE_PREVIEW_URL ?? "http://localhost:8081/")
  assert.match(await page.title(), /StarseaFolio/)
  const cards = page.getByTestId("launcher-book-card")
  const book = process.env.WORLDSEED_MOBILE_TEST_BOOK === undefined ? cards.first() : cards.filter({ hasText: process.env.WORLDSEED_MOBILE_TEST_BOOK }).first()
  await book.waitFor({ state: "visible" })
  const bookName = await book.locator(".launcher-book-title").innerText()
  const searchInput = page.getByRole("searchbox", { name: "搜索书籍" })
  await searchInput.fill("__没有这本测试书__")
  assert.equal(await cards.count(), 0)
  await visible(page.getByRole("status"))
  await searchInput.fill(bookName)
  await book.click()
  const bookSheet = page.getByRole("dialog", { name: "书籍操作", exact: true })
  for (const name of ["打开", "更换封面", "删除"]) await visible(bookSheet.getByRole("button", { name, exact: true }))
  await bookSheet.getByRole("button", { name: "删除", exact: true }).click()
  await visible(page.getByTestId("delete-book-dialog"))
  await page.getByTestId("delete-book-dialog").getByRole("button", { name: "取消", exact: true }).click()
  await book.click()
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    bookSheet.getByRole("button", { name: "更换封面", exact: true }).click(),
  ])
  const sourceImage = await page.screenshot()
  await chooser.setFiles({ name: "test-cover.png", mimeType: "image/png", buffer: sourceImage })
  await visible(page.getByTestId("image-crop-dialog"))
  await visible(page.getByRole("slider", { name: "封面缩放", exact: true }))
  await page.getByRole("button", { name: "取消更换封面", exact: true }).click()
  await book.click()
  await page.waitForFunction(() => Math.abs(document.querySelector('.mobile-bottom-sheet').getBoundingClientRect().bottom - innerHeight) < 1)
  await page.screenshot({ path: resolve(output, "book-actions.png") })
  await bookSheet.getByRole("button", { name: "打开", exact: true }).click()
  // Existing conversation hydration must finish before testing unsent text preservation.
  await visible(page.locator(".creation-desk-message, .creation-desk-empty").first())
  await visible(page.getByTestId("synopsis-conversation").locator(":scope[data-session-id]"))
  for (const width of [320, 390, 840]) {
    await page.setViewportSize({ width, height: 844 })
    await settingsPages(width)
    for (const name of ["讨论", "章节", "目录", "写作设置", "工具"]) await insideViewport(nav(name))
    await nav("讨论").click()
    assert.equal(await page.getByTestId("creation-desk-model-quick").count(), 0)
    await page.getByTestId("creation-desk-advanced-trigger").click()
    const modelSheet = page.getByRole("dialog", { name: "模型与操作", exact: true })
    await visible(modelSheet)
    await page.waitForFunction(() => Math.abs(document.querySelector('.mobile-bottom-sheet').getBoundingClientRect().bottom - innerHeight) < 1)
    await insideViewport(modelSheet)
    for (const label of ["选择模型", "模型效果", "讨论模式"]) await visible(modelSheet.getByRole("combobox", { name: label, exact: true }))
    const mode = modelSheet.getByRole("combobox", { name: "讨论模式", exact: true })
    const previousMode = await mode.inputValue()
    await mode.selectOption("plan")
    assert.equal(await mode.inputValue(), "plan")
    await mode.selectOption(previousMode)
    await page.screenshot({ path: resolve(output, `model-sheet-${width}.png`) })
    await modelSheet.getByRole("button", { name: "关闭 模型与操作", exact: true }).click()
    await modelSheet.waitFor({ state: "detached" })
    await page.getByTestId("creation-desk-todo-trigger").click()
    const todoSheet = page.getByRole("dialog", { name: "Todo", exact: true })
    await visible(todoSheet)
    await page.waitForFunction(() => Math.abs(document.querySelector('.mobile-bottom-sheet').getBoundingClientRect().bottom - innerHeight) < 1)
    await insideViewport(todoSheet)
    await page.screenshot({ path: resolve(output, `todo-sheet-${width}.png`) })
    await page.locator(".mobile-sheet-backdrop").click({ position: { x: 12, y: 12 } })
    await todoSheet.waitFor({ state: "detached" })
    await page.getByTestId("creation-desk-todo-trigger").click()
    await visible(todoSheet)
    await page.waitForFunction(() => Math.abs(document.querySelector('.mobile-bottom-sheet').getBoundingClientRect().bottom - innerHeight) < 1)
    const header = await todoSheet.locator("header").first().boundingBox()
    await page.mouse.move(header.x + 60, header.y + 30)
    await page.mouse.down()
    await page.mouse.move(header.x + 60, header.y + 140, { steps: 8 })
    await page.mouse.up()
    await todoSheet.waitFor({ state: "detached" })
    assert.equal(await page.locator("#root").evaluate((root) => root.inert), false)
    await nav("写作设置").click()
    const settings = page.locator(".creation-desk-writing-settings[open]")
    await visible(settings)
    await insideViewport(settings)
    assert.equal(await page.getByTestId("setting-novel-major-category").locator("option").count(), 4)
    assert.equal(await page.getByTestId("setting-novel-subcategory").locator("option").count(), 6)
    await settings.locator("summary").click()
    await nav("目录").click()
    await visible(page.locator(".workspace-tree"))
    const readme = page.getByRole("button", { name: "readme.md（固定文件，可编辑内容但不可删除）", exact: true })
    if (!(await readme.isVisible())) await page.getByRole("button", { name: "设定集", exact: true }).click()
    await readme.click()
    await visible(page.getByRole("button", { name: "关闭 设定集/readme.md", exact: true }))
    await page.getByRole("button", { name: "关闭 设定集/readme.md", exact: true }).click()
    await nav("章节").click()
    const chapter = page.locator('[data-testid^="chapter-panel-card-"]').first()
    if (await chapter.count() > 0) {
      chapterDetailsChecked = true
      await chapter.click()
      await visible(page.getByRole("tablist", { name: "章节详情" }))
      for (const name of ["章节信息", "剧情梗概", "剧情细纲", "草稿", "正文"]) {
        await page.getByRole("tab", { name, exact: true }).click()
        await visible(page.getByRole("tabpanel", { name, exact: true }))
      }
      await page.getByRole("button", { name: "返回章节列表", exact: true }).click()
      await page.locator('[data-testid^="chapter-panel-volume-header-"]').first().click()
      await visible(page.getByRole("tablist", { name: "卷详情" }))
      for (const name of ["卷信息", "梗概", "大纲"]) await page.getByRole("tab", { name, exact: true }).click()
      await page.getByRole("button", { name: "返回章节列表", exact: true }).click()
    } else {
      await visible(page.getByText("尚未检测到章节文件。可在创作台讨论生成梗概或正文。", { exact: true }))
    }
    await nav("工具").click()
    await page.getByRole("tab", { name: "正文推演任务", exact: true }).click()
    await visible(page.getByRole("region", { name: "正文推演任务" }))
    await page.getByRole("tab", { name: "图治理任务", exact: true }).click()
    await visible(page.getByRole("region", { name: "图治理任务" }))
    await page.getByTestId("project-settings-trigger").click()
    const projectDialog = page.getByTestId("project-settings-dialog")
    await insideViewport(projectDialog)
    assert.equal(await projectDialog.getAttribute("data-view"), "list")
    await projectDialog.getByRole("button", { name: "推演执行", exact: true }).click()
    await visible(projectDialog.getByRole("button", { name: "返回设置列表", exact: true }))
    assert.equal(await projectDialog.locator(".settings-navigation").isVisible(), false)
    await projectDialog.getByRole("button", { name: "返回设置列表", exact: true }).click()
    await page.getByRole("button", { name: "返回创作界面", exact: true }).click()
    await page.getByTestId("model-config-trigger").click()
    const modelDialog = page.getByTestId("model-configuration-dialog")
    await insideViewport(modelDialog)
    assert.equal(await modelDialog.getAttribute("data-view"), "list")
    await modelDialog.locator(".settings-option-row").nth(1).click()
    const profileSelector = page.getByTestId("model-profile-selector")
    const originalProfile = await profileSelector.inputValue()
    const originalOptionCount = await profileSelector.locator("option").count()
    assert.equal(await profileSelector.locator("option").first().getAttribute("value"), "__add_profile__")
    await profileSelector.selectOption("__add_profile__")
    const addedProfile = await profileSelector.inputValue()
    assert.notEqual(addedProfile, originalProfile)
    assert.notEqual(addedProfile, "__add_profile__")
    assert.equal(await profileSelector.locator("option").count(), originalOptionCount + 1)
    const nameField = modelDialog.locator("label.model-field").filter({ hasText: "配置名称" }).locator("input")
    const urlField = modelDialog.locator("label.model-field").filter({ hasText: "Base URL" }).locator("input")
    assert.equal(await nameField.inputValue(), "")
    assert.equal(await urlField.inputValue(), "")
    assert.equal(await modelDialog.locator(".secret-input input").inputValue(), "")
    await nameField.fill("DOM 临时空配置")
    await profileSelector.selectOption(originalProfile)
    await profileSelector.selectOption(addedProfile)
    assert.equal(await nameField.inputValue(), "DOM 临时空配置")
    await page.screenshot({ path: resolve(output, `profile-dropdown-${width}.png`) })
    await modelDialog.getByRole("button", { name: "删除所选模型配置", exact: true }).click()
    assert.equal(await profileSelector.locator("option").count(), originalOptionCount)
    await modelDialog.getByRole("button", { name: "返回模型配置列表", exact: true }).click()
    await visible(modelDialog.getByRole("button", { name: /添加配置/ }))
    await modelDialog.getByRole("button", { name: "返回创作界面", exact: true }).click()
    await nav("讨论").click()
    await insideViewport(page.locator(".creation-desk-send"))
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    assert.equal(await page.locator("vite-error-overlay").count(), 0)
    await page.screenshot({ path: resolve(output, `discussion-${width}.png`) })
  }
  await page.setViewportSize({ width: 1366, height: 900 })
  await settingsPages(1366)
  await visible(page.locator(".workspace-tree"))
  assert.equal(await page.getByRole("navigation", { name: "手机工作台" }).count(), 0)
  await visible(page.getByTestId("creation-desk-model-quick"))
  await page.getByTestId("creation-desk-todo-trigger").click()
  await visible(page.getByTestId("creation-desk-todo-popover"))
  assert.equal(await page.locator(".mobile-bottom-sheet").count(), 0)
  await page.getByRole("button", { name: "关闭 Todo", exact: true }).click()
  await page.screenshot({ path: resolve(output, "desktop-web.png") })
  assert.deepEqual(forbiddenCalls, [])
  assert.deepEqual(errors, [])
  await writeFile(resolve(output, "result.json"), JSON.stringify({ passed: true, widths: [320, 390, 840, 1366], chapterDetailsChecked, forbiddenCalls, errors }, null, 2))
  console.log("Mobile workbench DOM checks passed at 320, 390, 840, 1366px; no model work submitted.")
}

try {
  if (apkPreviewUrl === undefined) await checkWebWorkbench()
  else await checkApkDiscussion()
} catch (error) {
  await page.screenshot({ path: resolve(output, "failure.png") }).catch(() => undefined)
  await writeFile(resolve(output, "failure.json"), JSON.stringify({ error: error.message, errors, forbiddenCalls, text: await page.locator("body").innerText() }, null, 2))
  throw error
} finally {
  await browser.close()
}
