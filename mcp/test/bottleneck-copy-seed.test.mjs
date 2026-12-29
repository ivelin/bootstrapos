/**
 * Bottleneck-only boards become a card without copying that sentence
 * into the kill line or the next step.
 * Fixtures: fictional alpha. No mentee names.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DATED_STOP_RULE_PROMPT,
  STAND_IN_PAY_OR_USE_MEASURE,
  cardFromScoreboard,
  formatInitiativeCard,
  formatSpokenCard,
  initiativesFromLegacy,
  isActivePayOrUse,
  normalizeInitiatives,
} from "../dist/initiative-card.js";
import { isKillCondition } from "../dist/board-plain-words.js";
import { REPO_ROOT } from "./helpers.mjs";

const BOTTLENECK = "operators who already pay";

function legacyCard() {
  return cardFromScoreboard({
    slug: "alpha",
    label: "alpha",
    journeyPhase: 1,
    gate: "hold",
    scoreboard: { constraint_this_week: BOTTLENECK },
  });
}

describe("bottleneck-copy SQL", () => {
  it("does not set session_replication_role and guards a present subject", () => {
    const migration = fs.readFileSync(
      path.join(REPO_ROOT, "mcp/supabase/migrations/20261201_bootstrap_os_blank_bottleneck_copies.sql"),
      "utf8",
    );
    const rollback = fs.readFileSync(
      path.join(REPO_ROOT, "mcp/supabase/rollbacks/20261201_bootstrap_os_blank_bottleneck_copies.sql"),
      "utf8",
    );
    for (const sql of [migration, rollback]) {
      assert.equal(sql.includes("session_replication_role"), false);
      assert.match(sql, /DISABLE TRIGGER ideas_audit_write/);
      assert.match(sql, /ENABLE TRIGGER ideas_audit_write/);
      assert.match(sql, /-- subject_active_guard/);
      assert.match(sql, /bootstrap_os\.current_subject_active\(\)/);
    }
  });
});

describe("bottleneck-only card seed", () => {
  it("leaves the kill line and the next step blank and shows both prompts", () => {
    const rows = initiativesFromLegacy({ constraint_this_week: BOTTLENECK });
    assert.equal(rows[0].premise, BOTTLENECK);
    assert.equal(rows[0].measure, STAND_IN_PAY_OR_USE_MEASURE);
    assert.equal(rows[0].killLine, "");
    assert.notEqual(rows[0].killLine, BOTTLENECK);
    assert.equal(rows[0].next, "");
    assert.notEqual(rows[0].next, BOTTLENECK);
    const card = legacyCard();
    assert.equal(card.bottleneck.premise, BOTTLENECK);
    assert.equal(card.bottleneck.measure, STAND_IN_PAY_OR_USE_MEASURE);
    assert.equal(card.bottleneck.killLine, "");
    assert.notEqual(card.bottleneck.next, BOTTLENECK);
    const spoken = formatInitiativeCard(card).join("\n");
    assert.match(spoken, new RegExp(`\\*\\*The #1 bottleneck is ${BOTTLENECK}\\.\\*\\*`));
    assert.match(spoken, new RegExp(`\\*\\*Stop rule:\\*\\* ${DATED_STOP_RULE_PROMPT}`));
    assert.match(spoken, /\*\*Next:\*\* No step is written down yet\./);
    assert.doesNotMatch(spoken, /20\d{2}-\d{2}-\d{2}/);
    const bet = spoken.split("\n").find((line) => line.includes("🎯"));
    const cells = bet.split("|").map((cell) => cell.trim());
    assert.match(cells[1], new RegExp(BOTTLENECK));
    assert.equal(cells[3], "—");
  });

  it("keeps a supporting next step the founder wrote", () => {
    const rows = initiativesFromLegacy({
      constraint_this_week: BOTTLENECK,
      supporting: [
        {
          role: "advisor",
          state: "promise",
          clock: "—",
          nextAction: BOTTLENECK,
          lastObservedFact: "office hours tip recorded",
        },
      ],
    });
    assert.equal(rows[0].kind, "customer_check");
    assert.equal(rows[0].killLine, "");
    assert.equal(rows[0].next, "");
    const advisor = rows.find((row) => row.kind === "advisor");
    assert.equal(advisor.next, BOTTLENECK);
  });

  it("keeps a founder kill line and a founder next step on a stored card", () => {
    const card = cardFromScoreboard({
      slug: "alpha",
      label: "alpha",
      journeyPhase: 1,
      gate: "hold",
      scoreboard: {
        constraint_this_week: BOTTLENECK,
        initiatives: [
          {
            id: "bet",
            kind: "customer_check",
            premise: BOTTLENECK,
            measure: "pay or use",
            killLine: "stop if nobody pays by 2026-06-01",
            status: "active",
            last: "",
            next: "call two plants",
            outcome: "none",
            impact: "none",
            evidence: "stated",
          },
        ],
      },
    });
    assert.equal(card.bottleneck.killLine, "stop if nobody pays by 2026-06-01");
    assert.equal(card.bottleneck.next, "call two plants");
    const spoken = formatSpokenCard({ label: "alpha", card });
    assert.doesNotMatch(spoken, /Stop rule/);
    assert.match(spoken, /call two plants/);
    assert.doesNotMatch(spoken, /No step is written down yet/);
  });

  it("shows the stop-rule prompt for a stored blank kill line and keeps a supplied next step", () => {
    const card = cardFromScoreboard({
      slug: "alpha",
      label: "alpha",
      journeyPhase: 1,
      gate: "hold",
      scoreboard: {
        initiatives: [
          {
            id: "bet",
            kind: "customer_check",
            premise: BOTTLENECK,
            measure: "pay or use",
            killLine: "",
            status: "active",
            last: "",
            next: "call two plants",
            outcome: "none",
            impact: "none",
            evidence: "stated",
          },
        ],
      },
    });
    assert.equal(card.bottleneck.id, "bet");
    assert.equal(card.bottleneck.killLine, "");
    assert.notEqual(card.bottleneck.killLine, BOTTLENECK);
    assert.equal(card.bottleneck.next, "call two plants");
    const spoken = formatSpokenCard({ label: "alpha", card });
    assert.match(spoken, new RegExp(`\\*\\*Stop rule:\\*\\* ${DATED_STOP_RULE_PROMPT}`));
    assert.match(spoken, /\*\*Next:\*\* call two plants\./);
    assert.doesNotMatch(spoken, /No step is written down yet/);
  });

  it("leaves the empty-company next prompt alone and does not add a stop-rule line", () => {
    const card = cardFromScoreboard({
      slug: "alpha",
      label: "alpha",
      journeyPhase: 1,
      gate: "hold",
      scoreboard: { schema_version: 1 },
    });
    const spoken = formatSpokenCard({ label: "alpha", card });
    assert.match(spoken, /\*\*Next:\*\* No step is written down yet\./);
    assert.doesNotMatch(spoken, /Stop rule/);
  });

  it("still rejects a write that omits the kill line", () => {
    const hit = normalizeInitiatives([
      {
        id: "bet",
        kind: "customer_check",
        premise: BOTTLENECK,
        measure: "pay or use",
        killLine: "",
        status: "active",
        last: "",
        next: "call two plants",
        outcome: "none",
        impact: "none",
        evidence: "stated",
      },
    ]);
    assert.equal(hit.ok, false);
  });

  it("shows the stand-in win sentence with a blank kill line and next step", () => {
    const rows = initiativesFromLegacy({ constraint_this_week: BOTTLENECK });
    assert.equal(rows[0].measure, "You name the win: a first payment or real use.");
    assert.equal(rows[0].killLine, "");
    assert.equal(rows[0].next, "");
    const card = legacyCard();
    assert.equal(card.bottleneck.measure, "You name the win: a first payment or real use.");
    assert.equal(card.bottleneck.killLine, "");
    assert.equal(card.bottleneck.next, "");
    assert.equal(isActivePayOrUse(card.bottleneck), true);
  });

  it("still counts a stored pay or use row as active pay-or-use", () => {
    const stored = {
      status: "active",
      measure: "pay or use",
    };
    assert.equal(isActivePayOrUse(stored), true);
    assert.equal(isKillCondition("pay or use"), true);
    const card = cardFromScoreboard({
      slug: "alpha",
      label: "alpha",
      journeyPhase: 1,
      gate: "hold",
      scoreboard: {
        initiatives: [
          {
            id: "bet",
            kind: "customer_check",
            premise: BOTTLENECK,
            measure: "pay or use",
            killLine: "stop if nobody pays by 2026-06-01",
            status: "active",
            last: "",
            next: "call two plants",
            outcome: "none",
            impact: "none",
            evidence: "stated",
          },
        ],
      },
    });
    assert.equal(card.bottleneck.measure, "pay or use");
    assert.equal(isActivePayOrUse(card.bottleneck), true);
    assert.equal(
      isActivePayOrUse({
        status: "active",
        measure: "You name the win: a first payment or real use.",
      }),
      true,
    );
    assert.equal(isKillCondition("You name the win: a first payment or real use."), true);
  });
});

describe("where-are-we.py bottleneck-only card", () => {
  it("does not copy the bottleneck into the kill line or the next step", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bos-card-"));
    const base = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "templates/company/state/company-state.json"), "utf8"),
    );
    base.companyId = "alpha";
    base.constraintThisWeek = BOTTLENECK;
    fs.copyFileSync(
      path.join(REPO_ROOT, "templates/company/state/company-state.schema.json"),
      path.join(dir, "company-state.schema.json"),
    );
    fs.writeFileSync(path.join(dir, "company-state.json"), JSON.stringify(base));
    const out = execFileSync(
      "python3",
      [path.join(REPO_ROOT, "templates/company/state/where-are-we.py"), path.join(dir, "company-state.json")],
      { encoding: "utf8" },
    );
    assert.match(out, new RegExp(BOTTLENECK));
    assert.match(out, /\*\*alpha\*\*: operators who already pay\. You name the win: a first payment or real use\./);
    assert.doesNotMatch(out, /The goal is You name the win/);
    assert.match(out, /\*\*Stop rule:\*\* Write a dated stop rule\./);
    assert.match(out, /\*\*Next:\*\* No step is written down yet\./);
    const bet = out.split("\n").find((line) => line.includes("🎯"));
    const cells = bet.split("|").map((cell) => cell.trim());
    assert.match(cells[1], new RegExp(BOTTLENECK));
    assert.equal(cells[3], "—");
    assert.doesNotMatch(out, /20\d{2}-\d{2}-\d{2}/);
  });

  it("treats a dash kill line as unwritten", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bos-card-"));
    const base = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "templates/company/state/company-state.json"), "utf8"),
    );
    base.companyId = "alpha";
    base.initiatives = [
      {
        id: "bet",
        kind: "customer_check",
        premise: BOTTLENECK,
        measure: "pay or use",
        killLine: "—",
        status: "active",
        last: "",
        next: "call two plants",
        outcome: "none",
        impact: "none",
        evidence: "stated",
      },
    ];
    fs.copyFileSync(
      path.join(REPO_ROOT, "templates/company/state/company-state.schema.json"),
      path.join(dir, "company-state.schema.json"),
    );
    fs.writeFileSync(path.join(dir, "company-state.json"), JSON.stringify(base));
    const out = execFileSync(
      "python3",
      [path.join(REPO_ROOT, "templates/company/state/where-are-we.py"), path.join(dir, "company-state.json")],
      { encoding: "utf8" },
    );
    assert.match(out, /\*\*Stop rule:\*\* Write a dated stop rule\./);
    assert.match(out, /\*\*Next:\*\* call two plants\./);
    assert.match(out, /The goal is someone pays or uses it\./);
  });
});
