-- Read-only post-migration verification for the six additive episode/progress columns.
WITH expected(column_name, data_type, is_nullable) AS (
  VALUES
    ('episode_metadata_provider', 'text', 'NO'),
    ('episode_metadata_id', 'text', 'NO'),
    ('episode_numbering_system', 'text', 'NO'),
    ('absolute_episode_number', 'integer', 'YES'),
    ('media_position_sec', 'bigint', 'YES'),
    ('media_duration_sec', 'bigint', 'YES')
)
SELECT e.column_name,
       c.data_type,
       c.is_nullable,
       c.column_default,
       (c.column_name IS NOT NULL
        AND c.data_type = e.data_type
        AND c.is_nullable = e.is_nullable) AS valid
  FROM expected e
  LEFT JOIN information_schema.columns c
    ON c.table_schema = 'public'
   AND c.table_name = 'scrapbook_entries'
   AND c.column_name = e.column_name
 ORDER BY e.column_name;

DO $$
DECLARE
  v_valid integer;
BEGIN
  SELECT count(*) INTO v_valid
    FROM information_schema.columns c
   WHERE c.table_schema = 'public'
     AND c.table_name = 'scrapbook_entries'
     AND (
       (c.column_name = 'episode_metadata_provider' AND c.data_type = 'text' AND c.is_nullable = 'NO') OR
       (c.column_name = 'episode_metadata_id' AND c.data_type = 'text' AND c.is_nullable = 'NO') OR
       (c.column_name = 'episode_numbering_system' AND c.data_type = 'text' AND c.is_nullable = 'NO') OR
       (c.column_name = 'absolute_episode_number' AND c.data_type = 'integer' AND c.is_nullable = 'YES') OR
       (c.column_name = 'media_position_sec' AND c.data_type = 'bigint' AND c.is_nullable = 'YES') OR
       (c.column_name = 'media_duration_sec' AND c.data_type = 'bigint' AND c.is_nullable = 'YES')
     );
  IF v_valid <> 6 THEN
    RAISE EXCEPTION 'Episode identity migration invalid: only % of 6 columns have the expected type/nullability', v_valid;
  END IF;
END
$$;
