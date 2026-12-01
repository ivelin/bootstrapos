-- Read-only. Lists every function, table, and policy granted to authenticated
-- and classifies it. Run on staging. Does not write. Does not read row data.
--
-- bootstrap_os-covered: a bootstrap object whose definition calls the subject
-- guard or an actor_* / is_member / has_role / has_rank helper.
-- bootstrap_os-uncovered: a bootstrap object granted to authenticated without that.
-- other: everything else granted to authenticated (pirin-ai and auth).
--
-- Bootstrap means schema bootstrap_os, or a public name that starts with
-- bootstrap_ or is create_company_self_serve.

WITH guard AS (
  SELECT '(current_subject_active|subject_active|actor_email|actor_sub|actor_principal|resolved_actor_email|resolved_actor_sub|is_member|has_role|has_rank)\s*\('::text AS pat
),
funcs AS (
  SELECT
    'function'::text AS kind,
    n.nspname AS schema_name,
    p.proname AS object_name,
    pg_get_function_identity_arguments(p.oid) AS detail,
    CASE
      WHEN n.nspname = 'bootstrap_os'
        OR (n.nspname = 'public' AND (p.proname LIKE 'bootstrap\_%' OR p.proname = 'create_company_self_serve'))
      THEN CASE
        WHEN pg_get_functiondef(p.oid) ~* (SELECT pat FROM guard) OR p.prosrc ~* (SELECT pat FROM guard)
        THEN 'bootstrap_os-covered'
        ELSE 'bootstrap_os-uncovered'
      END
      ELSE 'other'
    END AS classification
  FROM pg_proc AS p
  JOIN pg_namespace AS n ON n.oid = p.pronamespace
  WHERE has_function_privilege('authenticated', p.oid, 'EXECUTE')
    AND n.nspname NOT IN ('pg_catalog', 'information_schema')
    AND p.prokind = 'f'
),
tables AS (
  SELECT
    'table'::text AS kind,
    n.nspname AS schema_name,
    c.relname AS object_name,
    'rls=' || c.relrowsecurity::text AS detail,
    CASE
      WHEN n.nspname = 'bootstrap_os'
        OR (n.nspname = 'public' AND c.relname LIKE 'bootstrap\_%')
      THEN CASE
        WHEN c.relrowsecurity
          AND NOT EXISTS (
            SELECT 1
            FROM pg_policy AS pol
            WHERE pol.polrelid = c.oid
              AND (
                pol.polroles = '{}'::oid[]
                OR EXISTS (
                  SELECT 1 FROM pg_roles AS r
                  WHERE r.oid = ANY (pol.polroles) AND r.rolname = 'authenticated'
                )
              )
              AND COALESCE(pg_get_expr(pol.polqual, pol.polrelid), '') !~* (SELECT pat FROM guard)
              AND COALESCE(pg_get_expr(pol.polwithcheck, pol.polrelid), '') !~* (SELECT pat FROM guard)
          )
        THEN 'bootstrap_os-covered'
        ELSE 'bootstrap_os-uncovered'
      END
      ELSE 'other'
    END AS classification
  FROM pg_class AS c
  JOIN pg_namespace AS n ON n.oid = c.relnamespace
  WHERE c.relkind = 'r'
    AND n.nspname NOT IN ('pg_catalog', 'information_schema')
    AND (
      has_table_privilege('authenticated', c.oid, 'SELECT')
      OR has_table_privilege('authenticated', c.oid, 'INSERT')
      OR has_table_privilege('authenticated', c.oid, 'UPDATE')
      OR has_table_privilege('authenticated', c.oid, 'DELETE')
    )
),
policies AS (
  SELECT
    'policy'::text AS kind,
    n.nspname AS schema_name,
    pol.polname AS object_name,
    n.nspname || '.' || c.relname AS detail,
    CASE
      WHEN n.nspname = 'bootstrap_os'
        OR (n.nspname = 'public' AND c.relname LIKE 'bootstrap\_%')
      THEN CASE
        WHEN COALESCE(pg_get_expr(pol.polqual, pol.polrelid), '') ~* (SELECT pat FROM guard)
          OR COALESCE(pg_get_expr(pol.polwithcheck, pol.polrelid), '') ~* (SELECT pat FROM guard)
        THEN 'bootstrap_os-covered'
        ELSE 'bootstrap_os-uncovered'
      END
      ELSE 'other'
    END AS classification
  FROM pg_policy AS pol
  JOIN pg_class AS c ON c.oid = pol.polrelid
  JOIN pg_namespace AS n ON n.oid = c.relnamespace
  WHERE pol.polroles = '{}'::oid[]
     OR EXISTS (
       SELECT 1 FROM pg_roles AS r
       WHERE r.oid = ANY (pol.polroles) AND r.rolname = 'authenticated'
     )
)
SELECT kind, schema_name, object_name, detail, classification
FROM (
  SELECT * FROM funcs
  UNION ALL
  SELECT * FROM tables
  UNION ALL
  SELECT * FROM policies
) AS classified
ORDER BY classification, kind, schema_name, object_name, detail;
