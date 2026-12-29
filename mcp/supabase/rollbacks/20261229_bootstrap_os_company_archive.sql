-- Rolls 20261229 back to the 20261202 list/read definitions.
-- Restores my_labels(), held_label, and get_journey(text, text).
-- Drops archive RPCs and the two company columns. Does not delete company rows.
-- Not part of the forward stream. No GRANT to anon. RLS stays on.

DROP FUNCTION IF EXISTS public.bootstrap_os_archive_company(text);
DROP FUNCTION IF EXISTS public.bootstrap_os_unarchive_company(text);

DROP FUNCTION IF EXISTS public.bootstrap_os_get_journey(text, text, boolean);
DROP FUNCTION IF EXISTS public.bootstrap_os_my_labels_including_archived();

CREATE OR REPLACE FUNCTION public.bootstrap_os_held_label(p_company text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, bootstrap_os
AS $$
  SELECT bootstrap_os.current_subject_active()
    AND EXISTS (
      SELECT 1
      FROM public.bootstrap_mcp_mentees AS m
      JOIN public.bootstrap_company_labels AS l ON l.mentee_id = m.id
      WHERE l.label = pg_catalog.lower(p_company)
        AND (
          m.email = NULLIF(pg_catalog.lower(auth.jwt() ->> 'email'), ''::text)
          OR m.auth_user_id::text = NULLIF(auth.jwt() ->> 'sub', ''::text)
        )
    );
$$;

REVOKE ALL ON FUNCTION public.bootstrap_os_held_label(text) FROM PUBLIC, anon;

CREATE OR REPLACE FUNCTION public.bootstrap_mcp_my_labels()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  uid uuid := auth.uid();
  user_email text;
  found_id uuid;
  labels jsonb;
  live text;
  membership jsonb;
BEGIN
  IF uid IS NULL THEN
    RAISE EXCEPTION 'not_authenticated' USING ERRCODE = '28000';
  END IF;

  IF NOT coalesce(bootstrap_os.current_subject_active(), false) THEN
    RETURN jsonb_build_object(
      'authenticated', false,
      'labels', '[]'::jsonb,
      'role', 'unset',
      'reason', 'not_authorized'
    );
  END IF;

  user_email := bootstrap_os.actor_email();
  SELECT id INTO found_id
  FROM public.bootstrap_mcp_mentees
  WHERE auth_user_id = uid OR email = user_email;

  IF found_id IS NULL THEN
    RETURN jsonb_build_object(
      'authenticated', false,
      'email', user_email,
      'labels', '[]'::jsonb,
      'role', 'unset',
      'reason', 'not_invited',
      'discount_class', public.bootstrap_os_discount_class(uid, user_email)
    );
  END IF;

  UPDATE public.bootstrap_mcp_mentees
  SET auth_user_id = uid
  WHERE id = found_id
    AND auth_user_id IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.bootstrap_mcp_mentees m2 WHERE m2.auth_user_id = uid
    );

  SELECT coalesce(jsonb_agg(l.label ORDER BY l.label), '[]'::jsonb)
  INTO labels
  FROM public.bootstrap_company_labels l
  WHERE l.mentee_id = found_id;

  live := public.bootstrap_os_live_role(found_id);
  membership := public.bootstrap_os_membership_for(uid, user_email);

  RETURN jsonb_build_object(
    'authenticated', true,
    'email', user_email,
    'labels', labels,
    'role', coalesce(live, 'unset'),
    'membership_level', membership ->> 'level',
    'membership_status', membership ->> 'status',
    'discount_class', public.bootstrap_os_discount_class(uid, user_email),
    'note', 'Companies this login can open. A company may have several ideas; each idea is its own 0-1 board.'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.bootstrap_mcp_my_labels() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bootstrap_mcp_my_labels() TO authenticated;

CREATE OR REPLACE FUNCTION public.bootstrap_os_get_journey(p_company text, p_idea text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, bootstrap_os
AS $$
DECLARE cid uuid; company_row bootstrap_os.companies%ROWTYPE; ideas jsonb; audit jsonb; owners jsonb;
BEGIN
  -- subject_active_guard
  IF auth.uid() IS NOT NULL THEN
    IF NOT bootstrap_os.current_subject_active() THEN
      RAISE EXCEPTION 'not_authorized' USING ERRCODE = '28000';
    END IF;
  END IF;

  BEGIN
    cid := public.bootstrap_os_ensure_company(p_company);
  EXCEPTION WHEN SQLSTATE 'P0002' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_found', 'message', 'Board not found.');
  END;
  SELECT * INTO company_row FROM bootstrap_os.companies WHERE id = cid;
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'slug', i.slug, 'name', i.name,
    'clocks', jsonb_build_object('journeyPhase', i.journey_phase, 'loopStage', i.loop_stage, 'currentGate', i.current_gate),
    'constraintThisWeek', coalesce(i.scoreboard->>'constraint_this_week', ''),
    'scoreboard', i.scoreboard,
    'portfolioScore', bootstrap_os.read_portfolio_score(i.scoreboard->'portfolioScore'),
    'gateEnrichment', i.scoreboard->'gateEnrichment',
    'killed', i.current_gate = 'kill',
    'killPostmortem', i.scoreboard->'killPostmortem',
    'killedCard', CASE
      WHEN i.current_gate = 'kill' THEN concat(
        '☠ Killed',
        CASE
          WHEN nullif(trim(coalesce(i.scoreboard #>> '{killPostmortem,lessonsLearned}', '')), '') IS NOT NULL
          THEN concat(' — ', i.scoreboard #>> '{killPostmortem,lessonsLearned}')
          ELSE ''
        END
      )
      ELSE NULL
    END,
    'killedDecision', CASE
      WHEN i.current_gate = 'kill' THEN (
        SELECT jsonb_build_object('who', e.who, 'at', e.at, 'why', e.why)
        FROM bootstrap_os.gate_events e
        WHERE e.idea_id = i.id AND e.action = 'kill'
        ORDER BY e.at DESC LIMIT 1
      )
      ELSE NULL
    END,
    'snapshot', concat(company_row.label, ' / ', i.name, ' is at journey phase ', i.journey_phase::text,
      ', loop stage ', i.loop_stage::text, ', gate ', i.current_gate::text,
      CASE WHEN i.current_gate = 'kill' THEN concat(
        '. ☠ Killed',
        CASE
          WHEN nullif(trim(coalesce(i.scoreboard #>> '{killPostmortem,lessonsLearned}', '')), '') IS NOT NULL
          THEN concat(' — ', i.scoreboard #>> '{killPostmortem,lessonsLearned}')
          ELSE ''
        END
      ) ELSE '' END,
      '. Bottleneck this week: ',
      coalesce(nullif(i.scoreboard->>'constraint_this_week', ''), 'none yet'), '.'),
    'lastTransitions', coalesce((
      SELECT jsonb_agg(jsonb_build_object('at', e.at, 'who', e.who, 'action', e.action, 'why', e.why) ORDER BY e.at)
      FROM bootstrap_os.gate_events e WHERE e.idea_id = i.id
    ), '[]'::jsonb),
    'comments', coalesce((
      SELECT jsonb_agg(jsonb_build_object('at', c.at, 'who', c.who, 'body', c.body) ORDER BY c.at)
      FROM bootstrap_os.comments c WHERE c.idea_id = i.id
    ), '[]'::jsonb)
  ) ORDER BY i.slug), '[]'::jsonb)
  INTO ideas FROM bootstrap_os.ideas i
  WHERE i.company_id = cid AND (p_idea IS NULL OR i.slug = lower(p_idea));
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'at', a.at, 'who', a.who, 'client', a.client, 'whatChanged', a.what_changed
  ) ORDER BY a.at), '[]'::jsonb)
  INTO audit FROM bootstrap_os.audit_events a WHERE a.company_id = cid;
  SELECT coalesce(jsonb_agg(jsonb_build_object('principal', acl.principal, 'role', acl.role) ORDER BY acl.principal), '[]'::jsonb)
  INTO owners FROM bootstrap_os.company_acl acl WHERE acl.company_id = cid AND acl.principal_kind = 'email';
  RETURN jsonb_build_object(
    'ok', true,
    'company', jsonb_strip_nulls(jsonb_build_object(
      'slug', company_row.slug,
      'label', company_row.label,
      'founder', nullif(btrim(coalesce(company_row.founder, '')), '')
    )),
    'ideas', ideas,
    'owners', owners,
    'audit', audit,
    'portfolio', bootstrap_os.portfolio_view(cid),
    'note', 'Shared 0-1 board. Company is the team; each idea has its own clocks. Decision log is lastTransitions, comments, and audit. Owners are who is on the company. Do not invent entries. Do not invent missing portfolio scores. Scores cannot Advance or Kill. Do not paste GitHub as the board. Killed ideas stay on the board with stored enrichment.'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.bootstrap_os_get_journey(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bootstrap_os_get_journey(text, text) TO authenticated;

DROP FUNCTION IF EXISTS bootstrap_os.company_is_archived(text);

DELETE FROM public.bootstrap_os_admin_audit
WHERE op IN ('archive_company', 'unarchive_company');

ALTER TABLE public.bootstrap_os_admin_audit
  DROP CONSTRAINT IF EXISTS bootstrap_os_admin_audit_op_check;
ALTER TABLE public.bootstrap_os_admin_audit
  ADD CONSTRAINT bootstrap_os_admin_audit_op_check
  CHECK (op IN ('create_company', 'grant_super_admin', 'revoke_super_admin'));

ALTER TABLE bootstrap_os.companies DROP COLUMN IF EXISTS archived_by;
ALTER TABLE bootstrap_os.companies DROP COLUMN IF EXISTS archived_at;

REVOKE ALL ON TABLE bootstrap_os.companies FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE bootstrap_os.companies TO authenticated;
