/**
 * Hosted 0-1 board: membership (company labels) is who can see a company.
 * Lazy-ensure company + default idea. Production persists via SECURITY DEFINER RPCs.
 * Preview never attaches. Tests inject this store.
 */
import { hostedProdIdentityAllowed } from "./identity.js";
import { isRememberedArchivedSlug } from "./company-archive.js";
import type { JourneyActor } from "./journey-auth.js";
import {
  parseWebhookDeliveries,
  postBoardWebhookDeliveries,
  type BoardNotifyEventType,
} from "./journey-notify.js";
import {
  MemoryJourneyStore,
  applySpokenPayloadLead,
  cardFromScoreboard,
  compactJourneyPayload,
  normalizeSlug,
  type EngagementRow,
  type GateDecision,
  type GateEnrichment,
  type Initiative,
  type JourneyStore,
  type KillPostmortem,
  type PortfolioScore,
  type ProvenancePageQuery,
  type Scoreboard,
  type SupportingRow,
} from "./journey.js";
import { scoreboardHasInitiatives } from "./initiative-card.js";
import {
  LOOP_STAGE_MUTATION_REJECTED,
  SPOKEN_LOOP_WRITE_REJECTED,
  loopStageMutationRejected,
  spokenLoopWriteRejected,
} from "./loop-freeze.js";
import {
  admitPrimaryPhaseWhy,
  admitPrimaryWhy,
} from "./control-plane.js";
import { notifyPirinInviteMail, shouldPostPirinInviteMail, type PirinInviteMailKick } from "./invite-mail.js";
import {
  cardsFromJourneyPayload,
  confirmKillDenial,
  validateShapeUpPut,
  type ShapeUpBreach,
} from "./shape-up.js";

function founderInviteKick(raw: unknown): PirinInviteMailKick | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const kick = (raw as { founderInvite?: unknown }).founderInvite;
  if (!kick || typeof kick !== "object") return undefined;
  const row = kick as Partial<PirinInviteMailKick> & { inviterEmail?: string; companyWorkspace?: string };
  const invitedByEmail = row.invitedByEmail || row.inviterEmail;
  const companyLabel = row.companyLabel || row.companyWorkspace;
  if (!row.inviteeEmail || !invitedByEmail || !companyLabel || !row.inviteToken) return undefined;
  return {
    inviteeEmail: row.inviteeEmail,
    invitedByEmail,
    companyLabel,
    inviteToken: row.inviteToken,
  };
}

/** Drop the one-time founder invite before the tool result. Mail uses the same kick as invite_member. */
export function deliverFounderInvite(raw: unknown): unknown {
  const kick = founderInviteKick(raw);
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !kick) return raw;
  const next = { ...(raw as Record<string, unknown>) };
  delete next.founderInvite;
  if (shouldPostPirinInviteMail()) {
    void notifyPirinInviteMail({
      inviteeEmail: kick.inviteeEmail,
      invitedByEmail: kick.invitedByEmail,
      companyLabel: kick.companyLabel,
      inviteToken: kick.inviteToken,
    }).catch(() => undefined);
  }
  return next;
}

/** Scoreboard adapter: top-level card from initiatives[]. Dual-read dead for card lead when initiatives present. No prod SQL. */
function attachCardFromScoreboard(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const payload = raw as {
    ok?: boolean;
    card?: unknown;
    company?: { slug?: string; label?: string; supporting?: unknown };
    supporting?: unknown;
    engagements?: unknown;
    ideas?: Array<{
      clocks?: { journeyPhase?: number; currentGate?: string };
      scoreboard?: Record<string, unknown>;
      engagements?: unknown;
      killed?: boolean;
      card?: unknown;
    }>;
  };
  if (!payload.ok || !payload.ideas?.[0]) return raw;
  const idea = payload.ideas[0];
  const slug = payload.company?.slug || "";
  const label = payload.company?.label || slug;
  const sb = idea.scoreboard ?? {};
  const merged = scoreboardHasInitiatives(sb)
    ? sb
    : {
        ...sb,
        supporting: sb.supporting ?? payload.supporting ?? payload.company?.supporting,
        engagements: sb.engagements ?? idea.engagements ?? payload.engagements,
      };
  const card = idea.scoreboard
    ? cardFromScoreboard({
        slug,
        label,
        journeyPhase: Number(idea.clocks?.journeyPhase) || 1,
        gate: String(idea.clocks?.currentGate || "hold"),
        scoreboard: merged,
        killed: idea.killed === true || idea.clocks?.currentGate === "kill",
        allowPaperBottleneck: sb.allowPaperBottleneck === true,
      })
    : payload.card;
  const ideas = payload.ideas.map((row, i) =>
    i === 0 && card && !row.card ? { ...row, card } : row,
  );
  const next = {
    ...payload,
    ...(card ? { card } : {}),
    ideas,
  };
  return applySpokenPayloadLead(next, { redact: false });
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

export class HostedMembershipJourneyStore implements JourneyStore {
  readonly kind = "memory" as const;
  private readonly inner = new MemoryJourneyStore([], [], [], [], []);
  private readonly isSandbox: (slug: string) => boolean;

  constructor(
    private readonly labelsFor: (actor: JourneyActor) => string[],
    options?: { isSandbox?: (slug: string) => boolean },
  ) {
    this.inner.allowMemberComments = true;
    this.isSandbox = options?.isSandbox ?? (() => false);
  }

  /** Write path for create_starter_board. Company row only; no default idea. */
  ensureSandboxBoard(actor: JourneyActor, slug: string): void {
    this.inner.ensureCompanyForMember(slug, actor, { create: true, seedIdea: false });
  }

  private requireExisting(slug: string, actor: JourneyActor): { ok: false; error: "not_found" } | null {
    const company = this.inner.ensureCompanyForMember(slug, actor, { create: false });
    if (!company) return { ok: false, error: "not_found" };
    return null;
  }

  actorOnAllowlist(actor: JourneyActor): boolean {
    return Boolean(actor.authenticated && actor.principal && this.labelsFor(actor).length > 0);
  }

  private held(actor: JourneyActor, slug: string, includeArchived = false): boolean {
    const normalized = normalizeSlug(slug);
    if (!includeArchived && isRememberedArchivedSlug(normalized)) return false;
    return this.labelsFor(actor).includes(normalized);
  }

  /** Invite-only: unauthenticated or a label the actor does not hold — never another company's rows. */
  private denyUnlessHeld(
    actor: JourneyActor,
    slug: string | undefined,
    includeArchived = false,
  ): { ok: false; error: string } | null {
    if (!actor.authenticated || !actor.principal) {
      return { ok: false, error: "unauthenticated" };
    }
    if (!slug) {
      return { ok: false, error: "company required" };
    }
    if (!this.held(actor, slug, includeArchived)) {
      return { ok: false, error: "company not visible" };
    }
    return null;
  }

  async getJourney(
    actor: JourneyActor,
    query: {
      companySlug?: string;
      ideaSlug?: string;
      expandMeetingDoc?: boolean;
      includeArchived?: boolean;
    },
  ): Promise<unknown> {
    if (!query.includeArchived && query.companySlug && isRememberedArchivedSlug(query.companySlug)) {
      return { ok: false, error: "company not visible" };
    }
    const denied = this.denyUnlessHeld(actor, query.companySlug, query.includeArchived === true);
    if (denied) return denied;
    const slug = normalizeSlug(query.companySlug!);
    const missing = this.requireExisting(slug, actor);
    if (missing) return missing;
    const result = (await this.inner.getJourney(actor, { ...query, companySlug: slug })) as {
      ok?: boolean;
      acl?: Array<{ principal: string; role: string }>;
      owners?: Array<{ principal: string; role: string }>;
    };
    if (result?.ok && Array.isArray(result.acl)) {
      result.owners = result.acl.map((row) => ({ principal: row.principal, role: row.role }));
    }
    if (result?.ok && this.isSandbox(slug)) {
      (result as { portfolio?: unknown }).portfolio = {
        applies: false,
        reason: "a starter bet board is not in the portfolio",
        ranked: [],
        unscored: [],
      };
    }
    return result;
  }

  async createIdea(
    actor: JourneyActor,
    input: Parameters<JourneyStore["createIdea"]>[1],
  ): Promise<unknown> {
    const denied = this.denyUnlessHeld(actor, input.companySlug);
    if (denied) return denied;
    this.inner.ensureCompanyForMember(normalizeSlug(input.companySlug), actor, {
      seedIdea: !this.isSandbox(normalizeSlug(input.companySlug)),
      create: true,
    });
    return this.inner.createIdea(actor, input);
  }

  async putJourney(
    actor: JourneyActor,
    input: Parameters<JourneyStore["putJourney"]>[1],
  ): Promise<unknown> {
    const denied = this.denyUnlessHeld(actor, input.companySlug);
    if (denied) return denied;
    this.inner.ensureCompanyForMember(normalizeSlug(input.companySlug), actor, {
      seedIdea: !this.isSandbox(normalizeSlug(input.companySlug)),
      founderEmail: input.founderEmail,
      create: true,
    });
    const kick = this.inner.takeFounderInviteKick();
    const wrote = await this.inner.putJourney(actor, {
      ...input,
      ideaSlug: input.ideaSlug || "default",
    });
    if (kick && shouldPostPirinInviteMail()) {
      void notifyPirinInviteMail({
        inviteeEmail: kick.inviteeEmail,
        invitedByEmail: kick.invitedByEmail,
        companyLabel: kick.companyLabel,
        inviteToken: kick.inviteToken,
      }).catch(() => undefined);
    }
    return wrote;
  }

  async checkBreakers(
    actor: JourneyActor,
    input: { companySlug: string; now?: Date },
  ): Promise<unknown> {
    const denied = this.denyUnlessHeld(actor, input.companySlug);
    if (denied) return denied;
    const missing = this.requireExisting(input.companySlug, actor);
    if (missing) return missing;
    return this.inner.checkBreakers(actor, input);
  }

  async postComment(
    actor: JourneyActor,
    input: Parameters<JourneyStore["postComment"]>[1],
  ): Promise<unknown> {
    const denied = this.denyUnlessHeld(actor, input.companySlug);
    if (denied) return denied;
    const missingComment = this.requireExisting(input.companySlug, actor);
    if (missingComment) return missingComment;
    return this.inner.postComment(actor, { ...input, ideaSlug: input.ideaSlug || "default" });
  }

  async changeAcl(actor: JourneyActor, input: Parameters<JourneyStore["changeAcl"]>[1]) {
    const denied = this.denyUnlessHeld(actor, input.companySlug);
    if (denied) return denied;
    if (this.isSandbox(normalizeSlug(input.companySlug))) {
      return { ok: false, error: "sandbox_cannot_share" };
    }
    const missingAcl = this.requireExisting(input.companySlug, actor);
    if (missingAcl) return missingAcl;
    return this.inner.changeAcl(actor, input);
  }

  async subscribeBoard(actor: JourneyActor, input: Parameters<JourneyStore["subscribeBoard"]>[1]) {
    const denied = this.denyUnlessHeld(actor, input.companySlug);
    if (denied) return denied;
    if (this.isSandbox(normalizeSlug(input.companySlug))) {
      return { ok: false, error: "starter bet board cannot send webhooks" };
    }
    const missingSub = this.requireExisting(input.companySlug, actor);
    if (missingSub) return missingSub;
    return this.inner.subscribeBoard(actor, input);
  }

  async unsubscribeBoard(
    actor: JourneyActor,
    input: Parameters<JourneyStore["unsubscribeBoard"]>[1],
  ) {
    const denied = this.denyUnlessHeld(actor, input.companySlug);
    if (denied) return denied;
    return this.inner.unsubscribeBoard(actor, input);
  }

  async listSubscribers(
    actor: JourneyActor,
    input: Parameters<JourneyStore["listSubscribers"]>[1],
  ) {
    const denied = this.denyUnlessHeld(actor, input.companySlug);
    if (denied) return denied;
    const missingList = this.requireExisting(input.companySlug, actor);
    if (missingList) return missingList;
    return this.inner.listSubscribers(actor, input);
  }

  async putPortfolioScore(
    actor: JourneyActor,
    input: Parameters<JourneyStore["putPortfolioScore"]>[1],
  ) {
    const denied = this.denyUnlessHeld(actor, input.companySlug);
    if (denied) return denied;
    if (this.isSandbox(normalizeSlug(input.companySlug))) {
      return { ok: false, error: "a starter bet board is not in the portfolio" };
    }
    const missingScore = this.requireExisting(input.companySlug, actor);
    if (missingScore) return missingScore;
    return this.inner.putPortfolioScore(actor, {
      ...input,
      ideaSlug: input.ideaSlug || "default",
    });
  }

  async listProvenance(
    actor: JourneyActor,
    query: Parameters<JourneyStore["listProvenance"]>[1],
  ) {
    const denied = this.denyUnlessHeld(actor, query.companySlug);
    if (denied) return denied;
    const missingProv = this.requireExisting(query.companySlug, actor);
    if (missingProv) return missingProv;
    return this.inner.listProvenance(actor, query);
  }

  async listKilledIdeas(
    actor: JourneyActor,
    query: Parameters<JourneyStore["listKilledIdeas"]>[1],
  ) {
    const denied = this.denyUnlessHeld(actor, query.companySlug);
    if (denied) return denied;
    const missingKilled = this.requireExisting(query.companySlug, actor);
    if (missingKilled) return missingKilled;
    return this.inner.listKilledIdeas(actor, query);
  }
}

/** PostgREST rejected the caller token. HTTP layer turns this into a 401 challenge. */
export const JOURNEY_RPC_UNAUTHORIZED = "journey_rpc_failed:401";

function journeyRpcError(status: number): string {
  return `journey_rpc_failed:${status}`;
}

const FOUNDER_EMAIL_REQUIRED = {
  error: "founder_email_required",
  message: "This board needs its founder's email. Pass founderEmail.",
};
const INVALID_FOUNDER_EMAIL = {
  error: "invalid_founder_email",
  message: "founderEmail isn't a valid email address.",
};
const BOARD_NOT_FOUND = {
  error: "not_found",
  message: "Board not found.",
};
const FORBIDDEN_ROLE_MESSAGE =
  "Your role on this board can comment, but not edit. Ask the founder to invite you to edit.";

function serverMessage(raw: unknown): string {
  if (!raw || typeof raw !== "object" || !("message" in raw)) return "";
  const message = (raw as { message: unknown }).message;
  return typeof message === "string" ? message.trim() : "";
}

/** SQL is the source of truth. A 200 jsonb error is passed through with a human message. */
function surfaceRpcBody(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const body = raw as { error?: unknown; message?: unknown };
  if (body.error === "forbidden_role") {
    const message = serverMessage(raw) || FORBIDDEN_ROLE_MESSAGE;
    return { ...body, error: "forbidden_role", message };
  }
  if (body.error === "not_found" && !serverMessage(raw)) {
    return { ...body, error: "not_found", message: BOARD_NOT_FOUND.message };
  }
  return raw;
}

function forbiddenRoleFailure(raw: unknown): { error: string; message: string } {
  const message = serverMessage(raw);
  const human = message.replace(/^forbidden_role:?\s*/i, "").trim();
  return {
    error: "forbidden_role",
    message: human && !/^forbidden_role$/i.test(human) ? human : FORBIDDEN_ROLE_MESSAGE,
  };
}

function mappedRpcFailure(status: number, raw: unknown): { error: string; message?: string } {
  if (status === 401) return { error: JOURNEY_RPC_UNAUTHORIZED };
  const blob = typeof raw === "string" ? raw : JSON.stringify(raw ?? "");
  const messageField = serverMessage(raw);
  const hay = `${messageField}\n${blob}`;
  if (/forbidden_role/i.test(hay)) return forbiddenRoleFailure(raw);
  if (/founder_email_required/i.test(hay)) return FOUNDER_EMAIL_REQUIRED;
  if (/invalid_founder_email/i.test(hay)) return INVALID_FOUNDER_EMAIL;
  if (/company not visible|not_found|\bP0002\b/i.test(hay)) return BOARD_NOT_FOUND;
  return { error: journeyRpcError(status) };
}

function rpcMiss(hit: { error: string; message?: string }): { ok: false; error: string; message?: string } {
  return hit.message ? { ok: false, error: hit.error, message: hit.message } : { ok: false, error: hit.error };
}

export class SupabaseJourneyStore implements JourneyStore {
  readonly kind = "supabase" as const;

  constructor(
    private readonly url: string,
    private readonly anonKey: string,
    private readonly accessToken: string,
  ) {}

  actorOnAllowlist(actor: JourneyActor): boolean {
    return Boolean(actor.authenticated && (actor.email || actor.sub));
  }

  private async rpc(
    name: string,
    body: Record<string, unknown>,
  ): Promise<{ raw: unknown } | { error: string; message?: string }> {
    const base = this.url.replace(/\/+$/, "");
    const res = await fetch(`${base}/rest/v1/rpc/${name}`, {
      method: "POST",
      headers: {
        apikey: this.anonKey,
        Authorization: `Bearer ${this.accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    let raw: unknown = text;
    try {
      raw = text ? JSON.parse(text) : null;
    } catch {
      raw = text;
    }
    if (!res.ok) return mappedRpcFailure(res.status, raw);
    return { raw: surfaceRpcBody(raw) };
  }

  async getJourney(
    _actor: JourneyActor,
    query: {
      companySlug?: string;
      ideaSlug?: string;
      expandMeetingDoc?: boolean;
      includeArchived?: boolean;
    },
  ): Promise<unknown> {
    if (!query.companySlug) return { ok: false, error: "company required" };
    const hit = await this.rpc("bootstrap_os_get_journey", {
      p_company: query.companySlug,
      p_idea: query.ideaSlug ?? null,
      p_include_archived: query.includeArchived === true,
    });
    if ("error" in hit) return rpcMiss(hit);
    return compactJourneyPayload(attachCardFromScoreboard(hit.raw), {
      expandAudit: Boolean(query.expandMeetingDoc),
    });
  }

  async createIdea(
    _actor: JourneyActor,
    input: {
      companySlug: string;
      ideaSlug: string;
      name?: string;
      founderYes: boolean;
      why?: string;
      client?: string;
    },
  ): Promise<unknown> {
    const admitted = admitPrimaryWhy(input.why);
    if (!admitted.ok) {
      return { ok: false, error: admitted.error };
    }
    const hit = await this.rpc("bootstrap_os_create_idea", {
      p_company: input.companySlug,
      p_idea: input.ideaSlug,
      p_name: input.name ?? null,
      p_founder_yes: input.founderYes,
      p_why: input.why ?? null,
    });
    if ("error" in hit) return rpcMiss(hit);
    return hit.raw;
  }

  async putJourney(
    _actor: JourneyActor,
    input: {
      companySlug: string;
      ideaSlug?: string;
      journeyPhase?: number;
      loopStage?: number;
      currentGate?: GateDecision;
      scoreboard?: Scoreboard;
      constraintThisWeek?: string;
      why: string;
      founderYes: boolean;
      founderWrittenDecision?: string;
      founder?: string;
      founderEmail?: string;
      client?: string;
      gateEnrichment?: GateEnrichment;
      killPostmortem?: Omit<KillPostmortem, "why"> & { why?: string };
      portfolioScore?: PortfolioScore;
      supporting?: SupportingRow[];
      engagements?: EngagementRow[];
      initiatives?: Initiative[];
      shapeUpServerWrite?: boolean;
    },
  ): Promise<unknown> {
    if (!input.shapeUpServerWrite) {
      const shapeUpError = validateShapeUpPut(input.companySlug, input.scoreboard);
      if (shapeUpError) return { ok: false, error: shapeUpError };
    }
    if (input.currentGate === "kill" && !input.shapeUpServerWrite) {
      const current = await this.getJourney(_actor, {
        companySlug: input.companySlug,
        ideaSlug: input.ideaSlug,
        expandMeetingDoc: true,
      });
      const card = cardsFromJourneyPayload(current)[0];
      if (card?.scoreboard.breaker_state === "tripped") {
        const owners = (current as { owners?: Array<{ principal?: string; role?: string }> }).owners ?? [];
        const principal = _actor.principal ?? _actor.email;
        const role = owners.find((row) => row.principal === principal)?.role;
        const denial = confirmKillDenial({ client: input.client, role });
        if (denial) {
          await this.postComment(_actor, {
            companySlug: input.companySlug,
            ideaSlug: input.ideaSlug,
            body: JSON.stringify({ op: "confirm_kill_denied", denied: denial, card_id: card.id }),
            client: input.client,
          });
          return { ok: false, error: "confirm_kill_denied", denied: denial };
        }
      }
    }
    if (spokenLoopWriteRejected(input) || spokenLoopWriteRejected(input.scoreboard)) {
      return { ok: false, error: SPOKEN_LOOP_WRITE_REJECTED };
    }
    if (input.journeyPhase !== undefined) {
      const admitted = admitPrimaryPhaseWhy(input.why, input.founderYes);
      if (!admitted.ok) {
        return { ok: false, error: admitted.error };
      }
    }
    const idea = input.ideaSlug ?? "default";
    if (input.loopStage !== undefined) {
      const current = await this.getJourney(_actor, {
        companySlug: input.companySlug,
        ideaSlug: idea,
      });
      const stored = Number(
        (current as { ideas?: Array<{ clocks?: { loopStage?: number } }> })?.ideas?.[0]?.clocks
          ?.loopStage,
      );
      if (Number.isInteger(stored) && loopStageMutationRejected(stored, input.loopStage)) {
        return { ok: false, error: LOOP_STAGE_MUTATION_REJECTED };
      }
      if (!Number.isInteger(stored)) {
        return { ok: false, error: LOOP_STAGE_MUTATION_REJECTED };
      }
    }
    const scoreboard = {
      ...(input.scoreboard ?? {}),
      ...(input.gateEnrichment ? { gateEnrichment: input.gateEnrichment } : {}),
      ...(input.killPostmortem
        ? { killPostmortem: { why: input.why, ...input.killPostmortem } }
        : {}),
      ...(input.portfolioScore ? { portfolioScore: input.portfolioScore } : {}),
      ...(input.supporting ? { supporting: input.supporting } : {}),
      ...(input.engagements ? { engagements: input.engagements } : {}),
      ...(input.initiatives ? { initiatives: input.initiatives } : {}),
    };
    const rpcBody: Record<string, unknown> = {
      p_company: input.companySlug,
      p_idea: idea,
      p_journey_phase: input.journeyPhase ?? null,
      p_loop_stage: input.loopStage ?? null,
      p_current_gate: input.currentGate ?? null,
      p_constraint: input.constraintThisWeek ?? null,
      p_scoreboard: Object.keys(scoreboard).length ? scoreboard : null,
      p_why: input.why,
      p_founder_yes: input.founderYes,
      p_founder_written_decision: input.founderWrittenDecision ?? null,
    };
    if (input.founder !== undefined) rpcBody.p_founder = input.founder;
    if (input.founderEmail !== undefined) rpcBody.p_founder_email = input.founderEmail;
    const hit = await this.rpc("bootstrap_os_put_journey", rpcBody);
    if ("error" in hit) return rpcMiss(hit);
    const raw = deliverFounderInvite(hit.raw);
    await this.fireWebhooksAfterWrite(raw, {
      company: input.companySlug,
      idea,
      event: "put_journey",
    });
    return attachCardFromScoreboard(raw);
  }

  async checkBreakers(
    actor: JourneyActor,
    input: { companySlug: string; now?: Date },
  ): Promise<unknown> {
    const hit = await this.rpc("bootstrap_os_check_breakers", { p_slug: input.companySlug });
    if ("error" in hit) return { ok: false, error: hit.error };
    const raw = hit.raw;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, error: "check_breakers failed" };
    }
    const body = raw as {
      ok?: boolean;
      error?: string;
      readOnly?: boolean;
      gateUnchanged?: boolean;
      tripped?: Array<{ card_id?: unknown; breach?: unknown; slug?: unknown }>;
    };
    if (body.ok === false) return body;
    const tripped: Array<{ card_id: string; breach: ShapeUpBreach }> = [];
    for (const row of body.tripped ?? []) {
      const breach = row?.breach;
      const cardId = row?.card_id;
      const slug = row?.slug;
      if (typeof cardId !== "string" || typeof slug !== "string") continue;
      if (breach !== "kill_on" && breach !== "spend") continue;
      const comment = await this.postComment(actor, {
        companySlug: input.companySlug,
        ideaSlug: slug,
        body: JSON.stringify({ card_id: cardId, breach }),
        client: "check_breakers",
      });
      if (comment && typeof comment === "object" && (comment as { ok?: boolean }).ok === false) return comment;
      tripped.push({ card_id: cardId, breach });
    }
    return {
      ok: true,
      readOnly: tripped.length === 0,
      tripped,
      gateUnchanged: true,
    };
  }

  async postComment(
    _actor: JourneyActor,
    input: { companySlug: string; ideaSlug?: string; body: string; client?: string },
  ): Promise<unknown> {
    const idea = input.ideaSlug ?? "default";
    const hit = await this.rpc("bootstrap_os_post_comment", {
      p_company: input.companySlug,
      p_idea: idea,
      p_body: input.body,
    });
    if ("error" in hit) return rpcMiss(hit);
    await this.fireWebhooksAfterWrite(hit.raw, {
      company: input.companySlug,
      idea,
      event: "post_comment",
    });
    return hit.raw;
  }

  async changeAcl(
    _actor: JourneyActor,
    input: {
      companySlug: string;
      principal: string;
      principalKind: "email" | "sub";
      role: "founder" | "owner" | "founder_authorized" | "editor" | "advisor" | "commenter";
      op: "grant" | "revoke";
      client?: string;
    },
  ) {
    const hit = await this.rpc("bootstrap_os_change_acl", {
      p_company: input.companySlug,
      p_principal: input.principal,
      p_principal_kind: input.principalKind,
      p_role: input.role,
      p_op: input.op,
    });
    if ("error" in hit) return rpcMiss(hit);
    return hit.raw;
  }

  async subscribeBoard(
    _actor: JourneyActor,
    input: {
      companySlug: string;
      ideaSlug?: string;
      principal: string;
      principalKind: "email" | "sub";
      webhookUrl: string;
      emailOptIn?: boolean;
    },
  ) {
    const hit = await this.rpc("bootstrap_os_subscribe_board", {
      p_company: input.companySlug,
      p_idea: input.ideaSlug ?? null,
      p_principal: input.principal,
      p_principal_kind: input.principalKind,
      p_webhook_url: input.webhookUrl,
      p_email_opt_in: Boolean(input.emailOptIn),
    });
    if ("error" in hit) return rpcMiss(hit);
    return hit.raw;
  }

  async unsubscribeBoard(
    _actor: JourneyActor,
    input: {
      companySlug: string;
      ideaSlug?: string;
      principal: string;
      principalKind: "email" | "sub";
    },
  ) {
    const hit = await this.rpc("bootstrap_os_unsubscribe_board", {
      p_company: input.companySlug,
      p_idea: input.ideaSlug ?? null,
      p_principal: input.principal,
      p_principal_kind: input.principalKind,
    });
    if ("error" in hit) return rpcMiss(hit);
    return hit.raw;
  }

  async listSubscribers(
    _actor: JourneyActor,
    input: { companySlug: string },
  ) {
    const hit = await this.rpc("bootstrap_os_list_subscribers", {
      p_company: input.companySlug,
    });
    if ("error" in hit) return rpcMiss(hit);
    return hit.raw;
  }

  async putPortfolioScore(
    _actor: JourneyActor,
    input: {
      companySlug: string;
      ideaSlug?: string;
      impact: number;
      evidence: number;
      leverage: number;
      why: string;
      founderYes: boolean;
      client?: string;
    },
  ) {
    const hit = await this.rpc("bootstrap_os_put_portfolio_score", {
      p_company: input.companySlug,
      p_idea: input.ideaSlug ?? "default",
      p_impact: input.impact,
      p_evidence: input.evidence,
      p_leverage: input.leverage,
      p_why: input.why,
      p_founder_yes: input.founderYes,
    });
    if ("error" in hit) return rpcMiss(hit);
    return hit.raw;
  }

  async listProvenance(
    _actor: JourneyActor,
    query: ProvenancePageQuery,
  ) {
    const hit = await this.rpc("bootstrap_os_list_provenance", {
      p_company: query.companySlug,
      p_idea: query.ideaSlug ?? null,
      p_from: query.from ?? null,
      p_to: query.to ?? null,
      p_before: query.before ?? null,
    });
    if ("error" in hit) return rpcMiss(hit);
    return hit.raw;
  }

  async listKilledIdeas(
    _actor: JourneyActor,
    query: { companySlug: string },
  ) {
    const hit = await this.rpc("bootstrap_os_list_killed_ideas", {
      p_company: query.companySlug,
    });
    if ("error" in hit) return rpcMiss(hit);
    return hit.raw;
  }

  private async fireWebhooksAfterWrite(
    raw: unknown,
    query: { company: string; idea: string; event: BoardNotifyEventType },
  ): Promise<void> {
    try {
      let deliveries = parseWebhookDeliveries(raw);
      if (
        deliveries.length === 0 &&
        raw &&
        typeof raw === "object" &&
        (raw as { ok?: boolean }).ok === true
      ) {
        const extra = await this.rpc("bootstrap_os_list_webhook_deliveries_for_event", {
          p_company: query.company,
          p_idea: query.idea,
          p_event: query.event,
        });
        if (!("error" in extra)) {
          deliveries = parseWebhookDeliveries(extra.raw);
        }
      }
      await postBoardWebhookDeliveries(deliveries);
    } catch {
      // Delivery failure must not mutate board state.
    }
  }
}

export function createJourneyStore(accessToken?: string): JourneyStore | null {
  if (!hostedProdIdentityAllowed()) return null;
  const url = supabaseUrl();
  const key = supabaseAnonKey();
  if (!url || !key || !accessToken) return null;
  return new SupabaseJourneyStore(url, key, accessToken);
}
