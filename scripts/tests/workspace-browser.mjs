import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";

// Optional smoke test against the disposable workspace-http Dashboard.
// Set DELEGATE_TEST_PLAYWRIGHT_ROOT to the folder containing node_modules.
export async function verifyWorkspaceEditor(origin, slug, session, patches = false, isolation) {
  assert.equal(new URL(origin).hostname, "127.0.0.1");
  const require = createRequire(resolve(process.env.DELEGATE_TEST_PLAYWRIGHT_ROOT, "package.json"));
  const browser = await require("playwright-core").chromium.launch({ headless: true });
  let stage = "navigation";
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const [name, value] = session.split("=");
    await context.addCookies([{ name, value, url: origin }]);
    await context.route("**/*", route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    if (isolation === "skill-console") {
      stage = "skill console";
      await page.goto(origin + "/dashboard?view=skills&lang=zh&rep=" + slug, { waitUntil: "domcontentloaded" });
      const control = name => page.getByRole("button", { name, exact: true });
      const rows = page.locator(".skills-installed-layout tbody tr[tabindex]");
      await rows.filter({ hasText: "spreadsheet-analysis" }).click();
      const other = rows.filter({ hasText: "founder-core" });
      await control("本代表补充").click();
      const editor = page.locator(".workspace-editor textarea");
      await editor.fill("UNSAVED_ADDITION");
      stage = "cancel mouse, keyboard and tab navigation";
      let dialogs = 0;
      page.on("dialog", async dialog => { dialogs++; await dialog.dismiss(); });
      await other.click();
      await other.press("Enter");
      await control("新代表默认技能").click();
      assert.equal(dialogs, 3);
      assert.equal(await editor.inputValue(), "UNSAVED_ADDITION");
      stage = "check a confirmed trial against a changed patch";
      await page.getByLabel("试用样例").fill("Analyze the CSV sample");
      await page.getByLabel(/明确指定此技能/).check();
      await control("单次试用").click();
      await control("确认草稿试用结果").click();
      const confirmed = page.getByText(/已确认，前往检查草稿并发布/);
      await confirmed.waitFor();
      await control("保存补充草稿").click();
      await page.getByText(/历史试用/).first().waitFor();
      assert.equal(await confirmed.count(), 0);
      assert.equal(await control("确认草稿试用结果").count(), 0);
      console.info("Skill console browser passed");
      return;
    }
    // Navigation buttons render before React has attached handlers. Observe the
    // settings mount effect on both cold navigation and subsequent reloads.
    const mounted = () => page.waitForResponse(r => new URL(r.url()).pathname.endsWith("/workspace/skills") &&
      r.request().method() === "GET" && r.status() === 200, { timeout: 90000 });
    await Promise.all([mounted(), page.goto(origin + "/dashboard?view=representatives&repSection=setup&setupSection=basics&lang=zh&rep=" + slug,
      { timeout: 90000, waitUntil: "domcontentloaded" })]);
    if (isolation) {
      stage = "switch representatives while a setup response is pending";
      const name = page.getByRole("textbox", { name: "代表名称", exact: true });
      const expected = await name.inputValue();
      const switchTo = async target => {
        await page.getByRole("button", { name: "代表列表与创建", exact: true }).click();
        const link = page.getByRole("link", { name: "继续配置", exact: true })
          .and(page.locator(`a[href*="rep=${encodeURIComponent(target)}&"]`));
        await link.click();
        await page.waitForURL(url => url.searchParams.get("rep") === target && url.searchParams.get("repSection") === "setup");
      };
      // Hold only the parsed response. Both GETs reach the real server;
      // React receives the first response after rendering the second form.
      await page.evaluate(sibling => {
        const original = window.fetch;
        let release;
        const pause = new Promise(resolve => { release = resolve; });
        window.delayedSetup = { release, intercepted: false, delivered: false };
        window.fetch = async (...args) => {
          const res = await original(...args);
          if (!res.url.endsWith("/" + sibling + "/setup")) return res;
          window.fetch = original;
          const read = res.json.bind(res);
          res.json = async () => {
            const payload = await read();
            window.delayedSetup.intercepted = payload.slug === sibling;
            await pause;
            window.delayedSetup.delivered = true;
            return payload;
          };
          return res;
        };
      }, isolation.sibling);
      await switchTo(isolation.sibling);
      stage = "intercept the sibling's setup before rendering";
      await page.waitForFunction(() => window.delayedSetup.intercepted);
      stage = "return to the original representative through the directory";
      await Promise.all([mounted(), switchTo(slug)]);
      await name.waitFor();
      assert.equal(await name.inputValue(), expected);
      await page.evaluate(() => window.delayedSetup.release());
      await page.waitForFunction(() => window.delayedSetup.delivered);
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      assert.equal(await name.inputValue(), expected);
      console.info("Late setup response browser passed");
      stage = "cancel browser history traversal with unsaved instructions";
      const instructions = page.locator(".workspace-editor");
      await instructions.locator("summary").first().click();
      await instructions.getByRole("button", { name: /^当前代表 AGENTS/ }).click();
      const draft = instructions.locator("textarea.workspace-code");
      const saved = await draft.inputValue();
      await draft.fill(saved + "\n# Pending\nLOCAL_ONLY");
      const current = page.url();
      const dialog = page.waitForEvent("dialog", { timeout: 5000 });
      await page.evaluate(sibling => {
        // Skip same-representative section entries on the way back to Sales.
        const entries = navigation.entries();
        const previous = entries.slice(0, navigation.currentEntry.index).reverse()
          .find(entry => new URL(entry.url).searchParams.get("rep") === sibling);
        if (!previous) throw Error("Missing previous representative");
        history.go(previous.index - navigation.currentEntry.index);
      }, isolation.sibling);
      const confirmation = await dialog;
      await confirmation.dismiss();
      assert.equal(confirmation.type(), "confirm");
      await page.waitForURL(current);
      assert.equal(new URL(page.url()).searchParams.get("rep"), slug);
      assert.match(await draft.inputValue(), /LOCAL_ONLY/);
      await draft.fill(saved);
      console.info("History draft guard passed");
      stage = "publish knowledge for one representative";
      await page.getByRole("button", { name: "发布与运行", exact: true }).click();
      await page.waitForURL(url => url.searchParams.get("repSection") === "operations" && url.searchParams.get("rep") === slug);
      const send = async label => {
        const [response] = await Promise.all([
          page.waitForResponse(r => new URL(r.url()).pathname.endsWith("/" + slug + "/versions") && r.request().method() === "POST"),
          page.getByRole("button", { name: label, exact: true }).click(),
        ]);
        assert(response.ok(), label + " HTTP " + response.status());
      };
      stage = "request knowledge review";
      await send("只发布公开知识");
      stage = "inspect knowledge review";
      await page.getByRole("heading", { name: "仅更新公开知识" }).waitFor();
      await page.getByText("公开身份、问答与资料变更", { exact: true }).waitFor();
      await page.getByText(/^对外署名 · .+/).waitFor();
      assert.equal(await page.getByText(/^身份摘要 · /).count(), 2);
      await page.getByRole("button", { name: "刷新发布状态", exact: true }).waitFor();
      stage = "expand FAQ";
      await page.locator("summary").filter({ hasText: /^常见问答/ }).last().click();
      stage = "inspect FAQ";
      await page.getByText(/SUPPORT_ONLY_AFTER/).first().waitFor();
      stage = "optional knowledge trial";
      await page.getByText("试用这次知识修正（可选）", { exact: true }).click();
      await page.getByRole("textbox", { name: "试用问题" }).fill("REFUND_KNOWLEDGE_SAMPLE");
      const trialResponse = page.waitForResponse(r => new URL(r.url()).pathname.endsWith("/workspace/trial"));
      await page.getByRole("button", { name: "试用知识修正", exact: true }).click();
      const result = await trialResponse;
      assert.equal(result.status(), 200);
      await page.getByText("Original answer", { exact: true }).first().waitFor();
      const trial = data => context.request.post(result.url(), { data });
      const csv = await trial({ ...result.request().postDataJSON(), text: "Check this CSV", operationId: crypto.randomUUID() });
      assert.equal(csv.status(), 200);
      assert.equal((await csv.json()).status, "completed");
      const payload = result.request().postDataJSON();
      assert.deepEqual(await (await trial(payload)).json(), { status: "completed" });
      assert.equal((await trial({ ...payload, text: "different" })).status(), 409);
      assert.equal((await trial({ ...payload, skills: [], operationId: crypto.randomUUID() })).status(), 400);
      stage = "confirm reviewed knowledge";
      await send("确认发布");
      stage = "verify v2";
      await page.getByText("已发布 v2。", { exact: true }).first().waitFor();
      assert.equal((await trial({ ...payload, operationId: crypto.randomUUID() })).status(), 409);
      const api = origin + "/api/dashboard/representatives/";
      const sibling = await context.request.get(api + isolation.sibling + "/setup");
      assert.equal(sibling.status(), 200);
      const sales = await sibling.json();
      assert.equal(sales.name, "Sales");
      assert.deepEqual(sales.knowledgePack.faq, isolation.faq);
      assert.equal((await context.request.get(api + isolation.other + "/workspace")).status(), 403);
      assert.equal((await context.request.post(api + isolation.other + "/versions", {
        data: { mode: "full", action: "preview" },
      })).status(), 403);
      console.info("Single representative publication browser passed");
      return;
    }
    if (patches) {
      stage = "review first publication";
      await page.getByRole("button", { name: "发布与运行", exact: true }).click();
      await page.waitForURL(url => url.searchParams.get("repSection") === "operations");
      stage = "blocked publication names the affected skill";
      const blockCapacity = (url, source) => page.route(url, route => route.fulfill({
        status: 409, json: { code: "skill_delivery_budget_exceeded", source },
      }), { times: 1 });
      await blockCapacity("**/versions", "@example/refund");
      await page.getByRole("button", { name: "预览完整发布", exact: true }).click();
      await page.getByText(/@example\/refund · .*超出模型容量/).waitFor();
      assert.equal(await page.getByRole("button", { name: "确认发布", exact: true }).count(), 0);
      stage = "preview full publication";
      await page.getByRole("button", { name: "预览完整发布", exact: true }).click();
      await page.getByText("确认完整发布", { exact: true }).waitFor();
      await page.getByText(/Owner · .*本代表 · /).first().waitFor();
      await page.getByText(/技能补充 · Owner /).first().waitFor();
      await page.getByText(/未加入 · Polish/).waitFor();
      stage = "retry publication after loss";
      await page.route("**/versions", async route => {
        const response = await route.fetch();
        assert.equal(response.status(), 201);
        await route.abort();
      }, { times: 1 });
      const publish = page.getByRole("button", { name: "确认发布", exact: true });
      await publish.click();
      await publish.click();
      await page.getByText("已发布 v1。", { exact: true }).first().waitFor();
      stage = "return to the live setup without a page reload";
      await page.getByRole("button", { name: "代表配置", exact: true }).click();
      await page.waitForURL(url => url.searchParams.get("repSection") === "setup");
      stage = "open skill settings";
      const panel = page.locator("details").filter({ has: page.locator("summary").filter({ hasText: "高级配置 · 技能与补充" }) }).last();
      await panel.locator("summary").first().click();
      const button = name => panel.getByRole("button", { name, exact: true });
      for (const [tab, marker] of [["本代表补充", "LOCAL_ONLY"], ["Owner 共享补充", "SHARED_ONLY"]]) {
        stage = tab;
        await button(tab).click();
        const editor = panel.locator("textarea");
        await editor.fill(marker);
        await button("保存补充草稿").click();
        await panel.getByText("已保存到草稿，线上未变。").waitFor();
        if (tab === "本代表补充") {
          stage = "apply personal addition";
          await button("预览生效内容").click();
          const proposed = panel.locator(".workspace-preview pre").last();
          await proposed.filter({ hasText: marker }).waitFor();
          assert.match(await proposed.innerText(), /KEEP_OWNER_AMOUNTS/);
          await button("保存并生效").click();
          await panel.getByText(/指令已生效/).waitFor();
        } else {
          stage = "apply shared addition";
          await button(tab).click();
          await button("查看受影响的代表").click();
          await panel.getByRole("button", { name: /全部确认/ }).click();
          await panel.getByText("已生效", { exact: true }).waitFor();
        }
      }
      console.info("Skill patch browser passed");
      // Exercise the version selector separately from the real release and
      // trust checks covered by workspace-publication.pg.test.ts.
      stage = "switch a simulated pending upgrade to the published patch editor";
      const endpoint = "**/workspace/skills/*";
      let edited;
      const fixture = async route => {
        const request = route.request();
        const url = new URL(request.url());
        if (request.method() === "POST") {
          edited = request.postDataJSON();
          return route.fulfill({ json: { revisionId: "pinned-edit" } });
        }
        const live = url.searchParams.get("onlineVersionId") === "published";
        return route.fulfill({ json: { items: [], segments: [], comparison: null, before: null,
          useLocal: true, useOwner: true, choiceRevision: live ? 2 : 4, canApply: live,
          fallback: live && url.searchParams.get("scope") === "representative" ? "Old text" : "",
          ...(live ? { releaseId: "old", version: "1.0", onlineVersionId: "published" }
            : { releaseId: "new", version: "2.0", online: { versionId: "published", version: "1.0" } }) } });
      };
      await page.route(endpoint, fixture);
      await button("组合预览").click();
      await button("编辑线上技能补充 · v1.0").click();
      await button("返回升级草稿").waitFor();
      await button("本代表补充").click();
      await panel.locator("textarea").waitFor();
      assert.equal(await panel.locator("textarea").inputValue(), "Old text");
      await panel.getByLabel("采用此版本的 Owner 补充").uncheck();
      await button("保存补充草稿").click();
      await panel.getByText("已保存到草稿，线上未变。").waitFor();
      assert.equal(edited.onlineVersionId, "published");
      assert.equal(edited.releaseId, "old");
      assert.equal(edited.expectedChoice, 2);
      assert.equal(edited.useOwner, false);
      await button("返回升级草稿").click();
      await button("编辑线上技能补充 · v1.0").waitFor();
      await page.unroute(endpoint, fixture);
      console.info("Simulated patch switch browser passed");
      stage = "preview original and later revision";
      await page.getByRole("button", { name: "发布与运行", exact: true }).click();
      await page.getByRole("button", { name: "查看修订", exact: true }).click();
      const history = page.getByRole("region", { name: "恢复预览" });
      const original = history.getByRole("button", { name: /^发布时/ });
      await history.getByText(/KEEP_OWNER_AMOUNTS/).first().waitFor();
      assert.equal(await original.getAttribute("aria-pressed"), "true");
      assert.match(await original.innerText(), /完整发布/);
      assert.match(await history.getByRole("button", { name: /^修订 2/ }).innerText(), /本代表的技能补充设置/);
      assert.match(await history.getByRole("button", { name: /^修订 3/ }).innerText(), /Owner 共同技能补充/);
      assert.doesNotMatch(await history.innerText(), /LOCAL_ONLY|SHARED_ONLY/);
      await history.getByRole("button", { name: /^修订 3/ }).click();
      await history.getByText(/SHARED_ONLY/).waitFor();
      assert.match(await history.innerText(), /LOCAL_ONLY/);
      assert.equal(await history.getByRole("button", { name: "确认恢复" }).count(), 0);
      await original.click();
      stage = "blocked restore clears earlier confirmation";
      const confirmRestore = history.getByRole("button", { name: "确认恢复" });
      await confirmRestore.waitFor();
      await blockCapacity("**/activate", "AGENTS.md");
      await confirmRestore.click();
      await page.getByText(/AGENTS\.md · .*超出模型容量/).waitFor();
      assert.equal(await confirmRestore.count(), 0);
      await original.click();
      stage = "restore original after response loss";
      const apply = history.getByRole("button", { name: "确认恢复" });
      await apply.waitFor();
      await page.route("**/activate", async route => {
        const response = await route.fetch();
        assert.equal(response.status(), 200);
        await route.abort();
      }, { times: 1 });
      await apply.click();
      await apply.click();
      await page.getByText(/已恢复 v1/).first().waitFor();
      await page.getByRole("button", { name: "查看修订", exact: true }).click();
      await history.getByText(/已是当前配置/).waitFor();
      console.info("Restore browser passed");
      stage = "keep local setup on conflict";
      await page.getByRole("button", { name: "代表配置", exact: true }).click();
      const nameInput = page.getByRole("textbox", { name: "代表名称", exact: true });
      await nameInput.fill("LOCAL_UNSAVED");
      const setup = origin + "/api/dashboard/representatives/" + slug + "/setup";
      const snapshot = await (await context.request.get(setup)).json();
      const send = data => context.request.patch(setup, { data });
      assert.equal((await send(snapshot)).status(), 400);
      const other = { ...snapshot, operationId: crypto.randomUUID(), name: "SERVER_DRAFT", publicMode: false };
      assert.equal((await send({ ...other, knowledgePackRevision: undefined })).status(), 400);
      assert.equal((await send({ ...other, slug: "another-representative" })).status(), 400);
      const saved = await send(other);
      assert.equal(saved.status(), 200);
      assert.equal((await saved.json()).publicMode, false);
      assert.equal((await send(other)).status(), 200);
      assert.equal((await send({ ...other, publicMode: true })).status(), 409);
      const save = page.getByRole("button", { name: "保存代表配置", exact: true });
      await save.click();
      const loadLatest = page.getByRole("button", { name: /载入最新草稿/ });
      await loadLatest.waitFor();
      assert.equal(await nameInput.inputValue(), "LOCAL_UNSAVED");
      await loadLatest.click();
      assert.equal(await nameInput.inputValue(), "SERVER_DRAFT");
      await page.getByText("查看此前未保存的输入", { exact: true }).click();
      await page.locator("pre").filter({ hasText: "LOCAL_UNSAVED" }).waitFor();
      stage = "setup lost response";
      const attempts = [];
      await page.route("**/setup", async route => {
        if (route.request().method() !== "PATCH") return route.continue();
        attempts.push(route.request().postDataJSON().operationId);
        const res = await route.fetch();
        assert.equal(res.status(), 200);
        if (attempts.length === 1) return route.abort();
        return route.fulfill({ response: res });
      });
      await nameInput.fill("RETRIED_DRAFT");
      await save.click();
      await page.getByRole("alert").filter({ hasText: "操作失败" }).first().waitFor();
      await save.click();
      await page.getByText("草稿已保存，发布新版本后对访客生效。", { exact: true }).first().waitFor();
      assert.equal(attempts.length, 2);
      assert.equal(attempts[0], attempts[1]);
      const latest = await (await context.request.get(setup)).json();
      assert.equal(latest.knowledgePackRevision, snapshot.knowledgePackRevision + 2);
      assert.equal(latest.name, "RETRIED_DRAFT");
      const replay = await send(other);
      assert.equal(replay.status(), 200);
      assert.equal(Number(replay.headers()["x-setup-replayed-revision"]), snapshot.knowledgePackRevision + 1);
      assert.equal((await replay.json()).name, latest.name);
      console.info("Setup conflict and replay browser passed");
      return;
    }
    const area = page.locator(".workspace-editor");
    const button = name => area.getByRole("button", { name });
    const open = area.locator("summary").first();
    await open.focus();
    await open.press("Enter");
    stage = "switch sources";
    await button(/^Owner 共享 AGENTS/).press("Enter");
    const code = area.locator("textarea.workspace-code");
    await code.fill("[开]\n# 基础配置\n```yaml\n语气: 清晰\n```\n# 服务\n上级内容");
    await button(/^保存Owner 共享草稿/).click();
    await area.getByText(/共享草稿已保存/).waitFor();
    await button(/^当前代表 AGENTS/).click();
    assert.equal(await area.getByRole("button", { name: /组织|分组/ }).count(), 0);
    stage = "inheritance";
    await area.getByRole("checkbox", { name: /Owner 共享/ }).check();
    const original = "[开]\n# 基础配置\n```yaml\n名称: 售后\n职责: 解答问题\n语气: {继承: Owner}\n回复语言: [zh-CN, en]\n转人工用语: 稍等\n```\n# 自定义\n保留正文";
    await code.fill(original);
    await button("基础表单").press("Enter");
    assert.equal(await area.getByLabel("语气来源").inputValue(), "Owner");
    await area.getByText("Owner 共享 · 清晰").waitFor();
    const role = area.getByLabel("职责", { exact: true });
    await role.fill("处理退换货");
    await button(/^当前代表 AGENTS/).press("Enter");
    assert.match(await code.inputValue(), /处理退换货[\s\S]*保留正文/);
    const savedText = await code.inputValue();
    stage = "handwritten base cannot be overwritten by the form";
    const handwritten = "[开]\n# 基础配置\n请用自己的话回答。\n# 自定义\n保留正文";
    await code.fill(handwritten);
    await button("基础表单").click();
    await area.getByText(/^表单只读/).waitFor();
    assert.equal(await role.count() > 0 && await role.isEditable(), false);
    await button(/^当前代表 AGENTS/).click();
    assert.equal(await code.inputValue(), handwritten);
    await code.fill(savedText);
    await button("基础表单").click();
    await role.waitFor();
    assert(await role.isEditable());
    assert.equal(await role.inputValue(), "处理退换货");
    await button(/^当前代表 AGENTS/).click();
    stage = "search by complete heading path";
    const headings = "\n# 售前\n## 退款\n说明\n# 售后 [关]\n## 退款\n### 时间\n时限";
    await code.fill(savedText + headings);
    await area.locator(".workspace-outline summary").click();
    const search = area.getByRole("searchbox");
    await search.fill("退款");
    assert.equal(await area.locator(".workspace-outline button").count(), 3);
    await search.fill("售后 / 退款 / 时间");
    await button(/随上级暂停/).press("Enter");
    assert.equal(await code.evaluate(input => input.value.slice(input.selectionStart).startsWith("### 时间")), true);
    await code.fill(savedText + headings.replace("售后 [关]", "售后 [开]"));
    await button(/售后 \/ 退款 \/ 时间 · 开启/).waitFor();
    await code.fill(savedText);
    stage = "leave guard";
    let prevented = false;
    page.once("dialog", async dialog => {
      prevented = dialog.type() === "confirm";
      await dialog.dismiss();
    });
    await page.evaluate(() => {
      const link = document.createElement("a");
      link.href = "/dashboard?view=inbox";
      document.body.append(link);
      link.click();
      link.remove();
    });
    assert(prevented);
    assert.match(await code.inputValue(), /处理退换货/);
    stage = "recover from network failure";
    await page.route("**/workspace", route => route.abort(), { times: 1 });
    await button(/^保存当前代表草稿/).click();
    await area.getByText(/无法确认保存结果/).waitFor();
    assert.match(await code.inputValue(), /处理退换货/);
    await button(/^保存当前代表草稿/).click();
    await area.getByText(/当前代表草稿已保存/).waitFor();
    stage = "narrow live preview";
    await page.setViewportSize({ width: 390, height: 844 });
    await button("预览生效内容").click();
    await button("保存并生效").waitFor();
    assert(await area.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    assert(await area.evaluate(node => node.getBoundingClientRect().right <= innerWidth + 1));
    stage = "lost confirmation response";
    await page.route("**/workspace/instructions", async route => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      await route.abort();
    }, { times: 1 });
    await button("保存并生效").press("Enter");
    await button("重试确认").click();
    await area.getByText(/指令已生效/).waitFor();
    await button("预览生效内容").click();
    await area.getByText(/没有待生效的变化/).waitFor();
    stage = "trial without any skills";
    await area.getByText("只试用工作指令（可选）").click();
    await area.getByLabel("试用问题").fill("退货需要多久？");
    await button("试用指令").click();
    await area.getByText("Original answer").waitFor();
    assert(await area.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    stage = "lost trial response";
    await page.route("**/workspace/trial", async route => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      await route.abort();
    }, { times: 1 });
    await button("试用指令").click();
    await button("查询试用状态").click();
    await area.getByText(/试用已完成。未保存回答原文/).waitFor();
    stage = "shared impact without publishing a local draft";
    await code.fill(savedText + "\n# 草稿\nDO_NOT_APPLY");
    await button(/^Owner 共享 AGENTS/).click();
    await code.fill("[开]\n# 基础配置\n```yaml\n语气: 清晰\n```\n# 服务\n新的共享要求");
    await button(/^保存Owner 共享草稿/).click();
    await button("查看受影响的代表").click();
    await area.getByText("对照指令").click();
    await area.getByText(/新的共享要求/).filter({ visible: true }).last().waitFor();
    const comparison = await area.locator("section.workspace-preview pre").allTextContents();
    assert.equal(comparison.length, 2);
    assert(!comparison.join("").includes("DO_NOT_APPLY"));
    assert(comparison[1].includes("新的共享要求"));
    assert(await area.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    await button(/^全部确认/).click();
    await area.locator("section.workspace-preview").getByText("已生效", { exact: true }).waitFor();
    await button("刷新影响列表").click();
    await area.getByText("没有受影响的代表。").waitFor();
    await button(/^当前代表 AGENTS/).click();
    assert.match(await code.inputValue(), /DO_NOT_APPLY/);
    stage = "stale revision, recover and clear";
    const endpoint = origin + "/api/dashboard/representatives/" + slug + "/workspace";
    const current = await (await context.request.get(endpoint)).json();
    const update = await context.request.post(endpoint, { data: { action: "save", scope: "representative",
      selection: current.selection, operationId: crypto.randomUUID(), expectedRevision: current.representative.revisionId,
      text: "[开]\n# Another window\nNEW_DRAFT" } });
    assert.equal(update.status(), 200);
    await button(/^保存当前代表草稿/).click();
    await area.getByText(/草稿已在别处更新/).waitFor();
    assert.match(await code.inputValue(), /DO_NOT_APPLY/);
    await button(/^以最新草稿继续/).click();
    assert.match(await code.inputValue(), /NEW_DRAFT/);
    await area.getByText("对照之前未保存的输入").click();
    await area.locator("pre").filter({ hasText: "DO_NOT_APPLY" }).last().waitFor();
    page.once("dialog", dialog => dialog.accept());
    await button(/^清空/).click();
    assert.equal((await code.inputValue()).trim(), "[开]");
    await button(/^保存当前代表草稿/).click();
    await area.getByText(/当前代表草稿已保存/).waitFor();
    await area.getByText(/当前代表 · 草稿历史/).click();
    await area.getByText(/^#\d+ · /).first().waitFor();
    await area.locator("details details summary").filter({ hasText: /^#\d+ · / }).nth(1).click();
    await button("载入编辑区").first().click();
    assert.match(await code.inputValue(), /NEW_DRAFT/);
    stage = "mount knowledge library";
    // Use a new page to avoid navigating away from unsaved instruction text.
    const library = await context.newPage();
    await library.setViewportSize({ width: 390, height: 844 });
    // The table shell is server rendered. Wait for the client effect that
    // loads this representative before sending the first keyboard event.
    const [loaded] = await Promise.all([
      library.waitForResponse(response => new URL(response.url()).pathname === "/api/dashboard/knowledge-assets"
        && response.request().method() === "GET"),
      library.goto(origin + "/dashboard?view=knowledge&lang=zh&rep=" + slug, { waitUntil: "domcontentloaded" }),
    ]);
    assert.equal(loaded.status(), 200);
    stage = "open knowledge import with keyboard";
    const trigger = library.locator(".knowledge-page-header button");
    await trigger.focus();
    await trigger.press("Enter");
    const modal = library.getByRole("dialog", { name: "导入知识" });
    await modal.waitFor();
    await library.waitForFunction(() => document.activeElement?.closest(".knowledge-import-dialog") != null);
    stage = "choose knowledge file with keyboard";
    const chooser = library.waitForEvent("filechooser");
    await modal.getByRole("button", { name: /点击选择/ }).press("Enter");
    await (await chooser).setFiles([{ name: "观影会主持手册".repeat(8) + ".txt", mimeType: "text/plain", buffer: Buffer.from("放映") }]);
    await modal.locator(".knowledge-upload-list article").waitFor();
    assert.equal(await library.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.equal(await modal.locator(".knowledge-upload-list").evaluate(el => el.scrollWidth <= el.clientWidth), true);
    stage = "restore knowledge import trigger focus";
    await library.keyboard.press("Escape");
    await modal.waitFor({ state: "detached" });
    await library.waitForFunction(() => document.activeElement?.matches(".knowledge-page-header button"));
    await library.close();
    console.info("Workspace browser passed at 1280 and 390 px");
  } catch (error) {
    console.error("Workspace browser failure at", stage, error.name);
    throw error;
  } finally {
    await browser.close();
  }
}
