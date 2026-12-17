-- Read-only post-migration validator for the three logical shared-Highlight RPCs.
WITH expected(name, signature) AS (
  VALUES
    ('sp_edit_shared_highlight_logical', 'p_highlight_id text, p_user_id text, p_expected_updated_at bigint, p_data jsonb, p_updated_at bigint'),
    ('sp_request_shared_highlight_removal_logical', 'p_highlight_id text, p_user_id text, p_at bigint'),
    ('sp_approve_shared_highlight_removal', 'p_highlight_id text, p_user_id text')
), actual AS (
  SELECT p.proname,
         pg_get_function_identity_arguments(p.oid) AS identity_args,
         p.prosecdef AS security_definer,
         has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_can_execute,
         has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated_can_execute,
         has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role_can_execute
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
)
SELECT e.name,
       a.identity_args,
       a.security_definer,
       a.anon_can_execute,
       a.authenticated_can_execute,
       a.service_role_can_execute,
       (a.proname IS NOT NULL
        AND NOT a.security_definer
        AND NOT a.anon_can_execute
        AND NOT a.authenticated_can_execute
        AND a.service_role_can_execute) AS valid
  FROM expected e
  LEFT JOIN actual a
    ON a.proname = e.name
   AND a.identity_args = e.signature;

DO $$
DECLARE
  v_valid integer;
BEGIN
  SELECT count(*) INTO v_valid
    FROM (
      SELECT p.proname
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN (
           'sp_edit_shared_highlight_logical',
           'sp_request_shared_highlight_removal_logical',
           'sp_approve_shared_highlight_removal'
         )
         AND NOT p.prosecdef
         AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
         AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')
         AND has_function_privilege('service_role', p.oid, 'EXECUTE')
    ) verified;
  IF v_valid <> 3 THEN
    RAISE EXCEPTION 'Logical Highlight RPC validation failed: % of 3 functions have the expected security/grants', v_valid;
  END IF;
END
$$;
