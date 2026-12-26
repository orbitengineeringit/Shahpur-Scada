import { engineeringNumber } from './measurement.ts';

const drives: Record<string,string> = {
  FLASH_MIXER:'Flash mixer', ALUM_AG01:'Alum agitator 1', ALUM_AG02:'Alum agitator 2',
  LIME_AG01:'Lime agitator 1', LIME_AG02:'Lime agitator 2', AIR_BLOWER:'Air blower',
  PRE_CL01:'Pre-chlorination 1', PRE_CL02:'Pre-chlorination 2',
  POST_CL01:'Post-chlorination 1', POST_CL02:'Post-chlorination 2',
  RECYCLE_PUMP01:'Recycle pump 1', RECYCLE_PUMP02:'Recycle pump 2', SLDP_PUMP:'Sludge pump',
};
const section = 'wtp' as const;
function feedback(key: string, label: string, instrumentType: 'pump' | 'valve') {
  return { id:'WTP-' + key, mqttKey:key, label, min:0, max:1, unit:'', section, type:'digital' as const, instrumentType };
}
const valves = Array.from({ length:7 }, (_, i) => (i < 2 ? 'CWR_VALVE' : 'VALVE') + (i + 1));
export const wtpAdditionalSensors = [
  ...Object.entries(drives).flatMap(([base,label]) => [
    feedback(base + '_RUN_FB', label + ' running', 'pump'),
    feedback(base + (base === 'ALUM_AG02' ? 'TRIP_FB' : '_TRIP_FB'), label + ' trip', 'pump'),
  ]),
  ...valves.flatMap((base,i) => ['OPEN','CLOSE','TRIP','REMOTE'].map(state =>
    feedback(base + '_' + state + '_FB', (i < 2 ? 'CWR valve ' : 'Valve ') + (i + 1) + ' ' + state.toLowerCase(), 'valve'))),
  { id:'WTP-PH-IN', mqttKey:'RAW_PH_SCALED', label:'Raw water pH', unit:'pH', min:0, max:14, section, subsection:'raw-water', type:'analog' as const, instrumentType:'ph' as const },
  { id:'WTP-PLC-PT3', mqttKey:'PT3', label:'Pressure transmitter 3', unit:'Bar', min:0, max:10, section, type:'analog' as const, instrumentType:'pt' as const },
  { id:'WTP-OCFM', mqttKey:'OCFM_SCALED', label:'OCFM (PLC reading)', unit:'', min:-1e8, max:1e8, section, type:'analog' as const, instrumentType:'flow' as const },
];

const aliases: Record<string,string> = {
  PT1:'PUMP1_PT', PT2:'PUMP2_PT', CWR_LT_SCALED:'CWT', BACKWASH_LT_SCALED:'BACKWASH_TANK',
  RAW_TURBIDITY_SCALED:'TURBIDITY_INLET', CWR_PH_SCALED:'PUMP_PH', CWR_TURBIDITY_SCALED:'PUMP_TURBIDITY',
  CWR_CHLORINE_SCALED:'PUMP_CHLORINE', ROF_SCALED:'ROF_FB1', LOH_SCALED:'LOH_FB1', LOH02_SCALED:'LOH_FB2',
  PT_1:'PUMP1_PT', PT_2:'PUMP2_PT', PT_3:'PUMP_HOUSE_PT',
  CWR_LT:'CWT', CWR_LEVEL:'CWT', BW_LT:'BACKWASH_TANK', BW_LEVEL:'BACKWASH_TANK',
  CWR_TB:'PUMP_TURBIDITY', CWR_PH:'PUMP_PH', CWR_CL:'PUMP_CHLORINE',
  CLR_EFM_FLOW:'OUTLET_FLOW', FLOW_OUT:'OUTLET_FLOW', CLR_EFM:'TOTALIZER', TOTALIZER_OUT:'TOTALIZER',
  CWR_PUMP1_RUN_FB:'MOTOR1_INDACTOR', CWR_PUMP1_TRIP_FB:'MOTOR1_TRIP',
  CWR_PUMP2_RUN_FB:'MOTOR2_INDACTOR', CWR_PUMP2_TRIP_FB:'MOTOR2_TRIP', ALUM_AG02_TRIP_FB:'ALUM_AG02TRIP_FB',
};
const canonical = (key: string) => Object.prototype.hasOwnProperty.call(aliases,key) ? aliases[key] : key;

export const wtpMotorFeedback = [
  { name: 'CWR Pump 01', runTag: 'WTP-Pump1', tripTag: 'WTP-Trip1', runKey: 'MOTOR1_INDACTOR' },
  { name: 'CWR Pump 02', runTag: 'WTP-Pump2', tripTag: 'WTP-Trip2', runKey: 'MOTOR2_INDACTOR' },
  ...Object.entries(drives).map(([prefix, name]) => ({
    name, runTag: `WTP-${prefix}_RUN_FB`, tripTag: `WTP-${canonical(prefix + '_TRIP_FB')}`,
    runKey: prefix + '_RUN_FB',
  })),
];

// For these auxiliaries the display follows the TRIP input even when RUN
// is asserted. That indicates the signal, not proof the motor has stopped.
// Keep the original bits and the separate stopped-motor alarm rule intact.
const pairedRunTags = new Set([
  'WTP-RECYCLE_PUMP01_RUN_FB', 'WTP-RECYCLE_PUMP02_RUN_FB', 'WTP-AIR_BLOWER_RUN_FB',
]);
export function isPairedWtpRunTag(id?: string) {
  return !!id && pairedRunTags.has(id);
}

export function resolveWtpMotorFeedback(run: unknown, trip: unknown, sameSample: boolean, runTag?: string) {
  if (isPairedWtpRunTag(runTag)) {
    if (!sameSample) return undefined;
    // An asserted trip input is still meaningful if the RUN copies disagree.
    // Only the display passes runTag. Alarms still require a verified stop.
    if (trip === 1) return 'Trip';
    if (trip !== 0 || (run !== 0 && run !== 1)) return undefined;
  }
  if (run === 1) return 'Run';
  if (run === 0) return trip === 1 && sameSample ? 'Trip' : 'Off';
  return undefined;
}

const binary = new Set([...wtpAdditionalSensors.filter(s => s.type === 'digital').map(s => s.mqttKey),
  'MOTOR1_INDACTOR','MOTOR1_TRIP','MOTOR2_INDACTOR','MOTOR2_TRIP']);
export const WTP_INVALID_FEEDBACK = 'invalid-wtp-feedback';
export const WTP_MIXED_DIGITAL = 'mixed-wtp-digital';
export const WTP_PLC_RUN_INPUT = 'wtp-plc-run-input';
export function isRecycleRunTag(id: string) {
  return id === 'WTP-RECYCLE_PUMP01_RUN_FB' || id === 'WTP-RECYCLE_PUMP02_RUN_FB';
}
const tripInputs = new Set([...binary].filter(key => key.endsWith('TRIP_FB') || key.endsWith('_TRIP')));

export function normalizeWtpFields(entries: Iterable<[string,unknown]>): Record<string,number | string> {
  const result: Record<string,number | string> = Object.create(null);
  for (const [name,raw] of entries) {
    if (!name) continue;
    const key = canonical(name.trim().toUpperCase());
    const value = engineeringNumber(raw);
    const bad = !Number.isFinite(value) || (binary.has(key) && value !== 0 && value !== 1)
      || ((key === 'LOH_FB1' || key === 'LOH_FB2') && Math.abs(value) > 100);
    const previous = result[key];
    if (bad || previous === WTP_INVALID_FEEDBACK) {
      result[key] = WTP_INVALID_FEEDBACK;
    } else if (binary.has(key) && previous !== undefined && previous !== value) {
      // A zero is a valid digital state. Never vote, take the last copy, or
      // discard the key (which could leave a previous ON active). A trip
      // assertion remains visible even if the other bank has a zero.
      result[key] = tripInputs.has(key) ? 1 : WTP_MIXED_DIGITAL;
    // Analog duplicates can contain a zero placeholder. Keep genuine zeros.
    } else if (previous === undefined || previous === 0 || previous === value) {
      result[key] = value;
    } else if (value !== 0) {
      result[key] = WTP_INVALID_FEEDBACK;
    }
  }
  function checkPair(a: string, b: string) {
    if (result[a] === 1 && result[b] === 1) result[a] = result[b] = WTP_INVALID_FEEDBACK;
  }
  for (const base of valves) checkPair(base + '_OPEN_FB',base + '_CLOSE_FB');
  return result;
}

// This Shahpur RTU repeats 23 registers inside its equipment packet. Recognize
// the specific all-zero second bank, never a lone [1,0], a reversed pair,
// a partial frame, or a second bank with any live register. This qualifies
// the PLC indication only. Never promote it to verified motor operation.
const recycleBank = [
  'PT1','PT2','PT3','CWR_LT_SCALED','BACKWASH_LT_SCALED','OCFM_SCALED',
  'RAW_PH_SCALED','RAW_TURBIDITY_SCALED','CWR_PH_SCALED','CWR_TURBIDITY_SCALED',
  'CWR_CHLORINE_SCALED','LOH_SCALED','POST_CL02_TRIP_FB',
  'RECYCLE_PUMP01_RUN_FB','RECYCLE_PUMP01_TRIP_FB','RECYCLE_PUMP02_RUN_FB','RECYCLE_PUMP02_TRIP_FB',
  'SLDP_PUMP_RUN_FB','SLDP_PUMP_TRIP_FB','AIR_BLOWER_RUN_FB','AIR_BLOWER_TRIP_FB','ROF_SCALED','LOH02_SCALED',
];
const bankNames = new Set(recycleBank);
const bankAliases = new Set(recycleBank.map(canonical));
const levelKeys = ['CWR_LT_SCALED','BACKWASH_LT_SCALED'];

function markRecycleInputs(entries: [string,unknown][], decoded: Record<string, number | string>) {
  if (decoded.RECYCLE_PUMP01_RUN_FB !== WTP_MIXED_DIGITAL &&
      decoded.RECYCLE_PUMP02_RUN_FB !== WTP_MIXED_DIGITAL) return;
  const registers = new Map<string,number[]>();
  for (const [name,raw] of entries) {
    const key = name.trim().toUpperCase();
    // Extra aliases or unexpected repeating fields may indicate a changed layout.
    if (!bankNames.has(key) && (bankAliases.has(canonical(key)) || registers.has(key))) return;
    const copies = registers.get(key) ?? [];
    copies.push(engineeringNumber(raw));
    registers.set(key,copies);
  }
  let activeAnalogs = 0;
  for (const key of recycleBank) {
    const copies = registers.get(key);
    if (!copies || copies.length !== 2 || copies[1] !== 0 || !Number.isFinite(copies[0]) ||
        decoded[canonical(key)] === WTP_INVALID_FEEDBACK) return;
    if (!binary.has(key) && copies[0] > 0) activeAnalogs++;
  }
  // Require independent nonzero analogs including a plausible tank level.
  if (activeAnalogs < 3 || !levelKeys.some(key => {
    const first = registers.get(key)![0];
    return first > 0 && first <= 100;
  })) return;
  for (const key of ['RECYCLE_PUMP01_RUN_FB','RECYCLE_PUMP02_RUN_FB']) {
    if (decoded[key] === WTP_MIXED_DIGITAL && registers.get(key)![0] === 1) {
      decoded[key] = WTP_PLC_RUN_INPUT;
    }
  }
}

/** Index each JSON member before parsing so duplicate names survive at every depth.
 * Accept flat readings and named/anonymous equipment banks; leave legacy shapes to their decoder. */
export function decodeWtpEquipment(raw: string): Record<string,number | string> | undefined {
  const names: string[] = [];
  try {
    const indexed = raw.replace(/"(?:\\.|[^"\\])*"(\s*:)?/g, (token, colon: string | undefined) => {
      if (!colon) return token;
      names.push(JSON.parse(token.slice(0,-colon.length)));
      return '"' + (names.length - 1) + '":';
    });
    const root = JSON.parse(indexed);
    if (!root || typeof root !== 'object' || Array.isArray(root)) return;
    const entries: [string,unknown][] = [];
    let equipment = false;
    for (const [index,value] of Object.entries(root)) {
      const name = names[Number(index)];
      if ((name === 'equipment_data' || !name) && value && typeof value === 'object' && !Array.isArray(value)) {
        equipment = true;
        for (const [id,reading] of Object.entries(value)) entries.push([names[Number(id)],reading]);
      }
    }
    if (!equipment) {
      if (Object.keys(root).some(i => ['params','r_data','tag','value'].includes(names[Number(i)]?.toLowerCase()))) return;
      if (Object.values(root).some(v => v !== null && typeof v === 'object')) return;
      for (const [id,reading] of Object.entries(root)) entries.push([names[Number(id)],reading]);
    }
    const decoded = normalizeWtpFields(entries);
    markRecycleInputs(entries,decoded);
    return decoded;
  } catch {
    // A truncated equipment envelope must never fall through to legacy fragment recovery.
    return /"(?:equipment_data)?"\s*:/.test(raw) ? {} : undefined;
  }
}
