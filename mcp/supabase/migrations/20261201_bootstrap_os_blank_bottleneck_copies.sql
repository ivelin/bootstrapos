-- Blank kill line and next step only where they are an exact copy of the
-- bottleneck sentence, for the five named companies. Premise stays.
-- A different founder sentence is left in place.
-- Prior values are captured in bootstrap_os.bottleneck_copy_reseed_backup
-- before the first blank. A second run is a no-op.
-- search_path is pinned. No GRANT to anon. RLS on ideas is unchanged.
-- ideas_audit_write calls require_actor() and enqueues a board notification.
-- The table owner disables that trigger for the write, then enables it again
-- in the same transaction, including when the write errors. No superuser GUC.
-- ideas_keep_breaker_state stays enabled. It returns NEW unchanged when
-- current_user owns public.bootstrap_os_check_breakers, and this UPDATE
-- does not touch breaker_state or shape_up_nudges.
-- Do not apply from a PR cloud agent. Do not migrate or live-probe production.

CREATE TABLE IF NOT EXISTS bootstrap_os.bottleneck_copy_reseed_backup (
  idea_id uuid NOT NULL,
  initiative_id text NOT NULL,
  company_slug text NOT NULL,
  prior_kill_line text,
  prior_next text,
  blanked_kill boolean NOT NULL,
  blanked_next boolean NOT NULL,
  captured_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (idea_id, initiative_id)
);

ALTER TABLE bootstrap_os.bottleneck_copy_reseed_backup ENABLE ROW LEVEL SECURITY;
ALTER TABLE bootstrap_os.bottleneck_copy_reseed_backup FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE bootstrap_os.bottleneck_copy_reseed_backup FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION bootstrap_os.blank_bottleneck_copies(p_slugs text[])
RETURNS integer
LANGUAGE plpgsql
SET search_path = bootstrap_os, pg_catalog
AS $fn$
DECLARE
  idea record;
  arr jsonb;
  elem jsonb;
  i integer;
  n integer;
  premise text;
  kind text;
  kill_line text;
  next_step text;
  bottleneck text;
  blank_kill boolean;
  blank_next boolean;
  changed boolean;
  new_arr jsonb;
  init_id text;
  touched integer := 0;
BEGIN
  -- subject_active_guard
  IF auth.uid() IS NOT NULL THEN
    IF NOT bootstrap_os.current_subject_active() THEN
      RAISE EXCEPTION 'not_authorized' USING ERRCODE = '28000';
    END IF;
  END IF;

  IF p_slugs IS NULL OR cardinality(p_slugs) = 0 THEN
    RETURN 0;
  END IF;

  BEGIN
  ALTER TABLE bootstrap_os.ideas DISABLE TRIGGER ideas_audit_write;

  FOR idea IN
    SELECT ideas.id, ideas.scoreboard, companies.slug
    FROM bootstrap_os.ideas AS ideas
    JOIN bootstrap_os.companies AS companies ON companies.id = ideas.company_id
    WHERE companies.slug = ANY (p_slugs)
      AND jsonb_typeof(ideas.scoreboard -> 'initiatives') = 'array'
  LOOP
    bottleneck := coalesce(idea.scoreboard ->> 'constraint_this_week', '');
    arr := idea.scoreboard -> 'initiatives';
    n := jsonb_array_length(arr);
    new_arr := '[]'::jsonb;
    changed := false;
    FOR i IN 0 .. n - 1 LOOP
      elem := arr -> i;
      IF jsonb_typeof(elem) IS DISTINCT FROM 'object' THEN
        new_arr := new_arr || jsonb_build_array(elem);
        CONTINUE;
      END IF;
      kind := coalesce(elem ->> 'kind', '');
      premise := coalesce(elem ->> 'premise', '');
      kill_line := coalesce(elem ->> 'killLine', '');
      next_step := coalesce(elem ->> 'next', '');
      blank_kill := false;
      blank_next := false;
      IF kind = 'customer_check' THEN
        IF kill_line <> '' AND (
          (premise <> '' AND kill_line = premise)
          OR (bottleneck <> '' AND kill_line = bottleneck)
        ) THEN
          blank_kill := true;
        END IF;
        IF next_step <> '' AND (
          (premise <> '' AND next_step = premise)
          OR (bottleneck <> '' AND next_step = bottleneck)
        ) THEN
          blank_next := true;
        END IF;
      END IF;
      IF blank_kill OR blank_next THEN
        init_id := coalesce(nullif(elem ->> 'id', ''), 'idx-' || i::text);
        INSERT INTO bootstrap_os.bottleneck_copy_reseed_backup (
          idea_id, initiative_id, company_slug, prior_kill_line, prior_next, blanked_kill, blanked_next
        ) VALUES (
          idea.id, init_id, idea.slug, kill_line, next_step, blank_kill, blank_next
        )
        ON CONFLICT (idea_id, initiative_id) DO UPDATE
          SET blanked_kill = bootstrap_os.bottleneck_copy_reseed_backup.blanked_kill OR EXCLUDED.blanked_kill,
              blanked_next = bootstrap_os.bottleneck_copy_reseed_backup.blanked_next OR EXCLUDED.blanked_next
          WHERE (NOT bootstrap_os.bottleneck_copy_reseed_backup.blanked_kill AND EXCLUDED.blanked_kill)
             OR (NOT bootstrap_os.bottleneck_copy_reseed_backup.blanked_next AND EXCLUDED.blanked_next);
        IF blank_kill THEN
          elem := jsonb_set(elem, '{killLine}', to_jsonb(''::text), true);
        END IF;
        IF blank_next THEN
          elem := jsonb_set(elem, '{next}', to_jsonb(''::text), true);
        END IF;
        changed := true;
        touched := touched + 1;
      END IF;
      new_arr := new_arr || jsonb_build_array(elem);
    END LOOP;
    IF changed THEN
      UPDATE bootstrap_os.ideas
      SET scoreboard = jsonb_set(ideas.scoreboard, '{initiatives}', new_arr, true)
      WHERE ideas.id = idea.id;
    END IF;
  END LOOP;

  ALTER TABLE bootstrap_os.ideas ENABLE TRIGGER ideas_audit_write;
  EXCEPTION
    WHEN OTHERS THEN
      ALTER TABLE bootstrap_os.ideas ENABLE TRIGGER ideas_audit_write;
      RAISE;
  END;

  RETURN touched;
END;
$fn$;

REVOKE ALL ON FUNCTION bootstrap_os.blank_bottleneck_copies(text[]) FROM PUBLIC, anon, authenticated;

SELECT bootstrap_os.blank_bottleneck_copies(
  ARRAY['aji', 'scalewords', 'veritas-hr-tech', 'healthshield', 'damo-achaiyan']::text[]
);
