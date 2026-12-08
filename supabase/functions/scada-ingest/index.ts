/// <reference path="./deno.d.ts" />
// deno-lint-ignore no-import-prefix
import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { wtpAdditionalSensors, decodeWtpEquipment, normalizeWtpFields, normalizeWtpReading, resolveWtpMotorFeedback, wtpMotorFeedback } from '../_shared/wtpEquipment.ts';
import { completeAnalogEvidence } from '../_shared/scadaAlertEvidence.ts';
// deno-lint-ignore no-import-prefix
import mqtt from "npm:mqtt@5.10.4";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-key",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

type Section = "intake" | "wtp" | "oht";
type Sensor = {
  id: string;
  mqttKey: string;
  label: string;
  unit: string;
  min: number;
  max: number;
  section: Section;
  subsection?: string;
  instrumentType: "pt" | "lt" | "flow" | "totalizer" | "kw" | "ph" | "turbidity" | "chlorine" | "pump" | "combined_pt" | "valve" | "fcv" | "temperature";
};
type MqttConfig = {
  broker_url: string | null;
  client_id: string | null;
  intake_topic: string | null;
  wtp_topic: string | null;
  oht_topic: string | null;
  oht_topic_2: string | null;
  oht_topic_3: string | null;
  oht_topic_4: string | null;
};
type ParsedMessage = {
  topic: string;
  payload: Record<string, unknown>;
  section: Section | "unknown";
  subsection?: string;
  timestamp: Date;
  raw?: string;
};

type AlertReadings = Record<string, number | null>;

function engineeringNumber(raw: unknown): number {
  if (typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '')) return Number(raw);
  return NaN;
}

// Ordinary RTUs do not use duplicate JSON members. WTP's named and anonymous
// register banks use their existing protocol-aware decoder instead.
function hasDuplicateMembers(raw: string): boolean {
  const objects: Set<string>[] = [];
  for (const match of raw.matchAll(/"(?:\\.|[^"\\])*"(\s*:)?|[{}]/g)) {
    const [token, colon] = match;
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else if (colon) {
      const key = (JSON.parse(token.slice(0, -colon.length)) as string).trim().toUpperCase();
      const current = objects.at(-1);
      if (current?.has(key)) return true;
      current?.add(key);
    }
  }
  return false;
}

function mergePacketFields(entries: [string, unknown][]): Record<string, unknown> {
  const fields: Record<string, unknown> = Object.create(null);
  const conflicts = new Set<string>();
  for (const [name, raw] of entries) {
    const key = name.trim().toUpperCase();
    if (!key || conflicts.has(key)) continue;
    if (Object.hasOwn(fields, key) && !Object.is(engineeringNumber(fields[key]), engineeringNumber(raw))) {
      delete fields[key];
      conflicts.add(key);
    } else {
      fields[key] = raw;
    }
  }
  return fields;
}

function sanitizeRtuValue(val: number | null | undefined, allowNegative: boolean = false): number {
  if (val === null || val === undefined) return 0.0;
  if (!Number.isFinite(val)) return 0.0;
  if (val < 0 && !allowNegative) return 0.0;
  if (val > 0 && val < 0.0001) return 0.0;
  if (val > 100000000) return 0.0;
  return Number(val.toFixed(2));
}

function normalizeSensorValue(sensor: Sensor, value: number): number {
  if (sensor.section === 'wtp') return normalizeWtpReading(value, sensor);
  if (!Number.isFinite(value)) return 0.0;
  const allowNegative = sensor.min < 0;
  const sanitized = sanitizeRtuValue(value, allowNegative);
  if (sanitized >= sensor.min && sanitized <= sensor.max) return sanitized;

  const isPercentagePosition = sensor.unit === "%" &&
    (sensor.instrumentType === "lt" || sensor.instrumentType === "fcv");
  if (isPercentagePosition && sanitized >= sensor.min - 2 && sanitized <= sensor.max + 2) {
    return Math.min(sensor.max, Math.max(sensor.min, sanitized));
  }

  return 0.0;
}

const DEFAULT_TOPICS = {
  INTAKE: "sahpur/intake/plc01/update",
  WTP: "sahpur/wtp/plc01/update",
  OHT1: "sahpur/oht1/plc01/update",
  OHT2: "shahpur-oht2",
};

const ohtSensors = (n: number): Sensor[] => {
  const prefix = `OHT${n}`;
  const subsection = `OHT-${n}`;
  return [
    { id: `${prefix}-PT`, mqttKey: n === 1 ? "OHT1_PT_ACT" : "PT1", label: "Inlet Pressure (PT)", unit: "Bar", min: 0, max: 10, section: "oht", subsection, instrumentType: "pt" },
    { id: `${prefix}-LT`, mqttKey: n === 1 ? "OHT1_LT_ACT" : "LT1", label: "Water Level (LT)", unit: "%", min: 0, max: 100, section: "oht", subsection, instrumentType: "lt" },
    { id: `${prefix}-Flow`, mqttKey: n === 1 ? "OHT_FLOW" : "FLOW", label: "Outlet Flow Meter", unit: "m³/hr", min: -50, max: 50, section: "oht", subsection, instrumentType: "flow" },
    { id: `${prefix}-Totalizer`, mqttKey: n === 1 ? "OHT_TOTALIZER" : "TOTALIZER", label: "Totalizer", unit: "m³", min: 0, max: 999999, section: "oht", subsection, instrumentType: "totalizer" },
  ];
};

const SENSORS: Sensor[] = [
  ...wtpAdditionalSensors,
  // === INTAKE sensors — Shahpur SCADA: RTU Device ID: 02500225110500007982 ===
  // mqttKey values match PLC tags from sahpur/intake/plc01/update
  { id: "INT-PT1", mqttKey: "PUMP1_PT1_ACT", label: "VT Pump 1 Pressure", unit: "Bar", min: 0, max: 10, section: "intake", instrumentType: "pt" },
  { id: "INT-PT2", mqttKey: "PUMP2_PT2_ACT", label: "VT Pump 2 Pressure", unit: "Bar", min: 0, max: 10, section: "intake", instrumentType: "pt" },
  { id: "INT-HeaderPT", mqttKey: "COMMON_HEADER_PT_ACT", label: "Main Header Pressure", unit: "Bar", min: 0, max: 10, section: "intake", instrumentType: "combined_pt" },
  { id: "INT-LT", mqttKey: "RLT_ACT", label: "River Level (RLT)", unit: "%", min: 0, max: 100, section: "intake", instrumentType: "lt" },
  { id: "INT-Flow-IN", mqttKey: "INLETFLOW", label: "Inlet Flow Meter", unit: "m³/hr", min: 0, max: 200, section: "intake", instrumentType: "flow" },
  { id: "INT-Totalizer-IN", mqttKey: "INLETTOTLIZER1", label: "Inlet Totalizer", unit: "m³", min: 0, max: 999999, section: "intake", instrumentType: "totalizer" },
  { id: "INT-Flow-OUT", mqttKey: "OUTLETFLOW", label: "Outlet Flow Meter", unit: "m³/hr", min: 0, max: 200, section: "intake", instrumentType: "flow" },
  { id: "INT-Totalizer-OUT", mqttKey: "OUTLETTOTLIZER1", label: "Outlet Totalizer", unit: "m³", min: 0, max: 999999, section: "intake", instrumentType: "totalizer" },
  { id: "INT-Pump1", mqttKey: "MOTOR1_ON", label: "VT Pump 1", unit: "", min: 0, max: 1, section: "intake", instrumentType: "pump" },
  { id: "INT-Pump2", mqttKey: "MOTOR2_ON", label: "VT Pump 2", unit: "", min: 0, max: 1, section: "intake", instrumentType: "pump" },
  // === WTP sensors — slave_id=1 & slave_id=4 (live data) ===
  { id: "WTP-LT-BW", mqttKey: "BACKWASH_TANK", label: "Backwash Level", unit: "%", min: 0, max: 100, section: "wtp", instrumentType: "lt" },
  { id: "WTP-LT-CW", mqttKey: "CWT", label: "Clear Water Level", unit: "%", min: 0, max: 100, section: "wtp", instrumentType: "lt" },
  { id: "WTP-PT1", mqttKey: "PUMP1_PT", label: "HT Pump 1 Pressure", unit: "Bar", min: 0, max: 10, section: "wtp", instrumentType: "pt" },
  { id: "WTP-PT2", mqttKey: "PUMP2_PT", label: "HT Pump 2 Pressure", unit: "Bar", min: 0, max: 10, section: "wtp", instrumentType: "pt" },
  { id: "WTP-HeaderPT", mqttKey: "PUMP_HOUSE_PT", label: "Combined Header Pressure", unit: "Bar", min: 0, max: 10, section: "wtp", instrumentType: "combined_pt" },
  { id: "WTP-Flow-OUT", mqttKey: "OUTLET_FLOW", label: "Outlet Flow Meter", unit: "m³/hr", min: 0, max: 200, section: "wtp", instrumentType: "flow" },
  { id: "WTP-Totalizer-OUT", mqttKey: "TOTALIZER", label: "Outlet Totalizer", unit: "m³", min: 0, max: 999999, section: "wtp", instrumentType: "totalizer" },
  { id: "WTP-TA-IN", mqttKey: "TURBIDITY_INLET", label: "Inlet Turbidity", unit: "NTU", min: 0, max: 100, section: "wtp", instrumentType: "turbidity" },
  { id: "WTP-PH", mqttKey: "PUMP_PH", label: "Outlet pH", unit: "pH", min: 0, max: 14, section: "wtp", instrumentType: "ph" },
  { id: "WTP-CL", mqttKey: "PUMP_CHLORINE", label: "Outlet Chlorine", unit: "PPM", min: 0, max: 20, section: "wtp", instrumentType: "chlorine" },
  { id: "WTP-TA", mqttKey: "PUMP_TURBIDITY", label: "Outlet Turbidity", unit: "NTU", min: 0, max: 100, section: "wtp", instrumentType: "turbidity" },
  { id: "WTP-TEM", mqttKey: "CWR_TEM", label: "Outlet Temperature", unit: "°C", min: 0, max: 60, section: "wtp", instrumentType: "temperature" },
  { id: "WTP-ROF-FB1", mqttKey: "ROF_FB1", label: "Rate of Flow (Filter Bed 1)", unit: "m³/hr", min: 0, max: 200, section: "wtp", instrumentType: "flow" },
  { id: "WTP-LOH-FB1", mqttKey: "LOH_FB1", label: "Loss of Head (FB1)", unit: "%", min: -100, max: 100, section: "wtp", instrumentType: "lt" },
  { id: "WTP-LOH-FB2", mqttKey: "LOH_FB2", label: "Loss of Head (FB2)", unit: "%", min: -100, max: 100, section: "wtp", instrumentType: "lt" },
  { id: "WTP-Pump1", mqttKey: "MOTOR1_INDACTOR", label: "HT Pump 1", unit: "", min: 0, max: 1, section: "wtp", instrumentType: "pump" },
  { id: "WTP-Pump2", mqttKey: "MOTOR2_INDACTOR", label: "HT Pump 2", unit: "", min: 0, max: 1, section: "wtp", instrumentType: "pump" },
  { id: "WTP-Trip1", mqttKey: "MOTOR1_TRIP", label: "HT Pump 1 Trip", unit: "", min: 0, max: 1, section: "wtp", instrumentType: "pump" },
  { id: "WTP-Trip2", mqttKey: "MOTOR2_TRIP", label: "HT Pump 2 Trip", unit: "", min: 0, max: 1, section: "wtp", instrumentType: "pump" },
  // === OHT sensors (Shahpur: 2 OHTs) ===
  ...ohtSensors(1), ...ohtSensors(2),
  { id: "OHT2-Totalizer2", mqttKey: "TOTALIZER2", label: "Totalizer 2", unit: "", min: 0, max: 999999, section: "oht", subsection: "OHT-2", instrumentType: "totalizer" },
];

const PT_TO_PUMP: Record<string, string> = {
  "INT-PT1": "INT-Pump1", "INT-PT2": "INT-Pump2",
  // WTP pumps are now directly driven by MOTOR1_INDACTOR / MOTOR2_INDACTOR — no PT derivation
};

// MQTT key aliases: maps legacy/alternative key names to canonical PLC tags
const MQTT_KEY_ALIASES: Record<string, string[]> = {
  // Intake tags — Shahpur PLC tags
  "INTAKEPT1": ["INTAKEPT1", "PUMP1_PT1_ACT", "PT_1", "PT1"],
  "PUMP1_PT1_ACT": ["PUMP1_PT1_ACT", "INTAKEPT1", "PT_1", "PT1"],
  "INTAKEPT2": ["INTAKEPT2", "PUMP2_PT2_ACT", "PT_2", "PT2"],
  "PUMP2_PT2_ACT": ["PUMP2_PT2_ACT", "INTAKEPT2", "PT_2", "PT2"],
  "INTAKEHDPT1": ["INTAKEHDPT1", "COMMON_HEADER_PT_ACT", "PT_3", "PT3"],
  "COMMON_HEADER_PT_ACT": ["COMMON_HEADER_PT_ACT", "INTAKEHDPT1", "PT_3", "PT3"],
  "INTAKERLT": ["INTAKERLT", "RLT_ACT", "RLT"],
  "RLT_ACT": ["RLT_ACT", "INTAKERLT", "RLT"],
  "MOTOR1_ON": ["MOTOR1_ON"],
  "MOTOR2_ON": ["MOTOR2_ON"],
  "INLETFLOW": ["INLETFLOW", "INFLOW1", "EFM_FLOW", "FLOW", "INT_FLOW", "IN_FLOW", "INLET_FLOW"],
  "INFLOW1": ["INFLOW1", "INLETFLOW", "EFM_FLOW", "FLOW", "INT_FLOW", "IN_FLOW", "INLET_FLOW"],
  "INLETTOTLIZER1": ["INLETTOTLIZER1", "INLETTOTALIZER1", "INTotalizer1H", "INTOTALIZER1H", "EFM", "INT_TOT"],
  "INTotalizer1H": ["INTotalizer1H", "INLETTOTLIZER1", "INLETTOTALIZER1", "INTOTALIZER1H", "EFM", "INT_TOT"],
  "OUTLETFLOW": ["OUTLETFLOW", "OUTFLOW2", "OUTFLOW1", "OUT_FLOW", "CLR_FLOW", "OUTLET_FLOW"],
  "OUTFLOW2": ["OUTFLOW2", "OUTLETFLOW", "OUTFLOW1", "OUT_FLOW", "CLR_FLOW", "OUTLET_FLOW"],
  "OUTLETTOTLIZER1": ["OUTLETTOTLIZER1", "OUTLETTOTALIZER1", "OUTTotalizer1H", "OUTTOTALIZER1H", "OUT_TOT"],
  "OUTTotalizer1H": ["OUTTotalizer1H", "OUTLETTOTLIZER1", "OUTLETTOTALIZER1", "OUTTOTALIZER1H", "OUT_TOT"],
  // OHT tags — Shahpur tags
  "OHT1_PT_ACT": ["OHT1_PT_ACT", "OHT_PT_1", "PT_1", "PT1", "PT_01", "PT"],
  "OHT1_LT_ACT": ["OHT1_LT_ACT", "OHT_LT", "LT", "LEVEL"],
  "OHT_TOTALIZER": ["OHT_TOTALIZER", "OHT_POSICUMVALUE", "TOTALIZER"],
  "OHT_PT_1": ["OHT_PT_1", "OHT1_PT_ACT", "PT_1", "PT1", "PT_01", "PT"],
  "OHT_PT_2": ["OHT_PT_2", "PT_2", "PT2", "PT_02"],
  "OHT_LT": ["OHT_LT", "OHT1_LT_ACT", "LT", "LEVEL", "Level"],
  "OHT_FLOW": ["OHT_FLOW", "FLOW", "Flow", "EFM_FLOW"],
  "OHT_POSICUMVALUE": ["OHT_POSICUMVALUE", "OHT_TOTALIZER", "TOTALIZER", "POSICUMVALUE", "EFM"],
  "OHT_DECPOSICUMVALUE": ["OHT_DECPOSICUMVALUE", "DECPOSICUMVALUE"],
  // WTP tags — slave_id=1 real PLC keys (canonical, self-aliased)
  "TURBIDITY_INLET": ["TURBIDITY_INLET"],
  "ROF_FB1": ["ROF_FB1"],
  "LOH_FB1": ["LOH_FB1"],
  "LOH_FB2": ["LOH_FB2"],
  "BACKWASH_TANK": ["BACKWASH_TANK", "BW_LT", "BW_LEVEL"],
  "CWT": ["CWT", "CWR_LT", "CWR_LEVEL"],
  "PUMP_HOUSE_PT": ["PUMP_HOUSE_PT", "PT_3"],
  "PUMP_TURBIDITY": ["PUMP_TURBIDITY", "CWR_TB"],
  "PUMP_PH": ["PUMP_PH", "CWR_PH"],
  "PUMP_CHLORINE": ["PUMP_CHLORINE", "CWR_CL"],
  "PUMP1_PT": ["PUMP1_PT", "PT_1"],
  "PUMP2_PT": ["PUMP2_PT", "PT_2"],
  "MOTOR1_INDACTOR": ["MOTOR1_INDACTOR"],
  "MOTOR1_TRIP": ["MOTOR1_TRIP"],
  "MOTOR2_INDACTOR": ["MOTOR2_INDACTOR"],
  "MOTOR2_TRIP": ["MOTOR2_TRIP"],
  // WTP tags — slave_id=4 outlet EFM
  "OUTLET_FLOW": ["OUTLET_FLOW", "CLR_EFM_FLOW", "FLOW_OUT"],
  "TOTALIZER": ["TOTALIZER", "CLR_EFM", "TOTALIZER_OUT"],
  // WTP tag — pending commissioning sensor
  "CWR_TEM": ["CWR_TEM"],
};

/** Check if an MQTT key matches a sensor's expected key, including aliases */
function mqttKeyMatches(sensorMqttKey: string, incomingKey: string): boolean {
  if (!sensorMqttKey) return false;
  // Exact match (case-insensitive)
  if (sensorMqttKey.toUpperCase() === incomingKey.toUpperCase()) return true;
  // Check aliases
  const aliases = MQTT_KEY_ALIASES[sensorMqttKey];
  if (aliases) {
    return aliases.some(a => a.toUpperCase() === incomingKey.toUpperCase());
  }
  return false;
}

function getDefaultSetpoints(sensor: Sensor): { high: number | null; low: number | null } {
  switch (sensor.instrumentType) {
    case 'pt': // Pressure: high at 80% of max, low at 10% of max
      return { high: sensor.max * 0.8, low: sensor.max * 0.1 };
    case 'lt': // Level: high at 90%, low at 15%
      return { high: sensor.max * 0.9, low: sensor.max * 0.15 };
    case 'flow': // Flow: high at 90% of max, low at 0 (no low alarm)
      return { high: sensor.max * 0.9, low: null };
    case 'ph': // pH: normal range 6.5-8.5
      return { high: 8.5, low: 6.5 };
    case 'turbidity': // Turbidity: high alarm only
      return { high: sensor.section === 'wtp' && (sensor.id.includes('TA-IN') || sensor.id.includes('RAW')) ? 50 : 5, low: null };
    case 'chlorine': // Chlorine: 0.2-1.0 mg/L safe range
      return { high: 1.0, low: 0.2 };
    case 'temperature': // Temperature: water treatment normal range
      return { high: 35, low: 5 };
    case 'combined_pt': // Combined pressure
      return { high: sensor.max * 0.8, low: sensor.max * 0.1 };
    default:
      return { high: null, low: null };
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function registerEntries(items: unknown[], allowFlatObjects: boolean): Record<string, unknown>[] {
  return items.flatMap(item => {
    if (!isObject(item)) return [];
    const tag = item.name ?? item.tag ?? item.key;
    if (typeof tag !== 'string' || !tag.trim()) {
      return allowFlatObjects && tag === undefined ? [item] : [];
    }
    if (item.err !== undefined && String(item.err) !== '0') return [{ [tag]: NaN }];
    if (Object.hasOwn(item, 'value')) return [{ [tag]: item.value }];
    if (Object.hasOwn(item, 'val')) return [{ [tag]: item.val }];
    return [];
  });
}

function parsePayload(payload: string): Record<string, unknown>[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return [];
  }
  if (hasDuplicateMembers(payload)) return [];
  if (Array.isArray(parsed)) return registerEntries(parsed, true);
  if (!isObject(parsed)) return [];
  if (isObject(parsed.equipment_data)) return [parsed.equipment_data];

  const rData = (isObject(parsed.params) ? parsed.params.r_data : undefined) ?? parsed.r_data;
  if (Array.isArray(rData)) return registerEntries(rData, false);

  const keys = Object.keys(parsed);
  const tagKey = keys.find(k => k.toUpperCase() === 'TAG');
  const valKey = keys.find(k => k.toUpperCase() === 'VALUE');
  if (tagKey && valKey && keys.length <= 3) {
    const tag = parsed[tagKey];
    return typeof tag === 'string' && tag.trim() ? [{ [tag]: parsed[valKey] }] : [];
  }
  return Object.entries(parsed).flatMap(([key, value]) => {
    if (key === 'params' || key === 'r_data' || !key.trim()) return [];
    if (!isObject(value)) return [{ [key]: value }];
    if (value.err !== undefined && String(value.err) !== '0') return [{ [key]: NaN }];
    return Object.hasOwn(value, 'value') ? [{ [key]: value.value }] : [];
  });
}

function topicSetup(cfg: MqttConfig | null) {
  const topics = {
    INTAKE: Deno.env.get("MQTT_TOPIC_INTAKE") || cfg?.intake_topic || DEFAULT_TOPICS.INTAKE,
    WTP: Deno.env.get("MQTT_TOPIC_WTP") || cfg?.wtp_topic || DEFAULT_TOPICS.WTP,
    OHT1: Deno.env.get("MQTT_TOPIC_OHT1") || cfg?.oht_topic || DEFAULT_TOPICS.OHT1,
    OHT2: Deno.env.get("MQTT_TOPIC_OHT2") || cfg?.oht_topic_2 || DEFAULT_TOPICS.OHT2,
  };
  const topicToSection = new Map<string, { section: Section; subsection?: string }>([
    [topics.INTAKE, { section: "intake" }],
    [topics.WTP, { section: "wtp" }],
    [topics.OHT1, { section: "oht", subsection: "OHT-1" }],
    [topics.OHT2, { section: "oht", subsection: "OHT-2" }],
  ]);
  // Subscribe to wildcard patterns for Shahpur
  topicToSection.set("sahpur/#", { section: "intake" });
  topicToSection.set("shahpur/#", { section: "intake" });
  for (const [key, path] of Object.entries(DEFAULT_TOPICS)) {
    topicToSection.set(path, key === 'INTAKE' ? { section: 'intake' } : key === 'WTP'
      ? { section: 'wtp' } : { section: 'oht', subsection: `OHT-${key.slice(3)}` });
  }
  return { topics: [...topicToSection.keys()].filter(Boolean), topicToSection };
}

function normalizeBrokerUrl(url: string | null | undefined): string {
  let raw = Deno.env.get("MQTT_BACKEND_URL") || url || "mqtt://mqtt.orbitengineerings.com:1883";
  if (raw.includes("mqtt.orbitengineerings.com") && /^wss?:/.test(raw)) {
    return "mqtt://mqtt.orbitengineerings.com:1883";
  }
  if (raw.includes("broker.hivemq.com")) {
    raw = "mqtt://mqtt.orbitengineerings.com:1883";
  }
  return raw;
}

async function collectSnapshot(
  cfg: MqttConfig | null, captureWindowMs: number,
  onMessage?: (message: ParsedMessage) => Promise<void>,
  onConnected?: () => Promise<void>,
): Promise<ParsedMessage[]> {
  const brokerUrl = normalizeBrokerUrl(cfg?.broker_url);
  const { topics, topicToSection } = topicSetup(cfg);
  const messages: ParsedMessage[] = [];

  return await new Promise((resolve, reject) => {
    const client = mqtt.connect(brokerUrl, {
      clientId: `${cfg?.client_id || "shahpur-backend"}-${crypto.randomUUID().slice(0, 8)}`,
      username: Deno.env.get("MQTT_USERNAME") || "",
      password: Deno.env.get("MQTT_PASSWORD") || "",
      protocolVersion: 4,
      clean: true,
      connectTimeout: 10_000,
      reconnectPeriod: onMessage ? 2000 : 0,
      keepalive: 15,
    });
    let settled = false;
    let writes = Promise.resolve();
    let writeError: Error | undefined;

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { client.end(true); } catch { /* ignore */ }
      writes.then(() => {
        if (writeError) reject(writeError);
        else if (err && messages.length === 0) reject(err);
        else resolve(messages);
      });
    };
    const timer = setTimeout(() => finish(), captureWindowMs);

    client.on("connect", () => {
      console.log(`Connected to MQTT broker at ${brokerUrl}, subscribing to: ${topics.join(", ")}`);
      client.subscribe(topics, { qos: 0 }, (err, grants) => {
        if (err) return finish(err);
        if (!grants?.some(grant => grant.qos < 128)) return finish(new Error('MQTT subscriptions rejected'));
        if (!settled && onConnected) writes = writes.then(onConnected).catch(err => { writeError = err; });
      });
    });
    client.on("message", (topic, payload, packet) => {
      // Retained packets have no trustworthy acquisition timestamp in these RTUs.
      if (settled || packet.retain) return;
      const timestamp = new Date();
      const raw = payload.toString();
      const deviceIsOht2 = /"id"\s*:\s*"00601924123100045318"/.test(raw);
      let mapped: Pick<ParsedMessage, 'section' | 'subsection'> | undefined = deviceIsOht2 ? {section: "oht" as const, subsection: "OHT-2"} : topicToSection.get(topic);
      if (!mapped || mapped.section === "unknown") {
        const lowerTopic = topic.toLowerCase();
        if (lowerTopic.includes("wtp")) {
          mapped = { section: "wtp" };
        } else if (lowerTopic.includes("intake") || lowerTopic.includes("int")) {
          mapped = { section: "intake" };
        } else if (lowerTopic.includes("oht")) {
          const sub = lowerTopic.includes("02") || lowerTopic.includes("oht2") || lowerTopic.includes("oht-2") ? "OHT-2" : "OHT-1";
          mapped = { section: "oht", subsection: sub };
        } else {
          if (raw.includes("ROF_FB1") || raw.includes("LOH_FB1") || raw.includes("CWT") || raw.includes("BACKWASH_TANK")) {
            mapped = { section: "wtp" };
          } else if (raw.includes("PUMP1_PT1_ACT") || raw.includes("COMMON_HEADER_PT_ACT") || raw.includes("RLT_ACT") || raw.includes("INTAKEPT")) {
            mapped = { section: "intake" };
          } else if (raw.includes("OHT_PT_1") || raw.includes("OHT_LT") || raw.includes("OHT1_PT_ACT") || raw.includes("OHT1_LT_ACT") || raw.includes("OHT_TOTALIZER") || raw.includes("02500225110500007512")) {
            mapped = { section: "oht", subsection: "OHT-1" };
          } else {
            mapped = { section: "unknown" as const };
          }
        }
      }
      const parts = () => parsePayload(raw).flatMap(part => Object.entries(part));
      const combined = mapped.section === 'wtp'
        ? decodeWtpEquipment(raw) ?? normalizeWtpFields(parts())
        : mergePacketFields(parts());
      if (Object.keys(combined).length > 0) {
        const message = { topic, payload: combined, timestamp, raw, ...mapped };
        messages.push(message);
        if (onMessage) writes = writes.then(() => onMessage(message)).catch(err => { writeError = err; });
      }
    });
    client.on("error", (err: Error) => {
      console.error('MQTT transport:', err.message);
      if (!onMessage) finish(err);
    });
    client.on("close", () => { if (!onMessage && !settled && messages.length > 0) finish(); });
  });
}

function mapReadings(msg: ParsedMessage, alertReadings?: AlertReadings) {
  if (msg.section === 'unknown') return [];
  const sensors = SENSORS.filter(s => s.section === msg.section && (msg.section !== 'oht' || !s.subsection || s.subsection === msg.subsection) && s.mqttKey);
  const rows = new Map<string, {tag_id: string; section: Section; value: number | null; quality: string; received_at: string; mqtt_topic: string}>();

  // 32-bit combined registers for Intake Totalizers: ((65535 x H) + L) / 100
  // Real PLC RTU sends:
  //   Inlet: INLETTOTLIZER1 (High) and INLETTOTLIZER2 (Low)
  //   Outlet: OUTLETTOTLIZER1 (High) and OUTLETTOTLIZER2 (Low)
  // Also supports INLETTOTALIZER1/2, INTotalizer1H/L, OUTTotalizer1H/L
  if (msg.section === 'intake') {
    const p = msg.payload;

    const findVal = (...keys: string[]): number | undefined => {
      const names = new Set(keys.map(key => key.toUpperCase()));
      const values = Object.entries(p).filter(([key]) => names.has(key.toUpperCase())).map(([, raw]) => engineeringNumber(raw));
      if (values.some(value => !Object.is(value, values[0]))) return undefined;
      return values[0];
    };
    const storeTotalizer = (tagId: string, high?: number, low?: number) => {
      const faultWord = (high !== undefined && !Number.isFinite(high)) || (low !== undefined && !Number.isFinite(low));
      if (!faultWord && (high === undefined || low === undefined)) return;
      const engineering = ((65535 * (high ?? NaN)) + (low ?? NaN)) / 100;
      const fault = !Number.isFinite(engineering);
      const value = fault ? null : sanitizeRtuValue(engineering);
      if (alertReadings) alertReadings[tagId] = fault ? null : engineering;
      rows.set(tagId, {
        tag_id: tagId, section: 'intake', value, quality: fault ? 'fault' : 'good',
        received_at: msg.timestamp.toISOString(), mqtt_topic: msg.topic,
      });
    };

    // Inlet Totalizer: High word (INLETTOTLIZER1 / INTotalizer1H) & Low word (INLETTOTLIZER2 / INTotalizer1L)
    const inH = findVal('INLETTOTLIZER1', 'INLETTOTALIZER1', 'INTotalizer1H', 'INTOTALIZER1H');
    const inL = findVal('INLETTOTLIZER2', 'INLETTOTALIZER2', 'INTotalizer1L', 'INTOTALIZER1L');
    storeTotalizer('INT-Totalizer-IN', inH, inL);

    // Outlet Totalizer: High word (OUTLETTOTLIZER1 / OUTTotalizer1H) & Low word (OUTLETTOTLIZER2 / OUTTotalizer1L)
    const outH = findVal('OUTLETTOTLIZER1', 'OUTLETTOTALIZER1', 'OUTTotalizer1H', 'OUTTOTALIZER1H');
    const outL = findVal('OUTLETTOTLIZER2', 'OUTLETTOTALIZER2', 'OUTTotalizer1L', 'OUTToalizer1L', 'OUTTOTALIZER1L');
    storeTotalizer('INT-Totalizer-OUT', outH, outL);
  }

  const bySensor = new Map<Sensor, number>();
  const conflicts = new Set<Sensor>();
  for (const [key, raw] of Object.entries(msg.payload)) {
    // Skip raw 16-bit totalizer words so they do not overwrite the combined 32-bit totalizers
    const upperKey = key.toUpperCase();
    if (
      upperKey === 'INLETTOTLIZER1' || upperKey === 'INLETTOTLIZER2' ||
      upperKey === 'INLETTOTALIZER1' || upperKey === 'INLETTOTALIZER2' ||
      upperKey === 'INTOTALIZER1H' || upperKey === 'INTOTALIZER1L' ||
      upperKey === 'OUTLETTOTLIZER1' || upperKey === 'OUTLETTOTLIZER2' ||
      upperKey === 'OUTLETTOTALIZER1' || upperKey === 'OUTLETTOTALIZER2' ||
      upperKey === 'OUTTOTALIZER1H' || upperKey === 'OUTTOALIZER1L' || upperKey === 'OUTTOTALIZER1L'
    ) {
      continue;
    }
    const sensor = sensors.find(s => mqttKeyMatches(s.mqttKey, key));
    if (!sensor || conflicts.has(sensor)) continue;
    const value = engineeringNumber(raw);
    if (bySensor.has(sensor) && !Object.is(bySensor.get(sensor), value)) {
      bySensor.delete(sensor);
      conflicts.add(sensor);
    } else {
      bySensor.set(sensor, value);
    }
  }

  for (const [sensor, value] of bySensor) {
    if (rows.has(sensor.id)) continue;
    if (alertReadings) alertReadings[sensor.id] = Number.isFinite(value) ? value : null;
    if (!Number.isFinite(value)) {
      rows.set(sensor.id, {tag_id:sensor.id, section:sensor.section, value:null, quality:'fault',
        received_at:msg.timestamp.toISOString(), mqtt_topic:msg.topic});
      continue;
    }
    // equipment_data values are already in their instrument engineering units.
    // LOH_FB1/LOH_FB2 are percentages, so preserve the PLC value as published.
    if (sensor.subsection === 'OHT-2') {
      // The signed meter's display scale is not a PLC validation limit.
      rows.set(sensor.id, {tag_id:sensor.id, section:sensor.section, value,
        quality:'good', received_at:msg.timestamp.toISOString(), mqtt_topic:msg.topic});
      continue;
    }
    const normalized = normalizeSensorValue(sensor, value);
    rows.set(sensor.id, {tag_id:sensor.id, section:sensor.section, value:normalized,
      quality:'good', received_at:msg.timestamp.toISOString(), mqtt_topic:msg.topic});
    const pump = PT_TO_PUMP[sensor.id];
    if (pump) {
      const direct = sensors.find(s => s.id === pump);
      if (direct && !bySensor.has(direct) && !conflicts.has(direct)) {
        rows.set(pump, {tag_id:pump,section:sensor.section,value:normalized > 1.5 ? 1 : 0,
          quality:'good',received_at:msg.timestamp.toISOString(),mqtt_topic:msg.topic});
      }
    }
  }
  return [...rows.values()];
}

async function packetHash(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function recordAlertEvidence(supabase: SupabaseClient, runId: string, message: ParsedMessage, readings: AlertReadings) {
  const station = message.section === 'oht' ? message.subsection?.replace('-', '').toLowerCase() : message.section;
  if (!station || station === 'unknown' || message.raw === undefined || !Object.keys(readings).length) return;
  const { allZero, signatureInput } = completeAnalogEvidence(station, readings, message.timestamp.getTime());
  const [packetKey, fingerprint] = await Promise.all([
    packetHash(`${message.topic}\n${message.raw}`),
    signatureInput === null ? null : packetHash(signatureInput),
  ]);
  const {error} = await supabase.rpc('scada_alert_record_packet', {
    p_station: station,
    p_received_at: message.timestamp.toISOString(),
    p_readings: readings,
    p_fingerprint: fingerprint,
    p_all_zero: allZero,
    p_run_id: runId,
    p_packet_key: packetKey,
  }).abortSignal(AbortSignal.timeout(1500));
  if (error) throw error;
}

async function runCollector(supabase: SupabaseClient, cfg: MqttConfig | null, runId: string) {
  let messages = 0, saved = 0;
  const pendingAlerts: {message: ParsedMessage; readings: AlertReadings}[] = [];
  let alertWorker: Promise<void> | undefined;
  let alertWriteWarned = false;
  function queueAlertEvidence(message: ParsedMessage, readings: AlertReadings) {
    // The queue is independent of telemetry persistence and bounded during a DB outage.
    if (pendingAlerts.length >= 32) pendingAlerts.shift();
    pendingAlerts.push({message, readings});
    alertWorker ??= (async () => {
      for (let next = pendingAlerts.shift(); next; next = pendingAlerts.shift()) {
        try {
          await recordAlertEvidence(supabase, runId, next.message, next.readings);
        } catch {
          if (!alertWriteWarned) console.warn('SCADA alert evidence unavailable for this collector run');
          alertWriteWarned = true;
        }
      }
      alertWorker = undefined;
    })();
  }
  try {
    // Only insert missing definitions; preserve operator alarm configuration.
    const { error: configError } = await supabase.from('tag_config').upsert(SENSORS.map(s => ({
      tag_id:s.id,section:s.section,label:s.label,unit:s.unit,is_active:true,alarm_enabled:true,
    })), {onConflict:'section,tag_id',ignoreDuplicates:true});
    if (configError) throw configError;
    await collectSnapshot(cfg, 75000, async message => {
      const alertReadings: AlertReadings = {};
      const readings = mapReadings(message, alertReadings);
      if (!readings.length) return;
      let lastError;
      for (let attempt = 0; attempt < 3; attempt++) {
        const {data,error} = await supabase.rpc('ingest_telemetry',{readings});
        if (!error) { saved += Number(data || 0); lastError = undefined; break; }
        lastError = error;
        await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
      }
      if (lastError) throw lastError;
      queueAlertEvidence(message, alertReadings);
      messages++;
      const {error} = await supabase.from('telemetry_ingest_runs').update({
        status:'receiving',last_message_at:message.timestamp.toISOString(),message_count:messages,saved_count:saved,
      }).eq('id',runId);
      if (error) throw error;
    }, async () => {
      const {error} = await supabase.from('telemetry_ingest_runs').update({status:'connected',connected_at:new Date().toISOString()}).eq('id',runId);
      if (error) throw error;
    });
    const {error} = await supabase.from('telemetry_ingest_runs').update({
      status:messages ? 'completed' : 'no_data',finished_at:new Date().toISOString(),message_count:messages,saved_count:saved,
    }).eq('id',runId);
    if (error) throw error;
  } catch (err) {
    const message = err instanceof Error ? err.message : JSON.stringify(err);
    console.error('Collector failed:', message);
    await supabase.from('telemetry_ingest_runs').update({status:'failed',finished_at:new Date().toISOString(),error_message:message}).eq('id',runId);
  } finally {
    // The collector is already owned by waitUntil; finish queued evidence before it exits.
    await alertWorker;
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  const started = Date.now();
  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const supabase = createClient(supabaseUrl, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  try {
    let mode: "snapshot" | "live" | "collect" = "snapshot";
    if (req.method === "POST") {
      try {
        const body = await req.json();
        if (body?.mode === "live") mode = "live";
        if (body?.mode === "collect") mode = "collect";
      } catch {
        // pg_cron sends an empty body; that is the normal persistent snapshot.
      }
    }

    const { data: cfgRow } = await supabase.from("gis_config").select("cron_secret").order("created_at", { ascending: false }).limit(1).maybeSingle();
    const authHeader = req.headers.get("Authorization");
    const cronKey = req.headers.get("x-cron-key");
    const isCron = !!cronKey && cronKey === cfgRow?.cron_secret;
    const token = authHeader?.replace(/^Bearer\s+/i, '') || '';
    const {data: authData} = !isCron && token ? await supabase.auth.getUser(token) : {data:{user:null}};
    const isAuthorized = isCron || (mode === 'live' && !!authData.user);

    if (!isAuthorized) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    const { data: mqttCfg } = await supabase.from("mqtt_config").select("*").limit(1).maybeSingle();
    if (mode === 'collect') {
      const runId = crypto.randomUUID();
      const {error} = await supabase.from('telemetry_ingest_runs').insert({id:runId});
      if (error) throw error;
      // Respond before pg_net's deadline. The worker explicitly owns the job.
      EdgeRuntime.waitUntil(runCollector(supabase, mqttCfg as MqttConfig | null, runId));
      return new Response(JSON.stringify({accepted:true,run_id:runId}), {status:202,headers:{...corsHeaders,'Content-Type':'application/json'}});
    }
    if (mode === 'live') {
      const {data,error} = await supabase.from('telemetry_latest').select('*');
      if (error) throw error;
      const telemetry = Object.fromEntries((data || []).map(row => [row.tag_id,{
        value:row.value,timestamp:row.received_at,quality:row.quality,section:row.section,
      }]));
      return new Response(JSON.stringify({success:true,mode,saved_count:0,telemetry}), {headers:{...corsHeaders,'Content-Type':'application/json'}});
    }
    // Scheduled alarm/consumption processing reads the durable collector cache.
    // It never opens a second sampling window or writes a cached value as new history.
    const { data: latestRows, error: latestError } = await supabase.from('telemetry_latest')
      .select('*').eq('quality','good').gte('received_at',new Date(Date.now()-5*60*1000).toISOString());
    if (latestError) throw latestError;
    const byTag = new Map<string, {sensor:Sensor;value:number;topic:string;at:string;receivedAt:string}>();
    for (const row of latestRows || []) {
      const sensor = SENSORS.find(s => s.id === row.tag_id);
      if (sensor && row.value !== null) byTag.set(sensor.id,{
        sensor,value:row.value,topic:row.mqtt_topic,at:row.received_at,receivedAt:row.received_at,
      });
    }
    if (!byTag.size) return new Response(JSON.stringify({success:true,saved_count:0,message:'No recent telemetry'}),
      {headers:{...corsHeaders,'Content-Type':'application/json'}});

    const tagRows = Array.from(byTag.values()).map(({ sensor }) => ({
      section: sensor.section, tag_id: sensor.id, label: sensor.label, unit: sensor.unit,
      is_active: true, activated_at: new Date().toISOString(), alarm_enabled: true,
    }));
    const uniqueTagRows = Array.from(new Map(tagRows.map(r => [`${r.section}-${r.tag_id}`, r])).values());
    if (uniqueTagRows.length > 0) {
      // FIX 1a: ignoreDuplicates:true → safely inserts NEW tags without overwriting
      // user-configured alarm_enabled / setpoints on existing tags.
      await supabase.from("tag_config").upsert(uniqueTagRows, { onConflict: "section,tag_id", ignoreDuplicates: true });

      // FIX 1b: Separately patch label + unit so stale DB values (e.g. "METER" → "%")
      // are always corrected to match the current sensor definition, without touching
      // alarm_enabled, high_setpoint, low_setpoint, or other user-controlled columns.
      await Promise.all(uniqueTagRows.map(row =>
        supabase.from("tag_config")
          .update({ label: row.label, unit: row.unit })
          .eq("section", row.section)
          .eq("tag_id", row.tag_id)
      ));
    }

    const { data: configs, error: cfgErr } = await supabase
      .from("tag_config")
      .select("id,section,tag_id,high_setpoint,low_setpoint,alarm_enabled")
      .in("tag_id", uniqueTagRows.map(r => r.tag_id));
    if (cfgErr) throw new Error(`tag_config lookup failed: ${cfgErr.message}`);
    // Backend Alarm Detection & Debounce (bulk query)
    const alarmsToInsert: Record<string, string | number | boolean | null>[] = [];
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();

    // Single bulk query: fetch all recent alarms to deduplicate in-memory
    const { data: recentAlarms } = await supabase
      .from("alarms")
      .select("tag_id, alarm_type")
      .gte("created_at", tenMinutesAgo);
    const recentAlarmSet = new Set(
      (recentAlarms || []).map(a => `${a.tag_id}-${a.alarm_type}`)
    );

    for (const entry of Array.from(byTag.values())) {
      const { sensor, value, topic } = entry;

      // A motor trip requires the stopped feedback from the same observation.
      const isTripSensor = sensor.section === 'wtp' && (sensor.id === 'WTP-Trip1' || sensor.id === 'WTP-Trip2' || sensor.mqttKey.endsWith('TRIP_FB'));
      if (isTripSensor) {
        const motor = wtpMotorFeedback.find(pair => pair.tripTag === sensor.id);
        const run = motor ? byTag.get(motor.runTag) : undefined;
        const confirmed = motor
          ? resolveWtpMotorFeedback(run?.value, value, run?.receivedAt === entry.receivedAt && run.topic === topic) === 'Trip'
          : value === 1;
        if (confirmed && !recentAlarmSet.has(`${sensor.id}-High`)) {
          const cfg = configs?.find(c => c.tag_id === sensor.id && c.section === sensor.section);
          alarmsToInsert.push({
            tag_id: sensor.id,
            tag_config_id: cfg?.id || null,
            label: sensor.label,
            value: 1,
            unit: '',
            alarm_type: 'High',
            message: `CRITICAL: ${sensor.label} — trip feedback active (backend:5min detection)`,
            section: sensor.section,
            source: 'backend:5min',
            acknowledged: false,
            email_sent: false,
          });
        }
        continue; // Skip standard High/Low for trip sensors
      }

      // Skip all other pump/totalizer sensors for standard alarm evaluation
      if (sensor.instrumentType === "pump" || sensor.instrumentType === "valve" || sensor.instrumentType === "totalizer") continue;

      const cfg = configs?.find(c => c.tag_id === sensor.id && c.section === sensor.section);
      const dbId = cfg?.id;
      const alarmEnabled = cfg ? cfg.alarm_enabled !== false : true;

      if (!alarmEnabled) continue;

      const defaults = getDefaultSetpoints(sensor);
      const highThreshold = cfg?.high_setpoint != null ? Number(cfg.high_setpoint) : (defaults.high ?? null);
      const lowThreshold = cfg?.low_setpoint != null ? Number(cfg.low_setpoint) : (defaults.low ?? null);

      let alarmType: "High" | "Low" | null = null;
      if (highThreshold !== null && value > highThreshold) {
        alarmType = "High";
      } else if (lowThreshold !== null && value < lowThreshold) {
        alarmType = "Low";
      }

      if (alarmType && !recentAlarmSet.has(`${sensor.id}-${alarmType}`)) {
        const thresholdVal = alarmType === "High" ? highThreshold : lowThreshold;
        alarmsToInsert.push({
          tag_id: sensor.id,
          tag_config_id: dbId || null,
          label: sensor.label,
          value,
          unit: sensor.unit,
          alarm_type: alarmType,
          message: `Alarm: ${sensor.label} ${alarmType} (${value.toFixed(2)} ${sensor.unit}) - Threshold: ${thresholdVal}`,
          section: sensor.section,
          source: "backend:5min",
          acknowledged: false,
          email_sent: false,
        });
      }
    }

    if (alarmsToInsert.length > 0) {
      const { error: alarmErr } = await supabase.from("alarms").insert(alarmsToInsert);
      if (alarmErr) console.error("Failed to insert backend alarms:", alarmErr.message);
    }

    const { error: rpcErr } = await supabase.rpc("refresh_consumption_from_historian", {
      _from: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      _to: new Date().toISOString(),
    });
    if (rpcErr) console.warn("Consumption refresh failed:", rpcErr.message);

    return new Response(JSON.stringify({
      success: true,
      mode,
      saved_count: 0,
      checked_tags: byTag.size,
      duration_ms: Date.now() - started,
    }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  } catch (err) {
    console.error("scada-ingest failed", err);
    return new Response(JSON.stringify({ success: false, error: err instanceof Error ? err.message : String(err), duration_ms: Date.now() - started }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
