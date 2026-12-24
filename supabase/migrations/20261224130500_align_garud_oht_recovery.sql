-- Keep the hourly sync and the fresh, unsent OHT retry schedule unchanged.
-- Allow every non-negative OHT reading accepted by gis-sync to trigger recovery.
DO $migration$
DECLARE
  job cron.job%ROWTYPE;
  old_bounds CONSTANT text := $old$('-PT', 0, 10), ('-PT2', 0, 10), ('-LT', -2, 102), ('-Flow', 0, 50)$old$;
  new_bounds CONSTANT text := $new$('-PT', 0, 40), ('-PT2', 0, 40), ('-LT', 0, 102), ('-Flow', 0, 3000)$new$;
BEGIN
  SELECT * INTO STRICT job FROM cron.job WHERE jobname = 'gis-oht-recovery-cron';
  IF strpos(job.command, new_bounds) > 0 THEN RETURN; END IF;
  IF strpos(job.command, old_bounds) = 0 THEN
    RAISE EXCEPTION 'Unexpected Garud OHT recovery query. Review its bounds before updating.';
  END IF;
  PERFORM cron.alter_job(job.jobid, command => replace(job.command, old_bounds, new_bounds));
END
$migration$;
