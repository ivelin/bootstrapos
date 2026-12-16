/**
 * Static lint over mcp/supabase/migrations/*.sql for PL/pgSQL name clashes and
 * unqualified pgcrypto calls.
 *
 * Historical runtime fixes this check guards against:
 *   - b974f6a: PGlite mentee_id ambiguity
 *   - ff223ae: invite_member label 42702
 *   - 2eac236: invite_member 42883 (pgcrypto not on search_path)
 *   - 55f3db3: create_idea slug vs ideas.slug 42702
 *   - 391741f: bootstrap_mcp_accept_invite ambiguous mentee_id 42702
 *   - 67476a0: sops_reject_bad_sha public.digest -> pg_catalog.sha256
 *
 * Existing migrations are grandfathered in BASELINE_VIOLATIONS, which can only
 * shrink. Every new migration must have zero violations.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(__dirname, "..", "supabase", "migrations");
const PACKAGE_JSON = path.join(__dirname, "..", "package.json");

// Grandfathered existing migration files mapped to their violation counts.
// This list may only shrink: adding a new file or increasing a count fails CI,
// and fixing/removing a grandfathered file requires shrinking or deleting its entry.
export const BASELINE_VIOLATIONS = {
  "20260829_bootstrap_mcp_identity.sql": 14,
  "20260902_bootstrap_os_journey.sql": 10,
  "20260909_bootstrap_mcp_fail_closed_invite.sql": 10,
  "20260910_bootstrap_mcp_invite_accept.sql": 17,
  "20260910_bootstrap_mcp_invite_qualify_label.sql": 12,
  "20260911_bootstrap_mcp_invite_pgcrypto_search_path.sql": 11,
  "20260911_bootstrap_mcp_invite_verify_email_outbox.sql": 16,
  "20260912_bootstrap_mcp_invite_existing_member.sql": 16,
  "20260915_bootstrap_os_journey_rpcs.sql": 12,
  "20260916_bootstrap_os_get_journey_log.sql": 13,
  "20260916_bootstrap_os_import_local_boards.sql": 1,
  "20260917_bootstrap_os_get_journey_owners.sql": 5,
  "20260918_bootstrap_os_create_idea.sql": 9,
  "20260919_bootstrap_os_create_idea_disambiguate_slug.sql": 3,
  "20260920_bootstrap_os_board_subscribers.sql": 29,
  "20260921_bootstrap_os_list_provenance.sql": 54,
  "20260922_bootstrap_os_portfolio_score.sql": 35,
  "20260923_bootstrap_os_implicit_loop.sql": 13,
  "20260927_bootstrap_os_dual_read_dead.sql": 13,
  "20260928_bootstrap_os_roles.sql": 23,
  "20260929_bootstrap_mcp_accept_invite_disambiguate_mentee_id.sql": 4,
  "20260930_bootstrap_os_submit_feedback.sql": 3,
  "20261015_bootstrap_mcp_accept_on_verified_signin.sql": 10,
  "20261019_bootstrap_rate_limit.sql": 34,
  "20261021_bootstrap_os_company_founder.sql": 18,
  "20261021_bootstrap_os_starter_board.sql": 9,
  "20261028_create_company_self_serve.sql": 9,
  "20261029_bootstrap_os_scoped_invites.sql": 24,
  "20261030_bootstrap_os_sops.sql": 10,
  "20261031_bootstrap_os_starter_ensure_company.sql": 3,
  "20261108_bootstrap_mcp_membership_labels.sql": 7,
  "20261109_bootstrap_mcp_membership_effective_to.sql": 2,
  "20261110_bootstrap_os_ensure_company_founder_email.sql": 32,
  "20261111_bootstrap_os_hosted_write_role_enforcement.sql": 80,
  "20261112_bootstrap_os_founder_invite_on_create.sql": 29,
  "20261113_bootstrap_os_put_journey_shape_up.sql": 13,
  "20261114_bootstrap_os_change_acl_label.sql": 3,
  "20261115_bootstrap_mcp_jwt_email.sql": 41,
  "20261116_bootstrap_os_discount_class.sql": 12,
  "20261201_bootstrap_os_blank_bottleneck_copies.sql": 16,
  "20261202_bootstrap_mcp_subject_active.sql": 12,
};

const MULTIWORD_UNNAMED_TYPES = [
  /^double\s+precision\b/i,
  /^character\s+varying\b/i,
  /^char\s+varying\b/i,
  /^bit\s+varying\b/i,
  /^timestamp\s+(?:with|without)\s+time\s+zone\b/i,
  /^time\s+(?:with|without)\s+time\s+zone\b/i,
  /^setof\s+/i,
];

function stripCommentsAndStrings(sql) {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    if (sql[i] === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i);
      i = nl < 0 ? sql.length : nl;
      out += " ";
      continue;
    }
    if (sql[i] === "/" && sql[i + 1] === "*") {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth += 1;
          i += 2;
          continue;
        }
        if (sql[i] === "*" && sql[i + 1] === "/") {
          depth -= 1;
          i += 2;
          continue;
        }
        i += 1;
      }
      out += " ";
      continue;
    }
    if ((sql[i] === "E" || sql[i] === "e") && sql[i + 1] === "'") {
      i += 2;
      while (i < sql.length) {
        if (sql[i] === "\\") {
          i += 2;
          continue;
        }
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      out += "''";
      continue;
    }
    if (sql[i] === "'") {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      out += "''";
      continue;
    }
    if (sql[i] === "$") {
      const tag = sql.slice(i).match(/^\$[a-zA-Z0-9_]*\$/);
      if (tag) {
        const end = sql.indexOf(tag[0], i + tag[0].length);
        i = end < 0 ? sql.length : end + tag[0].length;
        out += "''";
        continue;
      }
    }
    out += sql[i];
    i += 1;
  }
  return out;
}

function skipWsAndComments(sql, idx) {
  let i = idx;
  while (i < sql.length) {
    if (/\s/.test(sql[i])) {
      i += 1;
      continue;
    }
    if (sql[i] === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i);
      i = nl < 0 ? sql.length : nl + 1;
      continue;
    }
    if (sql[i] === "/" && sql[i + 1] === "*") {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth += 1;
          i += 2;
          continue;
        }
        if (sql[i] === "*" && sql[i + 1] === "/") {
          depth -= 1;
          i += 2;
          continue;
        }
        i += 1;
      }
      continue;
    }
    break;
  }
  return i;
}

function findMatchingParen(sql, openIdx) {
  let depth = 0;
  let i = openIdx;
  while (i < sql.length) {
    if (sql[i] === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i);
      i = nl < 0 ? sql.length : nl + 1;
      continue;
    }
    if (sql[i] === "/" && sql[i + 1] === "*") {
      let d = 1;
      i += 2;
      while (i < sql.length && d > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          d += 1;
          i += 2;
          continue;
        }
        if (sql[i] === "*" && sql[i + 1] === "/") {
          d -= 1;
          i += 2;
          continue;
        }
        i += 1;
      }
      continue;
    }
    if (sql[i] === "'") {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (sql[i] === "(") depth += 1;
    else if (sql[i] === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

function splitTopLevel(text, sep) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === sep && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function stripDefaultTail(segment) {
  let depth = 0;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0) {
      if (ch === "=") return segment.slice(0, i).trim();
      if (/^DEFAULT\b/i.test(segment.slice(i)) && (i === 0 || /\s/.test(segment[i - 1]))) {
        return segment.slice(0, i).trim();
      }
    }
  }
  return segment.trim();
}

function unquoteIdentifier(id) {
  return id.startsWith('"') && id.endsWith('"') ? id.slice(1, -1) : id;
}

export function extractFunctions(sql) {
  const fns = [];
  let i = 0;
  while (i < sql.length) {
    if (sql[i] === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i);
      i = nl < 0 ? sql.length : nl + 1;
      continue;
    }
    if (sql[i] === "/" && sql[i + 1] === "*") {
      let d = 1;
      i += 2;
      while (i < sql.length && d > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          d += 1;
          i += 2;
          continue;
        }
        if (sql[i] === "*" && sql[i + 1] === "/") {
          d -= 1;
          i += 2;
          continue;
        }
        i += 1;
      }
      continue;
    }
    if (sql[i] === "'") {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (sql[i] === "$") {
      const tag = sql.slice(i).match(/^\$[a-zA-Z0-9_]*\$/);
      if (tag) {
        const end = sql.indexOf(tag[0], i + tag[0].length);
        i = end < 0 ? sql.length : end + tag[0].length;
        continue;
      }
    }

    const match = sql
      .slice(i)
      .match(
        /^CREATE(?:\s+OR\s+REPLACE)?\s+FUNCTION\s+((?:"[^"]+"|[a-z_][a-z0-9_]*)(?:\s*\.\s*(?:"[^"]+"|[a-z_][a-z0-9_]*))?)\s*\(/i,
      );
    if (match && (i === 0 || !/[a-z0-9_]/i.test(sql[i - 1]))) {
      const name = match[1].replace(/\s+/g, "");
      const openParen = i + match[0].length - 1;
      const closeParen = findMatchingParen(sql, openParen);
      if (closeParen < 0) {
        i += 1;
        continue;
      }
      const rawParams = sql.slice(openParen + 1, closeParen);
      let j = closeParen + 1;
      let body = null;
      let headerEnd = j;
      let bodyEnd = j;
      while (j < sql.length) {
        if (sql[j] === "-" && sql[j + 1] === "-") {
          const nl = sql.indexOf("\n", j);
          j = nl < 0 ? sql.length : nl + 1;
          continue;
        }
        if (sql[j] === "/" && sql[j + 1] === "*") {
          let d = 1;
          j += 2;
          while (j < sql.length && d > 0) {
            if (sql[j] === "/" && sql[j + 1] === "*") {
              d += 1;
              j += 2;
              continue;
            }
            if (sql[j] === "*" && sql[j + 1] === "/") {
              d -= 1;
              j += 2;
              continue;
            }
            j += 1;
          }
          continue;
        }
        if (sql[j] === "(") {
          const close = findMatchingParen(sql, j);
          if (close >= 0) {
            j = close + 1;
            continue;
          }
        }
        if (sql[j] === ";") {
          bodyEnd = body === null ? j : bodyEnd;
          break;
        }
        if (
          body === null &&
          /^AS\b/i.test(sql.slice(j)) &&
          (j === 0 || !/[a-z0-9_]/i.test(sql[j - 1]))
        ) {
          headerEnd = j;
          let k = skipWsAndComments(sql, j + 2);
          if (sql[k] === "$") {
            const tag = sql.slice(k).match(/^\$[a-zA-Z0-9_]*\$/);
            if (tag) {
              const end = sql.indexOf(tag[0], k + tag[0].length);
              if (end >= 0) {
                body = sql.slice(k + tag[0].length, end);
                j = end + tag[0].length;
                bodyEnd = j;
                continue;
              }
            }
          } else if (sql[k] === "'") {
            let b = "";
            k += 1;
            while (k < sql.length) {
              if (sql[k] === "'" && sql[k + 1] === "'") {
                b += "'";
                k += 2;
                continue;
              }
              if (sql[k] === "'") {
                k += 1;
                break;
              }
              b += sql[k];
              k += 1;
            }
            body = b;
            j = k;
            bodyEnd = j;
            continue;
          }
        }
        j += 1;
      }
      const header = sql.slice(closeParen + 1, headerEnd);
      const trailer = sql.slice(bodyEnd, j);
      if (body !== null) {
        fns.push({ name, rawParams, header, trailer, body });
      }
      i = j + 1;
      continue;
    }
    i += 1;
  }
  return fns;
}

export function lintMigrationSql(sql) {
  const errors = [];
  for (const fn of extractFunctions(sql)) {
    const isPlpgsql = /\bLANGUAGE\s+(?:'plpgsql'|plpgsql)\b/i.test(`${fn.header} ${fn.trailer}`);
    const cleanedBody = stripCommentsAndStrings(fn.body);

    if (isPlpgsql) {
      // 1. Parameters: IN / VARIADIC require p_, OUT requires o_ or v_, INOUT requires p_ / o_ / v_.
      const cleanedParams = stripCommentsAndStrings(fn.rawParams).trim();
      if (cleanedParams) {
        for (const rawSeg of splitTopLevel(cleanedParams, ",")) {
          const seg = stripDefaultTail(rawSeg.trim());
          if (!seg) continue;
          let mode = "IN";
          let rest = seg;
          const modeMatch = rest.match(/^(INOUT|OUT|IN|VARIADIC)\b\s*/i);
          if (modeMatch) {
            mode = modeMatch[1].toUpperCase();
            rest = rest.slice(modeMatch[0].length).trim();
          }
          if (MULTIWORD_UNNAMED_TYPES.some((re) => re.test(rest))) continue;
          const idMatch = rest.match(/^("[^"]+"|[a-z_][a-z0-9_$]*)(.*)$/is);
          if (!idMatch) continue;
          const after = idMatch[2].trim();
          if (!after || after.startsWith(".") || after.startsWith("[") || after.startsWith("(")) {
            continue;
          }
          const name = unquoteIdentifier(idMatch[1]);
          if (mode === "OUT") {
            if (!/^(?:o_|v_)/i.test(name)) {
              errors.push(
                `${fn.name}: OUT parameter ${name} — rename ${name} to o_${name} (column name clash, see 55f3db3)`,
              );
            }
          } else if (mode === "INOUT") {
            if (!/^(?:p_|o_|v_)/i.test(name)) {
              errors.push(
                `${fn.name}: INOUT parameter ${name} — rename ${name} to p_${name} (column name clash, see 55f3db3)`,
              );
            }
          } else if (!/^p_/i.test(name)) {
            errors.push(
              `${fn.name}: parameter ${name} — rename ${name} to p_${name} (column name clash, see 55f3db3)`,
            );
          }
        }
      }

      // 2. RETURNS TABLE (...) columns act as implicit OUT variables in PL/pgSQL.
      const cleanedHeader = stripCommentsAndStrings(fn.header);
      const rtMatch = cleanedHeader.match(/\bRETURNS\s+TABLE\s*\(/i);
      if (rtMatch) {
        const openIdx = rtMatch.index + rtMatch[0].length - 1;
        const closeIdx = findMatchingParen(cleanedHeader, openIdx);
        if (closeIdx > openIdx) {
          const cols = splitTopLevel(cleanedHeader.slice(openIdx + 1, closeIdx), ",");
          for (const rawCol of cols) {
            const col = rawCol.trim();
            if (!col) continue;
            const idMatch = col.match(/^("[^"]+"|[a-z_][a-z0-9_$]*)\b/i);
            if (!idMatch) continue;
            const name = unquoteIdentifier(idMatch[1]);
            if (!/^(?:o_|v_)/i.test(name)) {
              errors.push(
                `${fn.name}: RETURNS TABLE column ${name} — rename ${name} to o_${name} (column name clash, see 55f3db3)`,
              );
            }
          }
        }
      }

      // 3. DECLARE variables (including nested DECLARE ... BEGIN blocks).
      const declRe = /\bDECLARE\b([\s\S]*?)\bBEGIN\b/gi;
      let dm;
      while ((dm = declRe.exec(cleanedBody))) {
        const block = dm[1].replace(/^\s*#[^\n]*/gm, "");
        for (const rawStmt of splitTopLevel(block, ";")) {
          const stmt = rawStmt.trim();
          if (!stmt) continue;
          const idMatch = stmt.match(/^("[^"]+"|[a-z_][a-z0-9_$]*)\b/i);
          if (!idMatch) continue;
          const name = unquoteIdentifier(idMatch[1]);
          if (!/^(?:v_|o_)/i.test(name)) {
            errors.push(
              `${fn.name}: DECLARE variable ${name} — rename ${name} to v_${name} (column name clash, see 55f3db3)`,
            );
          }
        }
      }
    }

    // 4. Unqualified or non-extensions pgcrypto calls (digest, gen_random_bytes, crypt).
    const cryptoRe = /(?:([a-z_][a-z0-9_]*)\s*\.\s*)?\b(digest|gen_random_bytes|crypt)\s*\(/gi;
    let cm;
    while ((cm = cryptoRe.exec(cleanedBody))) {
      const schema = cm[1] ? cm[1].toLowerCase() : null;
      const call = cm[2].toLowerCase();
      if (schema === "extensions") continue;
      const shown = schema ? `${schema}.${call}` : call;
      const fix =
        call === "digest"
          ? "use extensions.digest / pg_catalog.sha256"
          : `use extensions.${call}`;
      errors.push(
        `${fn.name}: unqualified pgcrypto call ${shown}() — ${fix} (see 67476a0, 2eac236)`,
      );
    }
  }
  return errors;
}

describe("PL/pgSQL migration lint", () => {
  it("is wired into package.json test:unit", () => {
    const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON, "utf8"));
    assert.match(pkg.scripts["test:unit"], /test\/plpgsql-migration-lint\.test\.mjs/);
  });

  it("rejects unprefixed DECLARE variables and names the rename fix", () => {
    const errs = lintMigrationSql(`
      CREATE OR REPLACE FUNCTION public.alpha_create_idea(p_company text, p_idea text)
      RETURNS jsonb
      LANGUAGE plpgsql
      SET search_path = public, bootstrap_os
      AS $$
      DECLARE
        slug text := lower(p_idea);
        v_ok boolean := true;
      BEGIN
        RETURN jsonb_build_object('slug', slug, 'ok', v_ok);
      END;
      $$;
    `);
    assert.deepEqual(errs, [
      "public.alpha_create_idea: DECLARE variable slug — rename slug to v_slug (column name clash, see 55f3db3)",
    ]);
  });

  it("rejects unprefixed OUT, INOUT, IN parameters and RETURNS TABLE columns", () => {
    const errs = lintMigrationSql(`
      CREATE OR REPLACE FUNCTION public.alpha_lookup(
        company text,
        OUT company_id uuid,
        INOUT state text
      )
      LANGUAGE plpgsql
      AS $$
      BEGIN
        company_id := NULL;
      END;
      $$;

      CREATE OR REPLACE FUNCTION public.alpha_list(p_company text)
      RETURNS TABLE (slug text, o_label text)
      LANGUAGE plpgsql
      AS $$
      BEGIN
        RETURN;
      END;
      $$;
    `);
    assert.deepEqual(errs, [
      "public.alpha_lookup: parameter company — rename company to p_company (column name clash, see 55f3db3)",
      "public.alpha_lookup: OUT parameter company_id — rename company_id to o_company_id (column name clash, see 55f3db3)",
      "public.alpha_lookup: INOUT parameter state — rename state to p_state (column name clash, see 55f3db3)",
      "public.alpha_list: RETURNS TABLE column slug — rename slug to o_slug (column name clash, see 55f3db3)",
    ]);
  });

  it("accepts prefixed params, outputs, variables, unnamed types, and #variable_conflict directives", () => {
    const errs = lintMigrationSql(`
      CREATE OR REPLACE FUNCTION public.alpha_clean(
        p_company text,
        timestamp with time zone,
        OUT o_id uuid,
        OUT v_created boolean
      )
      LANGUAGE plpgsql
      SET search_path = pg_catalog, public
      AS $fn$
      #variable_conflict use_column
      DECLARE
        v_slug text := lower(p_company);
        v_hash text := encode(pg_catalog.sha256(convert_to(v_slug, 'UTF8')), 'hex');
        v_tok text := encode(extensions.gen_random_bytes(24), 'hex');
      BEGIN
        o_id := gen_random_uuid();
        v_created := true;
      END;
      $fn$;
    `);
    assert.deepEqual(errs, []);
  });

  it("rejects unqualified or public-qualified pgcrypto calls and names the fix", () => {
    const errs = lintMigrationSql(`
      CREATE OR REPLACE FUNCTION public.alpha_crypto(p_body text)
      RETURNS text
      LANGUAGE plpgsql
      SET search_path = pg_catalog, public
      AS $$
      DECLARE
        v_a bytea;
        v_b bytea;
        v_c text;
      BEGIN
        v_a := public.digest(convert_to(p_body, 'UTF8'), 'sha256');
        v_b := gen_random_bytes(24);
        v_c := crypt(p_body, 'salt');
        RETURN encode(v_a, 'hex') || encode(v_b, 'hex') || v_c;
      END;
      $$;
    `);
    assert.deepEqual(errs, [
      "public.alpha_crypto: unqualified pgcrypto call public.digest() — use extensions.digest / pg_catalog.sha256 (see 67476a0, 2eac236)",
      "public.alpha_crypto: unqualified pgcrypto call gen_random_bytes() — use extensions.gen_random_bytes (see 67476a0, 2eac236)",
      "public.alpha_crypto: unqualified pgcrypto call crypt() — use extensions.crypt (see 67476a0, 2eac236)",
    ]);
  });

  it("ignores comments and string literals", () => {
    const errs = lintMigrationSql(`
      CREATE OR REPLACE FUNCTION public.alpha_strings(p_in text)
      RETURNS text
      LANGUAGE plpgsql
      AS $$
      DECLARE
        -- slug text;
        /* mentee_id uuid; */
        v_note text := 'DECLARE label text; gen_random_bytes(24); digest(x, y);';
      BEGIN
        -- public.digest(x, 'sha256')
        RETURN v_note || p_in;
      END;
      $$;
    `);
    assert.deepEqual(errs, []);
  });

  it("checks nested DECLARE blocks", () => {
    const errs = lintMigrationSql(`
      CREATE OR REPLACE FUNCTION public.alpha_nested(p_in text)
      RETURNS text
      LANGUAGE plpgsql
      AS $$
      BEGIN
        DECLARE
          mentee_id uuid;
        BEGIN
          RETURN p_in;
        END;
      END;
      $$;
    `);
    assert.deepEqual(errs, [
      "public.alpha_nested: DECLARE variable mentee_id — rename mentee_id to v_mentee_id (column name clash, see 55f3db3)",
    ]);
  });

  it("enforces zero violations on new migrations and a shrink-only baseline on existing ones", () => {
    const files = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((name) => name.endsWith(".sql"))
      .sort();
    const fileSet = new Set(files);
    const failures = [];

    for (const [baseFile, allowed] of Object.entries(BASELINE_VIOLATIONS)) {
      if (!fileSet.has(baseFile)) {
        failures.push(`BASELINE_VIOLATIONS contains missing file ${baseFile} — remove it from the baseline`);
      }
      if (allowed <= 0) {
        failures.push(`BASELINE_VIOLATIONS entry ${baseFile} must be > 0 (remove clean files from baseline)`);
      }
    }

    for (const file of files) {
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
      const errs = lintMigrationSql(sql);
      const allowed = BASELINE_VIOLATIONS[file];

      if (allowed === undefined) {
        for (const err of errs) failures.push(`${file}: ${err}`);
      } else if (errs.length > allowed) {
        failures.push(
          `${file}: ${errs.length} violations exceeds grandfathered baseline ${allowed} (baseline may only shrink):\n  ${errs.join("\n  ")}`,
        );
      } else if (errs.length < allowed) {
        failures.push(
          `${file}: has ${errs.length} violations, below grandfathered baseline ${allowed} — shrink BASELINE_VIOLATIONS[${JSON.stringify(file)}] to ${errs.length} (or remove if 0)`,
        );
      }
    }

    assert.deepEqual(failures, []);
  });
});
