import type { TagData } from '@/contexts/ScadaContext';
import { getTagConnection } from '@/hooks/useTagConnection';
import { isPairedWtpRunTag, isRecycleRunTag, resolveWtpMotorFeedback } from '../../supabase/functions/_shared/wtpEquipment';

type Pair<T> = readonly [T, T];
type TransferBank<T> = readonly [T, T, T];
type DosingBank<T> = readonly [T, T, T, T, T, T];
type Slots<T extends readonly unknown[]> = { [Index in keyof T]?: T[Index] };
type Reading = number | null;
type Feedback = boolean | null;

// Inventory shared by the process drawing and the instrument card sections.
export const wtpProcessReadouts = {
  inletPh: { id: 'WTP-PH-IN', label: 'Inlet pH', decimals: 2, group: 'raw-water' },
  inletTurbidity: { id: 'WTP-TA-IN', label: 'Inlet Turbidity', decimals: 2, group: 'raw-water' },
  backwashLevel: { id: 'WTP-LT-BW', label: 'Backwash Water Tank Level', decimals: 2, group: 'backwash' },
  filterFlow: { id: 'WTP-ROF-FB1', label: 'Filter 1 Flow', decimals: 2, group: 'filter-bed' },
  filterHead1: { id: 'WTP-LOH-FB1', label: 'Filter 1 Loss of Head', decimals: 2, group: 'filter-bed' },
  filterHead2: { id: 'WTP-LOH-FB2', label: 'Filter 2 Loss of Head', decimals: 2, group: 'filter-bed' },
  clearWaterLevel: { id: 'WTP-LT-CW', label: 'Clear Water Storage Tank Level', decimals: 2, group: 'clear-water' },
  pressure1: { id: 'WTP-PT1', label: 'CWR Pump 01 Pressure', decimals: 2, group: 'clear-water' },
  pressure2: { id: 'WTP-PT2', label: 'CWR Pump 02 Pressure', decimals: 2, group: 'clear-water' },
  headerPressure: { id: 'WTP-HeaderPT', label: 'CWR Header Pressure', decimals: 2, group: 'clear-water' },
  outletFlow: { id: 'WTP-Flow-OUT', label: 'Outlet Flow', decimals: 2, group: 'outlet' },
  outletPh: { id: 'WTP-PH', label: 'Outlet pH', decimals: 2, group: 'outlet' },
  outletChlorine: { id: 'WTP-CL', label: 'Outlet Chlorine', decimals: 2, group: 'outlet' },
  outletTurbidity: { id: 'WTP-TA', label: 'Outlet Turbidity', decimals: 2, group: 'outlet' },
  outletTotalizer: { id: 'WTP-Totalizer-OUT', label: 'Outlet Totalizer', decimals: 2, group: 'outlet' },
  ocfm: { id: 'WTP-OCFM', label: 'OCFM', decimals: 2, group: 'process-instruments' },
  plcPressure: { id: 'WTP-PLC-PT3', label: 'Pressure Transmitter 3', decimals: 2, group: 'process-instruments' },
} as const;

export type WtpFilterMode = 'idle' | 'filter' | 'air-scour' | 'backwash' | 'rinse';
export type WtpPumpState = 'Run' | 'PlcRun' | 'Off' | 'Trip' | 'Fault' | 'Stale' | 'No data';

// Only project the qualified, same-packet recycle RUN signal onto the HMI.
// Keep the original quality for the historian, alarms and runtime calculations.
export function wtpMotorIndication(feedback: WtpPumpState) {
  return feedback === 'PlcRun' ? 'Run' : feedback;
}

export const recycleRunHint = 'Recycle pump motion follows the first RUN signal in a zero-padded packet. Shaft speed is not measured.';

export type WtpValveFeedback = {
  name: string;
  position: 'Open' | 'Closed' | 'Unconfirmed' | 'Conflict' | 'Stale' | 'No data' | 'Fault';
  remote: Feedback;
  trip: Feedback;
};

type DriveTags = { run?: string; trip?: string; rpm?: string };
type FilterTags = {
  flow?: string;
  washFlow?: string;
  wasteFlow?: string;
  phase?: { tag: string; values: Readonly<Partial<Record<number, WtpFilterMode>>> };
  inletOpen?: string;
  outletOpen?: string;
  wasteOpen?: string;
  backwashInletOpen?: string;
};

/** Values in the map are confirmed SCADA tag IDs, with discrete feedback normalized to 0/1. */
export type WtpProcessTagMap = {
  inletFlow?: string;
  outletFlow?: string;
  clearInflow?: string;
  contactFlow?: string;
  bypassFlow?: string;
  sludgeFlow?: string;
  chlorineFlow?: string;
  backwashTankOutflow?: string;
  filters?: Slots<Pair<FilterTags>>;
  mixer?: DriveTags;
  clarifier?: DriveTags;
  sludge?: DriveTags;
  chlorine?: DriveTags;
  dosing?: Slots<DosingBank<DriveTags & { flow?: string; level?: string; mixer?: DriveTags }>>;
  backwashPumps?: Slots<Pair<DriveTags>>;
  blowers?: Slots<Pair<DriveTags>>;
  transferPumps?: Slots<TransferBank<DriveTags>>;
  bypassOpen?: string;
  sludgeOpen?: string;
};

export type WtpProcessActivity = {
  fieldValves: WtpValveFeedback[];
  fieldDrives: { name: string; state: WtpPumpState }[];
  filters: Pair<WtpFilterMode | null>;
  filterFeeds: Pair<boolean>;
  filterOutlets: Pair<boolean>;
  checkFilterFlow: boolean;
  intakePumpsOff: boolean;
  inletFlow: Feedback;
  outletFlow: Feedback;
  clearInflow: Feedback;
  contactFlow: Feedback;
  bypassFlow: Feedback;
  sludgeFlow: Feedback;
  chlorineFeeding: Feedback;
  backwashTankOutflow: Feedback;
  mixing: Feedback;
  clarifying: Feedback;
  dosing: DosingBank<Feedback>;
  backwashPumps: Pair<Feedback>;
  blowers: Pair<Feedback>;
  driveStates: {
    mixer: WtpPumpState;
    clarifier: WtpPumpState;
    sludge: WtpPumpState;
    chlorine: WtpPumpState;
    dosing: DosingBank<WtpPumpState>;
    dosingMixers: DosingBank<WtpPumpState>;
    backwashPumps: Pair<WtpPumpState>;
    blowers: Pair<WtpPumpState>;
  };
  pumpStates: TransferBank<WtpPumpState>;
  rates: {
    inlet: Reading;
    outlet: Reading;
    clearInflow: Reading;
    contact: Reading;
    bypass: Reading;
    sludge: Reading;
    chlorine: Reading;
    backwashTankOutflow: Reading;
    filterBed: Pair<Reading>;
    dosing: DosingBank<Reading>;
    backwash: Pair<Reading>;
    washToWaste: Pair<Reading>;
  };
  rpm: {
    mixer: Reading;
    clarifier: Reading;
    sludge: Reading;
    dosing: DosingBank<Reading>;
    dosingMixers: DosingBank<Reading>;
    backwashPumps: Pair<Reading>;
    blowers: Pair<Reading>;
    transferPumps: TransferBank<Reading>;
  };
  dosingLevels: DosingBank<Reading>;
  valves: {
    filterInlet: Pair<Feedback>;
    filterOutlet: Pair<Feedback>;
    filterWaste: Pair<Feedback>;
    backwashInlet: Pair<Feedback>;
    bypass: Feedback;
    sludge: Feedback;
  };
};

type UnavailableStatus = 'Fault' | 'Stale' | 'No data';

export type WtpReading = {
  value: Reading;
  unit: string;
  status: UnavailableStatus;
};

export function readWtpTelemetry(tag?: TagData): WtpReading {
  const unit = tag?.unit ?? '';
  if (!tag || tag.source === 'simulated' || tag.notInstalled || tag.status === 'unknown') {
    return { value: null, unit, status: 'No data' };
  }
  const connection = getTagConnection(tag);
  if (connection === 'stale') return { value: null, unit, status: 'Stale' };
  if (connection === 'fault') return { value: null, unit, status: 'Fault' };
  if (connection === 'no-data') return { value: null, unit, status: 'No data' };
  if (!Number.isFinite(tag.value)) return { value: null, unit, status: 'Fault' };
  return { value: tag.value, unit, status: 'No data' };
}

export function isSameWtpSample(run?: TagData, trip?: TagData) {
  return !!run?.lastDataTime && run.lastDataTime.getTime() === trip?.lastDataTime?.getTime() &&
    run.mqttTopic === trip?.mqttTopic;
}

export function readWtpMotorState(runTag?: TagData, tripTag?: TagData): WtpPumpState {
  const run = readWtpTelemetry(runTag);
  const trip = readWtpTelemetry(tripTag);
  if (isPairedWtpRunTag(runTag?.id)) {
    if (run.value === null && run.status !== 'Fault') return run.status;
    if (trip.value === null) return trip.status;
    if (!runTag?.mqttTopic || tripTag?.id !== runTag.id.replace(/_RUN_FB$/, '_TRIP_FB')) return 'Fault';
    if (runTag.plcRunInput && isRecycleRunTag(runTag.id) && run.status === 'Fault' &&
        trip.value === 0 && isSameWtpSample(runTag, tripTag)) return 'PlcRun';
  }
  return resolveWtpMotorFeedback(run.value, trip.value, isSameWtpSample(runTag, tripTag), runTag?.id)
    ?? (run.value !== null ? 'Fault' : run.status);
}

function two<T>(get: (index: number) => T): Pair<T> {
  return [get(0), get(1)];
}

function three<T>(get: (index: number) => T): TransferBank<T> {
  return [get(0), get(1), get(2)];
}

function six<T>(get: (index: number) => T): DosingBank<T> {
  return [get(0), get(1), get(2), get(3), get(4), get(5)];
}

function digital(value: Reading): Feedback {
  if (value === 0) return false;
  if (value === 1) return true;
  return null;
}

function hasFlow(value: Reading): Feedback {
  return value === null || value < 0 ? null : value > 0;
}

function isRunning(state: WtpPumpState): Feedback {
  if (state === 'Run') return true;
  if (state === 'Off' || state === 'Trip') return false;
  return null;
}

const transferPumpTags: Slots<TransferBank<DriveTags>> = [
  { run: 'WTP-Pump1', trip: 'WTP-Trip1' },
  { run: 'WTP-Pump2', trip: 'WTP-Trip2' },
];

function plcDrive(prefix: string, trip = prefix + '_TRIP_FB'): DriveTags {
  return { run: 'WTP-' + prefix + '_RUN_FB', trip: 'WTP-' + trip };
}

const dosingAgitators = [
  plcDrive('ALUM_AG01'), plcDrive('ALUM_AG02', 'ALUM_AG02TRIP_FB'),
  plcDrive('LIME_AG01'), plcDrive('LIME_AG02'),
];

const fieldDrives = [
  ['Recycle 01', 'RECYCLE_PUMP01'], ['Recycle 02', 'RECYCLE_PUMP02'],
  ['Sludge pump', 'SLDP_PUMP'], ['Air blower', 'AIR_BLOWER'],
  ['Pre-Cl 01', 'PRE_CL01'], ['Pre-Cl 02', 'PRE_CL02'],
  ['Post-Cl 01', 'POST_CL01'], ['Post-Cl 02', 'POST_CL02'],
] as const;

export function deriveWtpProcessActivity(tags: readonly TagData[], mapping: WtpProcessTagMap = {}): WtpProcessActivity {
  const indexed = new Map(tags.map(tag => [tag.id, tag]));
  const read = (id?: string) => readWtpTelemetry(id === undefined ? undefined : indexed.get(id));
  const value = (id?: string) => read(id).value;
  const bit = (id?: string) => digital(value(id));
  const rpm = (drive?: DriveTags) => {
    const reading = value(drive?.rpm);
    return reading !== null && reading >= 0 ? reading : null;
  };

  function driveState(drive?: DriveTags): WtpPumpState {
    return readWtpMotorState(indexed.get(drive?.run ?? ''), indexed.get(drive?.trip ?? ''));
  }

  function fieldValve(index: number): WtpValveFeedback {
    const prefix = 'WTP-' + (index <= 2 ? 'CWR_' : '') + 'VALVE' + index;
    const opened = read(prefix + '_OPEN_FB');
    const closed = read(prefix + '_CLOSE_FB');
    let position: WtpValveFeedback['position'];
    if (opened.status === 'Fault' || closed.status === 'Fault') position = 'Fault';
    else if (opened.status === 'Stale' || closed.status === 'Stale') position = 'Stale';
    else if (opened.value === null || closed.value === null) position = 'No data';
    else if (digital(opened.value) === null || digital(closed.value) === null) position = 'Fault';
    else if (opened.value && closed.value) position = 'Conflict';
    else position = opened.value ? 'Open' : closed.value ? 'Closed' : 'Unconfirmed';
    return { name: (index <= 2 ? 'CWR V' : 'Valve ') + index, position,
      trip: bit(prefix + '_TRIP_FB'), remote: bit(prefix + '_REMOTE_FB') };
  }

  const transferMapping = three(i => ({ ...transferPumpTags[i], ...mapping.transferPumps?.[i] }));
  // No dedicated WTP inlet tag is mapped. Require fresh discharge at the
  // pumping station AND a running intake pump. ROF is local to the filter bed.
  const inlet = value(mapping.inletFlow ?? 'INT-Flow-OUT');
  const discharge = hasFlow(inlet);
  const intake1 = bit('INT-Pump1');
  const intake2 = bit('INT-Pump2');
  const intakeRunning = intake1 === true || intake2 === true;
  const intakePumpsOff = intake1 === false && intake2 === false;
  const inletFlow = discharge === true && !mapping.inletFlow && !intakeRunning ? null : discharge;
  const filterFlow = two(i => value(mapping.filters?.[i]?.flow ?? (i === 0 ? 'WTP-ROF-FB1' : undefined)));
  const valves = {
    filterInlet: two(i => bit(mapping.filters?.[i]?.inletOpen)),
    filterOutlet: two(i => bit(mapping.filters?.[i]?.outletOpen)),
    filterWaste: two(i => bit(mapping.filters?.[i]?.wasteOpen)),
    backwashInlet: two(i => bit(mapping.filters?.[i]?.backwashInletOpen)),
    bypass: bit(mapping.bypassOpen),
    sludge: bit(mapping.sludgeOpen),
  };
  const forwardFlow = two(i => inletFlow === true && hasFlow(filterFlow[i]) === true && valves.filterInlet[i] !== false);
  const filters = two(i => {
    const phase = mapping.filters?.[i]?.phase;
    if (phase) {
      const code = value(phase.tag);
      const mode = code === null ? null : phase.values[code] ?? null;
      // The filter artwork shows downflow for these modes. A selected
      // phase alone cannot establish that water is reaching the bed.
      if ((mode === 'filter' || mode === 'rinse') && !forwardFlow[i]) return null;
      return mode;
    }
    // A positive ROF can persist long after intake stops. Keep its measured
    // value, but don't infer an active treatment route from that value alone.
    return forwardFlow[i] ? 'filter' : null;
  });
  const filterFeeds = two(i => forwardFlow[i] && (filters[i] === 'filter' || filters[i] === 'rinse'));
  const filterOutlets = two(i => filterFeeds[i] && filters[i] === 'filter' && valves.filterOutlet[i] !== false);
  const driveStates = {
    mixer: driveState(mapping.mixer ?? plcDrive('FLASH_MIXER')),
    clarifier: driveState(mapping.clarifier),
    sludge: driveState(mapping.sludge),
    chlorine: driveState(mapping.chlorine),
    dosing: six(i => driveState(mapping.dosing?.[i])),
    dosingMixers: six(i => driveState(mapping.dosing?.[i]?.mixer ?? dosingAgitators[i])),
    backwashPumps: two(i => driveState(mapping.backwashPumps?.[i])),
    blowers: two(i => driveState(mapping.blowers?.[i])),
  };
  const rates = {
    inlet,
    outlet: value(mapping.outletFlow ?? 'WTP-Flow-OUT'),
    clearInflow: value(mapping.clearInflow),
    contact: value(mapping.contactFlow),
    bypass: value(mapping.bypassFlow),
    sludge: value(mapping.sludgeFlow),
    chlorine: value(mapping.chlorineFlow),
    backwashTankOutflow: value(mapping.backwashTankOutflow),
    filterBed: filterFlow,
    dosing: six(i => value(mapping.dosing?.[i]?.flow)),
    backwash: two(i => value(mapping.filters?.[i]?.washFlow)),
    washToWaste: two(i => value(mapping.filters?.[i]?.wasteFlow)),
  };
  const reportedDrives = fieldDrives.map(([name, prefix]) => ({ name, state: driveState(plcDrive(prefix)) }));
  const pumpStates = three(i => driveState(transferMapping[i]));
  const transferRpm = three(i => rpm(transferMapping[i]));
  const outletFlow = hasFlow(rates.outlet);
  // A mapped meter takes precedence even if it has gone stale. Rinse and
  // backwash must never supply inferred flow to the drinking water route.
  const contactFlow = mapping.contactFlow ? hasFlow(rates.contact) : filterOutlets.some(Boolean);
  const clearInflow = mapping.clearInflow ? hasFlow(rates.clearInflow) : contactFlow;

  return {
    fieldValves: [1,2,3,4,5,6,7].map(fieldValve),
    fieldDrives: reportedDrives,
    filters,
    filterFeeds,
    filterOutlets,
    checkFilterFlow: hasFlow(filterFlow[0]) === true && inletFlow !== true && filters[0] === null,
    intakePumpsOff,
    inletFlow,
    outletFlow,
    clearInflow,
    contactFlow,
    bypassFlow: hasFlow(rates.bypass),
    sludgeFlow: hasFlow(rates.sludge),
    chlorineFeeding: hasFlow(rates.chlorine),
    backwashTankOutflow: hasFlow(rates.backwashTankOutflow),
    mixing: isRunning(driveStates.mixer),
    clarifying: isRunning(driveStates.clarifier),
    dosing: six(i => isRunning(driveStates.dosing[i])),
    backwashPumps: two(i => isRunning(driveStates.backwashPumps[i])),
    blowers: two(i => isRunning(driveStates.blowers[i])),
    driveStates,
    pumpStates,
    rates,
    rpm: {
      mixer: rpm(mapping.mixer),
      clarifier: rpm(mapping.clarifier),
      sludge: rpm(mapping.sludge),
      dosing: six(i => rpm(mapping.dosing?.[i])),
      dosingMixers: six(i => rpm(mapping.dosing?.[i]?.mixer)),
      backwashPumps: two(i => rpm(mapping.backwashPumps?.[i])),
      blowers: two(i => rpm(mapping.blowers?.[i])),
      transferPumps: transferRpm,
    },
    dosingLevels: six(i => value(mapping.dosing?.[i]?.level)),
    valves,
  };
}

// Layout anchors in plant drawing coordinates, shared with pipe ports and labels.
export const chlorineStations = [
  { name: 'Pre-Cl 01', x: 57, y: 383 },
  { name: 'Pre-Cl 02', x: 155, y: 383 },
  { name: 'Post-Cl 01', x: 143, y: 817 },
  { name: 'Post-Cl 02', x: 143, y: 896 },
];
export const recycleStations = [
  { name: 'Recycle 01', x: 408, y: 711 },
  { name: 'Recycle 02', x: 536, y: 711 },
];
