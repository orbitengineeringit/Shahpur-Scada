import { type AlertConfiguration, alertConfig, isMuted, type StationRule, type TagRule } from './scadaAlertEvidence.ts';
import { wtpAdditionalSensors, wtpMotorFeedback } from './wtpEquipment.ts';

export const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const wtpDigitalRules = Object.fromEntries(wtpAdditionalSensors.filter(sensor => sensor.type === 'digital').map(sensor =>
  [sensor.id, { mode: 'intermittent_or_standby', binary: true } satisfies TagRule]
));
for (const pump of wtpMotorFeedback) {
  wtpDigitalRules[pump.runTag] = wtpDigitalRules[pump.tripTag] = { mode: 'intermittent_or_standby', binary: true };
}
const wtpTrips = new Map(wtpMotorFeedback.map(pump => [pump.tripTag, pump]));

export interface Observation { at: number; value: number | null }
interface Gap { from: number; to: number }

export interface StationEvidence {
  lastActiveAt: number | null;
  firstLiveAt?: number | null;
  readings: Record<string, Observation[]>;
  seed?: { lastActiveAt: number | null; readings?: Record<string, Observation> };
  frozenSince?: number | null;
  frozenCount?: number;
  frozenLastAt?: number | null;
  allZeroSince?: number | null;
  allZeroCount?: number;
  allZeroLastAt?: number | null;
  seenNonzeroAnalog?: boolean;
  recentGaps?: Gap[];
}

interface Incident {
  level: 'warning' | 'critical';
  since: number;
  sentAt: number;
}

interface Problem {
  reason: string;
  count: number;
  since: number;
}

interface TagState {
  lastAt?: number;
  lastValid?: Observation;
  unchangedSince?: number;
  problem?: Problem;
  pending?: { reason: string; detail?: string; at: number };
  notified?: string;
}

export interface StationState {
  initializedAt: number;
  lastActiveAt: number | null;
  liveAt: number | null;
  observedOffline?: boolean;
  onlineSince?: number;
  lastGap?: Gap;
  transitions: number[];
  lastKnownScaledReadings: Record<string, number>;
  tags: Record<string, TagState>;
  incident?: Incident;
  instabilitySentAt?: number;
  freezeSent?: boolean;
}

export interface SiteState {
  initializedAt: number;
  incident?: Incident;
  digestDate?: string;
}

export type AlertEvent =
  | { kind: 'warning' | 'critical'; station?: string; since: number; affectedStations?: Record<string, number>; reminder?: boolean; text: string }
  | { kind: 'recovery'; station?: string; coveredStations?: string[]; text: string }
  | { kind: 'field'; station: string; problems: { tag: string; reason: string }[]; text: string }
  | { kind: 'freeze' | 'unstable'; station: string; text: string }
  | { kind: 'digest'; station?: undefined; date: string; text: string };

interface SweepInput {
  now: number;
  evidence: Record<string, StationEvidence>;
  states?: Record<string, StationState>;
  site?: SiteState;
  collectorHealthy: boolean;
  digestMinute?: number;
  siteName?: string;
  config?: AlertConfiguration;
}

interface SweepResult {
  states: Record<string, StationState>;
  site: SiteState;
  events: AlertEvent[];
  onlineCount: number;
  offlineCount: number;
  pendingCount: number;
}

const emptyEvidence: StationEvidence = { lastActiveAt: null, readings: {} };
const ist = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hour12: true,
});

export function formatIST(time: number): string {
  const parts = Object.fromEntries(ist.formatToParts(time).map(part => [part.type, part.value]));
  return `${parts.day}-${parts.month.slice(0, 3)}-${parts.year} ${parts.hour}:${parts.minute} ${parts.dayPeriod.toUpperCase()} IST`;
}

function duration(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1_000));
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor(totalSeconds / 60) % 60;
  return `${hours ? `${hours}h ` : ''}${minutes}m ${totalSeconds % 60}s`;
}

function validTime(time: number | null | undefined, now: number): time is number {
  return typeof time === 'number' && Number.isFinite(time) && time >= 0 && time <= now;
}

function recent(time: number | null | undefined, now: number, window: number): time is number {
  return validTime(time, now) && now - time < window;
}

function createStation(now: number, seed: StationEvidence['seed']): StationState {
  const known = Object.entries(seed?.readings ?? {}).flatMap(([tag, sample]) =>
    validTime(sample.at, now) && Number.isFinite(sample.value) ? [[tag, sample.value as number]] as const : []
  );
  return {
    initializedAt: now,
    lastActiveAt: validTime(seed?.lastActiveAt, now) ? seed.lastActiveAt : null,
    liveAt: null,
    tags: {},
    lastKnownScaledReadings: Object.fromEntries(known),
    transitions: [],
  };
}

function trackLiveness(state: StationState, evidence: StationEvidence, now: number, grace: number, flapWindow: number) {
  const previous = state.liveAt;
  const liveAt = evidence.lastActiveAt;
  const transitions = new Set(state.transitions);
  if (validTime(liveAt, now) && (previous === null || liveAt > previous)) {
    const first = validTime(evidence.firstLiveAt, liveAt) ? evidence.firstLiveAt : liveAt;
    const gaps = [...(evidence.recentGaps ?? [])];
    if (previous !== null && state.observedOffline && liveAt - previous >= grace &&
      !gaps.some(gap => gap.from >= previous && gap.to <= liveAt)) {
      gaps.push({ from: previous, to: liveAt });
    }
    if (previous === null && state.lastActiveAt !== null && first - state.lastActiveAt >= grace) {
      gaps.push({ from: state.lastActiveAt, to: first });
    }
    for (const gap of gaps) {
      if (!validTime(gap.to, liveAt) || !validTime(gap.from, gap.to) || gap.to - gap.from < grace ||
        previous !== null && gap.to <= previous) continue;
      transitions.add(gap.from + grace);
      transitions.add(gap.to);
      if (!state.lastGap || gap.to > state.lastGap.to) state.lastGap = gap;
    }
    if (state.lastGap && (previous === null || state.lastGap.to > previous)) {
      state.onlineSince = state.lastGap.to;
    } else if (state.onlineSince === undefined) {
      state.onlineSince = first;
    }
    state.liveAt = liveAt;
    state.lastActiveAt = Math.max(liveAt, state.lastActiveAt ?? liveAt);
  }
  state.observedOffline = state.liveAt !== null && !recent(state.liveAt, now, grace);
  if (state.observedOffline) transitions.add(state.liveAt! + grace);
  // Only the most recent transitions are necessary to evaluate the configured threshold.
  state.transitions = [...transitions].filter(at => now - at <= flapWindow).sort((a, b) => a - b).slice(-12);
}

function rangeProblem(value: number | null, rule: TagRule): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'invalid reading / wire-break flag';
  if (rule.binary && value !== 0 && value !== 1) return 'invalid digital feedback';
  if (rule.minValid !== undefined && value < rule.minValid) return `below ${rule.minValid}`;
  if (rule.maxValid !== undefined && value > rule.maxValid) return `above ${rule.maxValid}`;
  return undefined;
}

function trackTag(
  tag: string, observations: Observation[], tagState: TagState, allReadings: StationEvidence['readings'],
  settings: TagRule, state: StationState, now: number, config: AlertConfiguration,
): TagState {
  const grace = config.timing.offlineGraceMinutes * MINUTE;
  const disabled = isMuted(settings, now);
  for (const { at, value } of [...observations].sort((a, b) => a.at - b.at)) {
    if (!validTime(at, now) || tagState.lastAt !== undefined && at <= tagState.lastAt) continue;
    if (tagState.lastAt !== undefined && at - tagState.lastAt >= grace) {
      delete tagState.problem;
      delete tagState.unchangedSince;
      delete tagState.lastValid;
    }
    tagState.lastAt = at;
    if (typeof value === 'number' && Number.isFinite(value)) state.lastKnownScaledReadings[tag] = value;
    if (disabled) continue;

    const trip = wtpTrips.get(tag);
    const tripActive = !!trip && value === 1;
    let issue = rangeProblem(value, settings);
    const detail = issue && value !== null && Number.isFinite(value) ? ` (reading ${value})` : undefined;
    let immediate = false;
    if (tripActive) {
      const running = allReadings[trip.runTag]?.some(sample => sample.at === at && sample.value === 1);
      issue = running ? `${trip.name}: RUN and TRIP active in the same packet` : `${trip.name}: TRIP active`;
      immediate = true;
    }

    if (typeof value === 'number' && Number.isFinite(value) && !issue) {
      const previous = tagState.lastValid;
      const jumpLimit = settings.maxDeltaPerMin;
      if (settings.jumpDetectionEnabled && typeof jumpLimit === 'number' && previous?.value != null) {
        const slope = Math.abs(value - previous.value) / ((at - previous.at) / MINUTE);
        if (slope > jumpLimit) issue = `rate of change exceeds ${jumpLimit}/min`;
      }
      if (!issue) {
        if (previous?.value !== value) tagState.unchangedSince = at;
        const stableFor = at - (tagState.unchangedSince ?? at);
        if (settings.flatlineDetectionEnabled && (settings.mode !== 'intermittent_or_standby' || value !== 0) &&
          stableFor >= (settings.flatlineMinutes ?? 240) * MINUTE) issue = 'reading flatlined';
        tagState.lastValid = { at, value };
      }

      if (!issue && settings.dependencyEnabled && settings.dependsOnTag) {
        const running = [settings.dependsOnTag, settings.dependsOnAlternateTag].some(dependency =>
          !!dependency && allReadings[dependency]?.some(sample => sample.at === at && sample.value !== null &&
            sample.value > (settings.dependsOnMin ?? 0))
        );
        if (running && value < (settings.minWhenRunning ?? 0)) issue = 'too low while its dependent pump is running';
      }
    }

    if (!issue) {
      delete tagState.problem;
      delete tagState.notified;
      continue;
    }
    const previousProblem = tagState.problem;
    const consecutive = previousProblem?.reason === issue;
    tagState.problem = { reason: issue,
      count: consecutive ? Math.min(previousProblem.count + 1, config.timing.faultConsecutive) : 1,
      since: consecutive ? previousProblem.since : at };
    const { count, since } = tagState.problem;
    if (tagState.notified !== issue && (immediate || count >= config.timing.faultConsecutive ||
      count >= 2 && at - since >= config.timing.faultMinutes * MINUTE)) tagState.pending = { reason: issue, detail, at };
  }
  if (disabled) return { lastAt: tagState.lastAt };
  if (!recent(tagState.pending?.at, now, grace)) delete tagState.pending;
  return tagState;
}

function updateTags(stationId: string, station: StationRule, state: StationState, evidence: StationEvidence,
  now: number, config: AlertConfiguration) {
  const digital = stationId === 'wtp' ? wtpDigitalRules : {};
  const tags = new Set([...Object.keys(digital), ...Object.keys(station.tags)]);
  for (const tag of tags) {
    const settings = { ...config.instrumentDefaults, ...digital[tag], ...station.tags[tag] };
    const observations = evidence.readings[tag] ?? [];
    if (!observations.length && !state.tags[tag]) continue;
    state.tags[tag] = trackTag(tag, observations, state.tags[tag] ?? {}, evidence.readings, settings, state, now, config);
  }
}

function freezeStatus(evidence: StationEvidence, now: number, config: AlertConfiguration): string | undefined {
  const grace = config.timing.offlineGraceMinutes * MINUTE;
  const zeroAt = evidence.allZeroLastAt ?? evidence.lastActiveAt;
  if (evidence.seenNonzeroAnalog !== false && recent(zeroAt, now, grace) && validTime(evidence.allZeroSince, zeroAt) &&
    (evidence.allZeroCount ?? 0) >= config.timing.zeroCollapseConsecutive) {
    return 'All configured process analogs read zero on consecutive complete observations.';
  }
  const frozenAt = evidence.frozenLastAt ?? evidence.lastActiveAt;
  if (recent(frozenAt, now, grace) && validTime(evidence.frozenSince, frozenAt) &&
    frozenAt - evidence.frozenSince >= config.timing.freezeHours * HOUR && (evidence.frozenCount ?? 0) >= 3) {
    return `Unchanged process payload for ${duration(frozenAt - evidence.frozenSince)} while live packets continued.`;
  }
  return undefined;
}

function nextTier(incident: Incident | undefined, downtime: number, now: number, config: AlertConfiguration) {
  if (downtime >= config.timing.criticalHours * HOUR) {
    if (incident?.level !== 'critical') return { kind: 'critical' as const };
    if (now - incident.sentAt >= config.timing.criticalReminderHours * HOUR) {
      return { kind: 'critical' as const, reminder: true };
    }
  } else if (!incident && downtime >= config.timing.warningMinutes * MINUTE) {
    return { kind: 'warning' as const };
  }
  return undefined;
}

function measuredDowntime(state: StationState, since: number, now: number): string {
  const gap = state.lastGap;
  if (gap && gap.to >= since && (state.onlineSince === undefined || gap.to === state.onlineSince)) {
    return duration(gap.to - gap.from);
  }
  return duration((state.onlineSince ?? now) - since);
}

export function evaluateSweep(input: SweepInput): SweepResult {
  const { now, collectorHealthy, evidence, config = alertConfig } = input;
  const siteName = input.siteName || config.siteName;
  const site: SiteState = structuredClone(input.site ?? { initializedAt: now });
  const states: Record<string, StationState> = {};
  const events: AlertEvent[] = [];
  const grace = config.timing.offlineGraceMinutes * MINUTE;
  const warmup = config.timing.warmupMinutes * MINUTE;
  const warmed = now - site.initializedAt >= warmup;
  const timestamp = formatIST(now);

  const units = Object.entries(config.stations).map(([id, rule]) => {
    const samples = evidence[id] ?? emptyEvidence;
    const state = states[id] = input.states?.[id] ? structuredClone(input.states[id]) : createStation(now, samples.seed);
    const maintenance = isMuted(rule, now);
    trackLiveness(state, samples, now, grace, config.timing.flapWindowMinutes * MINUTE);
    updateTags(id, rule, state, samples, now, config);
    if (maintenance) {
      state.initializedAt = now;
      state.transitions = [];
      delete state.incident;
      delete state.freezeSent;
      delete state.instabilitySentAt;
      state.tags = {};
    }
    const online = recent(state.liveAt, now, grace);
    const stable = online && state.onlineSince !== undefined && state.liveAt! - state.onlineSince >= config.timing.recoveryStableMinutes * MINUTE;
    const unstable = state.transitions.length >= config.timing.flapTransitions;
    if (state.instabilitySentAt !== undefined && now - state.instabilitySentAt >= config.timing.flapWindowMinutes * MINUTE && !unstable) {
      delete state.instabilitySentAt;
    }
    const frozen = online ? freezeStatus(samples, now, config) : undefined;
    if (!frozen) delete state.freezeSent;
    const bad = Object.values(state.tags).filter(tag => recent(tag.lastAt, now, grace) &&
      !!tag.problem && (tag.pending?.reason === tag.problem.reason || tag.notified === tag.problem.reason)).length;
    const health = frozen ? 'data receiving; PLC / RS485 freeze suspected' : bad
      ? `data receiving; ${bad} instrument fault${bad === 1 ? '' : 's'} present` : 'data receiving; sensor checks normal';
    const pending = !online && now - state.initializedAt < warmup;
    return { id, rule, state, maintenance, online, pending, stable, unstable, frozen, bad, health,
      since: state.lastActiveAt ?? state.initializedAt,
      last: state.lastActiveAt !== null ? formatIST(state.lastActiveAt) : 'Unavailable' };
  });
  const active = units.filter(unit => !unit.maintenance);
  const offline = active.filter(unit => !unit.online && !unit.pending);
  const pendingCount = active.filter(unit => unit.pending).length;
  const online = active.filter(unit => unit.online);
  const siteLevel = `[${siteName} | All Stations]`;
  const siteRecovered = new Set<string>();

  if (warmed) {
    if (active.length && offline.length === active.length) {
      const since = Math.max(...offline.map(unit => unit.since));
      const tier = nextTier(site.incident, now - since, now, config);
      if (tier) {
        const cause = collectorHealthy
          ? 'Possible MQTT broker routing / collector / site-wide power or network outage.'
          : 'Collector or broker connectivity is unavailable. Restore the ingestion path before assessing station SIMs.';
        const title = tier.kind === 'warning' ? '⚠️ OFFLINE WARNING' : '🔴 CRITICAL OFFLINE';
        const dates = offline.map(unit => `${unit.rule.name}: ${unit.last}`).join(' | ');
        const affectedStations = Object.fromEntries(offline.map(unit => [unit.id, unit.since]));
        events.push({ ...tier, since, affectedStations,
          text: `${siteLevel} ${title}${'reminder' in tier ? ' (24h reminder)' : ''}\n${cause}\nLast active: ${dates}\n${timestamp}` });
      }
    } else if (site.incident && collectorHealthy && online.some(unit => unit.stable && !unit.unstable)) {
      const restored = online.filter(unit => unit.stable && !unit.unstable);
      const remaining = active.filter(unit => !restored.includes(unit));
      const since = site.incident.since;
      const details = restored.map(unit =>
        `${unit.rule.name}: ${measuredDowntime(unit.state, unit.state.incident?.since ?? since, now)}, ${unit.health}`
      ).join('\n');
      for (const unit of restored) siteRecovered.add(unit.id);
      const remainingText = remaining.length ? `\nAwaiting stable telemetry: ${remaining.map(unit => unit.rule.name).join(', ')}` : '';
      events.push({ kind: 'recovery', coveredStations: [...siteRecovered],
        text: `✅ ${siteLevel} BACK ONLINE${remaining.length ? ' (partial)' : ''}\n${details}${remainingText}\n${timestamp}` });
    }

    for (const unit of active) {
      const { id, rule, state } = unit;
      if (now - state.initializedAt < warmup) continue;
      const label = `[${siteName} | ${rule.name}]`;
      if (unit.unstable && collectorHealthy && state.instabilitySentAt === undefined && online.length > 0) {
        events.push({ kind: 'unstable', station: id,
          text: `⚡ ${label} UNSTABLE POWER / WEAK 4G SIGNAL (SIM Recharge OK)\nIntermittent live packets were observed.\n${timestamp}` });
      }

      if (!unit.online && online.length > 0 && collectorHealthy && !unit.unstable && !siteRecovered.size) {
        const tier = nextTier(state.incident, now - unit.since, now, config);
        if (tier) {
          const title = tier.kind === 'warning' ? '⚠️ OFFLINE WARNING' : '🔴 CRITICAL OFFLINE';
          const cause = tier.kind === 'warning' ? 'Possible temporary power loss, 4G signal drop or RTU reboot.'
            : 'Possible expired/dead SIM, prolonged power loss or RTU hardware failure.';
          events.push({ ...tier, station: id, since: unit.since,
            text: `${label} ${title}${'reminder' in tier ? ' (24h reminder)' : ''}\nIsolated Station Issue: Check SIM Recharge / RTU Power / Signal at ${rule.name}. ${cause}\nLast active: ${unit.last}\n${timestamp}` });
        }
      } else if (unit.stable && collectorHealthy && !unit.unstable && state.incident && !siteRecovered.has(id)) {
        const downtime = measuredDowntime(state, state.incident.since, now);
        events.push({ kind: 'recovery', station: id,
          text: `✅ ${label} BACK ONLINE\nDowntime: ${downtime}. Health: ${unit.health}.\n${timestamp}` });
      }

      if (!unit.online) continue;
      if (unit.frozen && !state.freezeSent) events.push({ kind: 'freeze', station: id,
        text: `🟠 ${label} PLC / RS485 LINK FROZEN (RTU & SIM Online)\n${unit.frozen}\n${timestamp}` });
      const problems = Object.entries(state.tags).flatMap(([tag, evaluation]) =>
        evaluation.pending ? [{ tag, reason: evaluation.pending.reason, detail: evaluation.pending.detail ?? '' }] : []
      );
      if (problems.length) {
        const list = problems.slice(0, 8).map(problem => `${problem.tag}: ${problem.reason}${problem.detail}`).join('; ');
        events.push({ kind: 'field', station: id, problems,
          text: `🟠 ${label} FIELD / SENSOR FAULT (RTU & SIM Online — Data Receiving)\n${list}${problems.length > 8 ? `; ${problems.length - 8} additional faults` : ''}\n${timestamp}` });
      }
    }

    const local = new Date(now + 5.5 * HOUR);
    const date = local.toISOString().slice(0, 10);
    const minute = input.digestMinute ?? config.timing.digestMinute;
    if (site.digestDate !== date && local.getUTCHours() === config.timing.digestHour &&
      local.getUTCMinutes() >= minute && local.getUTCMinutes() <= config.timing.digestEndMinute) {
      const stations = units.map(unit => `${unit.rule.name}: ${unit.maintenance ? 'Muted' : unit.online ? 'Online' : unit.pending ? 'Warming up' : 'Offline'}`).join(' | ');
      const field = online.filter(unit => unit.frozen || unit.bad).length;
      events.push({ kind: 'digest', date,
        text: `📋 ${siteLevel} DAILY SCADA HEALTH\n${online.length} online · ${offline.length} offline · ${units.length - active.length} muted${pendingCount ? ` · ${pendingCount} warming up` : ''}\n${stations}\nCollector ${collectorHealthy ? 'connected' : 'unavailable'} · ${field} units with field evidence · ${timestamp}` });
    }
  }
  return { states, site, events, onlineCount: online.length, offlineCount: offline.length, pendingCount };
}

export function confirmDelivery(result: SweepResult, now: number): Pick<SweepResult, 'states' | 'site'> {
  const { states, site } = structuredClone({ states: result.states, site: result.site });
  for (const event of result.events) {
    const owner = event.station ? states[event.station] : site;
    if (event.kind === 'warning' || event.kind === 'critical') {
      owner.incident = { level: event.kind, since: event.since, sentAt: now };
      for (const [id, since] of Object.entries(event.affectedStations ?? {})) {
        const current = states[id].incident;
        if (current?.level === 'critical' && event.kind === 'warning') continue;
        states[id].incident = { level: event.kind, since, sentAt: now };
      }
    } else if (event.kind === 'recovery') {
      delete owner.incident;
      for (const id of event.coveredStations ?? []) delete states[id].incident;
    } else if (event.kind === 'digest') {
      site.digestDate = event.date;
    } else if (event.kind === 'freeze') {
      states[event.station].freezeSent = true;
    } else if (event.kind === 'unstable') {
      states[event.station].instabilitySentAt = now;
    } else if (event.kind === 'field') {
      const state = states[event.station];
      for (const { tag, reason } of event.problems) {
        delete state.tags[tag].pending;
        state.tags[tag].notified = reason;
      }
    }
  }
  return { states, site };
}
