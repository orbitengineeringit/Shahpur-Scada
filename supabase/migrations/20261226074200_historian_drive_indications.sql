-- An indication belongs to one received packet, independently of the raw
-- numeric feedback. Only the qualified recycle input needs extra evidence.
ALTER TABLE public.historian_logs
  ADD COLUMN IF NOT EXISTS drive_status text,
  ADD COLUMN IF NOT EXISTS plc_run_input smallint;

ALTER TABLE public.historian_logs ADD CONSTRAINT historian_drive_indication_check
  CHECK ((drive_status IS NULL OR (section = 'wtp' AND drive_status IN ('ON','OFF','TRIP')))
    AND (plc_run_input IS NULL OR (plc_run_input = 1 AND drive_status IS NOT NULL
      AND tag_id IN ('WTP-RECYCLE_PUMP01_TRIP_FB','WTP-RECYCLE_PUMP02_TRIP_FB')
      AND ((value = 0 AND drive_status = 'ON') OR (value = 1 AND drive_status = 'TRIP')))))
  NOT VALID;
COMMENT ON COLUMN public.historian_logs.drive_status IS
  'HMI indication from the same packet. On TRIP row for recycle pumps and blower, RUN row for other WTP drives.';
COMMENT ON COLUMN public.historian_logs.plc_run_input IS
  'Qualified recycle RUN input from a padded packet. Not measured runtime.';

CREATE OR REPLACE FUNCTION public.ingest_telemetry(readings jsonb)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE saved integer;
BEGIN
  INSERT INTO public.telemetry_latest (tag_id,section,value,quality,received_at,mqtt_topic)
  SELECT r.tag_id,r.section,r.value,r.quality,r.received_at,r.mqtt_topic
  FROM jsonb_to_recordset(readings) AS r(tag_id text,section text,value double precision,quality text,received_at timestamptz,mqtt_topic text)
  JOIN public.tag_config c ON c.tag_id=r.tag_id AND c.section::text=r.section AND c.is_active
  WHERE r.received_at BETWEEN now()-interval '2 minutes' AND now()+interval '10 seconds'
  ON CONFLICT (tag_id) DO UPDATE SET
    value=excluded.value,quality=excluded.quality,received_at=excluded.received_at,mqtt_topic=excluded.mqtt_topic
  WHERE excluded.received_at > telemetry_latest.received_at;

  INSERT INTO public.historian_logs
    (tag_config_id,tag_id,section,value,timestamp,received_at,source,mqtt_topic,drive_status,plc_run_input,snapshot_key)
  SELECT c.id,r.tag_id,r.section::public.tag_section,r.value,
    to_timestamp(floor(extract(epoch FROM r.received_at)/300)*300),r.received_at,
    'backend:5min',r.mqtt_topic,r.drive_status,r.plc_run_input,
    r.section||':'||r.tag_id||':'||to_char(to_timestamp(floor(extract(epoch FROM r.received_at)/300)*300) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  FROM jsonb_to_recordset(readings) AS r(tag_id text,section text,value double precision,quality text,received_at timestamptz,mqtt_topic text,
    drive_status text,plc_run_input smallint)
  JOIN public.tag_config c ON c.tag_id=r.tag_id AND c.section::text=r.section AND c.is_active
  WHERE r.quality='good' AND r.value IS NOT NULL
    AND r.received_at BETWEEN now()-interval '2 minutes' AND now()+interval '10 seconds'
  ON CONFLICT (snapshot_key) DO UPDATE SET
    value=excluded.value,received_at=excluded.received_at,mqtt_topic=excluded.mqtt_topic,
    drive_status=excluded.drive_status,plc_run_input=excluded.plc_run_input
  WHERE historian_logs.received_at IS NULL OR excluded.received_at > historian_logs.received_at;
  GET DIAGNOSTICS saved = ROW_COUNT;
  RETURN saved;
END $$;
REVOKE ALL ON FUNCTION public.ingest_telemetry(jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.ingest_telemetry(jsonb) TO service_role;

-- Preserve old record bytes, including existing nulls, for signed-off backups.
CREATE OR REPLACE FUNCTION public.historian_archive_record(record_json jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = '' AS $$
  SELECT CASE WHEN record_json->>'drive_status' IS NULL AND record_json->>'plc_run_input' IS NULL
    THEN record_json - 'drive_status' - 'plc_run_input' ELSE record_json END;
$$;
REVOKE ALL ON FUNCTION public.historian_archive_record(jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.historian_archive_record(jsonb) TO service_role;

-- Server-only source for the Sheets API backup. Keep all three datasets on
-- one PostgreSQL statement snapshot and retain the original JSON records.
CREATE OR REPLACE FUNCTION public.historian_backup_snapshot(window_start timestamptz)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = ''
SET timezone = 'UTC'
AS $$
  SELECT jsonb_build_object(
    'historian_logs', COALESCE((
      SELECT jsonb_agg(public.historian_archive_record(to_jsonb(h))::text ORDER BY h."timestamp", h.id)
      FROM public.historian_logs h
      WHERE h."timestamp" >= window_start AND h."timestamp" < window_start + interval '5 minutes'
    ), '[]'::jsonb),
    'alarms', COALESCE((
      SELECT jsonb_agg(to_jsonb(a)::text ORDER BY a.created_at, a.id)
      FROM public.alarms a
      WHERE a.created_at >= window_start AND a.created_at < window_start + interval '5 minutes'
    ), '[]'::jsonb),
    'historian_aggregates', COALESCE((
      SELECT jsonb_agg(to_jsonb(a)::text ORDER BY a.bucket_start, a.id)
      FROM public.historian_aggregates a
      WHERE extract(epoch FROM window_start)::bigint % 3600 = 0
        AND a.bucket_start = window_start - interval '1 hour'
    ), '[]'::jsonb)
  )
  WHERE extract(epoch FROM window_start) % 300 = 0
    AND window_start + interval '15 minutes' <= now();
$$;

REVOKE ALL ON FUNCTION public.historian_backup_snapshot(timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.historian_backup_snapshot(timestamptz) TO service_role;

-- The legacy pull worker has different installed versions. Change only the two
-- projections used to calculate and serve the identical archive bytes.
DO $migration$
DECLARE
  fn regprocedure := to_regprocedure('public.historian_archive_page(text,text,timestamptz,timestamptz,timestamptz,uuid,integer,boolean)');
  ddl text;
BEGIN
  IF fn IS NOT NULL THEN
    ddl := pg_get_functiondef(fn);
    IF array_length(string_to_array(ddl,'to_jsonb(src)::text'),1) <> 3 THEN
      RAISE EXCEPTION 'Review archive page projections before installing';
    END IF;
    EXECUTE replace(ddl,'to_jsonb(src)::text','public.historian_archive_record(to_jsonb(src))::text');
  END IF;
END $migration$;
NOTIFY pgrst, 'reload schema';
