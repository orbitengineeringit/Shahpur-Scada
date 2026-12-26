-- Keep the asserted register from Shahpur's padded PLC frame on the live
-- display only. The historian, alarms and runtimes require quality = 'good'.
ALTER TABLE public.telemetry_latest
  DROP CONSTRAINT telemetry_latest_quality_check,
  ADD CONSTRAINT telemetry_latest_quality_check CHECK (
    quality IN ('good', 'fault') OR (
      quality = 'plc_input' AND section = 'wtp' AND value IS NOT DISTINCT FROM 1
      AND tag_id IN ('WTP-RECYCLE_PUMP01_RUN_FB', 'WTP-RECYCLE_PUMP02_RUN_FB')
    )
  );
