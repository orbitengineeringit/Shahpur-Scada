/**
 * SHAHPUR SCADA - COMPLETE SENSOR CONFIGURATION
 * 
 * Project: Improvement of Water Supply in Shahpur, Dist- Sagar, Madhya Pradesh (Package-6i)
 * District: Sagar (Code: 427) — NOTE: Location is Sagar District, NOT Betul
 * ULB: Shahpur (Code: 0492)
 * Client: Madhya Pradesh Urban Development Company Limited (MPUDCL)
 * Capacity: 1.75 MLD
 * Contractor: M/s. IEL & MCPPLJV Pvt. Ltd.
 * System Integrator: M/s Orbit Engineering Solutions
 * 
 * MQTT topic paths are loaded securely from the database at runtime.
 * Only topic keys (OHT1, OHT2, INTAKE, WTP) are defined here.
 * 
 * Stations:
 * - Intake PLC: sahpur/intake/plc01/update (Device ID: 02500225110500007982)
 * - OHT-1 (Bus Station OHT): sahpur/oht/plc01/update (Device ID: 02500225110500007512)
 * - OHT-2: RTU 00601924123100045318
 * - WTP PLC: sahpur/wtp/plc01/update (Device IDs: slave_id=1 & slave_id=4)
 */

export type SectionType = 'oht' | 'intake' | 'wtp';

export interface ShahpurSensor {
  id: string;
  mqttKey: string;
  label: string;
  unit: string;
  min: number;
  max: number;
  section: SectionType;
  subsection?: string;
  type: 'analog' | 'digital' | 'totalizer';
  instrumentType: 'pt' | 'lt' | 'flow' | 'totalizer' | 'valve' | 'kw' | 'pump' | 'ph' | 'turbidity' | 'chlorine' | 'fcv' | 'combined_pt' | 'temperature';
  notInstalled?: boolean;
  pendingCommissioning?: boolean;
  /** If this is a pump, which PT sensor ID drives its ON/OFF status */
  derivedFromPt?: string;
}


// ==================== OHT SENSORS ====================
// Shahpur OHT Model:
// OHT-1: Bus Station OHT (Live)
// OHT-2: signed flow and two individually reported counters
// Keys: OHT_PT_1, OHT_LT, OHT_FLOW, OHT_POSICUMVALUE
const createOhtSensors = (ohtNum: number, isPending: boolean = false): ShahpurSensor[] => {
  const prefix = `OHT${ohtNum}`;
  const sub = `OHT-${ohtNum}`;
  return [
    {
      id: `${prefix}-PT`,
      mqttKey: ohtNum === 1 ? 'OHT1_PT_ACT' : 'PT1',
      label: 'Inlet Pressure (PT)',
      unit: 'Bar',
      min: 0,
      max: 10,
      section: 'oht',
      subsection: sub,
      type: 'analog',
      instrumentType: 'pt',
      pendingCommissioning: isPending,
    },
    {
      id: `${prefix}-LT`,
      mqttKey: ohtNum === 1 ? 'OHT1_LT_ACT' : 'LT1',
      label: 'Level Transducer',
      unit: '%',
      min: 0,
      max: 100,
      section: 'oht',
      subsection: sub,
      type: 'analog',
      instrumentType: 'lt',
      pendingCommissioning: isPending,
    },
    {
      id: `${prefix}-Flow`,
      mqttKey: ohtNum === 1 ? 'OHT_FLOW' : 'FLOW',
      label: 'Outlet Flow Meter',
      unit: 'm³/hr',
      min: -50,
      max: 50,
      section: 'oht',
      subsection: sub,
      type: 'analog',
      instrumentType: 'flow',
      pendingCommissioning: isPending,
    },
    {
      id: `${prefix}-Totalizer`,
      mqttKey: ohtNum === 1 ? 'OHT_TOTALIZER' : 'TOTALIZER',
      label: 'Totalizer',
      unit: 'm³',
      min: 0,
      max: 999999,
      section: 'oht',
      subsection: sub,
      type: 'totalizer',
      instrumentType: 'totalizer',
      pendingCommissioning: isPending,
    },
  ];
};

export const OHT1_SENSORS = createOhtSensors(1, false);
export const OHT2_SENSORS: ShahpurSensor[] = [
  ...createOhtSensors(2),
  { id: 'OHT2-Totalizer2', mqttKey: 'TOTALIZER2', label: 'Totalizer 2', unit: '', min: 0, max: 999999,
    section: 'oht', subsection: 'OHT-2', type: 'totalizer', instrumentType: 'totalizer' },
];
export const ALL_OHT_SENSORS = [...OHT1_SENSORS, ...OHT2_SENSORS];

// ==================== INTAKE SENSORS ====================
// Intake PLC: sahpur/intake/plc01/update (Device ID: 02500225110500007982)
// Totalizers are received as high/low 16-bit words: ((65535 × High) + Low) / 100
export const INTAKE_SENSORS: ShahpurSensor[] = [
  { id: 'INT-PT1', mqttKey: 'PUMP1_PT1_ACT', label: 'VT Pump 1 Pressure', unit: 'Bar', min: 0, max: 10, section: 'intake', type: 'analog', instrumentType: 'pt' },
  { id: 'INT-PT2', mqttKey: 'PUMP2_PT2_ACT', label: 'VT Pump 2 Pressure', unit: 'Bar', min: 0, max: 10, section: 'intake', type: 'analog', instrumentType: 'pt' },
  { id: 'INT-HeaderPT', mqttKey: 'COMMON_HEADER_PT_ACT', label: 'Main Header Pressure', unit: 'Bar', min: 0, max: 10, section: 'intake', type: 'analog', instrumentType: 'combined_pt' },
  { id: 'INT-LT', mqttKey: 'RLT_ACT', label: 'River Level (RLT)', unit: '%', min: 0, max: 100, section: 'intake', type: 'analog', instrumentType: 'lt' },
  { id: 'INT-Flow-IN', mqttKey: 'INLETFLOW', label: 'Inlet Flow Meter', unit: 'm³/hr', min: 0, max: 200, section: 'intake', type: 'analog', instrumentType: 'flow' },
  { id: 'INT-Totalizer-IN', mqttKey: 'INLETTOTLIZER1', label: 'Inlet Totalizer', unit: 'm³', min: 0, max: 999999, section: 'intake', type: 'totalizer', instrumentType: 'totalizer' },
  { id: 'INT-Flow-OUT', mqttKey: 'OUTLETFLOW', label: 'Outlet Flow Meter', unit: 'm³/hr', min: 0, max: 200, section: 'intake', type: 'analog', instrumentType: 'flow' },
  { id: 'INT-Totalizer-OUT', mqttKey: 'OUTLETTOTLIZER1', label: 'Outlet Totalizer', unit: 'm³', min: 0, max: 999999, section: 'intake', type: 'totalizer', instrumentType: 'totalizer' },
  { id: 'INT-Pump1', mqttKey: 'MOTOR1_ON', label: 'VT Pump 1', unit: '', min: 0, max: 1, section: 'intake', type: 'digital', instrumentType: 'pump', derivedFromPt: 'INT-PT1' },
  { id: 'INT-Pump2', mqttKey: 'MOTOR2_ON', label: 'VT Pump 2', unit: '', min: 0, max: 1, section: 'intake', type: 'digital', instrumentType: 'pump', derivedFromPt: 'INT-PT2' },
];

// ==================== WTP SENSORS ====================
// WTP PLC: sahpur/wtp/plc01/update
// slave_id=1: process sensors; slave_id=4: outlet EFM
import { wtpAdditionalSensors } from '../../supabase/functions/_shared/wtpEquipment';

export const WTP_SENSORS: ShahpurSensor[] = [
  ...wtpAdditionalSensors,
  // Levels — real data from slave_id=1
  { id: 'WTP-LT-BW', mqttKey: 'BACKWASH_TANK', label: 'Backwash Level', unit: '%', min: 0, max: 100, section: 'wtp', type: 'analog', instrumentType: 'lt' },
  { id: 'WTP-LT-CW', mqttKey: 'CWT', label: 'Clear Water Level', unit: '%', min: 0, max: 100, section: 'wtp', type: 'analog', instrumentType: 'lt' },
  // Pressures — real data from slave_id=1
  { id: 'WTP-PT1', mqttKey: 'PUMP1_PT', label: 'HT Pump 1 Pressure', unit: 'Bar', min: 0, max: 10, section: 'wtp', type: 'analog', instrumentType: 'pt' },
  { id: 'WTP-PT2', mqttKey: 'PUMP2_PT', label: 'HT Pump 2 Pressure', unit: 'Bar', min: 0, max: 10, section: 'wtp', type: 'analog', instrumentType: 'pt' },
  { id: 'WTP-HeaderPT', mqttKey: 'PUMP_HOUSE_PT', label: 'Combined Header Pressure', unit: 'Bar', min: 0, max: 10, section: 'wtp', type: 'analog', instrumentType: 'combined_pt' },
  // Outlet — real data from slave_id=4
  { id: 'WTP-Flow-OUT', mqttKey: 'OUTLET_FLOW', label: 'Outlet Flow Meter', unit: 'm³/hr', min: 0, max: 200, section: 'wtp', subsection: 'outlet', type: 'analog', instrumentType: 'flow' },
  { id: 'WTP-Totalizer-OUT', mqttKey: 'TOTALIZER', label: 'Outlet Totalizer', unit: 'm³', min: 0, max: 999999, section: 'wtp', subsection: 'outlet', type: 'totalizer', instrumentType: 'totalizer' },
  // Analyzers — inlet turbidity and outlet instruments are installed.
  { id: 'WTP-TA-IN', mqttKey: 'TURBIDITY_INLET', label: 'Inlet Turbidity', unit: 'NTU', min: 0, max: 100, section: 'wtp', subsection: 'raw-water', type: 'analog', instrumentType: 'turbidity' },
  { id: 'WTP-PH', mqttKey: 'PUMP_PH', label: 'Outlet pH', unit: 'pH', min: 0, max: 14, section: 'wtp', subsection: 'outlet', type: 'analog', instrumentType: 'ph' },
  { id: 'WTP-CL', mqttKey: 'PUMP_CHLORINE', label: 'Outlet Chlorine', unit: 'PPM', min: 0, max: 20, section: 'wtp', subsection: 'outlet', type: 'analog', instrumentType: 'chlorine' },
  { id: 'WTP-TA', mqttKey: 'PUMP_TURBIDITY', label: 'Outlet Turbidity', unit: 'NTU', min: 0, max: 100, section: 'wtp', subsection: 'outlet', type: 'analog', instrumentType: 'turbidity' },
  // Temperature — no live data yet (pending commissioning); hidden from cards view
  { id: 'WTP-TEM', mqttKey: 'CWR_TEM', label: 'Outlet Temperature', unit: '°C', min: 0, max: 60, section: 'wtp', subsection: 'outlet', type: 'analog', instrumentType: 'temperature', pendingCommissioning: true, notInstalled: true },
  // Filter Bed sensors — real data from slave_id=1
  { id: 'WTP-ROF-FB1', mqttKey: 'ROF_FB1', label: 'Rate of Flow (Filter Bed 1)', unit: 'm³/hr', min: 0, max: 200, section: 'wtp', subsection: 'filter', type: 'analog', instrumentType: 'flow' },
  { id: 'WTP-LOH-FB1', mqttKey: 'LOH_FB1', label: 'Loss of Head (FB1)', unit: '%', min: -100, max: 100, section: 'wtp', subsection: 'filter', type: 'analog', instrumentType: 'lt' },
  { id: 'WTP-LOH-FB2', mqttKey: 'LOH_FB2', label: 'Loss of Head (FB2)', unit: '%', min: -100, max: 100, section: 'wtp', subsection: 'filter', type: 'analog', instrumentType: 'lt' },
  // HT Pumps — now directly driven by PLC digital outputs
  { id: 'WTP-Pump1', mqttKey: 'MOTOR1_INDACTOR', label: 'HT Pump 1', unit: '', min: 0, max: 1, section: 'wtp', type: 'digital', instrumentType: 'pump' },
  { id: 'WTP-Pump2', mqttKey: 'MOTOR2_INDACTOR', label: 'HT Pump 2', unit: '', min: 0, max: 1, section: 'wtp', type: 'digital', instrumentType: 'pump' },
  // HT Pump Trip indicators — real data from slave_id=1
  { id: 'WTP-Trip1', mqttKey: 'MOTOR1_TRIP', label: 'HT Pump 1 Trip', unit: '', min: 0, max: 1, section: 'wtp', type: 'digital', instrumentType: 'pump' },
  { id: 'WTP-Trip2', mqttKey: 'MOTOR2_TRIP', label: 'HT Pump 2 Trip', unit: '', min: 0, max: 1, section: 'wtp', type: 'digital', instrumentType: 'pump' },
];

// ==================== ALL SENSORS ====================
export const ALL_SENSORS = [...ALL_OHT_SENSORS, ...INTAKE_SENSORS, ...WTP_SENSORS];

// ==================== PT → PUMP DERIVATION MAP ====================
export const PT_TO_PUMP_MAP: Record<string, string> = {};
ALL_SENSORS.filter(s => s.derivedFromPt).forEach(pump => {
  PT_TO_PUMP_MAP[pump.derivedFromPt!] = pump.id;
});

// ==================== MQTT TOPICS ====================
export const MQTT_TOPIC_KEYS = ['OHT1', 'OHT2', 'INTAKE', 'WTP'] as const;

const getEnv = (key: string): string | undefined => {
  if (typeof import.meta !== 'undefined' && import.meta.env) {
    return import.meta.env[key];
  }
  if (typeof process !== 'undefined' && process.env) {
    return process.env[key];
  }
  return undefined;
};

// Default topics for Shahpur plant
export const DEFAULT_MQTT_TOPICS: Record<string, string> = {
  INTAKE: getEnv('VITE_MQTT_TOPIC_INTAKE') || getEnv('NEXT_PUBLIC_MQTT_TOPIC_INTAKE') || 'sahpur/intake/plc01/update',
  OHT1:   getEnv('VITE_MQTT_TOPIC_OHT1')   || getEnv('NEXT_PUBLIC_MQTT_TOPIC_OHT1')   || 'sahpur/oht1/plc01/update',
  OHT2:   getEnv('VITE_MQTT_TOPIC_OHT2')   || getEnv('NEXT_PUBLIC_MQTT_TOPIC_OHT2')   || 'shahpur-oht2',
  WTP:    getEnv('VITE_MQTT_TOPIC_WTP')    || getEnv('NEXT_PUBLIC_MQTT_TOPIC_WTP')    || 'sahpur/wtp/plc01/update',
};

// Mutable map — initialized with station defaults
export const MQTT_TOPICS: Record<string, string> = { ...DEFAULT_MQTT_TOPICS };

// Built dynamically when topics are loaded from DB or Vault
export const TOPIC_TO_SECTION: Record<string, { section: SectionType; subsection?: string }> = {};

export const ALL_MQTT_TOPICS: string[] = [];

/** Called by MqttContext after loading topics from database or Vault */
export const setTopicsFromDb = (topics: Record<string, string>) => {
  if (!topics) return;
  for (const [key, val] of Object.entries(topics)) {
    if (val) MQTT_TOPICS[key] = val;
    else if (DEFAULT_MQTT_TOPICS[key]) MQTT_TOPICS[key] = DEFAULT_MQTT_TOPICS[key];
  }
  for (const k in TOPIC_TO_SECTION) delete TOPIC_TO_SECTION[k];
  const sectionMap: Record<string, { section: SectionType; subsection?: string }> = {
    OHT1: { section: 'oht', subsection: 'OHT-1' },
    OHT2: { section: 'oht', subsection: 'OHT-2' },
    INTAKE: { section: 'intake' },
    WTP: { section: 'wtp' },
  };
  for (const [key, topic] of Object.entries(MQTT_TOPICS)) {
    if (topic && sectionMap[key]) {
      TOPIC_TO_SECTION[topic] = sectionMap[key];
    }
  }
  ALL_MQTT_TOPICS.length = 0;
  ALL_MQTT_TOPICS.push(...Object.values(MQTT_TOPICS).filter(Boolean));
};

// Initialize TOPIC_TO_SECTION immediately with default topics
setTopicsFromDb(DEFAULT_MQTT_TOPICS);

// Helper functions
export const getSensorsForSubsection = (subsection: string): ShahpurSensor[] => {
  return ALL_SENSORS.filter(s => s.subsection === subsection);
};

export const getSensorsForSection = (section: SectionType): ShahpurSensor[] => {
  return ALL_SENSORS.filter(s => s.section === section);
};

export const getAnalogSensors = (section: SectionType, subsection?: string): ShahpurSensor[] => {
  return ALL_SENSORS.filter(s => 
    s.section === section && 
    s.type === 'analog' && 
    (!subsection || s.subsection === subsection)
  );
};

export const getPumpSensors = (section: SectionType): ShahpurSensor[] => {
  return ALL_SENSORS.filter(s => s.section === section && s.instrumentType === 'pump');
};

// Valid MQTT keys per section
export const VALID_OHT_KEYS = [
  'OHT1_PT_ACT', 'OHT1_LT_ACT', 'OHT_FLOW', 'OHT_TOTALIZER',
  'OHT_PT_1', 'OHT_PT_2', 'OHT_LT', 'OHT_POSICUMVALUE', 'OHT_DECPOSICUMVALUE',
  // Backward compatibility / alias keys
  'PT', 'PT1', 'PT_01', 'LT', 'LT1', 'LEVEL', 'FLOW', 'TOTALIZER', 'TOTALIZER2',
];

export const VALID_INTAKE_KEYS = [
  'PUMP1_PT1_ACT', 'PUMP2_PT2_ACT', 'COMMON_HEADER_PT_ACT', 'RLT_ACT',
  'MOTOR1_ON', 'MOTOR1_TRIP', 'MOTOR2_ON', 'MOTOR2_TRIP',
  'INTAKEPT1', 'INTAKEPT2', 'INTAKEHDPT1', 'INTAKERLT',
  'INLETFLOW', 'INLETTOTLIZER1', 'INLETTOTLIZER2', 'INLETTOTALIZER1', 'INLETTOTALIZER2',
  'OUTLETFLOW', 'OUTLETTOTLIZER1', 'OUTLETTOTLIZER2', 'OUTLETTOTALIZER1', 'OUTLETTOTALIZER2',
  'INFLOW1', 'INTotalizer1H', 'INTotalizer1L',
  'OUTFLOW2', 'OUTTotalizer1H', 'OUTToalizer1L', 'OUTTotalizer1L',
  // Backward compatibility / aliases
  'PT_1', 'PT_2', 'PT_3', 'RLT', 'EFM', 'EFM_FLOW',
];

export const VALID_WTP_KEYS = [
  ...wtpAdditionalSensors.map(sensor => sensor.mqttKey),
  // slave_id=1 — process sensors (real data)
  'TURBIDITY_INLET', 'ROF_FB1', 'LOH_FB1', 'LOH_FB2',
  'BACKWASH_TANK', 'CWT', 'PUMP_HOUSE_PT',
  'PUMP_TURBIDITY', 'PUMP_PH', 'PUMP_CHLORINE',
  'PUMP1_PT', 'PUMP2_PT',
  'MOTOR1_INDACTOR', 'MOTOR1_TRIP', 'MOTOR2_INDACTOR', 'MOTOR2_TRIP',
  // slave_id=4 — outlet EFM (real data)
  'OUTLET_FLOW', 'TOTALIZER',
  // pending commissioning sensor (kept for future live data)
  'CWR_TEM',
  // Backward compatibility / alias keys
  'PT_1', 'PT_2', 'PT_3', 'BW_LT', 'BW_LEVEL', 'CWR_LT', 'CWR_LEVEL',
  'CWR_PH', 'CWR_CL', 'CWR_TB', 'CLR_EFM_FLOW', 'CLR_EFM',
];

/** Only run feedback for physical pumps belongs in pump counts and runtime reports. */
export const isPumpRunTag = (id: string) => /^(?:INT|WTP)-Pump[12]$|^WTP-(?:RECYCLE_PUMP0[12]|SLDP_PUMP)_RUN_FB$/.test(id);
