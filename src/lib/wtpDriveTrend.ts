import type { FeedbackReading, HistoricalDriveStatus } from './wtpHistoryFeedback';

export const driveAxis = ['OFF', 'ON', 'TRIP'] as const;
const slotMs = 5 * 60 * 1000;

type Sample = { run?: FeedbackReading; trip?: FeedbackReading; statusRow?: FeedbackReading };
type Point = {
  timestamp: string;
  at: number;
  value: number | null;
  driveStatus?: HistoricalDriveStatus;
  splitRun?: boolean;
  runBit?: number;
  tripBit?: number;
};

// A drive has just one indication per five-minute slot, even when its
// raw RUN and TRIP readings occupy separate rows. Only show the bits
// belonging to the indicated packet, never a previous RUN from the slot.
export function driveTrendPoints(
  rows: readonly FeedbackReading[], runTag: string, tripTag: string,
  statuses: ReadonlyMap<FeedbackReading, HistoricalDriveStatus>,
): Point[] {
  const slots = new Map<string, Sample>();
  for (const row of rows) {
    if (row.tag_id !== runTag && row.tag_id !== tripTag) continue;
    const sample = slots.get(row.timestamp) ?? {};
    if (row.tag_id === runTag) sample.run = row;
    else sample.trip = row;
    if (statuses.has(row)) sample.statusRow = row;
    slots.set(row.timestamp, sample);
  }

  const points: Point[] = [];
  for (const [timestamp, { run, trip, statusRow }] of [...slots].sort(([a], [b]) => Date.parse(a) - Date.parse(b))) {
    const at = Date.parse(timestamp);
    if (!Number.isFinite(at)) continue;
    const previous = points[points.length - 1];
    if (previous && at - previous.at > slotMs) {
      const gap = previous.at + slotMs;
      points.push({ timestamp: new Date(gap).toISOString(), at: gap, value: null });
    }
    const driveStatus = statusRow ? statuses.get(statusRow) : undefined;
    const bit = (row?: FeedbackReading) => row && (row === statusRow ||
      (row.received_at && row.received_at === statusRow?.received_at &&
       row.mqtt_topic && row.mqtt_topic === statusRow.mqtt_topic)) ? row.value ?? undefined : undefined;
    points.push({
      timestamp, at, driveStatus, value: driveStatus ? driveAxis.indexOf(driveStatus) : null,
      splitRun: trip?.plc_run_input === 1,
      runBit: trip?.plc_run_input ?? bit(run), tripBit: trip?.plc_run_input === 1 ? trip.value ?? undefined : bit(trip),
    });
  }
  return points;
}
