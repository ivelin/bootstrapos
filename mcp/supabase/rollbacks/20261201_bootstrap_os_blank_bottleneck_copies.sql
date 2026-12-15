-- Restores kill line and next step captured by 20261201 only while that field is still blank.
-- Not part of the forward stream. Idempotent: a second run writes the same priors.
-- The backup rows stay, so a later forward run does not replace the original capture.
-- search_path is pinned. No GRANT to anon. RLS on ideas is unchanged.
-- ideas_audit_write is disabled only for this write, then enabled again
-- in the same transaction, including when the write errors.

CREATE OR REPLACE FUNCTION bootstrap_os.restore_bottleneck_copies(p_slugs text[])
RETURNS integer
LANGUAGE plpgsql
SET search_path = bootstrap_os, pg_catalog
AS $fn$
DECLARE
  idea record;
  saved record;
  arr jsonb;
  elem jsonb;
  i integer;
  n integer;
  init_id text;
  changed boolean;
  elem_changed boolean;
  new_arr jsonb;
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
  IF to_regclass('bootstrap_os.bottleneck_copy_reseed_backup') IS NULL THEN
    RETURN 0;
  END IF;

  BEGIN
  ALTER TABLE bootstrap_os.ideas DISABLE TRIGGER ideas_audit_write;

  FOR idea IN
    SELECT ideas.id, ideas.scoreboard
    FROM bootstrap_os.ideas AS ideas
    JOIN bootstrap_os.companies AS companies ON companies.id = ideas.company_id
    WHERE companies.slug = ANY (p_slugs)
      AND jsonb_typeof(ideas.scoreboard -> 'initiatives') = 'array'
  LOOP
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
      init_id := coalesce(nullif(elem ->> 'id', ''), 'idx-' || i::text);
      SELECT prior_kill_line, prior_next, blanked_kill, blanked_next
        INTO saved
      FROM bootstrap_os.bottleneck_copy_reseed_backup
      WHERE idea_id = idea.id AND initiative_id = init_id;
      elem_changed := false;
      IF FOUND THEN
        IF saved.blanked_kill AND coalesce(elem ->> 'killLine', '') = '' THEN
          elem := jsonb_set(elem, '{killLine}', to_jsonb(coalesce(saved.prior_kill_line, '')), true);
          elem_changed := true;
        END IF;
        IF saved.blanked_next AND coalesce(elem ->> 'next', '') = '' THEN
          elem := jsonb_set(elem, '{next}', to_jsonb(coalesce(saved.prior_next, '')), true);
          elem_changed := true;
        END IF;
        IF elem_changed THEN
          changed := true;
          touched := touched + 1;
        END IF;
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

REVOKE ALL ON FUNCTION bootstrap_os.restore_bottleneck_copies(text[]) FROM PUBLIC, anon, authenticated;

SELECT bootstrap_os.restore_bottleneck_copies(
  ARRAY['aji', 'scalewords', 'veritas-hr-tech', 'healthshield', 'damo-achaiyan']::text[]
);
