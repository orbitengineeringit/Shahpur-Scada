import type { ArchivedHistorianReading } from './historianArchive.ts';

export const readableTabs = ['Intake_Logs', 'WTP_Logs', 'OHT_1_Logs', 'OHT_2_Logs', 'Other_Logs'] as const;
export const readableLabels = ['Date (IST)', 'Time (IST)', 'ISO Timestamp', 'Instrument', 'Value', 'Received at', 'Source'];
export const wtpDriveLabels = ['Drive status', 'PLC RUN input'];
export type ReadableTab = typeof readableTabs[number];
export type ReadableCell = string | number;

const date = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' });
const time = new Intl.DateTimeFormat('en-GB', { timeStyle: 'medium', timeZone: 'Asia/Kolkata' });

export function stationReadings(readings: ArchivedHistorianReading[]) {
  const tables = new Map<ReadableTab, ReadableCell[][]>(readableTabs.map(name => [name, []]));
  const ordered = [...readings].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp) ||
    (a.section ?? '').localeCompare(b.section ?? '') || a.tag_id.localeCompare(b.tag_id) || a.id.localeCompare(b.id));
  for (const row of ordered) {
    const oht = /^OHT-?([12])(?:[^0-9]|$)/i.exec(row.tag_id)?.[1];
    const name = oht === '1' ? 'OHT_1_Logs' : oht === '2' ? 'OHT_2_Logs'
      : row.section === 'wtp' ? 'WTP_Logs' : row.section === 'intake' ? 'Intake_Logs' : 'Other_Logs';
    const at = Date.parse(row.timestamp);
    const cells: ReadableCell[] = [date.format(at), time.format(at), row.timestamp, row.tag_id, row.value ?? '',
      row.received_at ?? '', row.source ?? ''];
    // The historian resolves each indication at ingest. Old rows without that
    // evidence stay blank, and the original instrument value remains in E.
    if (name === 'WTP_Logs') cells.push(row.drive_status ?? '', row.plc_run_input ?? '');
    tables.get(name)!.push(cells);
  }
  return tables;
}
