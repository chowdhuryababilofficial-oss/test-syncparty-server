-- Read-only post-migration verification for the six additive episode/progress columns.
SELECT column_name, data_type, is_nullable, column_default
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name = 'scrapbook_entries'
  AND column_name IN (
    'episode_metadata_provider',
    'episode_metadata_id',
    'episode_numbering_system',
    'absolute_episode_number',
    'media_position_sec',
    'media_duration_sec'
  )
ORDER BY column_name;

DO $$
DECLARE
  v_expected integer := 6;
  v_actual integer;
BEGIN
  SELECT count(*) INTO v_actual
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'scrapbook_entries'
    AND column_name IN (
      'episode_metadata_provider',
      'episode_metadata_id',
      'episode_numbering_system',
      'absolute_episode_number',
      'media_position_sec',
      'media_duration_sec'
    );
  IF v_actual <> v_expected THEN
    RAISE EXCEPTION 'Episode identity migration incomplete: found % of % required columns', v_actual, v_expected;
  END IF;
END
$$;
