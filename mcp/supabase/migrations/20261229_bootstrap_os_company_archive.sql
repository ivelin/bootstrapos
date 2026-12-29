-- Soft archive for companies (boards). Nothing is hard-deleted.
-- Adds nullable archived_at / archived_by on bootstrap_os.companies.
-- archived_by matches companies.created_by (uuid).
-- RLS stays as is. Explicit GRANT/REVOKE. No GRANT to anon.
-- search_path is pinned on every function this file writes.
-- Cos applies on supabase-pirin-ai. PR agents: PGlite only.

ALTER TABLE bootstrap_os.companies
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;

ALTER TABLE bootstrap_os.companies
  ADD COLUMN IF NOT EXISTS archived_by uuid;

COMMENT ON COLUMN bootstrap_os.companies.archived_at IS
  'When a super admin archived this board. Null means the board is live.';

COMMENT ON COLUMN bootstrap_os.companies.archived_by IS
  'auth.uid() of the super admin who archived this board. Same type as created_by.';

ALTER TABLE bootstrap_os.companies ENABLE ROW LEVEL SECURITY;
ALTER TABLE bootstrap_os.companies FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE bootstrap_os.companies FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE bootstrap_os.companies TO authenticated;

ALTER TABLE public.bootstrap_os_admin_audit
  DROP CONSTRAINT IF EXISTS bootstrap_os_admin_audit_op_check;
ALTER TABLE public.bootstrap_os_admin_audit
  ADD CONSTRAINT bootstrap_os_admin_audit_op_check
  CHECK (op IN (
    'create_company',
    'grant_super_admin',
    'revoke_super_admin',
    'archive_company',
    'unarchive_company'
  ));

REVOKE ALL ON TABLE public.bootstrap_os_admin_audit FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION bootstrap_os.company_is_archived(p_slug text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, bootstrap_os
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM bootstrap_os.companies AS c
    WHERE c.slug = pg_catalog.lower(p_slug)
      AND c.archived_at IS NOT NULL
  );
$$;

REVOKE ALL ON FUNCTION bootstrap_os.company_is_archived(text) FROM PUBLIC, anon, authenticated;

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
    )
    AND NOT bootstrap_os.company_is_archived(p_company);
$$;

REVOKE ALL ON FUNCTION public.bootstrap_os_held_label(text) FROM PUBLIC, anon;

CREATE OR REPLACE FUNCTION public.bootstrap_mcp_my_labels()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_user_email text;
  v_found_id uuid;
  v_labels jsonb;
  v_live text;
  v_membership jsonb;
BEGIN
  IF v_uid IS NULL THEN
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

  v_user_email := bootstrap_os.actor_email();
  SELECT m.id INTO v_found_id
  FROM public.bootstrap_mcp_mentees AS m
  WHERE m.auth_user_id = v_uid OR m.email = v_user_email;

  IF v_found_id IS NULL THEN
    RETURN jsonb_build_object(
      'authenticated', false,
      'email', v_user_email,
      'labels', '[]'::jsonb,
      'role', 'unset',
      'reason', 'not_invited',
      'discount_class', public.bootstrap_os_discount_class(v_uid, v_user_email)
    );
  END IF;

  UPDATE public.bootstrap_mcp_mentees
  SET auth_user_id = v_uid
  WHERE id = v_found_id
    AND auth_user_id IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.bootstrap_mcp_mentees AS m2 WHERE m2.auth_user_id = v_uid
    );

  SELECT coalesce(jsonb_agg(l.label ORDER BY l.label), '[]'::jsonb)
  INTO v_labels
  FROM public.bootstrap_company_labels AS l
  WHERE l.mentee_id = v_found_id
    AND NOT bootstrap_os.company_is_archived(l.label);

  v_live := public.bootstrap_os_live_role(v_found_id);
  v_membership := public.bootstrap_os_membership_for(v_uid, v_user_email);

  RETURN jsonb_build_object(
    'authenticated', true,
    'email', v_user_email,
    'labels', v_labels,
    'role', coalesce(v_live, 'unset'),
    'membership_level', v_membership ->> 'level',
    'membership_status', v_membership ->> 'status',
    'discount_class', public.bootstrap_os_discount_class(v_uid, v_user_email),
    'note', 'Companies this login can open. A company may have several ideas; each idea is its own 0-1 board.'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.bootstrap_mcp_my_labels() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bootstrap_mcp_my_labels() TO authenticated;

CREATE OR REPLACE FUNCTION public.bootstrap_os_my_labels_including_archived()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, bootstrap_os
AS $$
DECLARE
  v_gate jsonb;
  v_body jsonb;
  v_labels jsonb;
  v_found uuid;
BEGIN
  -- subject_active_guard
  IF auth.uid() IS NOT NULL THEN
    IF NOT bootstrap_os.current_subject_active() THEN
      RAISE EXCEPTION 'not_authorized' USING ERRCODE = '28000';
    END IF;
  END IF;

  v_gate := public.bootstrap_os_admin_gate();
  IF coalesce((v_gate ->> 'ok')::boolean, false) IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', false, 'status', 403);
  END IF;

  v_found := (v_gate ->> 'mentee_id')::uuid;
  SELECT coalesce(jsonb_agg(l.label ORDER BY l.label), '[]'::jsonb)
  INTO v_labels
  FROM public.bootstrap_company_labels AS l
  WHERE l.mentee_id = v_found;

  v_body := public.bootstrap_mcp_my_labels();
  RETURN v_body || jsonb_build_object('labels', v_labels, 'include_archived', true);
END;
$$;

REVOKE ALL ON FUNCTION public.bootstrap_os_my_labels_including_archived() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bootstrap_os_my_labels_including_archived() TO authenticated;

DROP FUNCTION IF EXISTS public.bootstrap_os_get_journey(text, text);

CREATE FUNCTION public.bootstrap_os_get_journey(
  p_company text,
  p_idea text DEFAULT NULL,
  p_include_archived boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, bootstrap_os
AS $$
DECLARE
  v_cid uuid;
  v_company_row bootstrap_os.companies%ROWTYPE;
  v_ideas jsonb;
  v_audit jsonb;
  v_owners jsonb;
  v_gate jsonb;
  v_include boolean := false;
BEGIN
  -- subject_active_guard
  IF auth.uid() IS NOT NULL THEN
    IF NOT bootstrap_os.current_subject_active() THEN
      RAISE EXCEPTION 'not_authorized' USING ERRCODE = '28000';
    END IF;
  END IF;

  v_gate := public.bootstrap_os_admin_gate();
  v_include := coalesce(p_include_archived, false)
    AND coalesce((v_gate ->> 'ok')::boolean, false) IS TRUE;

  IF v_include AND bootstrap_os.company_is_archived(p_company) THEN
    SELECT c.id INTO v_cid
    FROM bootstrap_os.companies AS c
    WHERE c.slug = pg_catalog.lower(p_company);
    IF v_cid IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'error', 'not_found', 'message', 'Board not found.');
    END IF;
  ELSE
    BEGIN
      v_cid := public.bootstrap_os_ensure_company(p_company);
    EXCEPTION
      WHEN SQLSTATE 'P0002' THEN
        RETURN jsonb_build_object('ok', false, 'error', 'not_found', 'message', 'Board not found.');
      WHEN OTHERS THEN
        IF SQLERRM = 'company not visible' THEN
          RETURN jsonb_build_object('ok', false, 'error', 'not_found', 'message', 'Board not found.');
        END IF;
        RAISE;
    END;
  END IF;

  SELECT * INTO v_company_row FROM bootstrap_os.companies WHERE id = v_cid;
  IF v_company_row.archived_at IS NOT NULL AND NOT v_include THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_found', 'message', 'Board not found.');
  END IF;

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
    'snapshot', concat(v_company_row.label, ' / ', i.name, ' is at journey phase ', i.journey_phase::text,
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
  INTO v_ideas FROM bootstrap_os.ideas i
  WHERE i.company_id = v_cid AND (p_idea IS NULL OR i.slug = lower(p_idea));
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'at', a.at, 'who', a.who, 'client', a.client, 'whatChanged', a.what_changed
  ) ORDER BY a.at), '[]'::jsonb)
  INTO v_audit FROM bootstrap_os.audit_events a WHERE a.company_id = v_cid;
  SELECT coalesce(jsonb_agg(jsonb_build_object('principal', acl.principal, 'role', acl.role) ORDER BY acl.principal), '[]'::jsonb)
  INTO v_owners FROM bootstrap_os.company_acl acl WHERE acl.company_id = v_cid AND acl.principal_kind = 'email';
  RETURN jsonb_build_object(
    'ok', true,
    'company', jsonb_strip_nulls(jsonb_build_object(
      'slug', v_company_row.slug,
      'label', v_company_row.label,
      'founder', nullif(btrim(coalesce(v_company_row.founder, '')), '')
    )),
    'ideas', v_ideas,
    'owners', v_owners,
    'audit', v_audit,
    'portfolio', bootstrap_os.portfolio_view(v_cid),
    'note', 'Shared 0-1 board. Company is the team; each idea has its own clocks. Decision log is lastTransitions, comments, and audit. Owners are who is on the company. Do not invent entries. Do not invent missing portfolio scores. Scores cannot Advance or Kill. Do not paste GitHub as the board. Killed ideas stay on the board with stored enrichment.'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.bootstrap_os_get_journey(text, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bootstrap_os_get_journey(text, text, boolean) TO authenticated;

CREATE OR REPLACE FUNCTION public.bootstrap_os_archive_company(p_slug text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, bootstrap_os
AS $$
DECLARE
  v_gate jsonb;
  v_slug text := lower(trim(coalesce(p_slug, '')));
  v_id uuid;
  v_archived_at timestamptz;
  v_caller uuid;
  v_email text;
BEGIN
  -- subject_active_guard
  IF auth.uid() IS NOT NULL THEN
    IF NOT bootstrap_os.current_subject_active() THEN
      RAISE EXCEPTION 'not_authorized' USING ERRCODE = '28000';
    END IF;
  END IF;

  v_gate := public.bootstrap_os_admin_gate();
  IF coalesce((v_gate ->> 'ok')::boolean, false) IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', false, 'status', 403);
  END IF;
  IF v_slug !~ '^[a-z0-9][a-z0-9_-]{0,63}$' THEN
    RETURN jsonb_build_object('ok', false, 'status', 403);
  END IF;

  SELECT c.id, c.archived_at INTO v_id, v_archived_at
  FROM bootstrap_os.companies AS c
  WHERE c.slug = v_slug;
  IF v_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'status', 403);
  END IF;

  v_caller := (v_gate ->> 'mentee_id')::uuid;
  v_email := v_gate ->> 'email';

  IF v_archived_at IS NULL THEN
    UPDATE bootstrap_os.companies
    SET archived_at = pg_catalog.now(),
        archived_by = auth.uid()
    WHERE id = v_id
      AND archived_at IS NULL;
  END IF;

  INSERT INTO public.bootstrap_os_admin_audit (op, actor_mentee_id, actor_email, slug, why)
  VALUES (
    'archive_company',
    v_caller,
    coalesce(v_email, 'unknown'),
    v_slug,
    'archive'
  );

  RETURN jsonb_build_object('ok', true, 'slug', v_slug, 'archived', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.bootstrap_os_unarchive_company(p_slug text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, bootstrap_os
AS $$
DECLARE
  v_gate jsonb;
  v_slug text := lower(trim(coalesce(p_slug, '')));
  v_id uuid;
  v_archived_at timestamptz;
  v_caller uuid;
  v_email text;
BEGIN
  -- subject_active_guard
  IF auth.uid() IS NOT NULL THEN
    IF NOT bootstrap_os.current_subject_active() THEN
      RAISE EXCEPTION 'not_authorized' USING ERRCODE = '28000';
    END IF;
  END IF;

  v_gate := public.bootstrap_os_admin_gate();
  IF coalesce((v_gate ->> 'ok')::boolean, false) IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', false, 'status', 403);
  END IF;
  IF v_slug !~ '^[a-z0-9][a-z0-9_-]{0,63}$' THEN
    RETURN jsonb_build_object('ok', false, 'status', 403);
  END IF;

  SELECT c.id, c.archived_at INTO v_id, v_archived_at
  FROM bootstrap_os.companies AS c
  WHERE c.slug = v_slug;
  IF v_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'status', 403);
  END IF;

  v_caller := (v_gate ->> 'mentee_id')::uuid;
  v_email := v_gate ->> 'email';

  IF v_archived_at IS NOT NULL THEN
    UPDATE bootstrap_os.companies
    SET archived_at = NULL,
        archived_by = NULL
    WHERE id = v_id
      AND archived_at IS NOT NULL;
  END IF;

  INSERT INTO public.bootstrap_os_admin_audit (op, actor_mentee_id, actor_email, slug, why)
  VALUES (
    'unarchive_company',
    v_caller,
    coalesce(v_email, 'unknown'),
    v_slug,
    'unarchive'
  );

  RETURN jsonb_build_object('ok', true, 'slug', v_slug, 'archived', false);
END;
$$;

REVOKE ALL ON FUNCTION public.bootstrap_os_archive_company(text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.bootstrap_os_unarchive_company(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bootstrap_os_archive_company(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.bootstrap_os_unarchive_company(text) TO authenticated;
