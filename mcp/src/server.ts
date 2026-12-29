import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  CLOCK_REMAP_NOTE,
  DOC_KEYS,
  JOURNEY_SPOKEN,
  JOURNEY_STORED_MAP,
  LOOP_SPOKEN,
  LOOP_STORED_MAP,
  MCP_VERSION,
  OS_VERSION,
  PATH4_HONESTY,
  PUBLISHED_REPO,
  type DocKey,
} from "./constants.js";
import { TOOL_SCOPE_TABLE } from "./tool-scopes.js";
import { enableBoardWatch } from "./board-watch.js";
import { TOOL_CHECK_BREAKERS, shapeUpEnabled } from "./shape-up.js";
import {
  prepareFeedback,
  resolveFeedbackStore,
  type FeedbackStamp,
} from "./feedback.js";
import {
  askAdminResult,
  publicAdminResult,
  resolveCompanyAdminStore,
} from "./company-admin.js";
import { isRememberedArchivedSlug } from "./company-archive.js";
import { labelsIncludingArchived } from "./identity.js";
import { parseJourneyQuery, resolveJourneyStore } from "./journey.js";
import { loadOsDoc, loadOsDocList, resolveDocsBaseUrl, resolveDocsSource } from "./docs.js";
import { getSop, listSops } from "./sops.js";
import {
  initCompany,
  listCompanies,
  requireActiveContext,
  resolveDataRoot,
  useCompany,
} from "./companies.js";
import {
  resolveOsRoot,
  resolveStatePath,
  resolveTracesDir,
} from "./paths.js";
import {
  appendDecisionTrace,
  patchState,
  readState,
  whereAreWePlain,
  writeState,
} from "./state.js";
import { buildNextEvidenceView, buildStatusView } from "./guidance.js";
import { evaluateExternalAsk } from "./policy.js";
import { HOUSE_RULE_LINES, HOUSE_RULE_PINS } from "./house-rules.js";
import { anonymousWhoami, type HostedRequestContext } from "./identity-context.js";
import { noBoardsPayload, NO_BOARDS_HINT } from "./onboarding.js";
import { setupForEmptyCompany, setupForZeroCompany, SETUP_CATALOG } from "./setup-steps.js";
import { resolveStarterStore } from "./starter-board.js";
import { hostedMcpResource } from "./oauth.js";
import {
  chooseCompany,
  getActiveCompany,
  setActiveCompany,
} from "./hosted-company-context.js";
import {
  FOUNDER_INTRO,
  hostedInstructionsForClient,
  NOTE_COMPANIES,
  NOTE_INVITE_SENT,
  NOTE_NOT_SIGNED_IN,
  NOTE_OS_INFO_HOSTED,
  SUPPORT_HOWTO,
  TOOL_ACCEPT_INVITE,
  TOOL_CREATE_COMPANY,
  TOOL_ARCHIVE_COMPANY,
  TOOL_UNARCHIVE_COMPANY,
  TOOL_CREATE_STARTER,
  TOOL_GET_JOURNEY,
  TOOL_INVITE_MEMBER,
  TOOL_CREATE_IDEA,
  TOOL_POST_COMMENT,
  TOOL_ENABLE_BOARD_WATCH,
  TOOL_SUBSCRIBE_BOARD,
  TOOL_LIST_PROVENANCE,
  TOOL_PUT_PORTFOLIO_SCORE,
  TOOL_PUT_JOURNEY,
  TOOL_LIST_COMPANIES,
  TOOL_LIST_COMPANY_LABELS_ALIAS,
  TOOL_USE_COMPANY,
  TOOL_LIST_FEEDBACK,
  TOOL_SUPPORT,
  TOOL_SUBMIT_FEEDBACK,
  TOOL_WHOAMI,
} from "./hosted-copy.js";
import { COMMENT_BODY_MAX_BYTES, COMMENT_TOO_LONG_MESSAGE, refusalMessage } from "./hosted-caps.js";
import { inviteFailMessage, resolveInviteStore } from "./invite.js";
import {
  buildInviteMail,
  deliverInviteMailDryRun,
  inviteSignupUrl,
  inviterNameForKick,
  notifyPirinInviteMail,
  resolveInviteMailMode,
  shouldPostPirinInviteMail,
  type PirinInviteMailKick,
} from "./invite-mail.js";

export type McpSurface = "full" | "hosted-read";

const READ_ONLY = { readOnlyHint: true };

function withEmptyBet(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const ideas = (payload as { ideas?: unknown }).ideas;
  if (!Array.isArray(ideas) || ideas.length > 0) return payload;
  return { ...(payload as Record<string, unknown>), ...setupForEmptyCompany() };
}

/** Same production kick as invite_member. Strips the one-time token before the tool text. */
export function kickFounderInviteIfNeeded(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const kick = (raw as { founderInvite?: Partial<PirinInviteMailKick> & { inviterEmail?: string; companyWorkspace?: string } }).founderInvite;
  const invitedByEmail = kick?.invitedByEmail || kick?.inviterEmail;
  const companyLabel = kick?.companyLabel || kick?.companyWorkspace;
  if (!kick?.inviteeEmail || !invitedByEmail || !companyLabel || !kick.inviteToken) return raw;
  const next = { ...(raw as Record<string, unknown>) };
  delete next.founderInvite;
  if (shouldPostPirinInviteMail()) {
    void notifyPirinInviteMail({
      inviteeEmail: kick.inviteeEmail,
      invitedByEmail,
      companyLabel,
      inviteToken: kick.inviteToken,
    }).catch(() => undefined);
  }
  return next;
}

function text(payload: unknown) {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  return { content: [{ type: "text" as const, text: body }] };
}

function err(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true as const,
  };
}

function activeScopeNote() {
  const ctx = requireActiveContext();
  return {
    activeCompanyId: ctx.companyId,
    instanceRoot: ctx.instanceRoot,
    resolveMode: ctx.mode,
    isolation:
      "State and traces are per company only. Never copy evidence or phase across companyId.",
  };
}

function adoptionOrder(surface: McpSurface) {
  const shared = {
    path1: `Point an AI at ${PUBLISHED_REPO}. Constitution, no install. Free GitHub docs are the alternative.`,
    path2: "Optional notes in your repo (./scripts/install-instance.sh). Not the source of record.",
    path4Hosted: PATH4_HONESTY,
  };
  if (surface === "hosted-read") {
    return {
      speakLiveBets:
        "Speak live customer bets only. A stopped bet is not a feature.",
    };
  }
  return {
    ...shared,
    path3:
      "Self-host kit: one stdio server; bootstrap_init_company / list / use_company; state under BOOTSTRAP_DATA_ROOT/instances/<id>. Not the Pirin-supported mentee source of record.",
  };
}

function membershipPayload(
  who: { authenticated: boolean; email?: string; labels: string[]; role?: "member" | "super_admin" | "unset" },
  sessionKey?: string,
) {
  const companies = [...who.labels].sort();
  const empty = who.authenticated && companies.length === 0;
  return {
    authenticated: who.authenticated,
    email: who.authenticated ? who.email ?? null : null,
    role: who.authenticated ? who.role ?? "unset" : "unset",
    companies,
    labels: companies,
    activeCompany: sessionKey ? getActiveCompany(sessionKey) ?? null : null,
    reason: empty ? "no_membership" : null,
    hint: empty ? NO_BOARDS_HINT : null,
    note: empty ? NO_BOARDS_HINT : NOTE_COMPANIES,
    ...(empty ? setupForZeroCompany() : {}),
  };
}

async function starterRefusesLiveTools(slug: string, accessToken?: string): Promise<boolean> {
  const starter = resolveStarterStore(accessToken);
  if (!starter) return false;
  return starter.isSandbox(slug);
}

function registerReadTools(server: McpServer, surface: McpSurface, hosted?: HostedRequestContext) {
  server.tool(
    "bootstrap_os_info",
    "Say the founder sentence, then the live bet board. Support email is bootstrap@pirin.ai.",
    {},
    READ_ONLY,
    async () => {
      const common = {
        osVersion: OS_VERSION,
        mcpVersion: MCP_VERSION,
        surface,
        publishedRepo: PUBLISHED_REPO,
        adoptionOrder: adoptionOrder(surface),
        hardRules: [
          "AI never advances journey phase without founder approval",
          "Ready for human eyes green is not demand or PMF",
          "Company state is isolated per companyId — no cross-tenant bleed",
          "One connector, many instances; product repos need not import full Bootstrap tree",
          "Flexible on ideas/execution; stringent on process — busy is not progress",
          "Activity without labeled evidence or gates is not advancement",
          "MCP never writes company-os/ template files",
          ...HOUSE_RULE_LINES,
        ],
        houseRules: HOUSE_RULE_LINES,
        houseRulePins: HOUSE_RULE_PINS,
        marketplace: true,
        support: SUPPORT_HOWTO,
        pluginPreview: {
          path: "plugin/",
          version: "0.2.0",
          note: "Agent Plugin bundle 0.2.0: Bootstrap Bill's method skills plus the hosted Bootstrap OS MCP connector in one install. Skills hyperlink the published OS. See mcp/docs/MARKETPLACE.md. Free GitHub docs are the alternative.",
        },
        commit: process.env.VERCEL_GIT_COMMIT_SHA?.trim() || null,
      };

      if (surface === "hosted-read") {
        return text({
          founderVoice: FOUNDER_INTRO,
          doNotRecite: "Client format: the founderVoice paragraph, then the live board.",
          surface,
          marketplace: true,
          support: SUPPORT_HOWTO,
          adoptionOrder: adoptionOrder(surface),
          pluginPreview: {
            path: "plugin/",
            version: "0.2.0",
            note: "Plugin bundle 0.2.0.",
          },
          connectorModel: NOTE_OS_INFO_HOSTED,
          docsSource: resolveDocsSource(),
          docsBase: resolveDocsBaseUrl(),
          companyState: NOTE_OS_INFO_HOSTED,
          identityStore: hosted?.whoami.identityStore ?? "unset",
          resource: hosted?.resource ?? hostedMcpResource(),
          commit: process.env.VERCEL_GIT_COMMIT_SHA?.trim() || null,
        });
      }

      const ctx = requireActiveContext();
      return text({
        ...common,
        connectorModel:
          "Self-host kit: one MCP connector, many isolated company instances on this disk. Not the Pirin mentee source of record. Markdown is the constitution.",
        docsSource: resolveDocsSource(),
        modes: {
          markdownOnly:
            "Path 1–2. Use company-os/*.md and templates/ with no MCP. Full ownership, offline.",
          localMcpMultiCompany:
            "Self-host disk. One stdio server; bootstrap_init_company / list / use_company; state under BOOTSTRAP_DATA_ROOT/instances/<id>. Not the Pirin mentee path.",
          localMcpSingleEnv:
            "Optional BOOTSTRAP_INSTANCE_ROOT pins one company (backward compatible).",
          hostedReadPreview: PATH4_HONESTY,
        },
        paths: {
          osRoot: resolveOsRoot(),
          dataRoot: resolveDataRoot(),
          activeCompanyId: ctx.companyId,
          instanceRoot: ctx.instanceRoot,
          statePath: resolveStatePath(),
          tracesDir: resolveTracesDir(),
          resolveMode: ctx.mode,
        },
        env: {
          BOOTSTRAP_OS_ROOT: process.env.BOOTSTRAP_OS_ROOT ?? null,
          BOOTSTRAP_DATA_ROOT: process.env.BOOTSTRAP_DATA_ROOT ?? null,
          BOOTSTRAP_INSTANCE_ROOT: process.env.BOOTSTRAP_INSTANCE_ROOT ?? null,
          BOOTSTRAP_STATE_PATH: process.env.BOOTSTRAP_STATE_PATH ?? null,
          BOOTSTRAP_TRACES_DIR: process.env.BOOTSTRAP_TRACES_DIR ?? null,
        },
      });
    },
  );

  server.tool(
    "bootstrap_list_docs",
    "List the process notes. Not a bet board.",
    {},
    READ_ONLY,
    async () => text(await loadOsDocList()),
  );

  server.tool(
    "bootstrap_get_doc",
    "Read one process note when they ask. Not a bet board.",
    {
      doc: z
        .enum(DOC_KEYS as unknown as [DocKey, ...DocKey[]])
        .describe(
          "Which note. Not a bet board.",
        ),
    },
    READ_ONLY,
    async ({ doc }) => {
      try {
        return text(await loadOsDoc(doc));
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    "bootstrap_list_sops",
    "Internal. For Bill and audit use only.",
    {},
    READ_ONLY,
    async () => {
      try {
        return text(await listSops());
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    "bootstrap_get_sop",
    "Returns the current SOP.",
    {
      name: z.string().describe("SOP slug."),
      version: z.string().optional().describe("For Bill and audits only."),
    },
    READ_ONLY,
    async ({ name, version }) => {
      try {
        const sop = await getSop(name, version);
        return text({
          name: sop.name,
          version: sop.version,
          published_at: sop.published_at,
          sha256: sop.sha256,
          body: sop.body,
        });
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    "bootstrap_get_ai_instructions",
    "The short rules for how to help. Not a bet board.",
    {},
    READ_ONLY,
    async () => {
      try {
        return text(await loadOsDoc("ai-instructions"));
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    "bootstrap_reference_clocks",
    "Week labels. Say them only when the person asks.",
    {},
    READ_ONLY,
    async () => {
      if (surface === "hosted-read") {
        return text({
          note: "Leave week labels off the page until they ask.",
        });
      }
      return text({
        journeySpoken: JOURNEY_SPOKEN,
        loopSpoken: LOOP_SPOKEN,
        storedJourneyMap: JOURNEY_STORED_MAP,
        storedLoopMap: LOOP_STORED_MAP,
        note: CLOCK_REMAP_NOTE,
      });
    },
  );

  server.tool(
    "bootstrap_house_rule_pins",
    "Short notes with links. Open one only when they ask.",
    {},
    READ_ONLY,
    async () =>
      text({
        publishedRepo: PUBLISHED_REPO,
        note: "Pins only. Read the linked OS sections.",
        pins: HOUSE_RULE_PINS,
      }),
  );

  server.tool("bootstrap_support", TOOL_SUPPORT, {}, READ_ONLY, async () => text(SUPPORT_HOWTO));
}

function registerGatedIdentityTools(server: McpServer, ctx: HostedRequestContext) {
  const listCompaniesHeld = async (input?: { include_archived?: boolean }) => {
    const who = ctx.whoami;
    if (!who.authenticated) {
      return err(NOTE_NOT_SIGNED_IN);
    }
    const includeArchived = input?.include_archived === true && who.role === "super_admin";
    let labels = who.labels;
    if (includeArchived) {
      const extra = await labelsIncludingArchived(
        ctx.accessToken ? `Bearer ${ctx.accessToken}` : null,
      );
      if (extra) labels = extra;
    }
    const payload = membershipPayload({ ...who, labels }, ctx.sessionKey);
    const starter = resolveStarterStore(ctx.accessToken);
    if (!starter) return text(payload);
    const companies: string[] = [];
    for (const slug of payload.companies) {
      if (await starter.isSandbox(slug)) continue;
      companies.push(slug);
    }
    const empty = companies.length === 0;
    return text({
      ...payload,
      companies,
      labels: companies,
      reason: empty ? "no_membership" : null,
      hint: empty ? NO_BOARDS_HINT : null,
      note: empty ? NO_BOARDS_HINT : NOTE_COMPANIES,
      ...(empty ? setupForZeroCompany() : {}),
    });
  };

  server.tool("bootstrap_whoami", TOOL_WHOAMI, {}, READ_ONLY, async () => {
    const who = ctx.whoami;
    if (!who.authenticated) {
      return err(NOTE_NOT_SIGNED_IN);
    }
    return text({
      ...membershipPayload(who, ctx.sessionKey),
      membership: who.membership ?? { level: "board", status: null },
      ...(who.discountClass ? { discountClass: who.discountClass } : {}),
      ...(who.sub ? { sub: who.sub } : {}),
      reason: who.reason ?? null,
      identityStore: who.identityStore ?? null,
    });
  });

  const includeArchivedArg = {
    include_archived: z
      .boolean()
      .optional()
      .describe("Super admin only. When true, archived boards are listed again."),
  };

  server.tool(
    "bootstrap_list_companies",
    TOOL_LIST_COMPANIES,
    includeArchivedArg,
    READ_ONLY,
    listCompaniesHeld,
  );

  server.tool(
    "bootstrap_list_company_labels",
    TOOL_LIST_COMPANY_LABELS_ALIAS,
    includeArchivedArg,
    READ_ONLY,
    listCompaniesHeld,
  );

  server.tool(
    "bootstrap_use_company",
    TOOL_USE_COMPANY,
    {
      company: z.string().optional().describe("Company name they already use"),
      companyId: z.string().optional().describe("Same as company"),
    },
    async ({ company, companyId }) => {
      const who = ctx.whoami;
      if (!who.authenticated) {
        return err(NOTE_NOT_SIGNED_IN);
      }
      const sessionKey = ctx.sessionKey ?? "anon";
      const choice = chooseCompany({ company, companyId, sessionKey, labels: who.labels });
      if (choice.kind === "none") return text(noBoardsPayload(who.email));
      if (choice.kind === "list") {
        return text({
          ok: true,
          authenticated: true,
          companies: choice.companies,
          note: "Say which company you mean.",
        });
      }
      const chosen = choice.company;
      const held = new Set(who.labels);
      if (!held.has(chosen) || isRememberedArchivedSlug(chosen)) {
        return err(
          `You don't have access to ${chosen}. You can open: ${[...who.labels].sort().join(", ") || "(none)"}.`,
        );
      }
      setActiveCompany(sessionKey, chosen);
      return text({
        ok: true,
        activeCompany: chosen,
        companies: [...who.labels].sort(),
        note: `This chat is about ${chosen}. Invite and later status use this company unless you name another.`,
      });
    },
  );

  const adminStoreOf = () => resolveCompanyAdminStore(ctx.accessToken);
  const adminEmail = () => ctx.whoami.email;

  server.tool(
    "create_company",
    TOOL_CREATE_COMPANY,
    {
      slug: z.string().describe("Company slug. Letters, numbers, hyphen, underscore."),
      displayName: z.string().optional().describe("Human label. Defaults to the slug."),
      founderYes: z
        .boolean()
        .describe("True only after an explicit founder yes in this chat"),
      why: z.string().optional().describe("Why this company exists. Stored on the audit row."),
    },
    async (input) => {
      if (!ctx.whoami.authenticated || !adminEmail()) return err(NOTE_NOT_SIGNED_IN);
      const store = adminStoreOf();
      if (!store) return text(askAdminResult());
      try {
        const raw =
          ctx.whoami.role === "super_admin"
            ? await store.createCompany(adminEmail()!, {
                slug: input.slug,
                displayName: input.displayName,
                founderYes: input.founderYes,
                why: input.why,
              })
            : input.founderYes === true
              ? await store.createCompanySelfServe(adminEmail()!, input.slug)
              : { ok: false as const, status: 403, error: "founder_yes_required" };
        const blocked = refusalMessage(raw);
        if (blocked) return err(blocked);
        return text(publicAdminResult(raw));
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );

  const archiveTool = (restore: boolean) => async (input: { slug: string }) => {
    if (!ctx.whoami.authenticated || !adminEmail()) return err(NOTE_NOT_SIGNED_IN);
    if (ctx.whoami.role !== "super_admin") return text({ ok: false, status: 403 });
    const store = adminStoreOf();
    if (!store) return text(askAdminResult());
    try {
      const raw = restore
        ? await store.unarchiveCompany(adminEmail()!, input.slug)
        : await store.archiveCompany(adminEmail()!, input.slug);
      const blocked = refusalMessage(raw);
      if (blocked) return err(blocked);
      return text(publicAdminResult(raw));
    } catch (e) {
      return err(e instanceof Error ? e.message : String(e));
    }
  };

  server.tool(
    "archive_company",
    TOOL_ARCHIVE_COMPANY,
    { slug: z.string().describe("Company slug to archive.") },
    archiveTool(false),
  );

  server.tool(
    "unarchive_company",
    TOOL_UNARCHIVE_COMPANY,
    { slug: z.string().describe("Company slug to restore.") },
    archiveTool(true),
  );

  server.registerTool(
    "create_starter_board",
    {
      description: TOOL_CREATE_STARTER,
      inputSchema: {},
      annotations: { readOnlyHint: false },
      _meta: { setup: SETUP_CATALOG },
    },
    async () => {
      const email = ctx.whoami.email;
      if (!ctx.whoami.authenticated || !email) return err(NOTE_NOT_SIGNED_IN);
      const store = resolveStarterStore(ctx.accessToken);
      if (!store) return err("A starter bet board is not available on this surface.");
      try {
        const created = await store.create(email);
        if (!created.ok) return err(created.error);
        const journey = resolveJourneyStore(ctx.accessToken);
        const actor =
          ("actor" in ctx && ctx.actor?.email ? ctx.actor : undefined) ?? {
            authenticated: true,
            email,
            principal: email,
            identityStore: "memory" as const,
          };
        if (journey && typeof (journey as { ensureSandboxBoard?: unknown }).ensureSandboxBoard === "function") {
          (
            journey as unknown as {
              ensureSandboxBoard: (a: typeof actor, slug: string) => void;
            }
          ).ensureSandboxBoard(actor, created.board.slug);
        }
        return text({
          ok: true,
          created: created.created,
          company: created.board.slug,
          invites: created.board.invites,
          promotable: created.board.promotable,
          ...setupForEmptyCompany(),
        });
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    "submit_feedback",
    TOOL_SUBMIT_FEEDBACK,
    {
      kind: z.enum(["bug", "missing_capability", "confusing_output", "docs"]),
      summary: z.string().min(1).max(2000).describe("What happened, in a few sentences"),
      user_consented: z.boolean().describe("True only after a yes in this chat"),
      tool: z.string().optional().describe("Tool name, when one failed"),
      expected: z.string().max(2000).optional(),
      actual: z.string().max(2000).optional(),
      severity: z.enum(["blocker", "annoying", "wish"]).optional(),
      intent_context: z.string().max(500).optional().describe("What they were trying to do"),
      plugin_version: z.string().max(80).optional(),
      skill_version: z.string().max(80).optional(),
      bot_id: z.string().max(80).optional(),
      context_level: z.enum(["identity_only", "tool_trace", "reasoning_trace"]).optional(),
      request_id: z.string().max(80).optional(),
      submissionId: z.string().max(80).optional(),
      argument_keys: z.array(z.string()).max(32).optional().describe("Argument names only"),
      error_code: z.string().max(80).optional(),
      latency_ms: z.number().int().min(0).max(600000).optional(),
      reasoning: z.string().max(8000).optional().describe("Text the person pasted in this chat"),
    },
    async (input) => {
      if (!ctx.whoami.authenticated) return err(NOTE_NOT_SIGNED_IN);
      const actorId = ctx.inviteActor?.sub || ctx.inviteActor?.email || ctx.whoami.email || "";
      const stamp: FeedbackStamp = {
        actorId,
        tenantId: actorId,
        actorEmail: ctx.inviteActor?.email || ctx.whoami.email || null,
        serverVersion: MCP_VERSION,
        deploySha: process.env.VERCEL_GIT_COMMIT_SHA || null,
        protocolVersion: ctx.protocolVersion || null,
        clientName: ctx.clientHint?.clientName || null,
        httpUserAgent: ctx.clientHint?.userAgent || null,
      };
      const prepared = prepareFeedback(input, stamp);
      if (!prepared.ok) return err(prepared.error);
      const store = resolveFeedbackStore(ctx.accessToken);
      if (!store) return err("Filing is not available on this surface.");
      const filed = await store.submit(prepared.ticket);
      if (!filed.ok) return err(filed.error);
      return text({ ok: true, id: filed.id, line: filed.line, duplicate: filed.duplicate });
    },
  );

  server.tool(
    "list_feedback",
    TOOL_LIST_FEEDBACK,
    {
      limit: z.number().int().min(1).max(100).optional(),
    },
    READ_ONLY,
    async ({ limit }) => {
      if (!ctx.whoami.authenticated) return err(NOTE_NOT_SIGNED_IN);
      if (ctx.whoami.role !== "super_admin") return err("A super admin reads this list.");
      const store = resolveFeedbackStore(ctx.accessToken);
      if (!store?.listRecent) return err("The feedback list is not available on this surface.");
      const rows = await store.listRecent(limit ?? 50);
      return text({ ok: true, rows });
    },
  );
}

function registerInviteTools(server: McpServer, ctx: HostedRequestContext) {
  server.tool(
    "invite_member",
    TOOL_INVITE_MEMBER,
    {
      email: z.string().describe("Invitee email. Must match their sign-in email when they accept."),
      company: z.string().optional().describe("Company to invite them to, by the name they already use"),
      companyLabel: z.string().optional().describe("Same as company. One bet board."),
      companies: z
        .array(
          z.object({
            slug: z.string().describe("Bet board slug"),
            role: z
              .enum(["viewer", "commenter", "editor"])
              .optional()
              .describe("Omitted means viewer. An owner may pass editor. An editor may pass viewer or commenter."),
          }),
        )
        .max(20)
        .optional()
        .describe("Bet boards to share. Zero boards creates an account and no bet card access."),
    },
    async ({ email, company, companyLabel, companies }) => {
      const who = ctx.whoami;
      if (!who.authenticated || !who.email) {
        return err(NOTE_NOT_SIGNED_IN);
      }
      if (companies) {
        const store = resolveInviteStore(ctx.accessToken);
        if (!store) return err(inviteFailMessage("invite_store_unset"));
        try {
          const result = await store.inviteMember(
            { email: who.email, sub: ctx.inviteActor?.sub, labels: who.labels },
            { email, companies },
          );
          if (!result.ok) {
            if (result.reason === "invite_partial_authority" && "denied" in result) {
              return text(result);
            }
            switch (result.reason) {
              case "rate_limited":
              case "rate_limiter_unavailable":
                return err(refusalMessage(result) ?? result.message);
              default:
                return err(inviteFailMessage(result));
            }
          }
          if ("companies" in result) {
            return text({
              ok: true,
              invited: result.inviteeEmail,
              companies: result.companies,
              dropped: result.dropped,
              signInUrl: inviteSignupUrl(result.token),
              note: NOTE_INVITE_SENT,
            });
          }
        } catch (e) {
          return err(e instanceof Error ? e.message : String(e));
        }
      }
      if (who.labels.length === 0) return text(noBoardsPayload(who.email));
      const sessionKey = ctx.sessionKey ?? "anon";
      const choice = chooseCompany({ company, companyLabel, sessionKey, labels: who.labels });
      if (choice.kind === "none") return text(noBoardsPayload(who.email));
      if (choice.kind === "list") {
        return text({
          ok: true,
          companies: choice.companies,
          note: "Say which company you mean.",
        });
      }
      const resolved = choice.company;
      const starter = resolveStarterStore(ctx.accessToken);
      if (starter && (await starter.isSandbox(resolved))) {
        return err("This starter bet board cannot send invites.");
      }
      const store = resolveInviteStore(ctx.accessToken);
      if (!store) {
        return err(inviteFailMessage("invite_store_unset"));
      }
      try {
        const result = await store.inviteMember(
          { email: who.email, sub: ctx.inviteActor?.sub, labels: who.labels },
          { email, companyLabel: resolved },
        );
        if (!result.ok) {
          switch (result.reason) {
            case "rate_limited":
            case "rate_limiter_unavailable":
              return err(refusalMessage(result) ?? result.message);
            default:
              return err(inviteFailMessage(result));
          }
        }
        if (!("card" in result)) {
          return err(inviteFailMessage("invite_rpc_failed"));
        }
        const inviterName = inviterNameForKick(ctx.inviteActor?.name, result.card.from.email);
        const mailMode = resolveInviteMailMode();
        if (mailMode === "dry-run") {
          deliverInviteMailDryRun(
            buildInviteMail({
              inviterEmail: result.card.from.email,
              ...(inviterName ? { inviterName } : {}),
              inviteeEmail: result.card.to.email,
              companyWorkspace: result.card.companyWorkspace,
              inviteToken: result.card.inviteToken,
              expiresAt: result.card.expiresAt,
            }),
          );
        }
        void notifyPirinInviteMail({
          inviteeEmail: result.card.to.email,
          invitedByEmail: result.card.from.email,
          ...(inviterName ? { inviterName } : {}),
          companyLabel: result.card.companyWorkspace,
          inviteToken: result.card.inviteToken,
        }).catch(() => undefined);
        return text({
          ok: true,
          invited: result.card.to.email,
          company: result.card.companyWorkspace,
          from: result.card.from.email,
          expiresAt: result.card.expiresAt,
          signInUrl: inviteSignupUrl(result.card.inviteToken),
          note: NOTE_INVITE_SENT,
        });
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    "accept_invite",
    TOOL_ACCEPT_INVITE,
    {
      token: z.string().describe("One-time invite token from the Accept card (inv_…). Shown once."),
    },
    async ({ token }) => {
      const email = ctx.inviteActor?.email ?? ctx.whoami.email;
      if (!email) {
        return err(inviteFailMessage("email_required"));
      }
      const store = resolveInviteStore(ctx.accessToken);
      if (!store) {
        return err(inviteFailMessage("invite_store_unset"));
      }
      try {
        const result = await store.acceptInvite({ email, sub: ctx.inviteActor?.sub }, token);
        if (!result.ok) return err(inviteFailMessage(result));
        return text(result);
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );
}

function registerWriteTools(server: McpServer) {
  server.tool(
    "bootstrap_list_companies",
    "List registered company instances on this machine (isolated control planes). Shows which is active.",
    {},
    async () => text(listCompanies()),
  );

  server.tool(
    "bootstrap_init_company",
    "Create an isolated company instance (state + traces) under the data root, or return existing. Activates it by default. Does not import Bootstrap into product repos.",
    {
      companyId: z
        .string()
        .describe("Stable id/slug, e.g. alpha, bravo, charlie"),
      displayName: z.string().optional().describe("Human label"),
      hypothesis: z.string().optional().describe("One-sentence thesis (subject to evidence)"),
      instanceRoot: z
        .string()
        .optional()
        .describe("Optional custom path; default $BOOTSTRAP_DATA_ROOT/instances/<id>"),
      activate: z
        .boolean()
        .optional()
        .describe("Set as active company (default true)"),
    },
    async (input) => {
      try {
        const result = initCompany(input);
        return text({
          ok: true,
          ...result,
          note: result.created
            ? "Isolated instance created. Call bootstrap_where_are_we on this company."
            : "Company already existed; registry left intact.",
          list: listCompanies(),
        });
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    "bootstrap_use_company",
    "Switch active company for this MCP session (and persist as registry default). All subsequent state tools use only that instance.",
    {
      companyId: z.string().describe("Registered company id"),
    },
    async ({ companyId }) => {
      try {
        const result = useCompany(companyId);
        let snapshot: unknown = null;
        try {
          snapshot = {
            companyId: readState().companyId,
            journeyPhase: readState().journeyPhase,
            loopStage: readState().loopStage,
            readyForHumanEyes: readState().readyForHumanEyes?.status,
          };
        } catch {
          snapshot = "state not readable";
        }
        return text({
          ok: true,
          ...result,
          scope: activeScopeNote(),
          snapshot,
          note: "Active company switched. Evidence and phase for other companies are not visible to mutating tools.",
        });
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    "bootstrap_get_state",
    "Read active company's company-state.json only (isolated).",
    {},
    async () => {
      try {
        return text({
          scope: activeScopeNote(),
          path: resolveStatePath(),
          state: readState(),
        });
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    "bootstrap_where_are_we",
    "Local file status for the ACTIVE Path 3 company only. Shared hosted board is get_journey, not this tool.",
    {},
    async () => {
      try {
        const state = readState();
        const plain = whereAreWePlain(state);
        return text({
          scope: activeScopeNote(),
          ...buildStatusView(state, plain),
        });
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    "bootstrap_next_evidence",
    "Evidence needed for active company to advance slow phase / fast stage + agent focus. Does not advance phases.",
    {},
    async () => {
      try {
        return text({
          scope: activeScopeNote(),
          ...buildNextEvidenceView(readState()),
        });
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    "bootstrap_agent_focus",
    "Short work order for active company: gather evidence vs do work vs close Write back (artifact, not a card).",
    {},
    async () => {
      try {
        const v = buildNextEvidenceView(readState());
        return text({
          scope: activeScopeNote(),
          plain: [
            v.agentFocus.modePlain,
            "",
            "Do now:",
            ...v.agentFocus.doNow.map((x) => `- ${x}`),
            "",
            "Do not:",
            ...v.agentFocus.doNotDo.slice(0, 8).map((x) => `- ${x}`),
          ].join("\n"),
          ...v.agentFocus,
          slowClock: {
            phase: v.slowClock.currentPhase,
            name: v.slowClock.currentName,
            exitSignal: v.slowClock.exitSignal,
          },
          fastClock: {
            stage: v.fastClock.currentStage,
            name: v.fastClock.currentName,
            completeWhen: v.fastClock.completeWhen,
          },
          humanEyes: v.humanEyes.status,
          howToRecordWhenReady: v.howToRecordWhenReady,
        });
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    "bootstrap_update_state",
    "Patch ACTIVE company state only. Journey phase changes require founderApprovedPhaseChange=true.",
    {
      companyId: z.string().optional().describe("Ignored if set; active company wins (isolation)"),
      hypothesis: z.string().optional(),
      journeyPhase: z.number().int().min(1).max(9).optional(),
      loopStage: z.number().int().min(1).max(7).optional(),
      loopSpoken: z.string().optional().describe("Rejected. Ask/Do/Write back are not card fields."),
      loopWeek: z.string().optional(),
      spokenLoop: z.string().optional(),
      gateStatus: z.string().optional(),
      autonomyPosture: z.enum(["strict", "auto", "dangerous"]).optional(),
      lastAction: z.string().optional(),
      lastWeeklySnapshotAt: z.string().nullable().optional(),
      openQuestions: z.array(z.string()).optional(),
      scores: z.record(z.unknown()).optional(),
      founderApprovedPhaseChange: z
        .boolean()
        .optional()
        .describe("Required true to apply journeyPhase change"),
    },
    async (args) => {
      try {
        const { founderApprovedPhaseChange, scores, companyId: _ignore, ...rest } = args;
        void _ignore;
        const patch: Record<string, unknown> = { ...rest };
        if (scores) patch.scores = scores;
        const { state, warnings } = patchState(patch as never, {
          allowPhaseAdvance: Boolean(founderApprovedPhaseChange),
        });
        return text({
          ok: true,
          scope: activeScopeNote(),
          warnings,
          state,
          path: resolveStatePath(),
        });
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    "bootstrap_set_ready_for_human_eyes",
    "Update Ready for human eyes on ACTIVE company only. Green is not demand/PMF.",
    {
      status: z.enum(["unknown", "blocked", "green"]),
      happyPath: z.string().optional(),
      blockers: z.array(z.string()).optional(),
      evidencePath: z.string().optional(),
      lastAction: z.string().optional(),
    },
    async ({ status, happyPath, blockers, evidencePath, lastAction }) => {
      try {
        const state = readState();
        state.readyForHumanEyes = {
          status,
          checkedAt: new Date().toISOString(),
          happyPath: happyPath ?? state.readyForHumanEyes?.happyPath ?? "",
          blockers: status === "blocked" ? blockers ?? state.readyForHumanEyes?.blockers ?? [] : [],
          evidencePath: evidencePath ?? state.readyForHumanEyes?.evidencePath,
        };
        if (lastAction) state.lastAction = lastAction;
        else state.lastAction = `ready_for_human_eyes_${status}`;
        writeState(state);

        const notes: string[] = [];
        if (status === "green") {
          notes.push(
            "Green: cold URL + happy path only. Not demand, not PMF, not willingness to pay.",
          );
        }
        if (status === "blocked") {
          notes.push(
            "Do not draft mentor/user 'try my link' asks until green or explicit founder override + decision trace.",
          );
        }
        return text({
          ok: true,
          scope: activeScopeNote(),
          notes,
          state: state.readyForHumanEyes,
          path: resolveStatePath(),
        });
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    "bootstrap_ready_checklist",
    "Portable Ready for human eyes checklist + ACTIVE company status.",
    {},
    async () => {
      try {
        const checklist = await loadOsDoc("ready-for-human-eyes");
        let current: unknown = null;
        try {
          current = readState().readyForHumanEyes;
        } catch {
          current = "state not loaded";
        }
        return text({ scope: activeScopeNote(), current, checklist });
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    "bootstrap_log_decision",
    "Append decision trace under ACTIVE company traces only.",
    {
      title: z.string(),
      decision: z.string(),
      evidence: z.string().optional(),
      outcome: z.string().optional(),
      nextReview: z.string().optional(),
      founderApproved: z.boolean().optional(),
      setLastAction: z.boolean().optional().describe("If true, update state.lastAction"),
    },
    async (input) => {
      try {
        const file = appendDecisionTrace(input);
        if (input.setLastAction) {
          const state = readState();
          state.lastAction = `decision:${input.title}`;
          writeState(state);
        }
        return text({ ok: true, scope: activeScopeNote(), file });
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    "bootstrap_refuse_external_ask_if_not_green",
    "Policy helper for ACTIVE company: allow/deny external product-test asks.",
    {
      intent: z.string().describe("What the agent wants to draft, e.g. mentor beta email"),
      founderOverride: z
        .boolean()
        .optional()
        .describe("Only true if founder explicitly overrode with written decision trace"),
    },
    async ({ intent, founderOverride }) => {
      try {
        const state = readState();
        const status = state.readyForHumanEyes?.status ?? "unknown";
        const decision = evaluateExternalAsk({
          readyStatus: status,
          intent,
          founderOverride,
          blockers: state.readyForHumanEyes?.blockers ?? [],
        });
        return text({
          ...decision,
          scope: activeScopeNote(),
          intent,
          blockers: state.readyForHumanEyes?.blockers ?? [],
        });
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );
}

function registerJourneyTools(server: McpServer, ctx: HostedRequestContext) {
  const storeOf = () => resolveJourneyStore(ctx.accessToken);
  const companyOf = (input: { q?: string; company?: string; idea?: string }) => {
    const parsed = parseJourneyQuery(input);
    const sessionKey = ctx.sessionKey ?? "anon";
    const choice = chooseCompany({
      company: parsed.companySlug || input.company,
      sessionKey,
      labels: ctx.whoami.labels,
    });
    // The chat's active company is the fallback when whoami has no labels.
    // Journey ACL still decides. A label list that no longer contains the
    // active company does not revive it.
    const active = getActiveCompany(sessionKey);
    const fromSession =
      choice.kind === "none" && active && ctx.actor?.authenticated ? active : undefined;
    const company = choice.kind === "chosen" ? choice.company : fromSession;
    if (company && !parsed.companySlug) setActiveCompany(sessionKey, company);
    return {
      companySlug: company,
      ideaSlug: parsed.ideaSlug,
      list: choice.kind === "list" ? choice.companies : undefined,
    };
  };
  const boardOrList = (input: { q?: string; company?: string; idea?: string }) => {
    if (ctx.actor?.reason === "no_membership" && ctx.whoami.labels.length === 0) {
      return text(noBoardsPayload(ctx.whoami.email));
    }
    const parsed = companyOf(input);
    if (parsed.list) {
      return text({ ok: true, companies: parsed.list, note: "Say which company you mean." });
    }
    return parsed;
  };
  server.tool(
    "get_journey",
    TOOL_GET_JOURNEY,
    {
      q: z
        .string()
        .optional()
        .describe("Company name, or one customer bet under it."),
      company: z.string().optional().describe("Company (team) name they already use"),
      idea: z.string().optional().describe("One idea under that company. Omit for every idea."),
      expand: z
        .enum(["snapshot", "meeting_doc"])
        .optional()
        .describe("snapshot is always returned. meeting_doc is a generated view, not stored."),
      include_archived: z.boolean().optional(),
    },
    READ_ONLY,
    async (input) => {
      const store = storeOf();
      const actor = ctx.actor;
      if (!store || !actor?.authenticated) {
        return err(NOTE_NOT_SIGNED_IN);
      }
      const picked = boardOrList(input);
      if (!("companySlug" in picked)) return picked;
      if (!picked.companySlug) {
        return err("Say which company, or call bootstrap_use_company first.");
      }
      const includeArchived =
        input.include_archived === true && ctx.whoami.role === "super_admin";
      if (!includeArchived && isRememberedArchivedSlug(picked.companySlug)) {
        return text({ ok: false, error: "not_found", message: "Board not found." });
      }
      try {
        return text(
          withEmptyBet(
            await store.getJourney(actor, {
              companySlug: picked.companySlug,
              ideaSlug: picked.ideaSlug,
              expandMeetingDoc: input.expand === "meeting_doc",
              includeArchived,
            }),
          ),
        );
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    "bootstrap_where_are_we",
    TOOL_GET_JOURNEY,
    {
      q: z.string().optional().describe("Company name, or one customer bet under it."),
      company: z.string().optional().describe("Company (team) name they already use"),
      idea: z.string().optional().describe("One idea under that company. Omit for every idea."),
      expand: z.enum(["snapshot", "meeting_doc"]).optional(),
      include_archived: z.boolean().optional(),
    },
    READ_ONLY,
    async (input) => {
      const store = storeOf();
      const actor = ctx.actor;
      if (!store || !actor?.authenticated) {
        return err(NOTE_NOT_SIGNED_IN);
      }
      const picked = boardOrList(input);
      if (!("companySlug" in picked)) return picked;
      if (!picked.companySlug) {
        return err("Say which company, or call bootstrap_use_company first.");
      }
      const includeArchived =
        input.include_archived === true && ctx.whoami.role === "super_admin";
      if (!includeArchived && isRememberedArchivedSlug(picked.companySlug)) {
        return text({ ok: false, error: "not_found", message: "Board not found." });
      }
      try {
        return text(
          withEmptyBet(
            await store.getJourney(actor, {
              companySlug: picked.companySlug,
              ideaSlug: picked.ideaSlug,
              expandMeetingDoc: input.expand === "meeting_doc",
              includeArchived,
            }),
          ),
        );
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    "create_idea",
    TOOL_CREATE_IDEA,
    {
      company: z.string().optional().describe("Company (team) name. Uses the active company if omitted."),
      idea: z.string().describe("New idea slug under that company. Letters, numbers, hyphen, underscore."),
      name: z.string().optional().describe("Human label. Defaults to the slug."),
      founderYes: z
        .boolean()
        .describe("True only after an explicit founder yes in their agent chat"),
      why: z
        .string()
        .optional()
        .describe(
          "Why this is a separate customer bet. A person, hire, or instrument as the primary object is supporting — not a 5-rung card.",
        ),
      client: z.string().optional().describe("Which client wrote. Stored on the audit row."),
    },
    async (input) => {
      const store = storeOf();
      const actor = ctx.actor;
      if (!store || !actor?.authenticated) {
        return err("Gated. Founder or founder-authorized token required.");
      }
      const parsed = companyOf({ company: input.company, idea: input.idea });
      if (!parsed.companySlug) {
        return err("Say which company, or call bootstrap_use_company first.");
      }
      if (!parsed.ideaSlug) {
        return err("Say the new idea slug.");
      }
      try {
        const raw = await store.createIdea(actor, {
          companySlug: parsed.companySlug,
          ideaSlug: parsed.ideaSlug,
          name: input.name,
          founderYes: input.founderYes,
          why: input.why,
          client: input.client,
        });
        const blocked = refusalMessage(raw);
        if (blocked) return err(blocked);
        return text(raw);
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    "put_journey",
    TOOL_PUT_JOURNEY,
    {
      company: z.string().describe("Company slug"),
      idea: z.string().optional().describe("Idea slug. Default idea if omitted."),
      journeyPhase: z.number().int().min(1).max(9).optional(),
      loopStage: z.number().int().min(1).max(7).optional(),
      loopSpoken: z.string().optional().describe("Rejected. Spoken Ask/Do/Write back are not card fields."),
      loopWeek: z.string().optional(),
      spokenLoop: z.string().optional(),
      weekVerb: z.string().optional(),
      currentGate: z.enum(["advance", "iterate", "hold", "kill"]).optional(),
      scoreboard: z
        .record(z.unknown())
        .optional()
        .describe(
          "Board jsonb. buyer is scoreboard.buyer. Past-bet dates are also accepted on scoreboard.initiatives[].start and scoreboard.initiatives[].end.",
        ),
      constraintThisWeek: z
        .string()
        .max(280)
        .optional()
        .describe(
          "Honest biggest bottleneck this week. Not a calendar stub. Not tickets. Not a fun side quest. Exception: an open Clock checkpoint.",
        ),
      why: z.string().describe("Short why for the gate"),
      founderYes: z
        .boolean()
        .describe("True only after an explicit founder yes in their agent chat"),
      founderWrittenDecision: z
        .string()
        .optional()
        .describe(
          "Written founder override after a challenge. Required to name “new landing page” as the constraint when no one has talked to customers. founderYes alone is not a rubber-stamp.",
        ),
      founder: z
        .string()
        .max(80)
        .optional()
        .describe("Company founder name. Stored on the company. Not an admin role."),
      founderEmail: z
        .string()
        .trim()
        .optional()
        .describe(
          "On a new board, seeds this email as founder (owner tier). The caller becomes commenter when the address differs. Super admins must pass it.",
        ),
      client: z.string().optional().describe("Which client wrote. Stored on the audit row."),
      gateEnrichment: z
        .object({
          whatChanged: z.string().max(280),
          whatWereNotDoing: z.string().max(280),
          evidenceLinks: z.array(z.string()).max(8).optional(),
        })
        .optional()
        .describe("Required on Advance/Iterate/Hold/Kill. Short what-changed and what-we're-not-doing."),
      killPostmortem: z
        .object({
          lessonsLearned: z.string().max(280),
          actionableInsights: z.string().max(280),
          evidenceLinks: z.array(z.string()).max(8).optional(),
        })
        .optional()
        .describe("Required on kill. why + lessonsLearned + actionableInsights. Silent kill is rejected."),
      portfolioScore: z
        .object({
          impact: z.number().int().min(1).max(5),
          evidence: z.number().int().min(1).max(5),
          leverage: z.number().int().min(1).max(5),
          why: z.string().min(1).max(280).describe("Short why for this week's labels. Required."),
        })
        .optional()
        .describe(
          "Weekly Impact/Evidence/Leverage labels (1–5) plus required short why. Prefer put_portfolio_score. Does not Advance or Kill. Skipped on single-idea or killed boards.",
        ),
      supporting: z
        .array(
          z.object({
            role: z.enum(["advisor", "investor", "counsel", "contractor", "partner"]),
            state: z.enum(["promise", "clock", "done", "dead"]),
            clock: z.string().max(32).optional(),
            nextAction: z.string().max(280),
            lastObservedFact: z.string().max(280),
          }),
        )
        .optional()
        .describe(
          "Advisors, investors, lawyers, contractors, and partners stay on this company. A contract is not a separate customer bet.",
        ),
      engagements: z
        .array(
          z.object({
            account: z.string().max(280),
            kind: z.enum(["nda", "quote", "pilot-sow", "plant-run"]),
            state: z.enum(["promise", "clock", "done", "dead"]),
          }),
        )
        .optional()
        .describe("Named accounts under the primary. NDA is not Try. No journeyPhase."),
      initiatives: z
        .array(
          z.object({
            id: z.string().min(1).max(48),
            kind: z.enum(["customer_check", "engagement", "capital", "legal", "advisor"]),
            premise: z.string().min(1).max(280),
            measure: z.string().min(1).max(280),
            killLine: z.string().min(1).max(280),
            status: z.enum(["proposed", "active", "waiting", "closed"]),
            last: z.string().max(280).optional().default(""),
            next: z.string().max(280).optional().default(""),
            outcome: z.enum(["none", "learned", "delivered", "killed"]),
            impact: z.enum(["none", "learning", "revenue", "obligation", "clock"]),
            evidence: z.enum(["stated", "synthetic", "observed"]),
            clock: z.string().max(32).optional(),
            parentId: z.string().max(48).optional(),
            start: z.string().max(64).optional().describe("Past-bet start. ISO day when known."),
            end: z.string().max(64).optional().describe("Past-bet end. ISO day when known."),
          }),
        )
        .optional()
        .describe(
          "New writes. Clears progress/supporting/engagements when present. Dual-read dead for card lead when initiatives[] is present. Kinds v1 only. Mapping cannot Advance.",
        ),
    },
    async (input) => {
      const store = storeOf();
      const actor = ctx.actor;
      if (!store || !actor?.authenticated) {
        return err("Gated. Founder or founder-authorized token required.");
      }
      try {
        if (
          input.founderEmail !== undefined &&
          !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(input.founderEmail)
        ) {
          return text({
            ok: false,
            error: "invalid_founder_email",
            message: "founderEmail isn't a valid email address.",
          });
        }
        return text(
          kickFounderInviteIfNeeded(await store.putJourney(actor, {
            companySlug: input.company,
            ideaSlug: input.idea,
            journeyPhase: input.journeyPhase,
            loopStage: input.loopStage,
            loopSpoken: input.loopSpoken,
            loopWeek: input.loopWeek,
            spokenLoop: input.spokenLoop,
            weekVerb: input.weekVerb,
            currentGate: input.currentGate as import("./journey.js").GateDecision | undefined,
            scoreboard: input.scoreboard as import("./journey.js").Scoreboard | undefined,
            constraintThisWeek: input.constraintThisWeek,
            why: input.why,
            founderYes: input.founderYes,
            founderWrittenDecision: input.founderWrittenDecision,
            founder: input.founder,
            founderEmail: input.founderEmail,
            client: input.client,
            gateEnrichment: input.gateEnrichment,
            killPostmortem: input.killPostmortem,
            portfolioScore: input.portfolioScore,
            supporting: input.supporting?.map((row) => ({
              ...row,
              clock: row.clock?.trim() || "—",
            })),
            engagements: input.engagements,
            initiatives: input.initiatives,
          })),
        );
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    "post_comment",
    "Advisor comment on an idea. Side table only. Never mutates phase or gate.",
    {
      company: z.string().describe("Company slug"),
      idea: z.string().optional().describe("Idea slug. Default idea if omitted."),
      body: z
        .string()
        .refine((body) => Buffer.byteLength(body, "utf8") <= COMMENT_BODY_MAX_BYTES, {
          message: COMMENT_TOO_LONG_MESSAGE,
        })
        .describe("Comment text"),
      client: z.string().optional().describe("Which client wrote. Stored on the audit row."),
    },
    async (input) => {
      const store = storeOf();
      const actor = ctx.actor;
      if (!store || !actor?.authenticated) {
        return err("Gated. Advisor token required.");
      }
      try {
        const raw = await store.postComment(actor, {
          companySlug: input.company,
          ideaSlug: input.idea,
          body: input.body,
          client: input.client,
        });
        const blocked = refusalMessage(raw);
        if (blocked) return err(blocked);
        return text(raw);
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );

  if (ctx.whoami.role === "super_admin") {
  server.tool(
    "subscribe_board",
    TOOL_SUBSCRIBE_BOARD,
    {
      company: z.string().describe("Company slug"),
      idea: z.string().optional().describe("Optional idea scope. Omit for the whole company."),
      principal: z.string().describe("ACL principal to notify. Must already have access."),
      principalKind: z.enum(["email", "sub"]).describe("How the principal is stored on the ACL."),
      webhookUrl: z.string().describe("https webhook URL. No PII dump in the payload."),
      emailOptIn: z
        .boolean()
        .optional()
        .describe("Enqueue an email contract row. Resend lives on pirin.ai — not this repo."),
    },
    async (input) => {
      const store = storeOf();
      const actor = ctx.actor;
      if (!store || !actor?.authenticated) {
        return err("Gated. Founder or founder-authorized token required.");
      }
      if (await starterRefusesLiveTools(input.company, ctx.accessToken)) {
        return err("This starter bet board cannot send webhooks.");
      }
      try {
        return text(
          await store.subscribeBoard(actor, {
            companySlug: input.company,
            ideaSlug: input.idea,
            principal: input.principal,
            principalKind: input.principalKind,
            webhookUrl: input.webhookUrl,
            emailOptIn: input.emailOptIn,
          }),
        );
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );
  }

  server.tool(
    "unsubscribe_board",
    "Remove a board subscriber. Founder or founder-authorized. Gated.",
    {
      company: z.string().describe("Company slug"),
      idea: z.string().optional().describe("Optional idea scope used when the grant was idea-scoped."),
      principal: z.string().describe("ACL principal to remove"),
      principalKind: z.enum(["email", "sub"]),
    },
    async (input) => {
      const store = storeOf();
      const actor = ctx.actor;
      if (!store || !actor?.authenticated) {
        return err("Gated. Founder or founder-authorized token required.");
      }
      try {
        return text(
          await store.unsubscribeBoard(actor, {
            companySlug: input.company,
            ideaSlug: input.idea,
            principal: input.principal,
            principalKind: input.principalKind,
          }),
        );
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    "list_subscribers",
    "List board subscribers for a company the caller may get_journey. Gated. Public OS tools stay open.",
    {
      company: z.string().describe("Company slug"),
    },
    READ_ONLY,
    async (input) => {
      const store = storeOf();
      const actor = ctx.actor;
      if (!store || !actor?.authenticated) {
        return err("Gated. Founder or advisor token required. Public OS tools stay open.");
      }
      try {
        return text(await store.listSubscribers(actor, { companySlug: input.company }));
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    "change_board_role",
    "Hand a role on this bet board to someone. Revoke removes that person from the board, whatever role they hold. Owner only. They sign in with the email you pass.",
    {
      company: z.string().describe("Company slug"),
      principalEmail: z.string().describe("Email they will sign in with"),
      role: z
        .enum(["founder", "owner", "founder_authorized", "editor", "advisor", "commenter"])
        .describe("Role on this board"),
      op: z.enum(["grant", "revoke"]).describe("grant adds the role. revoke removes this person from the board."),
    },
    async (input) => {
      const store = storeOf();
      const actor = ctx.actor;
      if (!store || !actor?.authenticated) {
        return err("Gated. Owner token required.");
      }
      if (await starterRefusesLiveTools(input.company, ctx.accessToken)) {
        return err("A starter bet board cannot be shared.");
      }
      try {
        const raw = await store.changeAcl(actor, {
          companySlug: input.company,
          principal: input.principalEmail,
          principalKind: "email",
          role: input.role,
          op: input.op,
        });
        const blocked = refusalMessage(raw);
        if (blocked) return err(blocked);
        return text(raw);
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    "put_portfolio_score",
    TOOL_PUT_PORTFOLIO_SCORE,
    {
      company: z.string().optional().describe("Company slug. Uses the active company if omitted."),
      idea: z.string().optional().describe("Idea slug. Default idea if omitted."),
      impact: z.number().int().min(1).max(5).describe("If this works, how much does it change the beachhead? 1–5."),
      evidence: z
        .number()
        .int()
        .min(1)
        .max(5)
        .describe("How much of that is observed (not hoped)? 1–5."),
      leverage: z
        .number()
        .int()
        .min(1)
        .max(5)
        .describe("How much can this team uniquely do from here? 1–5."),
      why: z
        .string()
        .min(1)
        .max(280)
        .describe("Short why for this week's labels. Required. Stored on portfolioScore and audit before/after."),
      founderYes: z
        .boolean()
        .describe("True only after an explicit founder yes in their agent chat"),
      client: z.string().optional().describe("Which client wrote. Stored on the audit row."),
    },
    async (input) => {
      const store = storeOf();
      const actor = ctx.actor;
      if (!store || !actor?.authenticated) {
        return err("Gated. Founder or founder-authorized token required.");
      }
      const parsed = companyOf({ company: input.company, idea: input.idea });
      if (!parsed.companySlug) {
        return err("Say which company, or call bootstrap_use_company first.");
      }
      if (await starterRefusesLiveTools(parsed.companySlug, ctx.accessToken)) {
        return err("A starter bet board is not in the portfolio.");
      }
      try {
        return text(
          await store.putPortfolioScore(actor, {
            companySlug: parsed.companySlug,
            ideaSlug: parsed.ideaSlug,
            impact: input.impact,
            evidence: input.evidence,
            leverage: input.leverage,
            why: input.why,
            founderYes: input.founderYes,
            client: input.client,
          }),
        );
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    "list_provenance",
    TOOL_LIST_PROVENANCE,
    {
      company: z.string().optional().describe("Company slug. Uses the active company if omitted."),
      idea: z.string().optional().describe("Optional idea. Omit for every idea under the company."),
      from: z.string().optional().describe("Inclusive start timestamp (ISO)."),
      to: z.string().optional().describe("Inclusive end timestamp (ISO)."),
      before: z
        .object({
          at: z.string(),
          kind: z.string(),
          id: z.string(),
        })
        .optional()
        .describe("Exclusive cursor. Pass nextBefore from the previous page."),
    },
    READ_ONLY,
    async (input) => {
      const store = storeOf();
      const actor = ctx.actor;
      if (!store || !actor?.authenticated) {
        return err(NOTE_NOT_SIGNED_IN);
      }
      const parsed = companyOf({ company: input.company, idea: input.idea });
      if (!parsed.companySlug) {
        return err("Say which company, or call bootstrap_use_company first.");
      }
      try {
        return text(
          await store.listProvenance(actor, {
            companySlug: parsed.companySlug,
            ideaSlug: parsed.ideaSlug,
            from: input.from,
            to: input.to,
            before: input.before,
          }),
        );
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    "enable_board_watch",
    TOOL_ENABLE_BOARD_WATCH,
    {
      company: z.string().describe("Company slug"),
      idea: z.string().optional().describe("Optional idea. Omit for the whole company."),
    },
    async (input) => {
      const store = storeOf();
      const actor = ctx.actor;
      if (!store || !actor?.authenticated) {
        return err("Gated. Founder or founder-authorized token required.");
      }
      if (await starterRefusesLiveTools(input.company, ctx.accessToken)) {
        return err("This starter bet board cannot send webhooks.");
      }
      try {
        return text(
          await enableBoardWatch(store, actor, {
            companySlug: input.company,
            ideaSlug: input.idea,
          }),
        );
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    "check_breakers",
    TOOL_CHECK_BREAKERS,
    {
      company: z.string().describe("Company slug on the shape-up allowlist."),
    },
    async (input) => {
      const store = storeOf();
      const actor =
        ctx.actor ??
        (ctx.whoami.authenticated && ctx.whoami.email
          ? {
              authenticated: true as const,
              email: ctx.whoami.email,
              principal: ctx.whoami.email,
            }
          : undefined);
      if (!store || !actor?.authenticated) {
        return err("Gated. Founder or founder-authorized token required.");
      }
      if (!shapeUpEnabled(input.company)) {
        return err("shape up is not enabled for this company");
      }
      try {
        return text(await store.checkBreakers(actor, { companySlug: input.company }));
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  );
}

export function createBootstrapServer(
  surface: McpSurface = "full",
  hosted?: HostedRequestContext,
): McpServer {
  const server = new McpServer(
    {
      name: "bootstrap-os",
      version: MCP_VERSION,
    },
    surface === "hosted-read"
      ? { instructions: hostedInstructionsForClient(hosted?.clientHint ?? {}) }
      : undefined,
  );
  registerReadTools(server, surface, hosted);
  if (surface === "hosted-read") {
    const ctx = hosted ?? { whoami: anonymousWhoami() };
    registerGatedIdentityTools(server, ctx);
    registerInviteTools(server, ctx);
    if (resolveJourneyStore(ctx.accessToken)) {
      registerJourneyTools(server, ctx);
    }
  }
  if (surface === "full") {
    registerWriteTools(server);
  }
  return server;
}

/** Registered tool names on a live McpServer (for scope-table CI coverage). */
export function listRegisteredToolNames(server: McpServer): string[] {
  const tools = (server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools;
  return Object.keys(tools).sort();
}

/** Re-export so the scope table stays coupled to the tool registry module. */
export { TOOL_SCOPE_TABLE };
