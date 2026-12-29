/**
 * Hosted-MCP identity: pirin.ai access token → whoami + company labels.
 * Fail-closed: a valid JWT is not enough; email/auth_user must be on bootstrap_mcp_mentees.
 * Public OS tools do not use this module. No company-state. No boards.
 * Product path is a JWT issued by pirin.ai login (authorization code + PKCE).
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { isAtJwtBearer, verifyBoundAccessToken } from "./bound-token.js";
import { isJwtAccessToken } from "./oauth.js";
import { acceptSessionJwt } from "./tool-scopes.js";
import { filterArchivedLabels } from "./company-archive.js";

export type HostedRole = "member" | "super_admin" | "unset";

export function parseHostedRole(raw: unknown): HostedRole {
  return raw === "member" || raw === "super_admin" || raw === "unset" ? raw : "unset";
}

export type MembershipLevel = "board" | "ground" | "next" | "elite";

export type HostedMembership = {
  level: MembershipLevel;
  status: string | null;
};

export function parseMembershipLevel(raw: unknown): MembershipLevel | null {
  return raw === "board" || raw === "ground" || raw === "next" || raw === "elite" ? raw : null;
}

/**
 * Effective entitlement from a stored membership row (pirin-ai owns the
 * memberships table). The labels SQL helper already rewrites level to board
 * when effective_to is non-null and in the past; this function only sees that
 * level plus the stored status (manual trials stay status active).
 * No row (null/unknown level) is board. An ended row is board: a lapsed
 * Next Level member keeps only whatever live row the writer left behind.
 * cancel_pending (ride-out to period end) and past_due (payment grace)
 * still confer their level — the writer owns the clock, not this read.
 */
export function membershipFromStored(levelRaw: unknown, statusRaw: unknown): HostedMembership {
  const status = typeof statusRaw === "string" && statusRaw ? statusRaw : null;
  const level = parseMembershipLevel(levelRaw);
  if (!level || status === "ended") return { level: "board", status };
  return { level, status };
}

export const DISCOUNT_CLASSES = ["elite", "next", "ground", "trial", "bootstrap", "none"] as const;

export type DiscountClass = (typeof DISCOUNT_CLASSES)[number];

/** Known class, or undefined when an older RPC omits the key or sends an unknown value. */
export function parseDiscountClass(raw: unknown): DiscountClass | undefined {
  return typeof raw === "string" && (DISCOUNT_CLASSES as readonly string[]).includes(raw)
    ? (raw as DiscountClass)
    : undefined;
}

export type HostedWhoami = {
  authenticated: boolean;
  email?: string;
  /** Present for a verified at+jwt. Session whoami still takes sub from the JWT. */
  sub?: string;
  labels: string[];
  role?: HostedRole;
  membership?: HostedMembership;
  /** Derived class from the labels RPC. Omitted when the RPC has no known value. */
  discountClass?: DiscountClass;
  reason?: string;
  note?: string;
  identityStore?: "supabase" | "memory" | "unset";
};

export type MenteeRecord = {
  id: string;
  email: string;
  authUserId: string | null;
  labels: string[];
  tokenHashes: string[];
  role?: HostedRole;
  /** Stored membership row shape (level/status), normalized on read. */
  membership?: { level?: unknown; status?: unknown } | null;
  /**
   * Dev-only memory store. It has no memberships table, so an account defaults
   * to bootstrap unless a test sets this. Production reads the labels RPC.
   */
  discountClass?: unknown;
};

export interface IdentityStore {
  readonly kind: "supabase" | "memory";
  whoami(token: string | undefined): Promise<HostedWhoami>;
}

export const IVELIN_SEED_EMAIL = "founder@example.test";
export const IVELIN_SEED_LABELS = ["alpha", "bravo", "charlie"] as const;

export function hashMcpToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function parseBearerToken(header: string | null | undefined): string | undefined {
  if (!header) return undefined;
  const match = header.match(/^Bearer\s+(\S+)$/i);
  if (!match) return undefined;
  const token = match[1].trim();
  return token.length >= 16 ? token : undefined;
}

export function hashesEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  if (left.length === 0 || left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** Mirrors SQL: mentees_select_own / labels_select_own. */
export function rlsVisibleMentees(
  rows: MenteeRecord[],
  actorAuthUserId: string | null,
): MenteeRecord[] {
  if (!actorAuthUserId) return [];
  return rows.filter((row) => row.authUserId === actorAuthUserId);
}

export function rlsVisibleLabels(
  rows: MenteeRecord[],
  actorAuthUserId: string | null,
): string[] {
  return rlsVisibleMentees(rows, actorAuthUserId).flatMap((row) => [...row.labels].sort());
}

export function whoamiFromMentee(mentee: MenteeRecord | undefined, store: HostedWhoami["identityStore"]): HostedWhoami {
  if (!mentee) {
    return {
      authenticated: false,
      labels: [],
      reason: "invalid_or_revoked_token",
      identityStore: store,
    };
  }
  return {
    authenticated: true,
    email: mentee.email,
    labels: [...mentee.labels].sort(),
    role: mentee.role ?? "unset",
    membership: membershipFromStored(mentee.membership?.level ?? null, mentee.membership?.status ?? null),
    // Dev-only default: the memory store has no memberships table.
    discountClass: parseDiscountClass(mentee.discountClass) ?? "bootstrap",
    note: "Companies this login can open. A company may have several ideas; each idea is its own 0-1 board.",
    identityStore: store,
  };
}

export type LabelsRpcBody = {
  authenticated?: unknown;
  email?: unknown;
  labels?: unknown;
  role?: unknown;
  membership_level?: unknown;
  membership_status?: unknown;
  discount_class?: unknown;
  reason?: unknown;
  note?: unknown;
};

/**
 * Fail-closed: a valid pirin JWT is not enough. RPC must say authenticated: true
 * (row on bootstrap_mcp_mentees). Mirrors SQL bootstrap_mcp_my_labels.
 */
export function whoamiFromLabelsRpc(
  userEmail: string | undefined,
  raw: LabelsRpcBody | null,
  rpcOk: boolean,
): HostedWhoami {
  if (!rpcOk || !raw) {
    return {
      authenticated: false,
      labels: [],
      reason: "identity_lookup_failed",
      identityStore: "supabase",
    };
  }
  const email = typeof raw.email === "string" ? raw.email : userEmail;
  if (raw.authenticated !== true) {
    const earlyClass = parseDiscountClass(raw.discount_class);
    return {
      authenticated: false,
      email,
      labels: [],
      reason: typeof raw.reason === "string" && raw.reason ? raw.reason : "not_invited",
      identityStore: "supabase",
      // not_invited still carries the caller's class. Older RPCs omit the key.
      ...(earlyClass ? { discountClass: earlyClass } : {}),
    };
  }
  const labels = Array.isArray(raw.labels) ? raw.labels.map(String).sort() : [];
  const discountClass = parseDiscountClass(raw.discount_class);
  return {
    authenticated: true,
    email,
    labels,
    role: parseHostedRole(raw.role),
    // Older RPC deployments return no membership keys: board, never an error.
    membership: membershipFromStored(raw.membership_level ?? null, raw.membership_status ?? null),
    // Older RPC deployments omit discount_class. Unknown values are omitted too.
    ...(discountClass ? { discountClass } : {}),
    note:
      typeof raw.note === "string" && raw.note
        ? raw.note
        : "Companies this login can open. A company may have several ideas; each idea is its own 0-1 board.",
    identityStore: "supabase",
  };
}

export class MemoryIdentityStore implements IdentityStore {
  readonly kind = "memory" as const;
  constructor(private readonly mentees: MenteeRecord[]) {}

  async whoami(token: string | undefined): Promise<HostedWhoami> {
    if (!token || token.length < 16) {
      return {
        authenticated: false,
        labels: [],
        reason: "missing_or_short_token",
        identityStore: "memory",
      };
    }
    const digest = hashMcpToken(token);
    const mentee = this.mentees.find((row) => row.tokenHashes.some((h) => hashesEqual(h, digest)));
    return whoamiFromMentee(mentee, "memory");
  }
}

export function ivelinMemoryFixture(token: string): MemoryIdentityStore {
  return new MemoryIdentityStore([
    {
      id: "mentee-ivelin",
      email: IVELIN_SEED_EMAIL,
      authUserId: "auth-ivelin",
      labels: [...IVELIN_SEED_LABELS],
      role: "member",
      tokenHashes: [hashMcpToken(token)],
    },
    {
      id: "mentee-other",
      email: "other@example.test",
      authUserId: "auth-other",
      labels: ["secret-other"],
      role: "unset",
      tokenHashes: [hashMcpToken("bos_other_token_fixture_xx")],
    },
  ]);
}

function supabaseUrl(): string | undefined {
  return process.env.BOOTSTRAP_SUPABASE_URL || process.env.SUPABASE_URL || undefined;
}

function supabaseAnonKey(): string | undefined {
  return (
    process.env.BOOTSTRAP_SUPABASE_ANON_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    undefined
  );
}

export function identityEnvConfigured(): boolean {
  return Boolean(supabaseUrl() && supabaseAnonKey());
}

export class SupabaseIdentityStore implements IdentityStore {
  readonly kind = "supabase" as const;
  constructor(
    private readonly url: string,
    private readonly anonKey: string,
  ) {}

  async labelsWithArchiveFlag(token: string, includeArchived: boolean): Promise<string[]> {
    const base = this.url.replace(/\/+$/, "");
    const rpc = includeArchived
      ? "bootstrap_os_my_labels_including_archived"
      : "bootstrap_mcp_my_labels";
    const labelsRes = await fetch(`${base}/rest/v1/rpc/${rpc}`, {
      method: "POST",
      headers: {
        apikey: this.anonKey,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(10_000),
    });
    if (!labelsRes.ok) {
      await labelsRes.arrayBuffer().catch(() => undefined);
      return [];
    }
    const raw = (await labelsRes.json()) as LabelsRpcBody;
    return Array.isArray(raw.labels) ? raw.labels.map(String).sort() : [];
  }

  async whoami(token: string | undefined): Promise<HostedWhoami> {
    if (!token || token.length < 16) {
      return {
        authenticated: false,
        labels: [],
        reason: "missing_or_short_token",
        identityStore: "supabase",
      };
    }
    if (isAtJwtBearer(token)) {
      return this.whoamiFromBoundToken(token);
    }
    if (!acceptSessionJwt() && isJwtAccessToken(token)) {
      return {
        authenticated: false,
        labels: [],
        reason: "invalid_or_revoked_token",
        identityStore: "supabase",
      };
    }
    if (!isJwtAccessToken(token)) {
      return {
        authenticated: false,
        labels: [],
        reason: "not_a_pirin_access_token",
        identityStore: "supabase",
      };
    }
    const base = this.url.replace(/\/+$/, "");
    let userRes: Response;
    try {
      userRes = await fetch(`${base}/auth/v1/user`, {
        headers: {
          apikey: this.anonKey,
          Authorization: `Bearer ${token}`,
        },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      return supabaseUserUpstream();
    }
    if (userRes.status === 401 || userRes.status === 403) {
      await discardResponseBody(userRes);
      return {
        authenticated: false,
        labels: [],
        reason: "invalid_or_revoked_token",
        identityStore: "supabase",
      };
    }
    if (!userRes.ok) {
      await discardResponseBody(userRes);
      return supabaseUserUpstream();
    }
    const user = (await userRes.json()) as { email?: string };
    const labelsRes = await fetch(`${base}/rest/v1/rpc/bootstrap_mcp_my_labels`, {
      method: "POST",
      headers: {
        apikey: this.anonKey,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(10_000),
    });
    let raw: LabelsRpcBody | null = null;
    if (labelsRes.ok) {
      raw = (await labelsRes.json()) as LabelsRpcBody;
    }
    return whoamiFromLabelsRpc(user.email, raw, labelsRes.ok);
  }

  /**
   * Bound at+jwt never falls through to /auth/v1/user.
   * The verified token is forwarded unchanged to the labels RPC.
   * A labels response that is not ok matches whoamiFromLabelsRpc:
   * authenticated false, reason identity_lookup_failed (HTTP 401).
   */
  private async whoamiFromBoundToken(token: string): Promise<HostedWhoami> {
    const claims = await verifyBoundAccessToken(token);
    if (!claims) {
      return {
        authenticated: false,
        labels: [],
        reason: "invalid_or_revoked_token",
        identityStore: "supabase",
      };
    }
    const base = this.url.replace(/\/+$/, "");
    let labelsRes: Response;
    try {
      labelsRes = await fetch(`${base}/rest/v1/rpc/bootstrap_mcp_my_labels`, {
        method: "POST",
        headers: {
          apikey: this.anonKey,
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: "{}",
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      return whoamiFromLabelsRpc(claims.email, null, false);
    }
    let raw: LabelsRpcBody | null = null;
    if (labelsRes.ok) raw = (await labelsRes.json()) as LabelsRpcBody;
    else await discardResponseBody(labelsRes);
    if (!labelsRes.ok) return whoamiFromLabelsRpc(claims.email, raw, false);
    const who = whoamiFromLabelsRpc(claims.email, raw, true);
    return { ...who, email: who.email ?? claims.email, sub: claims.sub };
  }
}

/**
 * Live pirin.ai Supabase is production-pin only.
 * Preview / development / CI / local must not attach even if BOOTSTRAP_SUPABASE_* is set.
 * Tests inject PGlite/memory via setIdentityStoreForTests.
 */
export function hostedProdIdentityAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.VERCEL_ENV === "production";
}

export function createIdentityStore(): IdentityStore | null {
  if (!hostedProdIdentityAllowed()) return null;
  const url = supabaseUrl();
  const key = supabaseAnonKey();
  if (!url || !key) return null;
  return new SupabaseIdentityStore(url, key);
}

let testStore: IdentityStore | null | undefined;

/** Test hook. Pass null to force unset. Omit to restore production lookup. */
export function setIdentityStoreForTests(store: IdentityStore | null | undefined): void {
  testStore = store;
}

export function resolveIdentityStore(): IdentityStore | null {
  if (testStore !== undefined) return testStore;
  return createIdentityStore();
}

/** GoTrue /auth/v1/user was a 5xx or could not be reached. Not a bad token. */
export const IDENTITY_UPSTREAM_UNAVAILABLE = "identity_upstream_unavailable";

function supabaseUserUpstream(): HostedWhoami {
  return {
    authenticated: false,
    labels: [],
    reason: IDENTITY_UPSTREAM_UNAVAILABLE,
    identityStore: "supabase",
  };
}

async function discardResponseBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // The status is enough. Do not copy the upstream body into the tool result.
  }
}

/**
 * Journey tools reuse this request's whoami. SupabaseIdentityStore.whoami already
 * called /auth/v1/user and set this reason. Not a second fetch and not a cache.
 * Only 401 and 403 are a rejected token. 5xx and network errors are upstream.
 */
export function supabaseAccessTokenRejected(whoami: HostedWhoami): boolean {
  return whoami.identityStore === "supabase" && whoami.reason === "invalid_or_revoked_token";
}

export function supabaseIdentityUpstreamFailure(whoami: HostedWhoami): boolean {
  return whoami.identityStore === "supabase" && whoami.reason === IDENTITY_UPSTREAM_UNAVAILABLE;
}

export async function resolveHostedWhoami(authorizationHeader: string | null | undefined): Promise<HostedWhoami> {
  const token = parseBearerToken(authorizationHeader);
  const store = resolveIdentityStore();
  if (!store) {
    return {
      authenticated: false,
      labels: [],
      reason: token ? "identity_store_unset" : "missing_or_short_token",
      identityStore: "unset",
      note: "Public OS tools stay open. Gated tools need a pirin.ai access token and this host's Supabase env.",
    };
  }
  const who = await store.whoami(token);
  if (!who.authenticated) return who;
  return { ...who, labels: filterArchivedLabels(who.labels) };
}

export async function labelsIncludingArchived(
  authorizationHeader: string | null | undefined,
): Promise<string[] | null> {
  const token = parseBearerToken(authorizationHeader);
  const store = resolveIdentityStore();
  if (!store || !token) return null;
  if (store.kind === "memory") {
    const who = await store.whoami(token);
    return who.authenticated ? [...who.labels].sort() : [];
  }
  return (store as SupabaseIdentityStore).labelsWithArchiveFlag(token, true);
}
