-- Previously recorded ON indications have already been archived. Keep them
-- intact, while allowing a split RUN to be saved without a motor indication.
ALTER TABLE public.historian_logs
  DROP CONSTRAINT IF EXISTS historian_drive_indication_check,
  ADD CONSTRAINT historian_drive_indication_check CHECK (
    (drive_status IS NULL OR (section = 'wtp' AND drive_status IN ('ON','OFF','TRIP')))
    AND (plc_run_input IS NULL OR (
      plc_run_input = 1 AND section = 'wtp'
      AND tag_id IN ('WTP-RECYCLE_PUMP01_TRIP_FB','WTP-RECYCLE_PUMP02_TRIP_FB')
      AND ((value = 0 AND (drive_status IS NULL OR drive_status = 'ON'))
        OR (value = 1 AND drive_status IS NOT DISTINCT FROM 'TRIP'))
    ))
  ) NOT VALID;
COMMENT ON COLUMN public.historian_logs.plc_run_input IS
  'First recycle RUN input when duplicate copies are 1 and 0. Not proof of operation. A clear trip alone does not establish OFF.';
