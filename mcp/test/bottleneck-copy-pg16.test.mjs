/**
 * Throwaway PostgreSQL 16. Re-seed blanks kill line and next step only when
 * they exactly equal the bottleneck sentence. Fictional boards. Never prod.
 */
import { execFileSync } from "node:child_process";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.join(__dirname, "..", "supabase", "migrations");
const ROLLBACK = path.join(
  __dirname,
  "..",
  "supabase",
  "rollbacks",
  "20261201_bootstrap_os_blank_bottleneck_copies.sql",
);
const BIN = "/usr/lib/postgresql/16/bin";

let dataDir;
let psqlBin;
let pgCtl;
let port;

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const assigned = server.address().port;
      server.close(() => resolve(String(assigned)));
    });
  });
}

function psql(sql) {
  const file = path.join(dataDir, `stmt-${process.hrtime.bigint()}.sql`);
  fs.writeFileSync(file, sql);
  return execFileSync(
    psqlBin,
    ["-h", dataDir, "-p", port, "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-t", "-A", "-f", file],
    { encoding: "utf8" },
  );
}

function board(slug) {
  return JSON.parse(
    psql(`
      SELECT ideas.scoreboard::text
      FROM bootstrap_os.ideas AS ideas
      JOIN bootstrap_os.companies AS companies ON companies.id = ideas.company_id
      WHERE companies.slug = '${slug}' AND ideas.slug = 'default';
    `).trim(),
  );
}

function bet(slug) {
  return board(slug).initiatives.find((row) => row.id === "bet");
}

function auditTriggerState() {
  return psql(`
    SELECT t.tgenabled
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'bootstrap_os'
      AND c.relname = 'ideas'
      AND t.tgname = 'ideas_audit_write';
  `).trim();
}

function insertBoard(slug, scoreboard) {
  const json = JSON.stringify(scoreboard).replace(/'/g, "''");
  psql(`
    INSERT INTO bootstrap_os.companies (slug, label) VALUES ('${slug}', '${slug}');
    INSERT INTO bootstrap_os.ideas (company_id, slug, name, journey_phase, loop_stage, current_gate, scoreboard)
    SELECT id, 'default', '${slug}', 1, 1, 'hold', '${json}'::jsonb
    FROM bootstrap_os.companies WHERE slug = '${slug}';
  `);
}

function customer(premise, killLine, next, constraint) {
  return {
    schema_version: 1,
    constraint_this_week: constraint ?? premise,
    initiatives: [
      {
        id: "bet",
        kind: "customer_check",
        premise,
        measure: "pay or use",
        killLine,
        status: "active",
        last: "",
        next,
        outcome: "none",
        impact: "none",
        evidence: "stated",
      },
    ],
  };
}

describe("PostgreSQL 16 bottleneck-copy re-seed", { concurrency: false }, () => {
  before(async () => {
    assert.ok(fs.existsSync(path.join(BIN, "initdb")), "PostgreSQL 16 initdb is required");
    port = await freePort();
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bos-reseed-pg16-"));
    execFileSync(
      path.join(BIN, "initdb"),
      ["-D", dataDir, "--auth=trust", "--username", process.env.USER || "postgres", "--no-instructions"],
      { stdio: "ignore" },
    );
    pgCtl = path.join(BIN, "pg_ctl");
    psqlBin = path.join(BIN, "psql");
    execFileSync(
      pgCtl,
      [
        "-D",
        dataDir,
        "-w",
        "-t",
        "30",
        "-l",
        path.join(dataDir, "server.log"),
        "-o",
        `-p ${port} -k ${dataDir} -c listen_addresses=`,
        "start",
      ],
      { stdio: "ignore" },
    );
    psql(`
      DO $$ BEGIN CREATE ROLE anon NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN CREATE ROLE authenticated NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE SCHEMA IF NOT EXISTS extensions;
      CREATE EXTENSION IF NOT EXISTS pgcrypto;
      CREATE OR REPLACE FUNCTION auth.uid()
      RETURNS uuid LANGUAGE sql STABLE AS $$
        SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid
      $$;
      CREATE OR REPLACE FUNCTION auth.jwt()
      RETURNS jsonb LANGUAGE sql STABLE AS $$
        SELECT jsonb_build_object(
          'email', NULLIF(current_setting('request.jwt.claim.email', true), ''),
          'sub', NULLIF(current_setting('request.jwt.claim.sub', true), '')
        )
      $$;
      CREATE TABLE auth.users (
        id uuid PRIMARY KEY,
        email text,
        email_confirmed_at timestamptz,
        deleted_at timestamptz,
        banned_until timestamptz,
        is_anonymous boolean
      );
    `);
    const files = fs.readdirSync(MIGRATIONS).filter((name) => name.endsWith(".sql")).sort();
    for (const name of files) {
      psql(fs.readFileSync(path.join(MIGRATIONS, name), "utf8"));
    }
  });

  after(() => {
    if (pgCtl && dataDir) {
      try {
        execFileSync(pgCtl, ["-D", dataDir, "-w", "-t", "30", "-m", "immediate", "stop"], { stdio: "ignore" });
      } catch {
        /* cluster already stopped */
      }
    }
    if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it("blanks exact copies, leaves founder text, is idempotent, and rollback restores", () => {
    const copied = "operators who already pay";
    const alpha = customer(copied, copied, copied);
    alpha.initiatives.push({
      id: "advisor-1",
      kind: "advisor",
      premise: "office hours",
      measure: "a tip",
      killLine: "advisor cannot promote",
      status: "proposed",
      last: "tip recorded",
      next: copied,
      outcome: "none",
      impact: "none",
      evidence: "stated",
    });
    insertBoard("fixture-copy", alpha);
    insertBoard("fixture-keep", customer(copied, "stop if nobody pays by 2026-06-01", "call two plants"));
    insertBoard("fixture-partial", customer(copied, copied, "call two plants"));
    insertBoard("fixture-untouched", customer(copied, copied, copied));
    insertBoard("fixture-split", customer("a different bet", "week bottleneck", "a different bet", "week bottleneck"));

    const auditsBefore = psql(`SELECT count(*) FROM bootstrap_os.audit_events;`).trim();
    const first = psql(`
      SELECT bootstrap_os.blank_bottleneck_copies(ARRAY['fixture-copy', 'fixture-keep', 'fixture-partial', 'fixture-split']::text[]);
    `).trim();
    assert.equal(first, "3");
    const auditsAfter = psql(`SELECT count(*) FROM bootstrap_os.audit_events;`).trim();
    assert.equal(auditsAfter, auditsBefore);
    assert.equal(auditTriggerState(), "O");

    const alphaBet = bet("fixture-copy");
    assert.equal(alphaBet.premise, copied);
    assert.equal(alphaBet.killLine, "");
    assert.notEqual(alphaBet.killLine, copied);
    assert.equal(alphaBet.next, "");
    assert.notEqual(alphaBet.next, copied);
    assert.equal(board("fixture-copy").initiatives.find((row) => row.id === "advisor-1").next, copied);

    const bravoBet = bet("fixture-keep");
    assert.equal(bravoBet.killLine, "stop if nobody pays by 2026-06-01");
    assert.equal(bravoBet.next, "call two plants");
    assert.equal(bravoBet.premise, copied);

    const charlieBet = bet("fixture-partial");
    assert.equal(charlieBet.premise, copied);
    assert.equal(charlieBet.killLine, "");
    assert.equal(charlieBet.next, "call two plants");

    assert.equal(bet("fixture-untouched").killLine, copied);
    assert.equal(bet("fixture-untouched").next, copied);

    const echoBet = bet("fixture-split");
    assert.equal(echoBet.premise, "a different bet");
    assert.equal(echoBet.killLine, "");
    assert.equal(echoBet.next, "");
    assert.equal(board("fixture-split").constraint_this_week, "week bottleneck");

    const backupBefore = psql(`
      SELECT count(*) FROM bootstrap_os.bottleneck_copy_reseed_backup
      WHERE company_slug IN ('fixture-copy', 'fixture-keep', 'fixture-partial', 'fixture-untouched', 'fixture-split');
    `).trim();
    assert.equal(backupBefore, "3");
    const second = psql(`
      SELECT bootstrap_os.blank_bottleneck_copies(ARRAY['fixture-copy', 'fixture-keep', 'fixture-partial', 'fixture-split']::text[]);
    `).trim();
    assert.equal(second, "0");
    assert.equal(bet("fixture-copy").killLine, "");
    assert.equal(bet("fixture-copy").next, "");
    const backupAfter = psql(`
      SELECT count(*) FROM bootstrap_os.bottleneck_copy_reseed_backup
      WHERE company_slug IN ('fixture-copy', 'fixture-keep', 'fixture-partial', 'fixture-untouched', 'fixture-split');
    `).trim();
    assert.equal(backupAfter, backupBefore);
    const prior = psql(`
      SELECT prior_kill_line || '|' || prior_next
      FROM bootstrap_os.bottleneck_copy_reseed_backup b
      JOIN bootstrap_os.ideas i ON i.id = b.idea_id
      JOIN bootstrap_os.companies c ON c.id = i.company_id
      WHERE c.slug = 'fixture-copy' AND b.initiative_id = 'bet';
    `).trim();
    assert.equal(prior, `${copied}|${copied}`);

    psql(fs.readFileSync(ROLLBACK, "utf8"));
    const restored = psql(`
      SELECT bootstrap_os.restore_bottleneck_copies(ARRAY['fixture-copy', 'fixture-keep', 'fixture-partial', 'fixture-untouched', 'fixture-split']::text[]);
    `).trim();
    assert.equal(restored, "3");
    assert.equal(auditTriggerState(), "O");
    assert.equal(bet("fixture-copy").killLine, copied);
    assert.equal(bet("fixture-copy").next, copied);
    assert.equal(bet("fixture-copy").premise, copied);
    assert.equal(bet("fixture-partial").killLine, copied);
    assert.equal(bet("fixture-partial").next, "call two plants");
    assert.equal(bet("fixture-split").killLine, "week bottleneck");
    assert.equal(bet("fixture-split").next, "a different bet");
    assert.equal(bet("fixture-keep").killLine, "stop if nobody pays by 2026-06-01");
    assert.equal(bet("fixture-untouched").killLine, copied);
    assert.equal(board("fixture-copy").initiatives.find((row) => row.id === "advisor-1").next, copied);

    const restoredAgain = psql(`
      SELECT bootstrap_os.restore_bottleneck_copies(ARRAY['fixture-copy', 'fixture-keep', 'fixture-partial', 'fixture-split']::text[]);
    `).trim();
    assert.equal(restoredAgain, "0");
    assert.equal(bet("fixture-copy").killLine, copied);

    const reblank = psql(`
      SELECT bootstrap_os.blank_bottleneck_copies(ARRAY['fixture-copy', 'fixture-partial', 'fixture-split']::text[]);
    `).trim();
    assert.equal(reblank, "3");
    assert.equal(bet("fixture-copy").killLine, "");
    assert.equal(bet("fixture-copy").next, "");
    const priorStill = psql(`
      SELECT prior_kill_line || '|' || prior_next || '|' || count(*)::text
      FROM bootstrap_os.bottleneck_copy_reseed_backup
      WHERE company_slug = 'fixture-copy' AND initiative_id = 'bet'
      GROUP BY prior_kill_line, prior_next;
    `).trim();
    assert.equal(priorStill, `${copied}|${copied}|1`);

    psql(`
      BEGIN;
      SET LOCAL session_replication_role = replica;
      UPDATE bootstrap_os.ideas AS ideas
      SET scoreboard = jsonb_set(
        jsonb_set(ideas.scoreboard, '{initiatives,0,killLine}', to_jsonb('stop if nobody pays by 2026-08-01'::text), true),
        '{initiatives,0,next}', to_jsonb('ask the plant to try a week'::text), true
      )
      FROM bootstrap_os.companies AS companies
      WHERE ideas.company_id = companies.id
        AND companies.slug = 'fixture-copy'
        AND ideas.slug = 'default';
      COMMIT;
    `);
    const kept = psql(`
      SELECT bootstrap_os.restore_bottleneck_copies(ARRAY['fixture-copy']::text[]);
    `).trim();
    assert.equal(kept, "0");
    assert.equal(bet("fixture-copy").killLine, "stop if nobody pays by 2026-08-01");
    assert.equal(bet("fixture-copy").next, "ask the plant to try a week");
    assert.equal(bet("fixture-copy").premise, copied);

    const locked = psql(`
      SELECT c.relrowsecurity::text || '|' || c.relforcerowsecurity::text
        || '|' || has_table_privilege('anon', 'bootstrap_os.bottleneck_copy_reseed_backup', 'SELECT')::text
        || '|' || has_function_privilege('anon', 'bootstrap_os.blank_bottleneck_copies(text[])', 'EXECUTE')::text
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'bootstrap_os' AND c.relname = 'bottleneck_copy_reseed_backup';
    `).trim();
    assert.equal(locked, "true|true|false|false");
    const pathPinned = psql(`
      SELECT prosecdef::text || '|' || proconfig::text
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'bootstrap_os' AND p.proname = 'blank_bottleneck_copies';
    `).trim();
    assert.match(pathPinned, /^false\|/);
    assert.match(pathPinned, /search_path=bootstrap_os, pg_catalog/);
  });

  it("re-enables ideas_audit_write when the write errors", () => {
    const copied = "operators who already pay";
    insertBoard("fixture-boom", customer(copied, copied, copied));
    psql(`
      CREATE OR REPLACE FUNCTION bootstrap_os.fail_reseed_write()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $body$
      BEGIN
        RAISE EXCEPTION 'reseed forced error';
      END;
      $body$;
      CREATE TRIGGER fail_reseed_write
        BEFORE UPDATE ON bootstrap_os.ideas
        FOR EACH ROW
        EXECUTE FUNCTION bootstrap_os.fail_reseed_write();
    `);
    let caught = null;
    try {
      psql(`SELECT bootstrap_os.blank_bottleneck_copies(ARRAY['fixture-boom']::text[]);`);
    } catch (err) {
      caught = `${err.message}\n${err.stderr || ""}`;
    }
    assert.ok(caught, "blank_bottleneck_copies swallowed the forced error");
    assert.match(caught, /reseed forced error/);
    assert.equal(auditTriggerState(), "O");
    psql(`DROP TRIGGER fail_reseed_write ON bootstrap_os.ideas;`);
  });
});
