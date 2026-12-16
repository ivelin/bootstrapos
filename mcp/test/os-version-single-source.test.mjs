/**
 * Single source of truth for OS_VERSION: company-os/operating-system.md (**Version:** header).
 * Rejects hand-synced OS version literals (2.x.y, current major.x.y, or any x.y.z assigned to
 * OS_VERSION / asserted against OS_VERSION / **Version:**) in mcp/src, mcp/test, and tests/test_day0.sh
 * outside version-history table checks, permanent house-rule pin IDs, and historical titles.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { OS_VERSION, parseOsVersionFromDoc } from "../dist/constants.js";
import { REPO_ROOT } from "./helpers.mjs";

const OS_DOC_PATH = path.join(REPO_ROOT, "company-os", "operating-system.md");
const MCP_SRC_DIR = path.join(REPO_ROOT, "mcp", "src");
const MCP_TEST_DIR = path.join(REPO_ROOT, "mcp", "test");
const DAY0_TEST_PATH = path.join(REPO_ROOT, "tests", "test_day0.sh");
const SELF_FILE = path.basename(new URL(import.meta.url).pathname);

const DOC_HEADER_RE = /^\*\*Version:\*\*\s+(\d+\.\d+\.\d+)\b/m;
const CURRENT_MAJOR = OS_VERSION.split(".")[0];
const OS_MAJOR_PATTERN = CURRENT_MAJOR && /^\d+$/.test(CURRENT_MAJOR) && CURRENT_MAJOR !== "2"
  ? `(?:2|${CURRENT_MAJOR})`
  : "2";
const VERSION_LITERAL_RE = new RegExp(`\\b${OS_MAJOR_PATTERN}\\\\?\\.\\d+\\\\?\\.\\d+\\b`, "g");
const EXPLICIT_OS_VERSION_LITERAL_RE =
  /(?:\bOS_VERSION\s*=\s*["']\d+\.\d+\.\d+["']|\b(?:OS_VERSION|info\.osVersion)\s*,\s*["']\d+\.\d+\.\d+["']|\\?\*\*Version:\\?\*\*\s+\d+\\?\.\d+\\?\.\d+)/;

function walkFiles(dir, exts) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out.sort();
}

function isCommentLine(trimmed) {
  return (
    trimmed.startsWith("//") ||
    trimmed.startsWith("/*") ||
    trimmed.startsWith("*") ||
    trimmed.startsWith("*/")
  );
}

function isAllowedHistoricalMatch(line, matchStart, matchText) {
  // 1. Version-history table row check, e.g. /\| 2\.8\.14 \|/ or "| 2.8.19 |"
  const before = line.slice(Math.max(0, matchStart - 6), matchStart);
  const after = line.slice(matchStart + matchText.length, matchStart + matchText.length + 6);
  if (/\\?\|\s*$/.test(before) && /^\s*\\?\|/.test(after)) {
    return true;
  }

  // 2. Permanent kebab-case house-rule pin IDs, e.g. marketing-volume-2.8.6, initiative-report-card-2.8.19
  const prefix = line.slice(0, matchStart);
  if (/[a-z0-9]-$/.test(prefix)) {
    return true;
  }

  // 3. Historical feature title in describe("OS 2.8.N ...")
  if (/^\s*describe\(\s*["'`]OS \d+\.\d+\.\d+\b/.test(line)) {
    return true;
  }

  // 4. Historical skill heading check: Where are we (2.8.20)
  if (/Where are we \\?\(2\\?\.8\\?\.\d+\\?\)/.test(line)) {
    return true;
  }

  // 5. Historical release-note prose inside house-rule pin ("Version header stays 2.8.19.")
  if (/Version header stays 2\.8\.\d+/.test(line)) {
    return true;
  }

  return false;
}

function findViolationsInCodeFiles(files) {
  const violations = [];
  for (const full of files) {
    if (path.basename(full) === SELF_FILE) continue;
    const rel = path.relative(REPO_ROOT, full);
    const lines = fs.readFileSync(full, "utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      if (isCommentLine(trimmed)) continue;
      if (EXPLICIT_OS_VERSION_LITERAL_RE.test(line)) {
        violations.push(`${rel}:${i + 1}: ${trimmed}`);
        continue;
      }
      VERSION_LITERAL_RE.lastIndex = 0;
      let m;
      while ((m = VERSION_LITERAL_RE.exec(line)) !== null) {
        if (!isAllowedHistoricalMatch(line, m.index, m[0])) {
          violations.push(`${rel}:${i + 1}: ${trimmed}`);
          break;
        }
      }
    }
  }
  return violations;
}

function findViolationsInDay0() {
  const rel = path.relative(REPO_ROOT, DAY0_TEST_PATH);
  const lines = fs.readFileSync(DAY0_TEST_PATH, "utf8").split(/\r?\n/);
  const violations = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith("#")) continue;
    if (
      /OS_VERSION\s*=\s*"\d+\.\d+\.\d+"/.test(line) ||
      /\*\*Version:\*\*\s+\d+\.\d+\.\d+/.test(line)
    ) {
      violations.push(`${rel}:${i + 1}: ${trimmed}`);
    }
  }
  return violations;
}

describe("OS_VERSION single source of truth", () => {
  it("matches the **Version:** header in company-os/operating-system.md", () => {
    const doc = fs.readFileSync(OS_DOC_PATH, "utf8");
    const match = doc.match(DOC_HEADER_RE);
    assert.ok(match, "company-os/operating-system.md must have a **Version:** X.Y.Z header");
    assert.equal(OS_VERSION, match[1]);
    assert.equal(parseOsVersionFromDoc(doc), match[1]);
    assert.throws(
      () => parseOsVersionFromDoc("# Operating System\nNo version header here.\n"),
      /Could not find \*\*Version:\*\* X\.Y\.Z header/,
    );
  });

  it("forbids hand-synced OS version literals in mcp/src, mcp/test, and tests/test_day0.sh outside version-history and pin IDs", () => {
    const files = [
      ...walkFiles(MCP_SRC_DIR, [".ts"]),
      ...walkFiles(MCP_TEST_DIR, [".mjs", ".js", ".ts"]),
    ];
    const violations = [
      ...findViolationsInCodeFiles(files),
      ...findViolationsInDay0(),
    ];
    assert.equal(
      violations.length,
      0,
      [
        `Found ${violations.length} hand-synced OS version literal(s).`,
        'Single source of truth is the **Version:** header in company-os/operating-system.md.',
        'Fix: import { OS_VERSION } from "../dist/constants.js" (in mcp/src or mcp/test), or derive os_version from company-os/operating-system.md (in tests/test_day0.sh).',
        "",
        ...violations,
      ].join("\n"),
    );
  });
});
