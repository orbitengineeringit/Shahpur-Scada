-- Use only against an isolated database with the local extension adapters.
BEGIN;
DO $$
DECLARE
  first_run uuid := gen_random_uuid();
  overlap_run uuid := gen_random_uuid();
  lease uuid := gen_random_uuid();
  next_lease uuid := gen_random_uuid();
  stamp timestamptz := clock_timestamp() - interval '45 seconds';
  history_stamp timestamptz := clock_timestamp() - interval '7 hours';
  retry_at timestamptz := clock_timestamp() + interval '2 minutes';
  receipt text := repeat('a', 64);
  signature text := repeat('b', 64);
  fixture_secret text := repeat('c', 64);
  snapshot jsonb;
  scheduled_job_id bigint;
  expected_request_id bigint;
  i integer;
BEGIN
  IF (SELECT count(*) FROM public.scada_alert_state) <> 5 THEN
    RAISE EXCEPTION 'Expected exactly four station rows and one site row';
  END IF;
  IF has_table_privilege('authenticated', 'public.scada_alert_state', 'select')
    OR has_function_privilege('anon', 'public.scada_alert_snapshot()', 'execute')
    OR has_function_privilege('service_role', 'public.scada_alert_enable_schedule(text)', 'execute')
    OR NOT has_function_privilege('service_role', 'public.scada_alert_snapshot()', 'execute') THEN
    RAISE EXCEPTION 'Invalid alert state or RPC privileges';
  END IF;
  BEGIN
    PERFORM public.scada_alert_enable_schedule(fixture_secret);
    RAISE EXCEPTION 'Gate allowed schedule activation before a Slack delivery';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'Verify live Slack delivery%' THEN RAISE; END IF;
  END;
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'shahpur-scada-alert-monitor') THEN
    RAISE EXCEPTION 'Migration automatically activated the alert schedule';
  END IF;

  INSERT INTO public.telemetry_latest(tag_id, section, value, quality, received_at, mqtt_topic)
  VALUES ('OHT1-LT', 'oht', 37, 'good', history_stamp, 'fixture'),
    ('OHT2-Flow', 'oht', -2786.41, 'good', history_stamp + interval '3 seconds', 'fixture'),
    ('INT-PT1', 'intake', null, 'fault', history_stamp, 'fixture'),
    ('WTP-PH', 'wtp', 8, 'good', history_stamp, 'fixture');
  snapshot := public.scada_alert_snapshot();
  IF (snapshot #>> '{evidence,oht1,seed,lastActiveAt}')::bigint IS DISTINCT FROM floor(extract(epoch FROM history_stamp)*1000)::bigint
    OR (snapshot #>> '{evidence,oht1,seed,readings,OHT1-LT,value}')::numeric IS DISTINCT FROM 37
    OR (snapshot #>> '{evidence,oht2,seed,readings,OHT2-Flow,value}')::numeric IS DISTINCT FROM -2786.41
    OR snapshot #> '{evidence,intake,seed,readings,INT-PT1,value}' IS DISTINCT FROM 'null'::jsonb
    OR (snapshot->>'collectorHealthy')::boolean THEN
    RAISE EXCEPTION 'Historical station seeding or offline collector correlation failed';
  END IF;

  INSERT INTO public.telemetry_ingest_runs(id, connected_at, status) VALUES (first_run, clock_timestamp(), 'no_data');
  IF NOT (public.scada_alert_snapshot()->>'collectorHealthy')::boolean THEN
    RAISE EXCEPTION 'Subscribed collector with a silent site should be classified as healthy';
  END IF;
  IF public.scada_alert_record_packet('intake', clock_timestamp() + interval '1 day', '{"INT-PT1":0}', signature, true, first_run, receipt)
    OR public.scada_alert_record_packet('intake', stamp, '{"OHT1-LT":0}', signature, true, first_run, receipt) THEN
    RAISE EXCEPTION 'Invalid clocks or station readings were accepted';
  END IF;
  IF NOT public.scada_alert_record_packet('intake', stamp, '{"INT-PT1":0}', signature, true, first_run, receipt)
    OR public.scada_alert_record_packet('intake', stamp + interval '0.1 seconds', '{"INT-PT1":0}', signature, true, overlap_run, receipt) THEN
    RAISE EXCEPTION 'The overlapping collector packet was not deduplicated';
  END IF;
  FOR i IN 1..15 LOOP
    IF NOT public.scada_alert_record_packet('intake', stamp + i*interval '0.2 seconds', '{"INT-PT1":0}', signature, true, first_run, receipt) THEN
      RAISE EXCEPTION 'A distinct observation in the original collector run was discarded';
    END IF;
  END LOOP;
  PERFORM public.scada_alert_record_packet('intake', stamp - interval '1 second', '{"INT-PT1":8}', repeat('d',64), false, first_run, repeat('e',64));
  snapshot := public.scada_alert_snapshot();
  IF jsonb_array_length(snapshot #> '{evidence,intake,readings,INT-PT1}') IS DISTINCT FROM 8
    OR (snapshot #>> '{evidence,intake,readings,INT-PT1,-1,value}')::numeric IS DISTINCT FROM 0
    OR (snapshot #>> '{evidence,intake,lastActiveAt}')::bigint IS DISTINCT FROM floor(extract(epoch FROM stamp + interval '3 seconds')*1000)::bigint
    OR (snapshot #>> '{evidence,intake,frozenCount}')::integer IS DISTINCT FROM 8
    OR (snapshot #>> '{evidence,intake,allZeroCount}')::integer IS DISTINCT FROM 8 THEN
    RAISE EXCEPTION 'Evidence lost ordering, latest state, or observation bounds';
  END IF;
  PERFORM public.scada_alert_record_packet('intake', stamp + interval '4 seconds', '{"INT-PT1":2}', null, false, first_run, repeat('d',64));
  IF (public.scada_alert_snapshot() #>> '{evidence,intake,allZeroCount}')::integer IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'Nonzero analog reading did not reset collapse evidence';
  END IF;

  IF public.scada_alert_claim('sweep', lease)->>'status' IS DISTINCT FROM 'claimed'
    OR public.scada_alert_claim('sweep', next_lease)->>'status' IS DISTINCT FROM 'busy' THEN
    RAISE EXCEPTION 'Concurrent Slack delivery leases were not fenced';
  END IF;
  IF public.scada_alert_finish(next_lease, null, null, null, false) THEN
    RAISE EXCEPTION 'A different worker released an active lease';
  END IF;
  IF public.scada_alert_begin_delivery(lease, current_date) IS DISTINCT FROM 'ready'
    OR public.scada_alert_begin_delivery(lease, current_date) IS DISTINCT FROM 'already_attempted' THEN
    RAISE EXCEPTION 'More than one Slack attempt may run in a five-minute slot';
  END IF;
  IF NOT public.scada_alert_finish(lease, '{"intake":{"checked":true}}', '{}', retry_at, false, true) THEN
    RAISE EXCEPTION 'A valid lease could not persist the Slack 429 backoff';
  END IF;
  IF public.scada_alert_claim('test', next_lease)->>'status' IS DISTINCT FROM 'claimed'
    OR public.scada_alert_begin_delivery(next_lease, null) IS DISTINCT FROM 'backoff' THEN
    RAISE EXCEPTION 'Backoff did not survive a new request';
  END IF;
  snapshot := public.scada_alert_snapshot();
  IF NOT (snapshot #>> '{states,intake,checked}')::boolean
    OR jsonb_array_length(snapshot #> '{evidence,intake,readings,INT-PT1}') IS DISTINCT FROM 8
    OR (SELECT retry_after FROM public.scada_alert_state WHERE station_id = 'site') IS DISTINCT FROM retry_at THEN
    RAISE EXCEPTION 'Sweep commit overwrote ingestion evidence or lost retry time';
  END IF;

  -- Advance the isolated control fixture past transport delay and simulate an HTTP 200.
  UPDATE public.scada_alert_state SET retry_after = null, delivery_slot = null WHERE station_id = 'site';
  IF public.scada_alert_begin_delivery(next_lease, null, true) IS DISTINCT FROM 'ready'
    OR NOT public.scada_alert_finish(next_lease, null, null, null, false)
    OR public.scada_alert_claim('test', gen_random_uuid())->>'status' IS DISTINCT FROM 'verification_unconfirmed' THEN
    RAISE EXCEPTION 'Ambiguous verification may send a duplicate Slack message';
  END IF;

  UPDATE public.scada_alert_state SET delivery_test_attempt_at = null, delivery_slot = null WHERE station_id = 'site';
  IF public.scada_alert_claim('test', next_lease)->>'status' IS DISTINCT FROM 'claimed'
    OR public.scada_alert_begin_delivery(next_lease, null, true) IS DISTINCT FROM 'ready'
    OR NOT public.scada_alert_finish(next_lease, null, null, null, true)
    OR public.scada_alert_claim('test', gen_random_uuid())->>'status' IS DISTINCT FROM 'already_verified' THEN
    RAISE EXCEPTION 'Successful live delivery was not recorded and protected from repeat';
  END IF;
  scheduled_job_id := public.scada_alert_enable_schedule(fixture_secret);
  IF public.scada_alert_enable_schedule(fixture_secret) IS DISTINCT FROM scheduled_job_id
    OR (SELECT schedule FROM cron.job WHERE jobid = scheduled_job_id AND active) IS DISTINCT FROM '2-59/5 * * * *' THEN
    RAISE EXCEPTION 'Schedule installation is duplicative or out of alignment with 09:12 IST';
  END IF;
  expected_request_id := public.scada_alert_enqueue();
  IF NOT EXISTS (SELECT 1 FROM net.requests request WHERE request.request_id = expected_request_id
    AND request.url = 'https://oizfikvgvwumhcllufqu.supabase.co/functions/v1/scada-alert-monitor'
    AND request.headers->>'x-alert-cron-secret' = fixture_secret) THEN
    RAISE EXCEPTION 'Cron did not use the Shahpur target and the Vault credential';
  END IF;
END $$;
ROLLBACK;
