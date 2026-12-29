/**
 * Soft archive for companies. Memory stores only. Never prod.
 * Fictional fixtures: alpha / bravo / charlie and founder@example.test.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { handleHostedReadFetch } from "../dist/hosted-handler.js";
import { MemoryCompanyAdminStore, setCompanyAdminStoreForTests } from "../dist/company-admin.js";
import { clearRememberedArchivedSlugs } from "../dist/company-archive.js";
import { setIdentityStoreForTests } from "../dist/identity.js";
import { HostedMembershipJourneyStore } from "../dist/hosted-journey-store.js";
import { setJourneyStoreForTests } from "../dist/journey.js";
import { syntheticAccessToken } from "../dist/journey-auth.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TOKEN_EXP = Math.floor(Date.now() / 1000) + 3600;
const ADMIN_TOKEN = syntheticAccessToken({
  email: "founder@example.test",
  sub: "auth-archive-admin",
  extra: { exp: TOKEN_EXP },
});
const MEMBER_TOKEN = syntheticAccessToken({
  email: "mentee-a@example.test",
  sub: "auth-archive-member",
  extra: { exp: TOKEN_EXP },
});
let adminStoreShared;

function journeyStore() {
  const store = new HostedMembershipJourneyStore(() => ["alpha", "bravo", "charlie"]);
  const actor = {
    authenticated: true,
    email: "founder@example.test",
    principal: "founder@example.test",
    identityStore: "memory",
  };
  for (const slug of ["alpha", "bravo", "charlie"]) {
    store.ensureSandboxBoard(actor, slug);
  }
  return store;
}

afterEach(() => {
  setCompanyAdminStoreForTests(undefined);
  setIdentityStoreForTests(undefined);
  setJourneyStoreForTests(undefined);
  clearRememberedArchivedSlugs();
});

function identity(role) {
  return {
    kind: "memory",
    async whoami(token) {
      if (token === ADMIN_TOKEN) {
        return {
          authenticated: true,
          email: "founder@example.test",
          labels: ["alpha", "bravo", "charlie"],
          role,
          identityStore: "memory",
        };
      }
      if (token === MEMBER_TOKEN) {
        return {
          authenticated: true,
          email: "mentee-a@example.test",
          labels: ["alpha"],
          role: "member",
          identityStore: "memory",
        };
      }
      return { authenticated: false, labels: [], identityStore: "memory" };
    },
  };
}

function adminStore() {
  const admin = new MemoryCompanyAdminStore([
    { email: "founder@example.test", role: "super_admin", labels: ["alpha", "bravo", "charlie"] },
    { email: "mentee-a@example.test", role: "member", labels: ["alpha"] },
  ]);
  for (const slug of ["alpha", "bravo", "charlie"]) {
    admin.companies.set(slug, {
      displayName: slug,
      createdBy: "founder@example.test",
      archivedAt: null,
      archivedBy: null,
    });
  }
  return admin;
}

async function callTool(name, args, token) {
  const role = token === ADMIN_TOKEN ? "super_admin" : "member";
  setIdentityStoreForTests(identity(role));
  setCompanyAdminStoreForTests(adminStoreShared);
  setJourneyStoreForTests(journeyStore());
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
        params: { name, arguments: args },
      }),
    }),
  );
  const text = await res.text();
  assert.equal(res.status, 200, text);
  const body = JSON.parse(text);
  const payload = body.result.content.map((part) => part.text ?? "").join("\n");
  try {
    return JSON.parse(payload);
  } catch {
    return payload;
  }
}

function install(role = "super_admin") {
  const admin = adminStore();
  adminStoreShared = admin;
  setCompanyAdminStoreForTests(admin);
  setIdentityStoreForTests(identity(role));
  setJourneyStoreForTests(journeyStore());
  return admin;
}

describe("archive_company / unarchive_company", () => {
  it("super_admin can archive and unarchive; others are refused", async () => {
    const admin = install();
    const archived = await callTool("archive_company", { slug: "bravo" }, ADMIN_TOKEN);
    assert.equal(archived.ok, true, JSON.stringify(archived));
    assert.equal(archived.slug, "bravo");
    assert.ok(admin.audit.some((row) => row.op === "archive_company" && row.slug === "bravo"));
    assert.equal(admin.companies.get("bravo").archivedAt !== null, true);

    const denied = await callTool("archive_company", { slug: "bravo" }, MEMBER_TOKEN);
    assert.equal(denied.ok, false);
    assert.equal(denied.status, 403);

    const deniedUn = await callTool("unarchive_company", { slug: "bravo" }, MEMBER_TOKEN);
    assert.equal(deniedUn.ok, false);
    assert.equal(deniedUn.status, 403);

    const restored = await callTool("unarchive_company", { slug: "bravo" }, ADMIN_TOKEN);
    assert.equal(restored.ok, true, JSON.stringify(restored));
    assert.equal(admin.companies.get("bravo").archivedAt, null);
    assert.ok(admin.companies.has("bravo"));
  });

  it("archive and unarchive are idempotent and restorable", async () => {
    const admin = install();
    const first = await callTool("archive_company", { slug: "charlie" }, ADMIN_TOKEN);
    const second = await callTool("archive_company", { slug: "charlie" }, ADMIN_TOKEN);
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(admin.companies.has("charlie"), true);
    const once = admin.companies.get("charlie").archivedAt;
    assert.ok(once);
    const again = await callTool("archive_company", { slug: "charlie" }, ADMIN_TOKEN);
    assert.equal(again.ok, true);
    assert.equal(admin.companies.get("charlie").archivedAt, once);

    const restore = await callTool("unarchive_company", { slug: "charlie" }, ADMIN_TOKEN);
    const restoreAgain = await callTool("unarchive_company", { slug: "charlie" }, ADMIN_TOKEN);
    assert.equal(restore.ok, true);
    assert.equal(restoreAgain.ok, true);
    assert.equal(admin.companies.get("charlie").archivedAt, null);

    const listed = await callTool("bootstrap_list_companies", {}, ADMIN_TOKEN);
    assert.ok(listed.companies.includes("charlie"), JSON.stringify(listed));
  });

  it("archived companies drop out of default lists and where_are_we; admin include_archived shows them", async () => {
    install();
    await callTool("archive_company", { slug: "bravo" }, ADMIN_TOKEN);

    const listed = await callTool("bootstrap_list_companies", {}, ADMIN_TOKEN);
    assert.equal(listed.companies.includes("bravo"), false, JSON.stringify(listed));
    assert.ok(listed.companies.includes("alpha"));

    const memberList = await callTool("bootstrap_list_companies", { include_archived: true }, MEMBER_TOKEN);
    assert.equal((memberList.companies ?? []).includes("bravo"), false);

    const adminAll = await callTool("bootstrap_list_companies", { include_archived: true }, ADMIN_TOKEN);
    assert.ok(adminAll.companies.includes("bravo"), JSON.stringify(adminAll));

    const hidden = await callTool("bootstrap_where_are_we", { company: "bravo" }, ADMIN_TOKEN);
    assert.equal(hidden.ok, false);

    const shown = await callTool(
      "bootstrap_where_are_we",
      { company: "bravo", include_archived: true },
      ADMIN_TOKEN,
    );
    assert.equal(shown.ok, true, JSON.stringify(shown));

    await callTool("unarchive_company", { slug: "bravo" }, ADMIN_TOKEN);
    const back = await callTool("bootstrap_where_are_we", { company: "bravo" }, ADMIN_TOKEN);
    assert.equal(back.ok, true, JSON.stringify(back));
  });
});

describe("archive migration SQL (PGlite, never prod)", () => {
  it("adds nullable archive columns, keeps RLS, and ships a rollback", async () => {
    const sql = fs.readFileSync(
      path.join(__dirname, "..", "supabase", "migrations", "20261229_bootstrap_os_company_archive.sql"),
      "utf8",
    );
    const down = fs.readFileSync(
      path.join(__dirname, "..", "supabase", "rollbacks", "20261229_bootstrap_os_company_archive.sql"),
      "utf8",
    );
    assert.match(sql, /archived_at timestamptz/);
    assert.match(sql, /archived_by uuid/);
    assert.match(sql, /GRANT SELECT ON TABLE bootstrap_os.companies TO authenticated/);
    assert.doesNotMatch(sql, /GRANT\s+.*\s+TO\s+anon/i);
    assert.match(sql, /SET search_path/);
    assert.match(down, /DROP COLUMN IF EXISTS archived_at/);
    assert.doesNotMatch(sql, /DELETE FROM bootstrap_os\.companies/i);

    const db = new PGlite();
    await db.exec(`
      CREATE SCHEMA bootstrap_os;
      CREATE TABLE bootstrap_os.companies (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        slug text NOT NULL,
        label text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        created_by uuid
      );
    `);
    await db.exec(`
      ALTER TABLE bootstrap_os.companies ADD COLUMN IF NOT EXISTS archived_at timestamptz;
      ALTER TABLE bootstrap_os.companies ADD COLUMN IF NOT EXISTS archived_by uuid;
    `);
    const cols = await db.query(`
      SELECT column_name, is_nullable, data_type
      FROM information_schema.columns
      WHERE table_schema = 'bootstrap_os' AND table_name = 'companies'
        AND column_name IN ('archived_at', 'archived_by')
      ORDER BY column_name
    `);
    assert.equal(cols.rows.length, 2);
    assert.equal(cols.rows[0].is_nullable, "YES");
    await db.close();
  });
});
