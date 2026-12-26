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

// A 5-minute snapshot can contain registers received in different packets.
// Use the exact source timestamps (including fractions) and topic. Missing or
// ambiguous evidence stays a raw bit, never a derived ON/OFF indication.
export function resolveHistoryDriveStatuses<T extends FeedbackReading>(rows: readonly T[]) {
  const pairs = new Map<string, { run?: T; trip?: T; duplicate?: boolean }>();
  const statuses = new Map<T, HistoricalDriveStatus>();
  for (const row of rows) {
    const runTag = runByTrip.get(row.tag_id) ?? (tripByRun.has(row.tag_id) ? row.tag_id : undefined);
    if (!runTag || !row.mqtt_topic || !row.received_at ||
        !Number.isFinite(Date.parse(row.timestamp)) || !Number.isFinite(Date.parse(row.received_at))) continue;
    const key = JSON.stringify([runTag, row.timestamp, row.received_at, row.mqtt_topic]);
    const pair = pairs.get(key) ?? {};
    const field = row.tag_id === runTag ? 'run' : 'trip';
    if (pair[field]) pair.duplicate = true;
    pair[field] = row;
    pairs.set(key, pair);
  }
  for (const { run, trip, duplicate } of pairs.values()) {
    if (duplicate || !run || !trip) continue;
    const state = resolveWtpMotorFeedback(run.value, trip.value, true, run.tag_id);
    if (state) statuses.set(run, state === 'Run' ? 'ON' : state === 'Off' ? 'OFF' : 'TRIP');
  }
  return statuses;
}
