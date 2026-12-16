-- SyncParty legacy shared Highlight logical-group operations.
-- Additive function-only migration: preserves all existing Highlight rows and data.
-- Apply only after backup, migration-state review, and a tested maintenance window.

DO $$
BEGIN
  IF to_regclass('public.scrapbook_highlights') IS NULL
     OR to_regclass('public.scrapbook_highlight_removal_requests') IS NULL
     OR to_regclass('public.relations') IS NULL THEN
    RAISE EXCEPTION 'Required SyncParty Highlight/relationship tables are missing';
  END IF;
END
$$;

-- Update every physical mirror belonging to one logical shared Highlight.
-- All mirror timestamps must match the caller's observed version (CAS), so a
-- partial/stale edit can never overwrite a newer copy.
CREATE OR REPLACE FUNCTION public.sp_edit_shared_highlight_logical(
  p_highlight_id text,
  p_user_id text,
  p_expected_updated_at bigint,
  p_data jsonb,
  p_updated_at bigint
) RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_request_id text;
  v_relation_id text;
  v_rows integer := 0;
BEGIN
  SELECT h.request_id, h.relation_id
    INTO v_request_id, v_relation_id
    FROM public.scrapbook_highlights h
   WHERE h.id = p_highlight_id
     AND h.scope = 'shared'
     AND h.deleted_at IS NULL;
  IF v_request_id IS NULL OR v_relation_id IS NULL THEN RETURN false; END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.relations r
     WHERE r.id = v_relation_id
       AND (r.user1_id = p_user_id OR r.user2_id = p_user_id)
  ) THEN RETURN false; END IF;

  PERFORM h.id
    FROM public.scrapbook_highlights h
   WHERE h.scope = 'shared'
     AND h.relation_id = v_relation_id
     AND h.request_id = v_request_id
     AND h.deleted_at IS NULL
   ORDER BY h.id
   FOR UPDATE;

  IF NOT EXISTS (
    SELECT 1 FROM public.scrapbook_highlights h
     WHERE h.scope = 'shared'
       AND h.relation_id = v_relation_id
       AND h.request_id = v_request_id
       AND h.deleted_at IS NULL
  ) OR EXISTS (
    SELECT 1 FROM public.scrapbook_highlights h
     WHERE h.scope = 'shared'
       AND h.relation_id = v_relation_id
       AND h.request_id = v_request_id
       AND h.deleted_at IS NULL
       AND h.updated_at IS DISTINCT FROM p_expected_updated_at
  ) THEN RETURN false; END IF;

  UPDATE public.scrapbook_highlights
     SET data = p_data,
         updated_at = p_updated_at
   WHERE scope = 'shared'
     AND relation_id = v_relation_id
     AND request_id = v_request_id
     AND deleted_at IS NULL;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows > 0;
END;
$$;
REVOKE ALL ON FUNCTION public.sp_edit_shared_highlight_logical(text,text,bigint,jsonb,bigint) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sp_edit_shared_highlight_logical(text,text,bigint,jsonb,bigint) TO service_role;

-- Create a removal request for every physical mirror in one transaction. The
-- logical group lock serializes concurrent requests aimed at either mirror.
CREATE OR REPLACE FUNCTION public.sp_request_shared_highlight_removal_logical(
  p_highlight_id text,
  p_user_id text,
  p_at bigint
) RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_request_id text;
  v_relation_id text;
  v_recipient_id text;
  v_group_count integer := 0;
  v_rows integer := 0;
BEGIN
  SELECT h.request_id, h.relation_id
    INTO v_request_id, v_relation_id
    FROM public.scrapbook_highlights h
   WHERE h.id = p_highlight_id
     AND h.scope = 'shared'
     AND h.deleted_at IS NULL;
  IF v_request_id IS NULL OR v_relation_id IS NULL THEN RETURN false; END IF;

  SELECT CASE WHEN r.user1_id = p_user_id THEN r.user2_id ELSE r.user1_id END
    INTO v_recipient_id
    FROM public.relations r
   WHERE r.id = v_relation_id
     AND (r.user1_id = p_user_id OR r.user2_id = p_user_id);
  IF v_recipient_id IS NULL THEN RETURN false; END IF;

  PERFORM h.id
    FROM public.scrapbook_highlights h
   WHERE h.scope = 'shared'
     AND h.relation_id = v_relation_id
     AND h.request_id = v_request_id
     AND h.deleted_at IS NULL
   ORDER BY h.id
   FOR UPDATE;
  SELECT count(*) INTO v_group_count
    FROM public.scrapbook_highlights h
   WHERE h.scope = 'shared'
     AND h.relation_id = v_relation_id
     AND h.request_id = v_request_id
     AND h.deleted_at IS NULL;
  IF v_group_count = 0 THEN RETURN false; END IF;

  IF EXISTS (
    SELECT 1
      FROM public.scrapbook_highlight_removal_requests rr
      JOIN public.scrapbook_highlights h ON h.id = rr.highlight_id
     WHERE h.scope = 'shared'
       AND h.relation_id = v_relation_id
       AND h.request_id = v_request_id
       AND h.deleted_at IS NULL
       AND rr.status NOT IN ('cancelled','declined')
  ) THEN RETURN false; END IF;

  INSERT INTO public.scrapbook_highlight_removal_requests
    (highlight_id, requester_id, recipient_id, status, created_at, updated_at)
  SELECT h.id, p_user_id, v_recipient_id, 'pending', p_at, p_at
    FROM public.scrapbook_highlights h
   WHERE h.scope = 'shared'
     AND h.relation_id = v_relation_id
     AND h.request_id = v_request_id
     AND h.deleted_at IS NULL
   ORDER BY h.id
  ON CONFLICT (highlight_id) DO UPDATE
    SET requester_id = EXCLUDED.requester_id,
        recipient_id = EXCLUDED.recipient_id,
        status = 'pending',
        created_at = EXCLUDED.created_at,
        updated_at = EXCLUDED.updated_at
    WHERE public.scrapbook_highlight_removal_requests.status IN ('cancelled','declined');
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> v_group_count THEN
    RAISE EXCEPTION 'Could not create a complete logical Highlight removal request';
  END IF;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.sp_request_shared_highlight_removal_logical(text,text,bigint) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sp_request_shared_highlight_removal_logical(text,text,bigint) TO service_role;

-- Approval is one logical operation: all active mirror rows are soft-deleted
-- and every matching pending request is approved in the same transaction.
CREATE OR REPLACE FUNCTION public.sp_approve_shared_highlight_removal(
  p_highlight_id text,
  p_user_id text
) RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_request_id text;
  v_relation_id text;
  v_requester_id text;
  v_recipient_id text;
  v_now bigint := floor(extract(epoch from clock_timestamp()) * 1000)::bigint;
  v_rows integer := 0;
BEGIN
  SELECT h.request_id, h.relation_id, rr.requester_id, rr.recipient_id
    INTO v_request_id, v_relation_id, v_requester_id, v_recipient_id
    FROM public.scrapbook_highlight_removal_requests rr
    JOIN public.scrapbook_highlights h ON h.id = rr.highlight_id
   WHERE rr.highlight_id = p_highlight_id
     AND rr.recipient_id = p_user_id
     AND rr.status = 'pending'
     AND h.scope = 'shared'
     AND h.deleted_at IS NULL
   FOR UPDATE OF rr, h;
  IF v_request_id IS NULL OR v_relation_id IS NULL THEN RETURN false; END IF;

  IF v_recipient_id <> p_user_id OR NOT EXISTS (
    SELECT 1 FROM public.relations r
     WHERE r.id = v_relation_id
       AND ((r.user1_id = v_requester_id AND r.user2_id = v_recipient_id)
         OR (r.user2_id = v_requester_id AND r.user1_id = v_recipient_id))
  ) THEN RETURN false; END IF;

  PERFORM h.id
    FROM public.scrapbook_highlights h
   WHERE h.scope = 'shared'
     AND h.relation_id = v_relation_id
     AND h.request_id = v_request_id
     AND h.deleted_at IS NULL
   ORDER BY h.id
   FOR UPDATE;

  UPDATE public.scrapbook_highlight_removal_requests rr
     SET status = 'approved', updated_at = v_now
   WHERE rr.highlight_id IN (
     SELECT h.id FROM public.scrapbook_highlights h
      WHERE h.scope = 'shared'
        AND h.relation_id = v_relation_id
        AND h.request_id = v_request_id
        AND h.deleted_at IS NULL
   )
     AND rr.requester_id = v_requester_id
     AND rr.recipient_id = v_recipient_id
     AND rr.status = 'pending';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN RETURN false; END IF;

  UPDATE public.scrapbook_highlights
     SET deleted_at = v_now, updated_at = v_now
   WHERE scope = 'shared'
     AND relation_id = v_relation_id
     AND request_id = v_request_id
     AND deleted_at IS NULL;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN RAISE EXCEPTION 'Shared Highlight logical group is no longer available'; END IF;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.sp_approve_shared_highlight_removal(text,text) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sp_approve_shared_highlight_removal(text,text) TO service_role;
