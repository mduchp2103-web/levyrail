-- Custom SQL migration file, put your code below! ---- LEV-010 slice L4a (ADR-010 §2.4 point 1, §2.5): when a reader stops at the marker, the event
-- it records carries the system's own reason `content_erased`. That fixed word is not content,
-- and the receipt shows it; the write guard of 0065 leaves exactly that value as it is. A
-- customer who sends the same word stores nothing of their own by it. Everything else as 0065.
CREATE OR REPLACE FUNCTION erasure_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  row_json jsonb;
  patch jsonb := '{}'::jsonb;
  col text;
  i integer;
BEGIN
  IF public.erasure_pass(NEW.org_id) IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_ARGV[0] = 'refuse' THEN
    RAISE EXCEPTION 'content_erased: the content of this organization was erased; % takes no new row', TG_TABLE_NAME
      USING ERRCODE = 'LRE01';
  END IF;
  IF TG_ARGV[0] IS DISTINCT FROM 'tombstone' OR TG_NARGS < 2 THEN
    RAISE EXCEPTION 'erasure guard: % has no mode or no column', TG_TABLE_NAME USING ERRCODE = 'internal_error';
  END IF;
  row_json := to_jsonb(NEW);
  FOR i IN 1 .. TG_NARGS - 1 LOOP
    col := TG_ARGV[i];
    IF NOT row_json ? col THEN
      RAISE EXCEPTION 'erasure guard: % has no column %', TG_TABLE_NAME, col USING ERRCODE = 'internal_error';
    END IF;
    IF jsonb_typeof(row_json -> col) <> 'null'
       AND (row_json -> col) IS DISTINCT FROM to_jsonb('content_erased'::text) THEN
      patch := patch || jsonb_build_object(col,
        CASE WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
                          WHERE a.attrelid = TG_RELID AND a.attname = col
                            AND a.atttypid = 'pg_catalog.jsonb'::regtype)
             THEN '{"erased":true}'::jsonb ELSE to_jsonb('erased'::text) END);
    END IF;
  END LOOP;
  RETURN jsonb_populate_record(NEW, patch);
END
$$;
