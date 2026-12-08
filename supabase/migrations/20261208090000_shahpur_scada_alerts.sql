CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;
CREATE EXTENSION IF NOT EXISTS supabase_vault;

-- Fixed station inventory. Evidence and evaluator state are written independently
-- so a monitor sweep cannot overwrite telemetry collected during its HTTP call.
CREATE TABLE public.scada_alert_state (
  station_id text PRIMARY KEY CHECK (station_id IN ('intake', 'wtp', 'oht1', 'oht2', 'site')),
  evidence jsonb NOT NULL DEFAULT '{"lastActiveAt":null,"readings":{}}'::jsonb,
  evaluator_state jsonb,
  recent_packets jsonb NOT NULL DEFAULT '[]'::jsonb,
  lease_token uuid,
  lease_expires_at timestamptz,
  last_finished_token uuid,
  delivery_slot bigint,
  retry_after timestamptz,
  digest_attempt_day date,
  delivery_test_attempt_at timestamptz,
  delivery_test_at timestamptz,
  last_request_id bigint
);
ALTER TABLE public.scada_alert_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.scada_alert_state FROM PUBLIC, anon, authenticated, service_role;
INSERT INTO public.scada_alert_state (station_id) VALUES ('intake'), ('wtp'), ('oht1'), ('oht2'), ('site');

-- Six recent collector runs are sufficient to see past two overlapping captures.
CREATE INDEX IF NOT EXISTS telemetry_ingest_runs_started_at_idx
  ON public.telemetry_ingest_runs (started_at DESC);

CREATE FUNCTION public.scada_alert_record_packet(
  p_station text, p_received_at timestamptz, p_readings jsonb, p_fingerprint text,
  p_all_zero boolean, p_run_id uuid, p_packet_key text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  packet_cutoff constant bigint := 1000;
  observation_gap constant bigint := 5 * 60000;
  offline_gap constant bigint := 15 * 60000;
  flap_window constant bigint := 2 * 60 * 60000;
  received bigint;
  previous bigint;
  saved jsonb;
  tag_readings jsonb;
  tag_history jsonb;
  receipts jsonb;
  gaps jsonb;
  reading record;
  station_prefix text;
  signature_since bigint;
  signature_count int;
  zero_since bigint;
  zero_count int;
BEGIN
  station_prefix := CASE p_station
    WHEN 'intake' THEN 'INT-' WHEN 'wtp' THEN 'WTP-'
    WHEN 'oht1' THEN 'OHT1-' WHEN 'oht2' THEN 'OHT2-'
  END;
  IF station_prefix IS NULL OR p_run_id IS NULL OR p_received_at IS NULL
    OR p_packet_key IS NULL OR p_packet_key !~ '^[0-9a-f]{64}$'
    OR (p_fingerprint IS NOT NULL AND p_fingerprint !~ '^[0-9a-f]{64}$')
    OR p_received_at NOT BETWEEN clock_timestamp() - interval '2 minutes' AND clock_timestamp() + interval '10 seconds'
    OR jsonb_typeof(p_readings) IS DISTINCT FROM 'object' OR p_readings = '{}'::jsonb THEN
    RETURN false;
  END IF;
  IF (SELECT count(*) FROM jsonb_object_keys(p_readings)) > 100
    OR EXISTS (SELECT 1 FROM jsonb_each(p_readings) r
      WHERE NOT starts_with(r.key, station_prefix) OR r.key !~ '^[A-Za-z0-9_-]{4,80}$'
        OR jsonb_typeof(r.value) NOT IN ('number', 'null')) THEN
    RETURN false;
  END IF;
  received := floor(extract(epoch FROM least(p_received_at, clock_timestamp())) * 1000)::bigint;

  SELECT evidence, recent_packets INTO saved, receipts FROM public.scada_alert_state
    WHERE station_id = p_station FOR UPDATE;
  previous := (saved->>'lastActiveAt')::bigint;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(receipts) r
    WHERE r->>'key' = p_packet_key AND r->>'run' <> p_run_id::text
      AND abs(received - (r->>'at')::bigint) < packet_cutoff) THEN
    RETURN false;
  END IF;

  tag_readings := saved->'readings';
  IF (SELECT count(DISTINCT key) FROM (
    SELECT jsonb_object_keys(tag_readings) AS key UNION ALL SELECT jsonb_object_keys(p_readings)
  ) tags) > 100 THEN
    RETURN false;
  END IF;
  FOR reading IN SELECT key, value FROM jsonb_each(p_readings) LOOP
    tag_history := coalesce(tag_readings->reading.key, '[]'::jsonb);
    IF coalesce((tag_history->-1->>'at')::bigint, 0) < received THEN
      IF jsonb_array_length(tag_history) >= 8 THEN
        tag_history := tag_history - 0;
      END IF;
      tag_history := tag_history || jsonb_build_object('at', received, 'value', reading.value);
      tag_readings := jsonb_set(tag_readings, ARRAY[reading.key], tag_history);
    END IF;
  END LOOP;

  IF previous IS NULL OR received > previous THEN
    saved := jsonb_set(saved, '{lastActiveAt}', to_jsonb(received));
    IF saved->>'firstLiveAt' IS NULL THEN
      saved := jsonb_set(saved, '{firstLiveAt}', to_jsonb(received));
    END IF;
    IF previous IS NOT NULL AND received - previous >= offline_gap THEN
      SELECT coalesce(jsonb_agg(gap ORDER BY last_seen), '[]'::jsonb) INTO gaps FROM (
        SELECT gap, (gap->>'to')::bigint AS last_seen
        FROM jsonb_array_elements(coalesce(saved->'recentGaps', '[]'::jsonb)) gap
        WHERE (gap->>'to')::bigint >= received - flap_window
        ORDER BY last_seen DESC LIMIT 5
      ) recent;
      saved := jsonb_set(saved, '{recentGaps}', gaps || jsonb_build_object('from', previous, 'to', received));
    END IF;
  END IF;

  -- Partial frames do not advance a full-frame fingerprint. A nonzero analog
  -- can disprove an all-zero condition even when that packet is partial.
  IF p_fingerprint IS NOT NULL AND received > coalesce((saved->>'frozenLastAt')::bigint, 0) THEN
    signature_since := received;
    signature_count := 1;
    IF saved->>'signature' = p_fingerprint AND received - (saved->>'frozenLastAt')::bigint <= observation_gap THEN
      signature_since := (saved->>'frozenSince')::bigint;
      signature_count := least((saved->>'frozenCount')::int + 1, 8);
    END IF;
    saved := saved || jsonb_build_object('signature', p_fingerprint, 'frozenLastAt', received,
      'frozenSince', signature_since, 'frozenCount', signature_count);
  END IF;
  IF p_all_zero IS NOT NULL AND received > coalesce((saved->>'allZeroLastAt')::bigint, 0) THEN
    zero_since := NULL;
    zero_count := 0;
    IF p_all_zero THEN
      zero_since := received;
      zero_count := 1;
      IF saved->>'allZeroSince' IS NOT NULL AND received - (saved->>'allZeroLastAt')::bigint <= observation_gap THEN
        zero_since := (saved->>'allZeroSince')::bigint;
        zero_count := least((saved->>'allZeroCount')::int + 1, 8);
      END IF;
    END IF;
    saved := saved || jsonb_build_object('allZeroLastAt', received, 'allZeroSince', zero_since, 'allZeroCount', zero_count,
      'seenNonzeroAnalog', NOT p_all_zero OR coalesce((saved->>'seenNonzeroAnalog')::boolean, false));
  END IF;

  SELECT coalesce(jsonb_agg(packet ORDER BY packet_at), '[]'::jsonb) INTO receipts FROM (
    SELECT packet, (packet->>'at')::bigint AS packet_at
    FROM jsonb_array_elements(receipts || jsonb_build_object('at', received, 'key', p_packet_key, 'run', p_run_id)) packet
    WHERE (packet->>'at')::bigint >= greatest(previous, received) - packet_cutoff
    ORDER BY packet_at DESC LIMIT 16
  ) recent;
  UPDATE public.scada_alert_state SET evidence = jsonb_set(saved, '{readings}', tag_readings), recent_packets = receipts
    WHERE station_id = p_station;
  RETURN true;
END $$;

CREATE FUNCTION public.scada_alert_snapshot() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  WITH stations AS (
    SELECT station_id, evidence, evaluator_state FROM public.scada_alert_state WHERE station_id <> 'site'
  ), needs_seed AS (
    SELECT station_id FROM stations WHERE evaluator_state IS NULL
  ), current_cache AS (
    SELECT t.*, CASE
      WHEN t.section = 'intake' THEN 'intake' WHEN t.section = 'wtp' THEN 'wtp'
      WHEN t.section = 'oht' AND starts_with(t.tag_id, 'OHT1-') THEN 'oht1'
      WHEN t.section = 'oht' AND starts_with(t.tag_id, 'OHT2-') THEN 'oht2'
    END AS station_id
    FROM public.telemetry_latest t
    WHERE EXISTS (SELECT 1 FROM needs_seed) AND t.received_at <= statement_timestamp()
  ), seeded AS (
    SELECT c.station_id, jsonb_build_object(
      'lastActiveAt', floor(extract(epoch FROM max(c.received_at)) * 1000)::bigint,
      'readings', jsonb_object_agg(c.tag_id, jsonb_build_object(
        'at', floor(extract(epoch FROM c.received_at) * 1000)::bigint,
        'value', CASE WHEN c.quality = 'good' AND c.value NOT IN ('NaN', 'Infinity', '-Infinity') THEN c.value END
      ))
    ) AS seed
    FROM current_cache c JOIN needs_seed s USING (station_id)
    GROUP BY c.station_id
  ), collector_runs AS (
    SELECT connected_at, status FROM public.telemetry_ingest_runs
    WHERE started_at >= statement_timestamp() - interval '4 minutes'
    ORDER BY started_at DESC LIMIT 6
  )
  SELECT jsonb_build_object(
    'evidence', jsonb_object_agg(s.station_id,
      s.evidence || jsonb_build_object('seed', coalesce(seed, '{"lastActiveAt":null,"readings":{}}'::jsonb))
        || CASE WHEN coalesce((s.evidence->>'frozenLastAt')::bigint, 0) < extract(epoch FROM statement_timestamp() - interval '5 minutes') * 1000
          THEN '{"frozenSince":null,"frozenCount":0}'::jsonb ELSE '{}'::jsonb END
        || CASE WHEN coalesce((s.evidence->>'allZeroLastAt')::bigint, 0) < extract(epoch FROM statement_timestamp() - interval '5 minutes') * 1000
          THEN '{"allZeroSince":null,"allZeroCount":0}'::jsonb ELSE '{}'::jsonb END
    ),
    'states', coalesce(jsonb_object_agg(s.station_id, s.evaluator_state) FILTER (WHERE s.evaluator_state IS NOT NULL), '{}'::jsonb),
    'site', (SELECT evaluator_state FROM public.scada_alert_state WHERE station_id = 'site'),
    'collectorHealthy', EXISTS (SELECT 1 FROM collector_runs WHERE connected_at IS NOT NULL
      AND status IN ('connected', 'receiving', 'completed', 'no_data'))
  ) FROM stations s LEFT JOIN seeded USING (station_id);
$$;

CREATE FUNCTION public.scada_alert_claim(p_mode text, p_token uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  control public.scada_alert_state%ROWTYPE;
  claim_time timestamptz;
BEGIN
  IF p_mode IS NULL OR p_mode NOT IN ('sweep', 'test') OR p_token IS NULL THEN
    RAISE EXCEPTION 'Invalid alert sweep claim';
  END IF;
  SELECT * INTO control FROM public.scada_alert_state WHERE station_id = 'site' FOR UPDATE;
  claim_time := clock_timestamp();
  IF p_mode = 'test' AND control.delivery_test_at IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'already_verified');
  END IF;
  IF control.lease_expires_at > claim_time THEN
    RETURN jsonb_build_object('status', 'busy');
  END IF;
  IF p_mode = 'test' AND control.delivery_test_attempt_at IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'verification_unconfirmed');
  END IF;
  UPDATE public.scada_alert_state SET lease_token = p_token, lease_expires_at = claim_time + interval '30 seconds'
    WHERE station_id = 'site';
  RETURN jsonb_build_object('status', 'claimed', 'digestAttemptDay', control.digest_attempt_day);
END $$;

CREATE FUNCTION public.scada_alert_begin_delivery(p_token uuid, p_digest_day date, p_is_test boolean DEFAULT false) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  control public.scada_alert_state%ROWTYPE;
  attempt_time timestamptz;
  current_slot bigint;
BEGIN
  SELECT * INTO control FROM public.scada_alert_state WHERE station_id = 'site' FOR UPDATE;
  attempt_time := clock_timestamp();
  IF p_token IS NULL OR control.lease_token IS DISTINCT FROM p_token OR control.lease_expires_at <= attempt_time THEN
    RETURN 'expired';
  END IF;
  IF control.retry_after > attempt_time THEN RETURN 'backoff'; END IF;
  current_slot := floor((extract(epoch FROM attempt_time) - 120) / 300)::bigint;
  IF control.delivery_slot >= current_slot THEN RETURN 'already_attempted'; END IF;
  IF p_digest_day IS NOT NULL AND control.digest_attempt_day = p_digest_day THEN RETURN 'digest_already_attempted'; END IF;
  UPDATE public.scada_alert_state SET
    delivery_slot = current_slot, digest_attempt_day = coalesce(p_digest_day, digest_attempt_day),
    delivery_test_attempt_at = CASE WHEN p_is_test THEN attempt_time ELSE delivery_test_attempt_at END,
    lease_expires_at = attempt_time + interval '30 seconds'
    WHERE station_id = 'site';
  RETURN 'ready';
END $$;

CREATE FUNCTION public.scada_alert_finish(
  p_token uuid, p_states jsonb, p_site jsonb, p_retry_at timestamptz, p_delivery_test_ok boolean,
  p_clear_digest_attempt boolean DEFAULT false, p_clear_test_attempt boolean DEFAULT false
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  UPDATE public.scada_alert_state SET
    evaluator_state = coalesce(p_site, evaluator_state),
    retry_after = greatest(p_retry_at, retry_after),
    digest_attempt_day = CASE WHEN p_clear_digest_attempt THEN NULL ELSE digest_attempt_day END,
    delivery_test_attempt_at = CASE WHEN p_clear_test_attempt THEN NULL ELSE delivery_test_attempt_at END,
    delivery_test_at = CASE WHEN p_delivery_test_ok THEN coalesce(delivery_test_at, clock_timestamp()) ELSE delivery_test_at END,
    lease_token = NULL, lease_expires_at = NULL, last_finished_token = p_token
    WHERE station_id = 'site' AND lease_token = p_token AND lease_expires_at > clock_timestamp();
  IF NOT FOUND THEN
    RETURN EXISTS (SELECT 1 FROM public.scada_alert_state WHERE station_id = 'site' AND last_finished_token = p_token);
  END IF;
  IF p_states IS NOT NULL THEN
    UPDATE public.scada_alert_state s SET evaluator_state = p_states->s.station_id
      WHERE s.station_id <> 'site' AND p_states ? s.station_id;
  END IF;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION public.scada_alert_record_packet(text, timestamptz, jsonb, text, boolean, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.scada_alert_snapshot() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.scada_alert_claim(text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.scada_alert_begin_delivery(uuid, date, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.scada_alert_finish(uuid, jsonb, jsonb, timestamptz, boolean, boolean, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.scada_alert_record_packet(text, timestamptz, jsonb, text, boolean, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.scada_alert_snapshot() TO service_role;
GRANT EXECUTE ON FUNCTION public.scada_alert_claim(text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.scada_alert_begin_delivery(uuid, date, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.scada_alert_finish(uuid, jsonb, jsonb, timestamptz, boolean, boolean, boolean) TO service_role;

-- The cron command holds no credentials. Database administration is required
-- to put the shared Edge secret into Vault and enable the verified schedule.
CREATE FUNCTION public.scada_alert_enqueue() RETURNS bigint
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  cron_secret text;
  request_id bigint;
BEGIN
  SELECT decrypted_secret INTO STRICT cron_secret FROM vault.decrypted_secrets
    WHERE name = 'shahpur_scada_alert_cron_secret';
  SELECT net.http_post(
    url := 'https://oizfikvgvwumhcllufqu.supabase.co/functions/v1/scada-alert-monitor',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-alert-cron-secret', cron_secret),
    body := '{}'::jsonb, timeout_milliseconds := 35000
  ) INTO request_id;
  UPDATE public.scada_alert_state SET last_request_id = request_id WHERE station_id = 'site';
  RETURN request_id;
END $$;

CREATE FUNCTION public.scada_alert_enable_schedule(p_cron_secret text) RETURNS bigint
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  existing_secret uuid;
BEGIN
  IF p_cron_secret IS NULL OR p_cron_secret !~ '^[a-f0-9]{32,}$' THEN
    RAISE EXCEPTION 'A generated hexadecimal alert cron secret is required';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.scada_alert_state WHERE station_id = 'site' AND delivery_test_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Verify live Slack delivery before enabling the alert schedule';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('shahpur-scada-alert-monitor', 0));
  SELECT id INTO existing_secret FROM vault.secrets WHERE name = 'shahpur_scada_alert_cron_secret';
  IF existing_secret IS NULL THEN
    PERFORM vault.create_secret(p_cron_secret, 'shahpur_scada_alert_cron_secret');
  ELSE
    PERFORM vault.update_secret(existing_secret, p_cron_secret);
  END IF;
  -- IST is UTC+05:30. A five-minute schedule starting at minute 2 includes 09:12 IST.
  RETURN cron.schedule('shahpur-scada-alert-monitor', '2-59/5 * * * *', 'SELECT public.scada_alert_enqueue();');
END $$;

REVOKE ALL ON FUNCTION public.scada_alert_enqueue() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.scada_alert_enable_schedule(text) FROM PUBLIC, anon, authenticated, service_role;
