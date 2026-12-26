import { isPairedWtpRunTag, resolveWtpMotorFeedback, wtpMotorFeedback } from '../../supabase/functions/_shared/wtpEquipment';

export type HistoricalDriveStatus = 'ON' | 'OFF' | 'TRIP';
export type FeedbackReading = {
  tag_id: string;
  timestamp: string;
  received_at?: string | null;
  mqtt_topic?: string | null;
  value: number | null;
};

const pairedDrives = wtpMotorFeedback.filter(drive => isPairedWtpRunTag(drive.runTag));
const tripByRun = new Map(pairedDrives.map(drive => [drive.runTag, drive.tripTag]));
const runByTrip = new Map(pairedDrives.map(drive => [drive.tripTag, drive.runTag]));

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
export function resolveHistoryDriveStatuses<T extends FeedbackReading>(rows: readonly T[]) {
  const pairs = new Map<string, { run?: T; trip?: T; duplicate?: boolean }>();
  const statuses = new Map<T, HistoricalDriveStatus>();
  for (const row of rows) {
    const runTag = runByTrip.get(row.tag_id) ?? (tripByRun.has(row.tag_id) ? row.tag_id : undefined);
    if (!runTag || !Number.isFinite(Date.parse(row.timestamp))) continue;
    const key = JSON.stringify([runTag, row.timestamp]);
    const pair = pairs.get(key) ?? {};
    const field = row.tag_id === runTag ? 'run' : 'trip';
    if (pair[field]) pair.duplicate = true;
    pair[field] = row;
    pairs.set(key, pair);
  }
  for (const { run, trip, duplicate } of pairs.values()) {
    if (duplicate || !trip?.mqtt_topic || !trip.received_at || !Number.isFinite(Date.parse(trip.received_at))) continue;
    if (run && (run.mqtt_topic !== trip.mqtt_topic || run.received_at !== trip.received_at)) continue;
    if (!run || run.value === null) {
      // Show an asserted trip input on its own row. A clear trip bit by
      // itself cannot establish whether the drive was running or stopped.
      if (trip.value === 1) statuses.set(trip, 'TRIP');
      continue;
    }
    const state = resolveWtpMotorFeedback(run.value, trip.value, true, run.tag_id);
    if (state) statuses.set(run, state === 'Run' ? 'ON' : state === 'Off' ? 'OFF' : 'TRIP');
  }
  return statuses;
}
