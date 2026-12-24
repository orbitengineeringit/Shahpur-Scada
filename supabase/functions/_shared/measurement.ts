/** Validation shared by direct MQTT, the collector, cloud playback and Garud.
 * Gauge scales and operator alarm setpoints must never rewrite a measurement.
 * These broad screening limits are provisional, not meter calibration values.
 */
export const screeningMax = {
  flow: 3000, pt: 40, combined_pt: 40, turbidity: 4000, chlorine: 100,
  temperature: 100, totalizer: 4_294_967_295, ph: 14,
} as const;

export function engineeringNumber(raw: unknown): number {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  if (typeof raw !== 'string') return NaN;
  const text = raw.trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return NaN;
  const value = Number(text);
  if (!Number.isFinite(value) || (value === 0 && /[1-9]/.test(text.split(/e/i)[0]))) return NaN;
  return value;
}

type SensorRange = {
  id?: string; instrumentType?: string; unit?: string; min: number; max: number;
};

/** Null is a quality fault. An actual numeric zero remains a valid sample. */
export function validateMeasurement(raw: unknown, sensor: SensorRange): number | null {
  const value = engineeringNumber(raw);
  if (!Number.isFinite(value) || (value !== 0 && Math.abs(value) < 1e-12)) return null;
  const type = sensor.instrumentType;
  if (type === 'pump' || type === 'valve') return value === 0 || value === 1 ? value : null;
  if ((type === 'lt' || type === 'fcv') && sensor.unit === '%') {
    // The PLC supplies signed loss of head directly. Only tank/position sensors
    // retain the existing two-point upper saturation allowance.
    if (sensor.min < 0) return Math.abs(value) <= 100 ? value : null;
    return value >= 0 && value <= 102 ? Math.min(100, value) : null;
  }
  if (type && Object.prototype.hasOwnProperty.call(screeningMax, type)) {
    const max = screeningMax[type as keyof typeof screeningMax];
    const signed = type === 'flow' && (sensor.min < 0 || sensor.id === 'WTP-OCFM');
    return value >= (signed ? -max : 0) && value <= max ? value : null;
  }
  return value >= sensor.min && value <= sensor.max ? value : null;
}

/** An absent half is incomplete. A reported bad word faults the whole meter. */
export function intakeTotalizer(high?: number, low?: number): number | null | undefined {
  for (const word of [high, low]) {
    if (word !== undefined && (!Number.isInteger(word) || word < 0 || word > 65535)) return null;
  }
  if (high === undefined || low === undefined) return undefined;
  return (65535 * high + low) / 100;
}
