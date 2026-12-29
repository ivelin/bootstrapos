import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Portable journey + loop labels (aligned to company-os/operating-system.md). */

const OS_VERSION_HEADER_RE = /^\*\*Version:\*\*\s+(\d+\.\d+\.\d+)\b/m;

export function parseOsVersionFromDoc(markdown: string): string {
  const match = markdown.match(OS_VERSION_HEADER_RE);
  if (!match) {
    throw new Error(
      "Could not find **Version:** X.Y.Z header in company-os/operating-system.md",
    );
  }
  return match[1];
}

function loadOsVersion(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "..", "..", "company-os", "operating-system.md"),
    ...(process.env.BOOTSTRAP_OS_ROOT
      ? [path.resolve(process.env.BOOTSTRAP_OS_ROOT, "company-os", "operating-system.md")]
      : []),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return parseOsVersionFromDoc(fs.readFileSync(candidate, "utf8"));
    }
  }
  return "unknown";
}

export const OS_VERSION = loadOsVersion();
export const MCP_VERSION = "0.3.5";

/** Published constitution. Hosted read adapter fetches from here; do not embed copies. */
export const PUBLISHED_REPO = "https://github.com/ivelin/bootstrapos";
export const PUBLISHED_BLOB_BASE = `${PUBLISHED_REPO}/blob/main`;
export const PUBLISHED_RAW_BASE = "https://raw.githubusercontent.com/ivelin/bootstrapos/main";

export const HOSTED_READ_TOOL_NAMES = [
  "bootstrap_os_info",
  "bootstrap_list_docs",
  "bootstrap_list_sops",
  "bootstrap_get_doc",
  "bootstrap_get_sop",
  "bootstrap_get_ai_instructions",
  "bootstrap_reference_clocks",
  "bootstrap_house_rule_pins",
  "bootstrap_support",
] as const;

/** Resource-server gated identity. Unauthenticated calls return HTTP 401 + WWW-Authenticate. */
export const HOSTED_GATED_IDENTITY_TOOL_NAMES = [
  "bootstrap_whoami",
  "bootstrap_list_companies",
  "bootstrap_list_company_labels",
  "bootstrap_use_company",
  "invite_member",
  "accept_invite",
  "create_company",
  "archive_company",
  "unarchive_company",
  "create_starter_board",
  "submit_feedback",
  "list_feedback",
] as const;

/**
 * Valid JWT required; allowlist is not. Invitee accepts before they have a mentee row.
 * Other identity tools stay allowlist-gated.
 */
export const HOSTED_PRE_ALLOWLIST_TOOL_NAMES = ["accept_invite"] as const;

/** Shared 0-1 board. Listed only when a journey store is attached. */
export const HOSTED_GATED_JOURNEY_TOOL_NAMES = [
  "get_journey",
  "bootstrap_where_are_we",
  "create_idea",
  "put_journey",
  "check_breakers",
  "post_comment",
  "subscribe_board",
  "unsubscribe_board",
  "list_subscribers",
  "enable_board_watch",
  "list_provenance",
  "put_portfolio_score",
  "change_board_role",
] as const;

/** Resource-server gated tools. Unauthenticated calls return HTTP 401 + WWW-Authenticate. */
export const HOSTED_GATED_TOOL_NAMES = [
  ...HOSTED_GATED_IDENTITY_TOOL_NAMES,
  ...HOSTED_GATED_JOURNEY_TOOL_NAMES,
] as const;

export function isHostedGatedToolName(name: string | undefined): boolean {
  return Boolean(name && (HOSTED_GATED_TOOL_NAMES as readonly string[]).includes(name));
}

export function isHostedGatedJourneyToolName(name: string | undefined): boolean {
  return Boolean(
    name && (HOSTED_GATED_JOURNEY_TOOL_NAMES as readonly string[]).includes(name),
  );
}

export function isHostedPreAllowlistToolName(name: string | undefined): boolean {
  return Boolean(
    name && (HOSTED_PRE_ALLOWLIST_TOOL_NAMES as readonly string[]).includes(name),
  );
}

export const PATH4_HONESTY =
  "The hosted connector at https://mcp.bootstrap.pirin.ai/mcp uses sign-in. It is the Pirin product write plane (a confirmed account can open up to 3 bet boards with create_company; a super admin can still create one, then create_idea): handshake + gated tools 401 + WWW-Authenticate (authorization_servers = pirin.ai login; not a login UI here). Free docs are GitHub + install-os + local. plugin/ is preview. bootstrap-os-mcp.vercel.app is the same 401, not a silent 200 alias, not a pin. See mcp/docs/MARKETPLACE.md. Not pirin.ai. OSS mcp/ on your own host is the self-host kit, not the Pirin mentee path. Free GitHub docs are the alternative.";

export {
  CLOCK_REMAP_NOTE,
  JOURNEY_PHASES,
  JOURNEY_SPOKEN,
  JOURNEY_STORED_MAP,
  LOOP_SPOKEN,
  LOOP_STAGES,
  LOOP_STORED_MAP,
  formatSpokenJourney,
  formatSpokenLoop,
  nextSpokenJourney,
  nextSpokenLoop,
  spokenJourneyOf,
  spokenLoopOf,
} from "./clock-map.js";

export const DOC_KEYS = [
  "operating-system",
  "live-runtime",
  "ready-for-human-eyes",
  "ai-instructions",
  "first-hour",
  "clock-examples",
  "after-proof-efficiency",
] as const;

export type DocKey = (typeof DOC_KEYS)[number];

export const DOC_FILES: Record<DocKey, string> = {
  "operating-system": "company-os/operating-system.md",
  "live-runtime": "company-os/live-runtime.md",
  "ready-for-human-eyes": "company-os/ready-for-human-eyes.md",
  "ai-instructions": "company-os/ai-instructions.md",
  "first-hour": "company-os/first-hour.md",
  "clock-examples": "company-os/clock-examples.md",
  "after-proof-efficiency": "company-os/after-proof-efficiency.md",
};
