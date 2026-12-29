/**
 * Inactive subjects are denied. PGlite (PostgreSQL wasm). Never prod.
 * Fictional fixtures only. A deleted user must not mint access tokens
 * or oauth subject rows. The catalog loop fails on a new uncovered object.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { handleHostedReadFetch } from "../dist/hosted-handler.js";
import { setIdentityStoreForTests } from "../dist/identity.js";
import { setInviteStoreForTests } from "../dist/invite.js";
import { setJourneyStoreForTests } from "../dist/journey.js";
import { syntheticAccessToken } from "../dist/journey-auth.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.join(__dirname, "..", "supabase", "migrations");
const rollbackPath = path.join(__dirname, "..", "supabase", "rollbacks", "20261202_bootstrap_mcp_subject_active.sql");
const classifyPath = path.join(__dirname, "..", "scripts", "classify-authenticated-grants.sql");
const DELETED = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const LIVE = "11111111-1111-4111-8111-111111111111";
const BANNED = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ANON_SUBJECT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TOKEN = "bos_deleted_subject_token";

const PRELUDE = `
DO $$ BEGIN CREATE ROLE anon NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE authenticated NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE service_role NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE SCHEMA IF NOT EXISTS auth;
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE TABLE IF NOT EXISTS auth.users (
  id uuid PRIMARY KEY,
  email text,
  email_confirmed_at timestamptz,
  deleted_at timestamptz,
  banned_until timestamptz,
  is_anonymous boolean
);
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT COALESCE(NULLIF(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb)
$$;
CREATE OR REPLACE FUNCTION extensions.gen_random_bytes(len integer) RETURNS bytea LANGUAGE sql AS $$
  SELECT decode(repeat('ab', GREATEST(len, 1)), 'hex')
$$;
CREATE OR REPLACE FUNCTION extensions.digest(data bytea, algo text) RETURNS bytea LANGUAGE sql AS $$
  SELECT decode(md5(data), 'hex')
$$;
GRANT USAGE ON SCHEMA auth, extensions, public TO authenticated, anon;
GRANT EXECUTE ON FUNCTION auth.uid() TO authenticated, anon;
GRANT EXECUTE ON FUNCTION auth.jwt() TO authenticated, anon;
`;

let db;

function migrationSql(name) {
  return fs
    .readFileSync(path.join(migrationsDir, name), "utf8")
    .replace(/CREATE EXTENSION IF NOT EXISTS pgcrypto;/gi, "-- pgcrypto stubbed");
}

async function applyMigrations(target) {
  await target.exec(PRELUDE);
  const files = fs.readdirSync(migrationsDir).filter((name) => name.endsWith(".sql")).sort();
  for (const name of files) await target.exec(migrationSql(name));
}

async function setJwt(target, sub, email) {
  const claims = JSON.stringify({ sub, email, role: "authenticated" });
  await target.query("SELECT set_config('request.jwt.claims', $1, false)", [claims]);
  await target.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [sub]);
  await target.query("SELECT set_config('request.jwt.claim.email', $1, false)", [email]);
  await target.query("SELECT set_config('request.jwt.claim.role', 'authenticated', false)");
}

const ALPHA_ID = "(SELECT id FROM bootstrap_os.companies WHERE slug = 'alpha')";
const ALPHA_IDEA =
  "(SELECT i.id FROM bootstrap_os.ideas i JOIN bootstrap_os.companies c ON c.id = i.company_id WHERE c.slug = 'alpha' AND i.slug = 'default')";
const GRANTED_CALLS = {
  actor_email: "SELECT bootstrap_os.actor_email() AS result",
  actor_principal: "SELECT bootstrap_os.actor_principal() AS result",
  actor_sub: "SELECT bootstrap_os.actor_sub() AS result",
  bootstrap_mcp_accept_invite: "SELECT public.bootstrap_mcp_accept_invite('inv_fixture') AS result",
  bootstrap_mcp_accept_pending_invites: "SELECT public.bootstrap_mcp_accept_pending_invites('bos_fixture_token') AS result",
  bootstrap_mcp_invite_member: "SELECT public.bootstrap_mcp_invite_member('guest@example.test', 'alpha') AS result",
  bootstrap_mcp_mint_token: "SELECT public.bootstrap_mcp_mint_token() AS result",
  bootstrap_mcp_my_labels: "SELECT public.bootstrap_mcp_my_labels() AS result",
  bootstrap_mcp_whoami: "SELECT public.bootstrap_mcp_whoami('bos_fixture_token') AS result",
  bootstrap_os_change_acl:
    "SELECT public.bootstrap_os_change_acl('alpha', 'guest@example.test', 'email', 'advisor', 'grant') AS result",
  bootstrap_os_check_breakers: "SELECT public.bootstrap_os_check_breakers('alpha') AS result",
  bootstrap_os_create_company:
    "SELECT public.bootstrap_os_create_company('freshco', 'Fresh', true, 'because') AS result",
  bootstrap_os_archive_company: "SELECT public.bootstrap_os_archive_company('alpha') AS result",
  bootstrap_os_unarchive_company: "SELECT public.bootstrap_os_unarchive_company('alpha') AS result",
  bootstrap_os_my_labels_including_archived:
    "SELECT public.bootstrap_os_my_labels_including_archived() AS result",
  bootstrap_os_create_idea:
    "SELECT public.bootstrap_os_create_idea('freshboard', 'default', 'Fresh', true, 'because') AS result",
  bootstrap_os_create_starter_board: "SELECT public.bootstrap_os_create_starter_board() AS result",
  bootstrap_os_get_journey: "SELECT public.bootstrap_os_get_journey('alpha', 'default') AS result",
  bootstrap_os_get_sop: "SELECT public.bootstrap_os_get_sop('missing-sop', NULL) AS result",
  bootstrap_os_grant_super_admin: "SELECT public.bootstrap_os_grant_super_admin('guest@example.test') AS result",
  bootstrap_os_import_ensure: "SELECT public.bootstrap_os_import_ensure('freshimport') AS result",
  bootstrap_os_invite_accept: "SELECT public.bootstrap_os_invite_accept('inv_fixture') AS result",
  bootstrap_os_invite_create:
    "SELECT public.bootstrap_os_invite_create('guest@example.test', '[\"alpha\"]'::jsonb) AS result",
  bootstrap_os_invite_verify: "SELECT public.bootstrap_os_invite_verify('inv_fixture') AS result",
  bootstrap_os_list_feedback: "SELECT public.bootstrap_os_list_feedback(10) AS result",
  bootstrap_os_list_killed_ideas: "SELECT public.bootstrap_os_list_killed_ideas('alpha') AS result",
  bootstrap_os_list_provenance:
    "SELECT public.bootstrap_os_list_provenance('alpha', 'default', NULL, NULL, NULL) AS result",
  bootstrap_os_list_sops: "SELECT public.bootstrap_os_list_sops() AS result",
  bootstrap_os_list_subscribers: "SELECT public.bootstrap_os_list_subscribers('alpha') AS result",
  bootstrap_os_list_webhook_deliveries_for_event:
    "SELECT public.bootstrap_os_list_webhook_deliveries_for_event('alpha', 'default', 'post_comment') AS result",
  bootstrap_os_my_starter_slug: "SELECT public.bootstrap_os_my_starter_slug() AS result",
  bootstrap_os_post_comment: "SELECT public.bootstrap_os_post_comment('alpha', 'default', 'x') AS result",
  bootstrap_os_put_journey:
    "SELECT public.bootstrap_os_put_journey('freshput', 'default', 'because', true, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL) AS result",
  bootstrap_os_put_portfolio_score:
    "SELECT public.bootstrap_os_put_portfolio_score('alpha', 'default', 1, 1, 1, 'because', true) AS result",
  bootstrap_os_revoke_super_admin: "SELECT public.bootstrap_os_revoke_super_admin('guest@example.test') AS result",
  bootstrap_os_submit_feedback: "SELECT public.bootstrap_os_submit_feedback('{\"note\":\"x\"}'::jsonb) AS result",
  bootstrap_os_subscribe_board:
    "SELECT public.bootstrap_os_subscribe_board('alpha', 'default', 'guest@example.test', 'email', NULL, false) AS result",
  bootstrap_os_unsubscribe_board:
    "SELECT public.bootstrap_os_unsubscribe_board('alpha', 'default', 'guest@example.test', 'email') AS result",
  create_company_self_serve: "SELECT public.create_company_self_serve('Fresh Serve') AS result",
  current_subject_active: "SELECT bootstrap_os.current_subject_active() AS result",
  has_role: `SELECT bootstrap_os.has_role(${ALPHA_ID}, 'founder') AS result`,
  idea_company_id: `SELECT bootstrap_os.idea_company_id(${ALPHA_IDEA}) AS result`,
  is_member: `SELECT bootstrap_os.is_member(${ALPHA_ID}) AS result`,
  starter_block_subscriber: "SELECT bootstrap_os.starter_block_subscriber() AS result",
  subscriber_is_acl_member:
    `SELECT bootstrap_os.subscriber_is_acl_member(${ALPHA_ID}, 'deleted-subject@example.test', 'email') AS result`,
};

async function tableCounts(target) {
  const tables = (
    await target.query(`
      SELECT n.nspname, c.relname
      FROM pg_class AS c
      JOIN pg_namespace AS n ON n.oid = c.relnamespace
      WHERE c.relkind = 'r' AND n.nspname IN ('public', 'bootstrap_os')
      ORDER BY 1, 2
    `)
  ).rows;
  const counts = {};
  for (const table of tables) {
    const key = `${table.nspname}.${table.relname}`;
    counts[key] = (await target.query(`SELECT count(*)::int AS n FROM ${key}`)).rows[0].n;
  }
  return counts;
}

async function callInactive(target, sub, email, sql) {
  await target.exec("BEGIN");
  try {
    await setJwt(target, sub, email);
    const before = await tableCounts(target);
    await target.exec("SAVEPOINT call");
    let denied = false;
    let detail = "";
    try {
      await target.exec("SET LOCAL ROLE authenticated");
      const res = await target.query(sql);
      const row = res.rows[0];
      const value = row && Object.prototype.hasOwnProperty.call(row, "result") ? row.result : row;
      denied = isDenied(value);
      detail = JSON.stringify(value).slice(0, 180);
      await target.exec("RESET ROLE");
    } catch (error) {
      denied = true;
      detail = error.message;
      await target.exec("ROLLBACK TO SAVEPOINT call");
    }
    const after = await tableCounts(target);
    const grew = Object.keys(after).filter((key) => after[key] !== before[key]);
    return { denied, detail, grew };
  } finally {
    await target.exec("ROLLBACK");
  }
}

function isDenied(value) {
  if (value == null || value === false) return true;
  if (typeof value === "number") return value === 0;
  if (typeof value === "string") return value.length === 0;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") {
    if (value.ok === true || value.authenticated === true) return false;
    if (value.ok === false || value.authenticated === false) return true;
    return Object.keys(value).length === 0;
  }
  return false;
}

describe("subject active guard (PGlite, never prod)", { concurrency: false }, () => {
  before(async () => {
    db = new PGlite();
    await applyMigrations(db);
    await db.exec(`
      INSERT INTO public.bootstrap_mcp_mentees (email, auth_user_id) VALUES
        ('deleted-subject@example.test', '${DELETED}'),
        ('live-subject@example.test', '${LIVE}'),
        ('banned-subject@example.test', '${BANNED}');
      INSERT INTO public.bootstrap_company_labels (mentee_id, label)
      SELECT id, 'alpha' FROM public.bootstrap_mcp_mentees
      WHERE email IN ('deleted-subject@example.test', 'banned-subject@example.test');
      INSERT INTO public.bootstrap_company_labels (mentee_id, label)
      SELECT id, 'bravo' FROM public.bootstrap_mcp_mentees WHERE email = 'live-subject@example.test';
      INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
        ('${LIVE}', 'live-subject@example.test', now());
      INSERT INTO auth.users (id, email, email_confirmed_at, banned_until) VALUES
        ('${BANNED}', 'banned-subject@example.test', now(), now() + interval '1 day');
      INSERT INTO bootstrap_os.companies (slug, label) VALUES ('alpha-subject', 'alpha-subject'), ('bravo-subject', 'bravo-subject');
      INSERT INTO bootstrap_os.company_acl (company_id, principal, principal_kind, role)
      SELECT id, 'deleted-subject@example.test', 'email', 'founder' FROM bootstrap_os.companies WHERE slug = 'alpha-subject';
      INSERT INTO bootstrap_os.company_acl (company_id, principal, principal_kind, role)
      SELECT id, '${DELETED}', 'sub', 'founder' FROM bootstrap_os.companies WHERE slug = 'alpha-subject';
      INSERT INTO bootstrap_os.company_acl (company_id, principal, principal_kind, role)
      SELECT id, 'live-subject@example.test', 'email', 'founder' FROM bootstrap_os.companies WHERE slug = 'bravo-subject';
      INSERT INTO bootstrap_os.ideas (company_id, slug, name, journey_phase, loop_stage, current_gate, scoreboard)
      SELECT id, 'default', 'alpha-subject', 1, 1, 'hold', '{"schema_version":1}'::jsonb
      FROM bootstrap_os.companies WHERE slug = 'alpha-subject';
      INSERT INTO bootstrap_os.companies (slug, label) VALUES ('alpha', 'alpha')
      ON CONFLICT (slug) DO NOTHING;
      INSERT INTO bootstrap_os.ideas (company_id, slug, name, journey_phase, loop_stage, current_gate, scoreboard)
      SELECT c.id, 'default', 'alpha', 1, 1, 'hold', '{"schema_version":1}'::jsonb
      FROM bootstrap_os.companies c
      WHERE c.slug = 'alpha'
        AND NOT EXISTS (
          SELECT 1 FROM bootstrap_os.ideas i WHERE i.company_id = c.id AND i.slug = 'default'
        );
    `);
  });

  after(async () => {
    await db?.close();
    setIdentityStoreForTests(undefined);
    setInviteStoreForTests(undefined);
    setJourneyStoreForTests(undefined);
  });

  it("deleted user gets subject_inactive and writes zero access-token and oauth-subject rows", async () => {
    await db.exec("RESET ROLE");
    await setJwt(db, DELETED, "deleted-subject@example.test");
    const labels = (await db.query("SELECT public.bootstrap_mcp_my_labels() AS body")).rows[0].body;
    assert.equal(labels.authenticated, false);
    assert.equal(labels.reason, "not_authorized");
    const pending = (
      await db.query("SELECT public.bootstrap_mcp_accept_pending_invites($1) AS body", [TOKEN])
    ).rows[0].body;
    assert.equal(pending.ok, false);
    assert.equal(pending.reason, "not_authorized");
    const counts = (
      await db.query(`
        SELECT
          (SELECT count(*)::int FROM public.bootstrap_mcp_access_tokens) AS tokens,
          (SELECT count(*)::int FROM public.bootstrap_mcp_oauth_subjects) AS subjects
      `)
    ).rows[0];
    assert.equal(counts.tokens, 0);
    assert.equal(counts.subjects, 0);
  });

  it("banned subject is denied and an expired ban is allowed again", async () => {
    await db.exec("RESET ROLE");
    await setJwt(db, BANNED, "banned-subject@example.test");
    const banned = (await db.query("SELECT public.bootstrap_mcp_my_labels() AS body")).rows[0].body;
    assert.equal(banned.reason, "not_authorized");
    const bannedPending = (
      await db.query("SELECT public.bootstrap_mcp_accept_pending_invites($1) AS body", [TOKEN + "_ban"])
    ).rows[0].body;
    assert.equal(bannedPending.reason, "not_authorized");
    assert.equal(
      (await db.query("SELECT count(*)::int AS n FROM public.bootstrap_mcp_oauth_subjects")).rows[0].n,
      0,
    );

    await db.query("UPDATE auth.users SET banned_until = now() - interval '1 day' WHERE id = $1", [BANNED]);
    const open = (await db.query("SELECT public.bootstrap_mcp_my_labels() AS body")).rows[0].body;
    assert.equal(open.authenticated, true, JSON.stringify(open));
    assert.equal(open.email, "banned-subject@example.test");
    await db.query("UPDATE auth.users SET banned_until = now() + interval '1 day' WHERE id = $1", [BANNED]);
  });

  it("a deleted_at row stays inactive and an unconfirmed row still cannot accept", async () => {
    await db.exec("RESET ROLE");
    await db.query(
      "UPDATE auth.users SET deleted_at = now(), banned_until = NULL WHERE id = $1",
      [BANNED],
    );
    await setJwt(db, BANNED, "banned-subject@example.test");
    const gone = (await db.query("SELECT public.bootstrap_mcp_my_labels() AS body")).rows[0].body;
    assert.equal(gone.reason, "not_authorized");
    await db.query("UPDATE auth.users SET deleted_at = NULL, banned_until = now() + interval '1 day' WHERE id = $1", [
      BANNED,
    ]);

    await db.query("UPDATE auth.users SET email_confirmed_at = NULL WHERE id = $1", [LIVE]);
    await setJwt(db, LIVE, "live-subject@example.test");
    const unconfirmed = (
      await db.query("SELECT public.bootstrap_mcp_accept_pending_invites(NULL) AS body")
    ).rows[0].body;
    assert.equal(unconfirmed.ok, false);
    assert.equal(unconfirmed.reason, "email_required");
    assert.equal(
      (await db.query("SELECT count(*)::int AS n FROM public.bootstrap_mcp_oauth_subjects")).rows[0].n,
      0,
    );
    await db.query("UPDATE auth.users SET email_confirmed_at = now() WHERE id = $1", [LIVE]);
  });

  it("deleted and banned subjects who hold label alpha cannot post a comment or invite", async () => {
    await db.exec("RESET ROLE");
    await db.query(
      "UPDATE auth.users SET deleted_at = NULL, banned_until = now() + interval '1 day', is_anonymous = false WHERE id = $1",
      [BANNED],
    );
    for (const subject of [
      [DELETED, "deleted-subject@example.test"],
      [BANNED, "banned-subject@example.test"],
    ]) {
      for (const sql of [
        "SELECT public.bootstrap_os_post_comment('alpha', 'default', 'x') AS result",
        "SELECT public.bootstrap_mcp_invite_member('guest@example.test', 'alpha') AS result",
      ]) {
        const outcome = await callInactive(db, subject[0], subject[1], sql);
        assert.equal(outcome.denied, true, `${subject[1]} ${sql} ${outcome.detail}`);
        assert.deepEqual(outcome.grew, [], `${subject[1]} wrote ${outcome.grew.join(",")}`);
        for (const table of ["bootstrap_os.comments", "bootstrap_os.audit_events", "bootstrap_os.notify_outbox"]) {
          assert.equal(outcome.grew.includes(table), false, `${subject[1]} ${table}`);
        }
      }
    }
  });

  it("create_idea and put_journey on a fresh slug write nothing for a deleted or banned subject", async () => {
    await db.exec("RESET ROLE");
    await db.query(
      "UPDATE auth.users SET deleted_at = NULL, banned_until = now() + interval '1 day', is_anonymous = false WHERE id = $1",
      [BANNED],
    );
    const calls = [
      "SELECT public.bootstrap_os_create_idea('freshboard', 'default', 'Fresh', true, 'because') AS result",
      "SELECT public.bootstrap_os_put_journey('freshput', 'default', 'because', true, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL) AS result",
    ];
    for (const subject of [
      [DELETED, "deleted-subject@example.test"],
      [BANNED, "banned-subject@example.test"],
    ]) {
      for (const sql of calls) {
        const outcome = await callInactive(db, subject[0], subject[1], sql);
        assert.equal(outcome.denied, true, `${subject[1]} ${outcome.detail}`);
        assert.deepEqual(outcome.grew, []);
      }
    }
  });

  it("every authenticated write RPC denies a deleted subject and a banned subject", async () => {
    await db.exec("RESET ROLE");
    const writes = (
      await db.query(`
        SELECT p.proname
        FROM pg_proc AS p
        JOIN pg_namespace AS n ON n.oid = p.pronamespace
        JOIN pg_type AS t ON t.oid = p.prorettype
        WHERE p.prokind = 'f'
          AND t.typname <> 'trigger'
          AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
          AND (
            n.nspname = 'bootstrap_os'
            OR (n.nspname = 'public' AND (p.proname LIKE 'bootstrap\\_%' OR p.proname = 'create_company_self_serve'))
          )
          AND p.prosrc ~* '(^|[^a-z_])(insert|update|delete)([^a-z_]|$)'
        ORDER BY p.proname
      `)
    ).rows.map((row) => row.proname);
    const missing = writes.filter((name) => !GRANTED_CALLS[name]);
    assert.deepEqual(missing, [], `add a typed fixture for ${missing.join(", ")}`);
    await db.query(
      "UPDATE auth.users SET deleted_at = NULL, banned_until = now() + interval '1 day', is_anonymous = false WHERE id = $1",
      [BANNED],
    );
    const leaks = [];
    for (const name of writes) {
      for (const subject of [
        [DELETED, "deleted-subject@example.test"],
        [BANNED, "banned-subject@example.test"],
      ]) {
        const outcome = await callInactive(db, subject[0], subject[1], GRANTED_CALLS[name]);
        if (!outcome.denied || outcome.grew.length > 0) {
          leaks.push(`${name} ${subject[1]} denied=${outcome.denied} grew=${outcome.grew.join(",")} ${outcome.detail}`);
        }
      }
    }
    assert.deepEqual(leaks, []);
  });

  it("an anonymous auth.users row is inactive, and a ban that expires now is active", async () => {
    await db.exec("RESET ROLE");
    await db.query(
      `INSERT INTO auth.users (id, email, email_confirmed_at, is_anonymous)
       VALUES ($1, 'anon-subject@example.test', now(), true)`,
      [ANON_SUBJECT],
    );
    await db.query(
      `INSERT INTO public.bootstrap_mcp_mentees (email, auth_user_id)
       VALUES ('anon-subject@example.test', $1)`,
      [ANON_SUBJECT],
    );
    await db.query(
      `INSERT INTO public.bootstrap_company_labels (mentee_id, label)
       SELECT id, 'alpha' FROM public.bootstrap_mcp_mentees WHERE email = 'anon-subject@example.test'`,
    );
    await setJwt(db, ANON_SUBJECT, "anon-subject@example.test");
    const anon = (await db.query("SELECT public.bootstrap_mcp_my_labels() AS body")).rows[0].body;
    assert.equal(anon.reason, "not_authorized");

    await db.query(
      "UPDATE auth.users SET deleted_at = NULL, is_anonymous = false, banned_until = now() WHERE id = $1",
      [BANNED],
    );
    await setJwt(db, BANNED, "banned-subject@example.test");
    const open = (await db.query("SELECT public.bootstrap_mcp_my_labels() AS body")).rows[0].body;
    assert.equal(open.authenticated, true, JSON.stringify(open));
    await db.query("UPDATE auth.users SET banned_until = now() + interval '1 day' WHERE id = $1", [BANNED]);
  });

  it("every function granted to authenticated has a fixture and denies an inactive subject", async () => {
    await db.exec("RESET ROLE");
    const granted = (
      await db.query(`
        SELECT p.proname
        FROM pg_proc AS p
        JOIN pg_namespace AS n ON n.oid = p.pronamespace
        WHERE p.prokind = 'f'
          AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
          AND (
            n.nspname = 'bootstrap_os'
            OR (n.nspname = 'public' AND (p.proname LIKE 'bootstrap\\_%' OR p.proname = 'create_company_self_serve'))
          )
        ORDER BY p.proname
      `)
    ).rows.map((row) => row.proname);
    const missing = granted.filter((name) => !GRANTED_CALLS[name]);
    assert.deepEqual(missing, [], `add a typed fixture for ${missing.join(", ")}`);
    await db.query(
      "UPDATE auth.users SET deleted_at = NULL, banned_until = now() + interval '1 day', is_anonymous = false WHERE id = $1",
      [BANNED],
    );
    const leaks = [];
    for (const name of granted) {
      for (const subject of [
        [DELETED, "deleted-subject@example.test"],
        [BANNED, "banned-subject@example.test"],
      ]) {
        const outcome = await callInactive(db, subject[0], subject[1], GRANTED_CALLS[name]);
        if (!outcome.denied || outcome.grew.length > 0) {
          leaks.push(`${name} ${subject[1]} denied=${outcome.denied} grew=${outcome.grew.join(",")} ${outcome.detail}`);
        }
      }
    }
    assert.deepEqual(leaks, []);
  });

  it("direct insert, update, and delete on tables granted to authenticated affect 0 rows", async () => {
    await db.exec("RESET ROLE");
    const tables = (
      await db.query(`
        SELECT n.nspname, c.relname,
          has_table_privilege('authenticated', c.oid, 'INSERT') AS can_insert,
          has_table_privilege('authenticated', c.oid, 'UPDATE') AS can_update,
          has_table_privilege('authenticated', c.oid, 'DELETE') AS can_delete,
          (
            SELECT a.attname
            FROM pg_attribute AS a
            WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
            ORDER BY a.attnum
            LIMIT 1
          ) AS col
        FROM pg_class AS c
        JOIN pg_namespace AS n ON n.oid = c.relnamespace
        WHERE c.relkind = 'r'
          AND (n.nspname = 'bootstrap_os' OR (n.nspname = 'public' AND c.relname LIKE 'bootstrap\\_%'))
          AND (
            has_table_privilege('authenticated', c.oid, 'INSERT')
            OR has_table_privilege('authenticated', c.oid, 'UPDATE')
            OR has_table_privilege('authenticated', c.oid, 'DELETE')
          )
        ORDER BY 1, 2
      `)
    ).rows;
    assert.ok(tables.length > 0);
    await db.query(
      "UPDATE auth.users SET deleted_at = NULL, banned_until = now() + interval '1 day', is_anonymous = false WHERE id = $1",
      [BANNED],
    );
    const leaks = [];
    for (const table of tables) {
      const qual = `${table.nspname}.${table.relname}`;
      const statements = [];
      if (table.can_insert) statements.push(`INSERT INTO ${qual} DEFAULT VALUES`);
      if (table.can_update && table.col) statements.push(`UPDATE ${qual} SET ${table.col} = ${table.col}`);
      if (table.can_delete) statements.push(`DELETE FROM ${qual}`);
      for (const subject of [
        [DELETED, "deleted-subject@example.test"],
        [BANNED, "banned-subject@example.test"],
      ]) {
        for (const sql of statements) {
          const outcome = await callInactive(db, subject[0], subject[1], sql);
          if (outcome.grew.length > 0) leaks.push(`${qual} ${subject[1]} ${sql} grew=${outcome.grew.join(",")}`);
        }
      }
    }
    assert.deepEqual(leaks, []);
  });

  it("a bootstrap function that reads auth.uid, auth.jwt, or auth.email without the shim fails", async () => {
    const bare = (
      await db.query(`
        SELECT n.nspname, p.proname
        FROM pg_proc AS p
        JOIN pg_namespace AS n ON n.oid = p.pronamespace
        WHERE p.prokind = 'f'
          AND (
            n.nspname = 'bootstrap_os'
            OR (n.nspname = 'public' AND (p.proname LIKE 'bootstrap\\_%' OR p.proname = 'create_company_self_serve'))
          )
          AND p.prosrc ~ 'auth\\.(uid|jwt|email)\\s*\\('
          AND p.prosrc !~ 'current_subject_active\\s*\\('
          AND p.prosrc !~ 'subject_active_guard'
          AND p.proname NOT IN (
            'subject_active', 'current_subject_active',
            'actor_email', 'actor_sub', 'actor_principal',
            'resolved_actor_email', 'resolved_actor_sub'
          )
        ORDER BY 1, 2
      `)
    ).rows;
    assert.deepEqual(bare, []);
  });

  it("catalog loop: inactive subject is denied on every authenticated bootstrap function, policy, and table", async () => {
    await db.exec("RESET ROLE");
    const classified = (await db.query(fs.readFileSync(classifyPath, "utf8"))).rows;
    const bootstrap = classified.filter((row) => row.classification !== "other");
    const uncovered = bootstrap.filter((row) => row.classification === "bootstrap_os-uncovered");
    assert.deepEqual(
      uncovered,
      [],
      `uncovered authenticated objects: ${uncovered.map((row) => `${row.kind} ${row.schema_name}.${row.object_name}`).join(", ")}`,
    );
    assert.ok(bootstrap.some((row) => row.kind === "function"));
    assert.ok(bootstrap.some((row) => row.kind === "table"));
    assert.ok(bootstrap.some((row) => row.kind === "policy"));

    await setJwt(db, DELETED, "deleted-subject@example.test");
    const tables = classified.filter(
      (row) => row.kind === "table" && row.classification === "bootstrap_os-covered",
    );
    for (const table of tables) {
      await db.exec("BEGIN");
      try {
        await db.exec("SET LOCAL ROLE authenticated");
        const seen = (
          await db.query(`SELECT count(*)::int AS n FROM ${table.schema_name}.${table.object_name}`)
        ).rows[0].n;
        assert.equal(seen, 0, `${table.schema_name}.${table.object_name} leaked ${seen} rows`);
      } finally {
        await db.exec("ROLLBACK");
      }
    }

    const functions = (
      await db.query(`
        SELECT n.nspname, p.proname, p.pronargs, p.proretset, t.typname AS ret
        FROM pg_proc AS p
        JOIN pg_namespace AS n ON n.oid = p.pronamespace
        JOIN pg_type AS t ON t.oid = p.prorettype
        WHERE p.prokind = 'f'
          AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
          AND (
            n.nspname = 'bootstrap_os'
            OR (n.nspname = 'public' AND (p.proname LIKE 'bootstrap\\_%' OR p.proname = 'create_company_self_serve'))
          )
        ORDER BY 1, 2
      `)
    ).rows;
    assert.ok(functions.length >= 40, `expected the bootstrap catalog, saw ${functions.length}`);
    console.log(
      `catalog functions=${functions.length} tables=${tables.length} policies=${classified.filter((row) => row.kind === "policy" && row.classification === "bootstrap_os-covered").length}`,
    );
    const leaks = [];
    for (const fn of functions) {
      const args = Array.from({ length: fn.pronargs }, () => "NULL").join(", ");
      const qual = `${fn.nspname}.${fn.proname}`;
      const sql = fn.proretset ? `SELECT * FROM ${qual}(${args})` : `SELECT ${qual}(${args}) AS result`;
      await db.exec("BEGIN");
      try {
        await db.exec("SAVEPOINT sp");
        await db.exec("SET LOCAL ROLE authenticated");
        const res = await db.query(sql);
        const values = res.rows.map((row) => ("result" in row ? row.result : row));
        const leaked = values.filter((value) => !isDenied(value));
        const writes = (
          await db.query(`
            SELECT
              (SELECT count(*)::int FROM public.bootstrap_mcp_access_tokens) AS tokens,
              (SELECT count(*)::int FROM public.bootstrap_mcp_oauth_subjects) AS subjects
          `)
        ).rows[0];
        if (leaked.length > 0 || writes.tokens > 0 || writes.subjects > 0) {
          leaks.push(`${qual} => ${JSON.stringify(values).slice(0, 180)} tokens=${writes.tokens}`);
        }
      } catch {
        // Any error is a deny. A successful payload is the only leak signal.
      } finally {
        await db.exec("ROLLBACK");
      }
    }
    assert.deepEqual(leaks, []);
  });

  it("authenticated cannot probe subject_active, and anon still reads sops with no sub", async () => {
    await db.exec("RESET ROLE");
    const priv = (
      await db.query(`
        SELECT
          has_function_privilege('authenticated', 'bootstrap_os.subject_active(uuid)', 'EXECUTE') AS auth_probe,
          has_function_privilege('anon', 'bootstrap_os.subject_active(uuid)', 'EXECUTE') AS anon_probe,
          has_function_privilege('authenticated', 'bootstrap_os.current_subject_active()', 'EXECUTE') AS auth_self,
          has_function_privilege('anon', 'bootstrap_os.current_subject_active()', 'EXECUTE') AS anon_self
      `)
    ).rows[0];
    assert.equal(priv.auth_probe, false);
    assert.equal(priv.anon_probe, false);
    assert.equal(priv.auth_self, true);
    assert.equal(priv.anon_self, false);

    await db.query("SELECT set_config('request.jwt.claims', '', false)");
    await db.query("SELECT set_config('request.jwt.claim.sub', '', false)");
    await db.exec("SET ROLE anon");
    const sops = (await db.query("SELECT public.bootstrap_os_list_sops() AS body")).rows[0].body;
    assert.ok(sops && typeof sops === "object");
    await db.exec("RESET ROLE");
  });

  it("guarded actor_email stays under 2 ms or within 20% of the unguarded read", async () => {
    await db.exec("RESET ROLE");
    await setJwt(db, LIVE, "live-subject@example.test");
    const rounds = 400;
    const bareStart = performance.now();
    await db.query(
      `SELECT count(NULLIF(lower(auth.jwt() ->> 'email'), '')) FROM generate_series(1, ${rounds})`,
    );
    const bareMs = (performance.now() - bareStart) / rounds;
    const guardedStart = performance.now();
    await db.query(`SELECT count(bootstrap_os.actor_email()) FROM generate_series(1, ${rounds})`);
    const guardedMs = (performance.now() - guardedStart) / rounds;
    const added = bareMs === 0 ? 0 : (guardedMs - bareMs) / bareMs;
    const line = `perf actor_email bare=${bareMs.toFixed(4)}ms guarded=${guardedMs.toFixed(4)}ms added=${(added * 100).toFixed(1)}% rounds=${rounds}`;
    console.log(line);
    const perfDir = fs.mkdtempSync(path.join(os.tmpdir(), "subject-active-perf-"));
    fs.writeFileSync(path.join(perfDir, "perf.log"), line + "\n");
    assert.ok(guardedMs < 2 || added < 0.2, line);
  });

  it("rollback restores the 20261115 definitions and drops the new functions", async () => {
    const scratch = new PGlite();
    try {
      await applyMigrations(scratch);
      await scratch.exec(fs.readFileSync(rollbackPath, "utf8"));
      const gone = (
        await scratch.query(`
          SELECT to_regprocedure('bootstrap_os.subject_active(uuid)') AS subject,
                 to_regprocedure('bootstrap_os.current_subject_active()') AS current
        `)
      ).rows[0];
      assert.equal(gone.subject, null);
      assert.equal(gone.current, null);
      const labels = (
        await scratch.query("SELECT pg_get_functiondef('public.bootstrap_mcp_my_labels()'::regprocedure) AS def")
      ).rows[0].def;
      assert.equal(labels.includes("subject_inactive"), false);
      assert.match(labels, /actor_email\(\)/);
      const pending = (
        await scratch.query(
          "SELECT pg_get_functiondef('public.bootstrap_mcp_accept_pending_invites(text)'::regprocedure) AS def",
        )
      ).rows[0].def;
      assert.equal(pending.includes("subject_inactive"), false);
      const held = (
        await scratch.query(
          "SELECT pg_get_functiondef('public.bootstrap_os_held_label(text)'::regprocedure) AS def",
        )
      ).rows[0].def;
      assert.equal(held.includes("current_subject_active"), false);
      const rank = (
        await scratch.query(
          "SELECT pg_get_functiondef('bootstrap_os.has_rank(uuid, integer)'::regprocedure) AS def",
        )
      ).rows[0].def;
      assert.equal(rank.includes("current_subject_active"), false);
      assert.equal(
        (await scratch.query("SELECT count(*)::int AS n FROM pg_proc WHERE prosrc LIKE '%subject_active_guard%'")).rows[0]
          .n,
        0,
      );
    } finally {
      await scratch.close();
    }
  });

  it("all migrations in order keep discount_class and search_path '' on my_labels, and rollback restores them", async () => {
    const scratch = new PGlite();
    const uninvited = "22222222-2222-4222-8222-222222222222";
    try {
      await applyMigrations(scratch);

      const upDef = (
        await scratch.query("SELECT pg_get_functiondef('public.bootstrap_mcp_my_labels()'::regprocedure) AS def")
      ).rows[0].def;
      assert.match(upDef, /SET search_path TO ''/i);

      await scratch.query(
        `INSERT INTO auth.users (id, email, email_confirmed_at)
         VALUES ($1, 'active-discount@example.test', now()),
                ($2, 'uninvited@example.test', now())`,
        [LIVE, uninvited],
      );
      await scratch.query(
        `INSERT INTO public.bootstrap_mcp_mentees (email, auth_user_id)
         VALUES ('active-discount@example.test', $1)`,
        [LIVE],
      );

      await setJwt(scratch, LIVE, "active-discount@example.test");
      const invitedUp = (await scratch.query("SELECT public.bootstrap_mcp_my_labels() AS body")).rows[0].body;
      assert.equal(invitedUp.authenticated, true);
      assert.equal(invitedUp.discount_class, "bootstrap");

      await setJwt(scratch, uninvited, "uninvited@example.test");
      const uninvitedUp = (await scratch.query("SELECT public.bootstrap_mcp_my_labels() AS body")).rows[0].body;
      assert.equal(uninvitedUp.authenticated, false);
      assert.equal(uninvitedUp.reason, "not_invited");
      assert.equal(uninvitedUp.discount_class, "none");

      await scratch.exec(fs.readFileSync(rollbackPath, "utf8"));

      const downDef = (
        await scratch.query("SELECT pg_get_functiondef('public.bootstrap_mcp_my_labels()'::regprocedure) AS def")
      ).rows[0].def;
      assert.match(downDef, /SET search_path TO ''/i);
      assert.match(downDef, /discount_class/);
      assert.equal(downDef.includes("current_subject_active"), false);

      await setJwt(scratch, LIVE, "active-discount@example.test");
      const invitedDown = (await scratch.query("SELECT public.bootstrap_mcp_my_labels() AS body")).rows[0].body;
      assert.equal(invitedDown.authenticated, true);
      assert.equal(invitedDown.discount_class, "bootstrap");

      await setJwt(scratch, uninvited, "uninvited@example.test");
      const uninvitedDown = (await scratch.query("SELECT public.bootstrap_mcp_my_labels() AS body")).rows[0].body;
      assert.equal(uninvitedDown.authenticated, false);
      assert.equal(uninvitedDown.reason, "not_invited");
      assert.equal(uninvitedDown.discount_class, "none");
    } finally {
      await scratch.close();
    }
  });
});

describe("fail-open catch returns 401", () => {
  after(() => {
    setIdentityStoreForTests(undefined);
    setInviteStoreForTests(undefined);
    setJourneyStoreForTests(undefined);
  });

  it("a thrown acceptPending lookup is 401 identity_lookup_failed", async () => {
    setIdentityStoreForTests({
      kind: "memory",
      async whoami() {
        return {
          authenticated: true,
          email: "founder@example.test",
          labels: ["alpha"],
          identityStore: "memory",
        };
      },
    });
    setInviteStoreForTests({
      kind: "memory",
      async acceptPending() {
        throw new Error("identity lookup threw");
      },
      async inviteMember() {
        throw new Error("unused");
      },
      async acceptInvite() {
        throw new Error("unused");
      },
      async verifyInvite() {
        return { ok: false };
      },
    });
    const token = "bos_fail_open_catch_token";
    const res = await handleHostedReadFetch(
      new Request("https://preview.example/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "bootstrap_whoami", arguments: {} },
        }),
      }),
    );
    const body = JSON.parse(await res.text());
    assert.equal(res.status, 401);
    assert.equal(body.error, "invalid_token");
    assert.equal(body.reason, "identity_lookup_failed");
  });

  it("acceptPending subject_inactive is 401 and does not stay signed in", async () => {
    setIdentityStoreForTests({
      kind: "memory",
      async whoami() {
        return {
          authenticated: true,
          email: "deleted-subject@example.test",
          labels: ["alpha"],
          identityStore: "memory",
        };
      },
    });
    setInviteStoreForTests({
      kind: "memory",
      async acceptPending() {
        return { ok: false, reason: "subject_inactive" };
      },
      async inviteMember() {
        throw new Error("unused");
      },
      async acceptInvite() {
        throw new Error("unused");
      },
      async verifyInvite() {
        return { ok: false };
      },
    });
    const res = await handleHostedReadFetch(
      new Request("https://preview.example/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: "Bearer bos_subject_inactive_pending",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "bootstrap_whoami", arguments: {} },
        }),
      }),
    );
    const body = JSON.parse(await res.text());
    assert.equal(res.status, 401);
    assert.equal(body.reason, "not_authorized");
    assert.equal(body.error_description.includes("deleted"), false);
    assert.equal(body.error_description.includes("banned"), false);
  });

  it("subject_inactive from labels is 401 before a journey tool runs", async () => {
    const calls = [];
    setJourneyStoreForTests({
      kind: "memory",
      actorOnAllowlist() {
        return true;
      },
      async getJourney() {
        calls.push("getJourney");
        return { ok: true };
      },
    });
    setIdentityStoreForTests({
      kind: "supabase",
      async whoami() {
        return {
          authenticated: false,
          email: "deleted@example.test",
          labels: [],
          reason: "subject_inactive",
          identityStore: "supabase",
        };
      },
    });
    setInviteStoreForTests(null);
    const token = syntheticAccessToken({
      email: "deleted@example.test",
      sub: DELETED,
      extra: { exp: Math.floor(Date.now() / 1000) + 3600 },
    });
    const res = await handleHostedReadFetch(
      new Request("https://preview.example/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "get_journey", arguments: { company: "alpha" } },
        }),
      }),
    );
    const body = JSON.parse(await res.text());
    assert.equal(res.status, 401);
    assert.equal(body.reason, "not_authorized");
    assert.equal(String(body.error_description).includes("deleted"), false);
    assert.deepEqual(calls, []);
  });
});
