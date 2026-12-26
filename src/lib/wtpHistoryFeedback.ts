import { isPairedWtpRunTag, resolveWtpMotorFeedback, wtpMotorFeedback } from '../../supabase/functions/_shared/wtpEquipment';

export type HistoricalDriveStatus = 'ON' | 'OFF' | 'TRIP';
export type FeedbackReading = {
  tag_id: string;
  timestamp: string;
  received_at?: string | null;
  mqtt_topic?: string | null;
  drive_status?: HistoricalDriveStatus | null;
  plc_run_input?: number | null;
  value: number | null;
};

const tripByRun = new Map(wtpMotorFeedback.map(drive => [drive.runTag, drive.tripTag]));
const runByTrip = new Map(wtpMotorFeedback.map(drive => [drive.tripTag, drive.runTag]));

export function historyDriveTripTag(tagId: string) {
  return tripByRun.get(tagId);
}

export function historyDriveBit(tagId: string) {
  if (tripByRun.has(tagId)) return 'RUN';
  if (runByTrip.has(tagId)) return 'TRIP';
}

// A snapshot may retain an earlier RUN when a later packet has an invalid RUN.
// Group by slot first so a mismatched pair cannot look like an isolated TRIP.
// Legacy rows contain the saved PLC bits, not the original duplicate registers.
export function resolveHistoryDriveStatuses<T extends FeedbackReading>(rows: readonly T[], intervalMs?: number) {
  const pairs = new Map<string, { at: number; run?: T; trip?: T; duplicate?: boolean }>();
  const statuses = new Map<T, HistoricalDriveStatus>();
  for (const row of rows) {
    const runTag = runByTrip.get(row.tag_id) ?? (tripByRun.has(row.tag_id) ? row.tag_id : undefined);
    if (!runTag) continue;
    const at = Date.parse(row.timestamp);
    if (!Number.isFinite(at)) continue;
    // A legacy indication can sit on RUN while the next one sits on TRIP.
    // For interval reports select one whole latest slot per drive, in either
    // arrival order. Keep the original bit rows available for the export.
    const key = JSON.stringify([runTag, intervalMs ? Math.floor(at / intervalMs) : row.timestamp]);
    const previous = pairs.get(key);
    if (previous && previous.at > at) continue;
    const pair = previous?.at === at ? previous : { at };
    const field = row.tag_id === runTag ? 'run' : 'trip';
    if (pair[field]) pair.duplicate = true;
    pair[field] = row;
    pairs.set(key, pair);
  }
  for (const { run, trip, duplicate } of pairs.values()) {
    if (duplicate) continue;
    // New records carry the exact HMI indication. A later padded packet may
    // replace a TRIP row while an earlier good RUN bit stays in the same slot.
    const recorded = trip?.drive_status ? trip : run;
    const status = recorded?.drive_status;
    if (recorded && (status === 'ON' || status === 'OFF' || status === 'TRIP')) {
      statuses.set(recorded, status);
      continue;
    }
    // Retain recorded legacy indications, but never backfill an intentionally
    // withheld split RUN from another reading in this five-minute slot.
    if (trip?.plc_run_input === 1) {
      if (trip.value === 1) statuses.set(trip, 'TRIP');
      continue;
    }
    // For old rows, derive only from matched original feedback.
    if (!trip?.mqtt_topic || !trip.received_at || !Number.isFinite(Date.parse(trip.received_at))) continue;
    if (run && (run.mqtt_topic !== trip.mqtt_topic || run.received_at !== trip.received_at)) continue;
    if (!run || run.value === null) {
      // Show an asserted trip input on its own row. A clear trip bit by
      // itself cannot establish whether the drive was running or stopped.
      if (trip.value === 1 && isPairedWtpRunTag(runByTrip.get(trip.tag_id))) statuses.set(trip, 'TRIP');
      continue;
    }
    const state = resolveWtpMotorFeedback(run.value, trip.value, true, run.tag_id);
    if (state) statuses.set(run, state === 'Run' ? 'ON' : state === 'Off' ? 'OFF' : 'TRIP');
  }
  return statuses;
}
