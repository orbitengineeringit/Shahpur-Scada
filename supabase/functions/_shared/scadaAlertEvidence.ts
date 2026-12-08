import configured from '../../../config/alertConfig.json' with { type: 'json' };

export type OperatingMode = 'always_active' | 'intermittent_or_standby' | 'intentionally_off';

export interface TagRule {
  mode?: OperatingMode;
  binary?: boolean;
  minValid?: number;
  maxValid?: number;
  jumpDetectionEnabled?: boolean;
  maxDeltaPerMin?: number | null;
  flatlineDetectionEnabled?: boolean;
  flatlineMinutes?: number;
  dependsOnTag?: string;
  dependsOnAlternateTag?: string;
  dependsOnMin?: number;
  dependencyEnabled?: boolean;
  minWhenRunning?: number;
  mutedUntil?: string | null;
}

export interface StationRule {
  name: string;
  mode: OperatingMode;
  mutedUntil?: string | null;
  analogSignatureTags: string[];
  tags: Record<string, TagRule>;
}

export interface AlertConfiguration {
  siteName: string;
  timing: typeof configured.timing;
  stations: Record<string, StationRule>;
  instrumentDefaults: TagRule;
  commissioning: typeof configured.commissioning;
}

export const alertConfig = configured as AlertConfiguration;

export function isMuted(rule: Pick<TagRule, 'mode' | 'mutedUntil'>, now: number): boolean {
  return rule.mode === 'intentionally_off' || !!rule.mutedUntil && Date.parse(rule.mutedUntil) > now;
}

export function completeAnalogEvidence(stationId: string, readings: Record<string, number | null>, now = Date.now()) {
  const station: StationRule | undefined = alertConfig.stations[stationId];
  if (!station || isMuted(station, now)) return { allZero: null, signatureInput: null };
  const active = (tag: string) => !isMuted({ ...alertConfig.instrumentDefaults, ...station.tags[tag] }, now);
  const core = station.analogSignatureTags.filter(active);
  const complete = core.length >= 2 && core.every(tag => Number.isFinite(readings[tag]));
  const entries = Object.entries(readings).filter(([tag]) => active(tag)).sort(([left], [right]) => left.localeCompare(right));
  const analog = entries.filter(([tag]) => station.tags[tag] && !station.tags[tag].binary && !tag.includes('Totalizer'));
  const hasNonzeroAnalog = analog.some(([, value]) => Number.isFinite(value) && value !== 0);
  return {
    allZero: hasNonzeroAnalog ? false : complete && analog.every(([, value]) => value === 0) ? true : null,
    signatureInput: complete && entries.every(([, value]) => Number.isFinite(value)) ? JSON.stringify(entries) : null,
  };
}
