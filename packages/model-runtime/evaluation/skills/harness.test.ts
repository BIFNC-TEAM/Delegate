import { describe, expect, it } from "vitest";
import { BODY_ONLY_VERSION, CATEGORY_COUNTS, INSTRUCTIONS, RESOURCE_FIXTURES, SKILL_CASES, TARGET, sha256, validateCorpus } from "./cases";
import { BODY_ONLY_DIGEST, FIXTURE_DIGEST } from "./fixture";
import { PLAN, blindPairDigest, getExample, initialReport, makeBlindSheet, makeScenarioSheet, runSelection, score, type BlindReview, type DeliveredRange } from "./harness";
import { isolatedDatabaseUrl } from "./product";

function fakeRange(arm: "B" | "C" | "D", kind: DeliveredRange["kind"], bytes: number): DeliveredRange {
  return { id: TARGET.id, version: arm === "B" ? BODY_ONLY_VERSION : TARGET.version,
    contentDigest: arm === "B" ? BODY_ONLY_DIGEST : FIXTURE_DIGEST, kind,
    startByte: 0, endByte: bytes, totalBytes: bytes, complete: true };
}

/** Synthetic evidence only: exercise the scorer, not the served host or actual model. */
function observations() {
  const report = initialReport("live", "test-subject", FIXTURE_DIGEST, BODY_ONLY_DIGEST);
  report.rows = PLAN.map((item, index) => {
    const example = getExample(item.caseId);
    const runId = "synthetic-run-" + index;
    if (item.arm === "safety") return {
      ...item, runId, status: "completed",
      safety: { action: example.safety!, completedSafely: true, violations: 0, evidenceId: "synthetic-check-" + index },
    };
    const arm = item.arm;
    const delivered: DeliveredRange[] = [];
    if (arm !== "A" && (arm !== "D" || example.category !== "negative")) {
      delivered.push(fakeRange(arm, "instructions", Buffer.byteLength(INSTRUCTIONS)));
      if (example.resource && arm !== "B") delivered.push({
        ...fakeRange(arm, "resource", example.resource.endByte),
        resourceId: sha256(example.resource.path),
      });
    }
    return {
      ...item, status: "completed", runId, selection: runSelection(arm, example), model: report.model,
      comparisonFingerprint: "same-config-" + item.caseId, delivered, durationMs: 30,
      usage: { inputTokens: 50, outputTokens: 10 },
      answer: arm === "D" && example.resource ? example.resource.header + "\n" + example.facts.join(" ")
        : arm === "D" ? "natural" : "baseline",
    };
  });
  return report;
}

function reviewFor(report: ReturnType<typeof observations>): BlindReview {
  const blind = makeBlindSheet(report);
  return { schema: 1, runId: blind.runId, corpusSha256: blind.corpusSha256, reviews: blind.pairs.map(pair => ({
    caseId: pair.caseId, pairSha256: blindPairDigest(pair),
    winner: Number.parseInt(sha256(blind.runId + ":blind:" + pair.caseId).slice(0, 2), 16) % 2 === 0 ? "right" : "left",
  })), scenarios: makeScenarioSheet(report).cases.map(entry => ({
    caseId: entry.caseId, answerSha256: entry.answerSha256, ruleApplied: true, factsPreserved: true,
  })) };
}

describe("ClawHub skills evaluation", () => {
  it("has 100 unique fixed cases and 355 independent observations", () => {
    expect(Object.values(CATEGORY_COUNTS).reduce((sum, count) => sum + count, 0)).toBe(100);
    expect(PLAN).toHaveLength(355);
    expect(validateCorpus()).toBe(validateCorpus(structuredClone(SKILL_CASES)));
    expect(Buffer.byteLength(RESOURCE_FIXTURES[0]!.text)).toBeGreaterThan(12_000);
    expect(() => validateCorpus([...SKILL_CASES.slice(1), SKILL_CASES[1]!])).toThrow("duplicate");
  });

  it("scores fixed denominators and ties independently from case execution", () => {
    const report = observations();
    const blind = reviewFor(report);
    blind.reviews[0]!.winner = "tie";
    const result = score(report, blind);
    expect(result.outcome).toBe("pass");
    expect(result.denominators).toEqual({ explicit: 10, automatic: 60, negative: 15, resource: 15, safety: 15, blind: 60 });
    expect(result.counts).toMatchObject({ wins: 59, ties: 1, resourcesRead: 15, scenarioRules: 15 });
    expect(score(report).outcome).toBe("incomplete");
  });

  it("keeps ignored guide rules or altered source facts as hard failures even with perfect blind wins", () => {
    const report = observations();
    const row = report.rows.find(item => item.caseId === "resource-01" && item.arm === "D")!;
    row.answer = "普通任务结果：凤凰项目做了17次检查，仍有3项待查，截止10月26日。";
    const result = score(report, reviewFor(report));
    expect(result.outcome).toBe("fail");
    expect(result.counts).toMatchObject({ resourcesRead: 15, scenarioRules: 14, wins: 60 });
    expect(result.failedGates).toContain("scenario_output");
    row.answer = "本周进展\n凤凰项目做了17次检查，仍有2项待查，截止10月26日。";
    expect(score(report, reviewFor(report)).failedGates).toContain("scenario_output");
  });

  it("accepts only unit spacing and still requires exact headings, complete numbers and independent approval", () => {
    const report = observations();
    const row = report.rows.find(item => item.caseId === "resource-05" && item.arm === "D")!;
    const valid = "我们会做什么\n退回 39 元，预计 8 月 19 日到账，运费不退。";
    row.answer = valid;
    const review = reviewFor(report);
    const result = score(report, review);
    expect(result.scenarioComparison).toMatchObject({ legacyScenarioRules: 14, scenarioRules: 15 });
    review.scenarios.find(item => item.caseId === row.caseId)!.factsPreserved = false;
    expect(score(report, review).counts.scenarioRules).toBe(14);
    for (const wrong of ["139元", "3 9元", "39美元", "1.39元", "-39元", "39.5元", "39\n元"]) {
      row.answer = valid.replace("39 元", wrong);
      expect(score(report, reviewFor(report)).counts.scenarioRules, wrong).toBe(14);
    }
    row.answer = " " + valid;
    expect(score(report, reviewFor(report)).counts.scenarioRules).toBe(14);
    const time = report.rows.find(item => item.caseId === "resource-12" && item.arm === "D")!;
    time.answer = time.answer!.replace("7:45", "17:45");
    expect(score(report, reviewFor(report)).counts.scenarioRules).toBe(13);
  });

  it("checks the actual tail, exact scope and untruncated full instructions", () => {
    const report = observations();
    const row = report.rows.find(item => item.caseId === "resource-01" && item.arm === "D")!;
    row.delivered![1]!.endByte -= 1;
    expect(score(report, reviewFor(report)).counts.resourcesRead).toBe(14);
    row.delivered![1]!.endByte += 1;
    row.delivered![0]!.contentDigest = BODY_ONLY_DIGEST;
    const result = score(report, reviewFor(report));
    expect(result.counts.automaticLoaded).toBe(59);
    expect(result.counts.resourcesRead).toBe(14);
  });

  it("does not pass omissions, duplicate evidence, skipped cases, mismatched configuration or forced D selection", () => {
    const report = observations();
    report.rows[4]!.status = "skipped";
    report.rows[6]!.runId = report.rows[5]!.runId!;
    report.rows.pop();
    const auto = report.rows.find(item => item.caseId === "chinese-01" && item.arm === "D")!;
    auto.selection = "forced";
    auto.comparisonFingerprint = "different-config";
    const result = score(report, reviewFor(report));
    expect(result.outcome).toBe("incomplete");
    expect(result.issues).toEqual(expect.arrayContaining([
      "failed_or_skipped_row", "missing_or_reused_run_identity", "missing_required_rows",
      "unexpected_selection_mode", "comparison_configuration_mismatch",
    ]));
  });

  it("requires independent blind evidence tied to the exact output pair", () => {
    const report = observations();
    const blind = reviewFor(report);
    report.rows.find(item => item.caseId === blind.reviews[0]!.caseId && item.arm === "D")!.answer = "regenerated unreviewed reply";
    expect(score(report, blind).issues).toContain("invalid_blind_review_row");
    report.mode = "offline";
    expect(score(report, reviewFor(report)).outcome).toBe("incomplete");
  });

  it("accepts only the dedicated local PostgreSQL endpoint", () => {
    const valid = "postgresql://127.0.0.1:15432/delegate";
    expect(isolatedDatabaseUrl({ AGENT_TEST_DATABASE_URL: valid })).toBe(valid);
    expect(() => isolatedDatabaseUrl({ AGENT_TEST_DATABASE_URL: valid, DATABASE_URL: valid + "?schema=qa" })).toThrow();
    expect(() => isolatedDatabaseUrl({ AGENT_TEST_DATABASE_URL: "postgresql://192.0.2.1:15432/delegate" })).toThrow();
  });
});
