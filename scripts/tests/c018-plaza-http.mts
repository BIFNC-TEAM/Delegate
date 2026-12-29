// Run via c018-core.sh --plaza. Only the judge is simulated. Next reads the
// live public directory before and after each recommendation.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { getOwnerRepresentativeBillingCatalog, publishOwnerBillingPriceVersion } from "../../packages/web-data/src/owner-billing-products";
import { prisma } from "../../packages/web-data/src/prisma";

type Prompt = { task: string; candidates: { id: number; text: string[] }[] };
type Input = { origin: string; rep: { id: string; slug: string }; ownerId: string; hiddenSlug: string };

export function plazaFixture() {
  const db = new URL(process.env.DATABASE_URL!);
  assert.equal(db.hostname, "127.0.0.1");
  assert.equal(db.pathname, "/c018_flow_http_test");
  const prompts: Prompt[] = [];
  let duringJudge: (() => Promise<void>) | undefined;
  let mutationError: unknown;
  return {
    async reply(input: Prompt) {
      prompts.push(input);
      if (duringJudge) {
        const change = duringJudge;
        duringJudge = undefined;
        try { await change(); } catch (error) { mutationError = error; }
      }
      const evidence = input.task.includes("无依据") ? "所有套餐永久免费" : "测试产品";
      return { results: input.candidates.map(({ id }) => ({ id, score: 2, need: "测试产品", evidence })) };
    },

    async verify({ origin, rep, ownerId, hiddenSlug }: Input) {
      assert.equal(new URL(origin).hostname, "127.0.0.1");
      const endpoint = origin + "/plaza/recommend";
      const recommend = async (task: string) => {
        const response = await fetch(endpoint, {
          method: "POST", headers: { origin, "content-type": "application/json" },
          body: JSON.stringify({ task }), signal: AbortSignal.timeout(60_000),
        });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("cache-control"), "private, no-store");
        return (await response.json()).results;
      };
      assert.equal((await recommend(rep.slug))[0]?.card.slug, rep.slug);
      assert.deepEqual(await recommend(hiddenSlug), []);
      assert.deepEqual(await recommend("测试产品，预算 50 元，最多人民币4.99元"), []);
      assert.deepEqual(await recommend("测试产品，只要 免费"), []);
      assert.equal(prompts.length, 0);

      const { chromium } = await import(process.env.HANDOFF_PLAYWRIGHT_MODULE || "playwright");
      const browser = await chromium.launch({ headless: true, executablePath: process.env.HANDOFF_CHROMIUM_PATH });
      try {
        const page = await browser.newPage();
        page.setDefaultTimeout(30_000);
        await page.route("**/*", (route: any) =>
          new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
        await page.goto(origin + "/plaza", { timeout: 60_000 });
        const cards = page.locator(".d-plaza-card");
        assert.equal(await cards.count(), 1);
        assert.equal(await cards.locator(".d-agent-id code").innerText(), rep.slug);
        const submit = async (task: string, status: number) => {
          await page.getByLabel("描述你想完成的任务").fill(task);
          const [response] = await Promise.all([
            page.waitForResponse(endpoint), page.locator(".d-plaza-assistant-tools button").click(),
          ]);
          assert.equal(response.status(), status);
          return response.json();
        };
        const task = "测试产品，预算人民币 5.00 元";
        const { results } = await submit(task, 200);
        assert.equal(results.length, 1);
        const { card } = results[0];
        assert.equal(card.slug, rep.slug);
        assert.equal(card.mode, "TRIAL_THEN_CREDITS");
        assert.equal(Math.min(...card.offers.map((offer: { amountCents: number }) => offer.amountCents)), 500);
        // Compare the entire judge input to public fields, excluding the price,
        // creator, raw database rows, unpublished service and private drafts.
        const text = [card.name, card.intro, ...card.publicQuestions,
          ...card.offers.flatMap((offer: { name: string; description: string | null }) => [offer.name, offer.description])].filter(Boolean);
        assert.deepEqual(prompts, [{ task, candidates: [{ id: 0, text }] }]);
        await cards.getByText("公开资料提到「测试产品」", { exact: true }).waitFor();
        await cards.getByText("套餐 ¥5 起，起价在预算内", { exact: true }).waitFor();
        assert.equal(await cards.locator(".d-service-address").getAttribute("href"), "/reps/" + rep.slug);
        await submit("测试产品，无依据", 503);
        await page.getByText(/AI 推荐暂时不可用/).waitFor();
        assert.equal(await cards.count(), 0);
      } finally {
        await browser.close();
      }

      // Change the public price after filtering and before the model returns.
      const scope = { ownerId, representativeSlug: rep.slug };
      const catalog = await getOwnerRepresentativeBillingCatalog(scope);
      const product = catalog.products.find(item => item.activePriceVersion?.amountMinor === 500);
      const price = product?.activePriceVersion;
      assert.ok(product && price);
      duringJudge = async () => {
        await publishOwnerBillingPriceVersion({
          ...scope, productId: product.id, requestId: randomUUID(), idempotencyKey: randomUUID(),
          priceVersion: { expectedRevision: product.revision, expectedActivePriceVersionId: price.id,
            price: { amountMinor: 600, entitlementUnits: price.entitlementUnits, handoffAllowance: "NONE" } },
        });
      };
      assert.deepEqual(await recommend("测试产品，预算 5 元"), []);
      assert.equal(mutationError, undefined);
      assert.equal(prompts.length, 3);
      assert.deepEqual(await recommend("测试产品，预算 5 元"), []);
      assert.equal(prompts.length, 3);
      duringJudge = async () => {
        await prisma.representativeChannelBinding.update({
          where: { representativeId_kind: { representativeId: rep.id, kind: "WEB" } },
          data: { desiredState: "PAUSED" },
        });
      };
      assert.deepEqual(await recommend("测试产品，预算 6 元"), []);
      assert.equal(mutationError, undefined);
      assert.deepEqual(await recommend(rep.slug), []);
      assert.equal(prompts.length, 4);
      console.log("Plaza HTTP and Chromium verified: exact ID, budgets, public evidence, invalid output, repricing and pause");
    },
  };
}
