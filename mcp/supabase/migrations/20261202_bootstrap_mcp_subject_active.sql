-- Inactive subjects are denied before any write.
-- A subject is active only when auth.users has that primary key, deleted_at
-- is null, is_anonymous is not true, and banned_until is null or not in the future.
-- No auth.users row (deleted) is inactive. Any error in the check is deny.
-- subject_active(uuid) is not granted to anon or authenticated: it would let
-- a caller probe other user ids. current_subject_active() checks only the
-- caller's own JWT sub.
-- No flag. No GRANT to anon. RLS stays on. Does not edit auth.* objects.
-- Cos applies on supabase-pirin-ai. PR agents: PGlite only.

CREATE OR REPLACE FUNCTION bootstrap_os.subject_active(p_sub uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM auth.users AS u
    WHERE u.id = p_sub
      AND u.deleted_at IS NULL
      AND u.is_anonymous IS NOT TRUE
      AND (u.banned_until IS NULL OR u.banned_until <= pg_catalog.now())
  );
$$;

CREATE OR REPLACE FUNCTION bootstrap_os.current_subject_active()
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sub uuid;
BEGIN
  -- Same identity source as the policies: auth.uid() is the JWT sub.
  v_sub := auth.uid();
  IF v_sub IS NULL THEN
    RETURN false;
  END IF;
  RETURN coalesce(bootstrap_os.subject_active(v_sub), false);
EXCEPTION WHEN OTHERS THEN
  RETURN false;
END;
$$;

REVOKE ALL ON FUNCTION bootstrap_os.subject_active(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION bootstrap_os.current_subject_active() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION bootstrap_os.current_subject_active() TO authenticated;

-- held_label is the rank-2 fallback inside has_rank. It used to trust the JWT
-- alone, so a deleted subject who still held a label could comment.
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

CREATE OR REPLACE FUNCTION bootstrap_os.has_rank(p_company_id uuid, p_min_rank int)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, bootstrap_os, public
AS $$
  SELECT bootstrap_os.current_subject_active()
    AND COALESCE(
      (
        SELECT MAX(bootstrap_os.rank_of(a.role))
        FROM bootstrap_os.company_acl AS a
        WHERE a.company_id = p_company_id
          AND (
            (a.principal_kind = 'email' AND a.principal = bootstrap_os.actor_email())
            OR (a.principal_kind = 'sub' AND a.principal = bootstrap_os.actor_sub())
          )
      ),
      CASE
        WHEN public.bootstrap_os_held_label(
          (SELECT c.slug FROM bootstrap_os.companies AS c WHERE c.id = p_company_id)
        ) THEN 2
        ELSE 0
      END
    ) >= p_min_rank;
$$;

-- Identity helpers return NULL when the caller is inactive, so every policy
-- and function built on them denies.
CREATE OR REPLACE FUNCTION bootstrap_os.actor_email()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE
    WHEN bootstrap_os.current_subject_active()
    THEN NULLIF(pg_catalog.lower(auth.jwt() ->> 'email'), ''::text)
    ELSE NULL
  END;
$$;

CREATE OR REPLACE FUNCTION bootstrap_os.actor_sub()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE
    WHEN bootstrap_os.current_subject_active()
    THEN NULLIF(auth.jwt() ->> 'sub', ''::text)
    ELSE NULL
  END;
$$;

CREATE OR REPLACE FUNCTION bootstrap_os.actor_principal()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE
    WHEN bootstrap_os.current_subject_active()
    THEN COALESCE(
      NULLIF(pg_catalog.lower(auth.jwt() ->> 'email'), ''::text),
      NULLIF(auth.jwt() ->> 'sub', ''::text)
    )
    ELSE NULL
  END;
$$;

REVOKE ALL ON FUNCTION bootstrap_os.actor_email() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION bootstrap_os.actor_sub() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION bootstrap_os.actor_principal() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION bootstrap_os.actor_email() TO authenticated;
GRANT EXECUTE ON FUNCTION bootstrap_os.actor_sub() TO authenticated;
GRANT EXECUTE ON FUNCTION bootstrap_os.actor_principal() TO authenticated;

-- Policies that read auth.uid() or auth.jwt() directly (not actor_*).
DROP POLICY IF EXISTS mentees_select_own ON public.bootstrap_mcp_mentees;
CREATE POLICY mentees_select_own
  ON public.bootstrap_mcp_mentees
  FOR SELECT
  TO authenticated
  USING (
    bootstrap_os.current_subject_active()
    AND auth.uid() IS NOT NULL
    AND auth.uid() = auth_user_id
  );

DROP POLICY IF EXISTS labels_select_own ON public.bootstrap_company_labels;
CREATE POLICY labels_select_own
  ON public.bootstrap_company_labels
  FOR SELECT
  TO authenticated
  USING (
    bootstrap_os.current_subject_active()
    AND mentee_id IN (
      SELECT id FROM public.bootstrap_mcp_mentees
      WHERE auth_user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS feedback_select_own ON bootstrap_os.feedback;
CREATE POLICY feedback_select_own ON bootstrap_os.feedback
  FOR SELECT TO authenticated
  USING (
    bootstrap_os.current_subject_active()
    AND actor_id = COALESCE(NULLIF(auth.jwt() ->> 'sub', ''), NULLIF(lower(auth.jwt() ->> 'email'), ''))
  );

DROP POLICY IF EXISTS feedback_status_select_own ON bootstrap_os.feedback_status;
CREATE POLICY feedback_status_select_own ON bootstrap_os.feedback_status
  FOR SELECT TO authenticated
  USING (
    bootstrap_os.current_subject_active()
    AND EXISTS (
      SELECT 1 FROM bootstrap_os.feedback f
      WHERE f.id = feedback_id
        AND f.actor_id = COALESCE(NULLIF(auth.jwt() ->> 'sub', ''), NULLIF(lower(auth.jwt() ->> 'email'), ''))
    )
  );

DROP POLICY IF EXISTS feedback_blob_select_own ON bootstrap_os.feedback_blob;
CREATE POLICY feedback_blob_select_own ON bootstrap_os.feedback_blob
  FOR SELECT TO authenticated
  USING (
    bootstrap_os.current_subject_active()
    AND EXISTS (
      SELECT 1 FROM bootstrap_os.feedback f
      WHERE f.id = feedback_id
        AND f.actor_id = COALESCE(NULLIF(auth.jwt() ->> 'sub', ''), NULLIF(lower(auth.jwt() ->> 'email'), ''))
    )
  );

-- Member policies used to call is_member() / has_role() only. Those helpers
-- null the actor, but the policy text itself must call the shim so a
-- has_rank-style fallback cannot hide a direct table write.
DROP POLICY IF EXISTS audit_events_select_owner ON bootstrap_os.audit_events;
CREATE POLICY audit_events_select_owner ON bootstrap_os.audit_events
  FOR SELECT TO authenticated
  USING (
    bootstrap_os.current_subject_active()
    AND bootstrap_os.has_role(company_id, 'founder', 'owner')
  );

DROP POLICY IF EXISTS board_subscribers_delete_founder ON bootstrap_os.board_subscribers;
CREATE POLICY board_subscribers_delete_founder ON bootstrap_os.board_subscribers
  FOR DELETE TO authenticated
  USING (
    bootstrap_os.current_subject_active()
    AND bootstrap_os.has_role(company_id, 'founder', 'founder_authorized')
  );

DROP POLICY IF EXISTS board_subscribers_insert_founder ON bootstrap_os.board_subscribers;
CREATE POLICY board_subscribers_insert_founder ON bootstrap_os.board_subscribers
  FOR INSERT TO authenticated
  WITH CHECK (
    bootstrap_os.current_subject_active()
    AND bootstrap_os.has_role(company_id, 'founder', 'founder_authorized')
    AND bootstrap_os.subscriber_is_acl_member(company_id, principal, principal_kind)
  );

DROP POLICY IF EXISTS board_subscribers_select_member ON bootstrap_os.board_subscribers;
CREATE POLICY board_subscribers_select_member ON bootstrap_os.board_subscribers
  FOR SELECT TO authenticated
  USING (
    bootstrap_os.current_subject_active()
    AND bootstrap_os.is_member(company_id)
  );

DROP POLICY IF EXISTS comments_insert_advisor ON bootstrap_os.comments;
CREATE POLICY comments_insert_advisor ON bootstrap_os.comments
  FOR INSERT TO authenticated
  WITH CHECK (
    bootstrap_os.current_subject_active()
    AND bootstrap_os.has_role(bootstrap_os.idea_company_id(idea_id), 'advisor')
  );

DROP POLICY IF EXISTS comments_select_member ON bootstrap_os.comments;
CREATE POLICY comments_select_member ON bootstrap_os.comments
  FOR SELECT TO authenticated
  USING (
    bootstrap_os.current_subject_active()
    AND bootstrap_os.is_member(bootstrap_os.idea_company_id(idea_id))
  );

DROP POLICY IF EXISTS companies_select_member ON bootstrap_os.companies;
CREATE POLICY companies_select_member ON bootstrap_os.companies
  FOR SELECT TO authenticated
  USING (
    bootstrap_os.current_subject_active()
    AND bootstrap_os.is_member(id)
  );

DROP POLICY IF EXISTS gate_events_insert_founder ON bootstrap_os.gate_events;
CREATE POLICY gate_events_insert_founder ON bootstrap_os.gate_events
  FOR INSERT TO authenticated
  WITH CHECK (
    bootstrap_os.current_subject_active()
    AND bootstrap_os.has_role(bootstrap_os.idea_company_id(idea_id), 'founder', 'founder_authorized')
  );

DROP POLICY IF EXISTS gate_events_select_member ON bootstrap_os.gate_events;
CREATE POLICY gate_events_select_member ON bootstrap_os.gate_events
  FOR SELECT TO authenticated
  USING (
    bootstrap_os.current_subject_active()
    AND bootstrap_os.is_member(bootstrap_os.idea_company_id(idea_id))
  );

DROP POLICY IF EXISTS ideas_select_member ON bootstrap_os.ideas;
CREATE POLICY ideas_select_member ON bootstrap_os.ideas
  FOR SELECT TO authenticated
  USING (
    bootstrap_os.current_subject_active()
    AND bootstrap_os.is_member(company_id)
  );

DROP POLICY IF EXISTS ideas_update_founder ON bootstrap_os.ideas;
CREATE POLICY ideas_update_founder ON bootstrap_os.ideas
  FOR UPDATE TO authenticated
  USING (
    bootstrap_os.current_subject_active()
    AND bootstrap_os.has_role(company_id, 'founder', 'founder_authorized')
  )
  WITH CHECK (
    bootstrap_os.current_subject_active()
    AND bootstrap_os.has_role(company_id, 'founder', 'founder_authorized')
  );

DROP POLICY IF EXISTS notify_outbox_select_member ON bootstrap_os.notify_outbox;
CREATE POLICY notify_outbox_select_member ON bootstrap_os.notify_outbox
  FOR SELECT TO authenticated
  USING (
    bootstrap_os.current_subject_active()
    AND bootstrap_os.is_member(company_id)
  );

-- SQL helpers granted to authenticated that are not built on actor_*.
CREATE OR REPLACE FUNCTION bootstrap_os.idea_company_id(p_idea_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
AS $$
  SELECT CASE
    WHEN bootstrap_os.current_subject_active()
    THEN (SELECT company_id FROM bootstrap_os.ideas WHERE id = p_idea_id)
    ELSE NULL
  END;
$$;

CREATE OR REPLACE FUNCTION bootstrap_os.subscriber_is_acl_member(
  p_company_id uuid,
  p_principal text,
  p_kind text
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = bootstrap_os, public
AS $$
  SELECT CASE
    WHEN bootstrap_os.current_subject_active() THEN EXISTS (
      SELECT 1
      FROM bootstrap_os.company_acl a
      WHERE a.company_id = p_company_id
        AND a.principal = p_principal
        AND a.principal_kind = p_kind
    )
    ELSE false
  END;
$$;

CREATE OR REPLACE FUNCTION public.bootstrap_os_my_starter_slug()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, bootstrap_os
AS $$
  SELECT CASE
    WHEN bootstrap_os.current_subject_active() THEN (
      SELECT c.slug
      FROM bootstrap_os.starter_boards s
      JOIN bootstrap_os.companies c ON c.id = s.company_id
      WHERE s.owner_email = NULLIF(lower(auth.jwt() ->> 'email'), '')
      LIMIT 1
    )
    ELSE NULL
  END;
$$;

-- Labels and accept check the subject before any write. The reason is
-- not_authorized so PostgREST does not reveal deleted, banned, or anonymous.
-- Current bootstrap_mcp_my_labels body from 20261116 (keeps discount_class and
-- search_path ''), plus the inactive-subject early return.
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
    -- Class uses auth.uid() and actor_email() only. No caller-supplied id.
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

CREATE OR REPLACE FUNCTION public.bootstrap_mcp_accept_pending_invites(p_token text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  uid uuid := auth.uid();
  user_email text;
  invite public.bootstrap_mcp_invites%ROWTYPE;
  v_mentee_id uuid;
  labels jsonb := '[]'::jsonb;
  accepted jsonb := '[]'::jsonb;
  token_state text;
BEGIN
  IF uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'email_required');
  END IF;

  -- Before any insert. A missing, deleted, or banned subject does not mint rows.
  IF NOT coalesce(bootstrap_os.current_subject_active(), false) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_authorized');
  END IF;

  -- JWT email. A GoTrue user who exists and is unconfirmed stays blocked.
  user_email := bootstrap_os.actor_email();
  IF EXISTS (
    SELECT 1
    FROM auth.users AS u
    WHERE u.id = uid
      AND u.email_confirmed_at IS NULL
  ) THEN
    user_email := NULL;
  END IF;
  IF user_email IS NULL OR user_email = '' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'email_required');
  END IF;

  IF p_token IS NOT NULL AND length(p_token) >= 16 THEN
    SELECT CASE WHEN revoked_at IS NULL THEN 'live' ELSE 'revoked' END
      INTO token_state
    FROM public.bootstrap_mcp_access_tokens
    WHERE token_hash = public.bootstrap_mcp_hash_token(p_token);

    IF token_state = 'revoked' THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'invalid_token');
    END IF;

    INSERT INTO public.bootstrap_mcp_access_tokens (token_hash, auth_user_id)
    VALUES (public.bootstrap_mcp_hash_token(p_token), uid)
    ON CONFLICT (token_hash) DO NOTHING;
  END IF;

  INSERT INTO public.bootstrap_mcp_oauth_subjects (auth_user_id, email, rotated_at)
  VALUES (uid, user_email, now())
  ON CONFLICT (auth_user_id) DO UPDATE
    SET email = EXCLUDED.email,
        rotated_at = now();

  FOR invite IN
    SELECT *
    FROM public.bootstrap_mcp_invites
    WHERE lower(invitee_email) = user_email
      AND accepted_at IS NULL
      AND expires_at > now()
    ORDER BY created_at
  LOOP
    SELECT id INTO v_mentee_id
    FROM public.bootstrap_mcp_mentees
    WHERE email = user_email;

    IF v_mentee_id IS NULL THEN
      INSERT INTO public.bootstrap_mcp_mentees (email, auth_user_id)
      VALUES (user_email, uid)
      ON CONFLICT (email) DO NOTHING;
      SELECT id INTO v_mentee_id
      FROM public.bootstrap_mcp_mentees
      WHERE email = user_email;
    ELSE
      UPDATE public.bootstrap_mcp_mentees
      SET auth_user_id = uid
      WHERE id = v_mentee_id
        AND auth_user_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM public.bootstrap_mcp_mentees m2 WHERE m2.auth_user_id = uid
        );
    END IF;

    INSERT INTO public.bootstrap_mcp_invite_redemptions (invite_id, mentee_id, auth_user_id)
    VALUES (invite.id, v_mentee_id, uid)
    ON CONFLICT (invite_id) DO NOTHING;

    UPDATE public.bootstrap_mcp_invites
    SET accepted_at = now()
    WHERE id = invite.id
      AND accepted_at IS NULL;

    INSERT INTO public.bootstrap_company_labels (mentee_id, label)
    VALUES (v_mentee_id, invite.company_label)
    ON CONFLICT (mentee_id, label) DO NOTHING;

    UPDATE public.bootstrap_mcp_oauth_subjects
    SET mentee_id = v_mentee_id
    WHERE auth_user_id = uid;

    accepted := accepted || jsonb_build_array(invite.company_label);
  END LOOP;

  IF v_mentee_id IS NOT NULL THEN
    SELECT coalesce(jsonb_agg(l.label ORDER BY l.label), '[]'::jsonb)
      INTO labels
    FROM public.bootstrap_company_labels l
    WHERE l.mentee_id = v_mentee_id;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'email', user_email,
    'accepted', accepted,
    'labels', labels
  );
END;
$$;

REVOKE ALL ON FUNCTION public.bootstrap_mcp_my_labels() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.bootstrap_mcp_accept_pending_invites(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bootstrap_mcp_my_labels() TO authenticated;
GRANT EXECUTE ON FUNCTION public.bootstrap_mcp_accept_pending_invites(text) TO authenticated;

-- Every other plpgsql function in the bootstrap schemas, granted or not,
-- calls current_subject_active() itself. A mention of has_rank() or
-- actor_email() is not coverage. A present sub that is inactive raises
-- not_authorized before the body runs, so the statement rolls back.
-- No sub (anon SOP reads, owner seeds) is left unchanged.
DO $subject_active_inject$
DECLARE
  r record;
  def text;
  mark integer;
  tail text;
  rel integer;
  injected text;
  block text := $blk$
  -- subject_active_guard
  IF auth.uid() IS NOT NULL THEN
    IF NOT bootstrap_os.current_subject_active() THEN
      RAISE EXCEPTION 'not_authorized' USING ERRCODE = '28000';
    END IF;
  END IF;
$blk$;
BEGIN
  FOR r IN
    SELECT p.oid
    FROM pg_proc AS p
    JOIN pg_namespace AS n ON n.oid = p.pronamespace
    JOIN pg_language AS l ON l.oid = p.prolang
    WHERE l.lanname = 'plpgsql'
      AND (
        n.nspname = 'bootstrap_os'
        OR (
          n.nspname = 'public'
          AND (p.proname LIKE 'bootstrap\_%' OR p.proname = 'create_company_self_serve')
        )
      )
  LOOP
    def := pg_get_functiondef(r.oid);
    IF def ~ 'subject_active_guard'
       OR def ~ 'current_subject_active\s*\(' THEN
      CONTINUE;
    END IF;
    mark := strpos(def, '$function$');
    IF mark = 0 THEN
      RAISE EXCEPTION 'subject_active guard could not rewrite %', r.oid::regprocedure;
    END IF;
    tail := substr(def, mark);
    rel := position('BEGIN' IN upper(tail));
    IF rel = 0 THEN
      RAISE EXCEPTION 'subject_active guard found no BEGIN in %', r.oid::regprocedure;
    END IF;
    -- BEGIN starts at mark+rel-1. Keep those 5 characters, then the guard.
    injected := substr(def, 1, mark + rel + 3) || E'\n' || block || substr(def, mark + rel + 4);
    IF injected = def OR injected !~ 'subject_active_guard' THEN
      RAISE EXCEPTION 'subject_active guard did not inject %', r.oid::regprocedure;
    END IF;
    EXECUTE injected;
  END LOOP;
END
$subject_active_inject$;

-- ensure_company_for_actor creates the company before has_rank when p_create
-- is true. The injected guard raises first. The email used for the founder
-- ACL comes from actor_email(), which is null when the subject is inactive.
DO $ensure_company_actor_email$
DECLARE
  def text;
  prior text := $p$caller_email text := NULLIF(lower(trim(auth.jwt() ->> 'email')), '');$p$;
BEGIN
  def := pg_get_functiondef('bootstrap_os.ensure_company_for_actor(text, text, boolean)'::regprocedure);
  IF strpos(def, prior) = 0 THEN
    RAISE EXCEPTION 'ensure_company_for_actor caller_email assignment was not the 20261112 text';
  END IF;
  def := replace(def, prior, 'caller_email text := bootstrap_os.actor_email();');
  IF def !~ 'subject_active_guard' OR def !~ 'not_authorized' THEN
    RAISE EXCEPTION 'ensure_company_for_actor lost the subject guard';
  END IF;
  EXECUTE def;
END
$ensure_company_actor_email$;
