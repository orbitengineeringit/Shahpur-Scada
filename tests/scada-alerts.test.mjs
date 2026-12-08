import assert from 'node:assert/strict';
import test from 'node:test';
import { confirmDelivery, evaluateSweep, formatIST } from '../supabase/functions/_shared/scadaAlerts.ts';
import { alertConfig, completeAnalogEvidence } from '../supabase/functions/_shared/scadaAlertEvidence.ts';

const minute = 60_000;
const t0 = Date.parse('2026-12-08T11:00:00Z');
const stations = ['intake', 'wtp', 'oht1', 'oht2'];

function fixture() {
  let memory = {};
  return {
    sweep(now, overrides = {}, options = {}) {
      const evidence = Object.fromEntries(stations.map(station => [station,
        { lastActiveAt: now, readings: {}, ...overrides[station] },
      ]));
      const result = evaluateSweep({ now, evidence, collectorHealthy: true, ...memory, ...options });
      memory = { states: result.states, site: result.site };
      return result;
    },
    accept(result, at) {
      memory = confirmDelivery(result, at);
    },
  };
}

const at = minutes => t0 + minutes * minute;
const kinds = result => result.events.map(event => event.kind);
const sample = (minutes, value) => ({ at: at(minutes), value });
const intakePressure = (...samples) => ({ intake: { readings: { 'INT-PT1': samples } } });

test('fresh state seeds historical last contact and escalates only after startup warmup', () => {
  const monitor = fixture();
  const stale = { oht1: { lastActiveAt: null, seed: {
    lastActiveAt: at(-360), readings: { 'OHT1-LT': sample(-360, 37) },
  } } };
  assert.deepEqual(kinds(monitor.sweep(at(0), stale)), []);
  assert.deepEqual(kinds(monitor.sweep(at(14), stale)), []);
  const result = monitor.sweep(at(15), stale);
  const [critical] = result.events;
  assert.equal(critical?.kind, 'critical');
  assert.equal(critical.station, 'oht1');
  assert.match(critical.text, /OHT-1.*Bus Station/i);
  assert.match(critical.text, /08-Dec-2026 (?:10|11):30 AM IST/i);
  assert.doesNotMatch(critical.text, /last active[^\n]*unavailable/i);
});

test('zero-packet startup counts a station offline and warns at twenty minutes', () => {
  const monitor = fixture();
  const silent = { oht2: { lastActiveAt: null } };
  assert.deepEqual(kinds(monitor.sweep(at(0), silent)), []);
  assert.deepEqual(kinds(monitor.sweep(at(19), silent)), []);
  const result = monitor.sweep(at(20), silent);
  assert.equal(result.offlineCount, 1);
  assert.deepEqual(kinds(result), ['warning']);
  assert.equal(result.events[0].station, 'oht2');
  assert.match(result.events[0].text, /unavailable/i);
});

test('brief loss produces neither a warning nor a later recovery notice', () => {
  const monitor = fixture();
  monitor.sweep(at(0));
  const gap = { intake: { lastActiveAt: at(0) } };
  assert.deepEqual(kinds(monitor.sweep(at(14), gap)), []);
  assert.deepEqual(kinds(monitor.sweep(at(15))), []);
  assert.deepEqual(kinds(monitor.sweep(at(25))), []);
});

test('isolated outage warns at twenty minutes, escalates at six hours and reminds once per day', () => {
  const monitor = fixture();
  const isolated = { oht1: { lastActiveAt: at(0) } };
  monitor.sweep(at(0));
  assert.deepEqual(kinds(monitor.sweep(at(19), isolated)), []);
  const warning = monitor.sweep(at(20), isolated);
  assert.deepEqual(kinds(warning), ['warning']);
  assert.match(warning.events[0].text, /isolated station issue/i);
  assert.match(warning.events[0].text, /OHT-1.*Bus Station/i);
  monitor.accept(warning, at(20));
  assert.deepEqual(kinds(monitor.sweep(at(359), isolated)), []);
  const critical = monitor.sweep(at(360), isolated);
  assert.deepEqual(kinds(critical), ['critical']);
  monitor.accept(critical, at(360));
  assert.deepEqual(kinds(monitor.sweep(at(1_799), isolated)), []);
  assert.deepEqual(kinds(monitor.sweep(at(1_800), isolated)), ['critical']);
});

test('simultaneous site loss is bundled and collector loss suppresses station SIM blame', () => {
  const outage = Object.fromEntries(stations.map(station => [station, { lastActiveAt: at(0) }]));
  for (const collectorHealthy of [true, false]) {
    const monitor = fixture();
    monitor.sweep(at(0));
    const warning = monitor.sweep(at(20), outage, { collectorHealthy });
    assert.equal(warning.events.length, 1);
    assert.equal(warning.events[0].station, undefined);
    assert.match(warning.events[0].text, /broker|collector|site-wide/i);
    assert.doesNotMatch(warning.events[0].text, /isolated station issue|likely sim/i);
  }
});

test('recovery requires an accepted outage and a sustained return of live observations', () => {
  for (const delivered of [false, true]) {
    const monitor = fixture();
    monitor.sweep(at(0));
    const warning = monitor.sweep(at(20), { oht2: { lastActiveAt: at(0) } });
    assert.deepEqual(kinds(warning), ['warning']);
    if (delivered) monitor.accept(warning, at(20));
    assert.deepEqual(kinds(monitor.sweep(at(25))), []);
    assert.deepEqual(kinds(monitor.sweep(at(30))), []);
    const stable = monitor.sweep(at(35));
    assert.deepEqual(kinds(stable), delivered ? ['recovery'] : []);
    if (delivered) {
      assert.match(stable.events[0].text, /back online/i);
      assert.match(stable.events[0].text, /(?:25\s*(?:m|min)|00:25)/i);
      assert.match(stable.events[0].text, /health|normal|fault/i);
      monitor.accept(stable, at(35));
      assert.deepEqual(kinds(monitor.sweep(at(40))), []);
    }
  }
});

test('three outage transitions in two hours yield one instability alert', () => {
  const monitor = fixture();
  monitor.sweep(at(0));
  const gaps = [[0, 20], [30, 50], [60, 80]].map(([from, to]) => ({ from: at(from), to: at(to) }));
  const unstable = { intake: { recentGaps: gaps } };
  const result = monitor.sweep(at(85), unstable);
  assert.deepEqual(kinds(result), ['unstable']);
  assert.equal(result.events[0].station, 'intake');
  assert.match(result.events[0].text, /unstable power|weak 4g/i);
  monitor.accept(result, at(85));
  assert.deepEqual(kinds(monitor.sweep(at(90), unstable)), []);
});

test('zero collapse and a four-hour frozen process signal are independent of RTU liveness', () => {
  for (const evidence of [
    { allZeroSince: at(16), allZeroCount: 3 },
    { frozenSince: at(-220), frozenCount: 5 },
  ]) {
    const monitor = fixture();
    monitor.sweep(at(0));
    const freeze = monitor.sweep(at(20), { intake: evidence });
    assert.deepEqual(kinds(freeze), ['freeze']);
    assert.equal(freeze.events[0].station, 'intake');
    assert.match(freeze.events[0].text, /PLC\s*\/\s*RS485 link frozen/i);
    assert.equal(freeze.onlineCount, 4);
    monitor.accept(freeze, at(20));
    assert.deepEqual(kinds(monitor.sweep(at(21), { intake: evidence })), []);
  }
});

test('negative drift and digital OFF are normal; transients, duplicate observations and bad samples debounce', () => {
  const monitor = fixture();
  monitor.sweep(at(0));
  assert.deepEqual(kinds(monitor.sweep(at(20), intakePressure(sample(20, -0.05)))), []);
  const bad = sample(21, -0.06);
  assert.deepEqual(kinds(monitor.sweep(at(21), intakePressure(bad, bad, bad))), []);
  assert.deepEqual(kinds(monitor.sweep(at(22), intakePressure(bad, sample(22, 0)))), []);
  assert.deepEqual(kinds(monitor.sweep(at(24), intakePressure(sample(23, null), sample(24, null)))), []);
  const field = monitor.sweep(at(25), intakePressure(sample(23, null), sample(24, null), sample(25, null)));
  assert.deepEqual(kinds(field), ['field']);
  assert.match(field.events[0].text, /field\s*\/\s*sensor fault/i);
  assert.match(field.events[0].text, /RTU.*SIM online/i);
});

test('WTP physical trip and simultaneous RUN/TRIP both raise confirmed pump faults', () => {
  for (const runValue of [0, 1]) {
    const monitor = fixture();
    monitor.sweep(at(0));
    const physical = (tripValue, times) => ({ wtp: { readings: {
      'WTP-Pump1': times.map(time => sample(time, runValue)),
      'WTP-Trip1': times.map(time => sample(time, tripValue)),
    } } });
    assert.deepEqual(kinds(monitor.sweep(at(20), physical(0, [18, 19, 20]))), []);
    const field = monitor.sweep(at(21), physical(1, [21]));
    assert.deepEqual(kinds(field), ['field']);
    assert.match(field.events[0].text, /trip/i);
    monitor.accept(field, at(21));
    assert.deepEqual(kinds(monitor.sweep(at(23), physical(1, [21, 22, 23]))), []);
  }
});

test('partial zero frames cannot manufacture a PLC collapse or a frozen fingerprint', () => {
  const values = { 'INT-PT1': 0, 'INT-PT2': 0, 'INT-HeaderPT': 0, 'INT-LT': 0 };
  assert.deepEqual(completeAnalogEvidence('intake', { 'INT-PT1': 0 }), { allZero: null, signatureInput: null });
  assert.deepEqual(completeAnalogEvidence('intake', { 'INT-LT': 5 }), { allZero: false, signatureInput: null });
  const complete = completeAnalogEvidence('intake', values);
  assert.equal(complete.allZero, true);
  assert.ok(complete.signatureInput);
  assert.equal(completeAnalogEvidence('intake', Object.fromEntries(Object.entries(values).reverse())).signatureInput, complete.signatureInput);
  assert.equal(completeAnalogEvidence('intake', { ...values, 'INT-PT1': null }).signatureInput, null);
});

test('site-configured PT dependency, analog jump and flatline guards stay disabled until enabled', () => {
  const monitor = fixture();
  const config = structuredClone(alertConfig);
  const tags = config.stations.intake.tags;
  tags['INT-Flow-IN'].dependencyEnabled = true;
  Object.assign(tags['INT-LT'], { jumpDetectionEnabled: true, maxDeltaPerMin: 2 });
  Object.assign(tags['INT-PT2'], { flatlineDetectionEnabled: true, flatlineMinutes: 1 });
  function observe(instance, options) {
    instance.sweep(at(0), {}, options);
    return instance.sweep(at(24), { intake: { readings: {
      'INT-PT1': [20, 21, 22, 23, 24].map(time => sample(time, 3)),
      'INT-Flow-IN': [20, 21, 22, 23, 24].map(time => sample(time, 0)),
      'INT-LT': [30, 36, 43, 51, 60].map((value, index) => sample(20 + index, value)),
      'INT-PT2': [20, 21, 22, 23, 24].map(time => sample(time, 1)),
    } } }, options);
  }
  assert.deepEqual(kinds(observe(monitor, {})), []);
  const result = observe(fixture(), { config });
  assert.deepEqual(kinds(result), ['field']);
  const reported = Object.fromEntries(result.events[0].problems.map(problem => [problem.tag, problem.reason]));
  assert.match(reported['INT-Flow-IN'], /dependent pump/i);
  assert.match(reported['INT-LT'], /rate of change/i);
  assert.match(reported['INT-PT2'], /flatlined/i);
});

test('the maintenance window, pending instrument and unverified OHT-2 signed flow do not raise a sensor fault', () => {
  const monitor = fixture();
  const config = structuredClone(alertConfig);
  config.stations.intake.tags['INT-PT1'].mutedUntil = '2026-12-08T17:00:00+05:30';
  monitor.sweep(at(0), {}, { config });
  const readings = (minutes, value) => minutes.map(time => sample(time, value));
  const before = monitor.sweep(at(22), {
    intake: { readings: { 'INT-PT1': readings([20, 21, 22], -0.5) } },
    wtp: { readings: { 'WTP-TEM': readings([20, 21, 22], null) } },
    oht2: { readings: { 'OHT2-Flow': readings([20, 21, 22], -2786.41) } },
  }, { config });
  assert.deepEqual(kinds(before), []);
  assert.deepEqual(kinds(monitor.sweep(at(33), {
    intake: { readings: { 'INT-PT1': readings([31, 32, 33], -0.5) } },
  }, { config })), ['field']);
});

test('morning digest is inclusive at 09:12 and 09:35 IST and once per accepted IST calendar day', () => {
  assert.equal(formatIST(Date.parse('2026-09-08T03:42:00Z')), '08-Sep-2026 09:12 AM IST');
  const dayOne = hour => Date.parse(`2026-12-08T${hour}:00Z`);
  const monitor = fixture();
  monitor.sweep(dayOne('03:20'));
  assert.deepEqual(kinds(monitor.sweep(dayOne('03:41'))), []);
  const digest = monitor.sweep(dayOne('03:42'));
  assert.deepEqual(kinds(digest), ['digest']);
  assert.ok(digest.events[0].text.trim().split('\n').length <= 4);
  monitor.accept(digest, dayOne('03:42'));
  assert.deepEqual(kinds(monitor.sweep(dayOne('04:05'))), []);
  assert.deepEqual(kinds(monitor.sweep(dayOne('11:00'))), []);
  assert.deepEqual(kinds(monitor.sweep(Date.parse('2026-12-09T04:05:00Z'))), ['digest']);
  assert.deepEqual(kinds(monitor.sweep(Date.parse('2026-12-09T04:06:00Z'))), []);
});
