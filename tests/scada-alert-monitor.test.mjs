import assert from 'node:assert/strict';
import test from 'node:test';
import { isSlackWebhook, postSlack, retryAfter } from '../supabase/functions/scada-alert-monitor/slackDelivery.ts';

const secret = 'a'.repeat(64);
const hook = new URL(['', 'services', 'fixture-team', 'fixture-channel', 'fixture-key'].join('/'), 'https://hooks.slack.com').href;
const runtime = new Map([
  ['ALERT_SITE_NAME', 'Shahpur'], ['ALERT_DAILY_DIGEST_MINUTE_OFFSET', '12'], ['ALERT_CRON_SECRET', secret],
  ['SUPABASE_URL', 'https://test-project.invalid'], ['SUPABASE_SERVICE_ROLE_KEY', 'fixture-db-key'],
  ['SLACK_ALERT_WEBHOOK_URL', hook],
]);
const oldDeno = globalThis.Deno;
let handler;
globalThis.Deno = { env: { get: key => runtime.get(key) }, serve: callback => { handler = callback; } };
await import('../supabase/functions/scada-alert-monitor/index.ts');

test.after(() => {
  if (oldDeno) globalThis.Deno = oldDeno;
  else delete globalThis.Deno;
});

const request = (mode, auth = secret) => new Request('https://edge.invalid/monitor', {
  method: 'POST', headers: auth ? { 'x-alert-cron-secret': auth } : {}, body: JSON.stringify({ mode }),
});

function snapshot() {
  const past = Date.now() - 30 * 60_000;
  return {
    site: { initializedAt: past }, states: {}, collectorHealthy: false,
    evidence: Object.fromEntries(['intake', 'wtp', 'oht1', 'oht2'].map(station => [station, { lastActiveAt: past, readings: {} }])),
  };
}

test('Slack transport validates the URL and sets a single five-second POST with no redirect', async () => {
  assert.equal(isSlackWebhook(hook), true);
  assert.equal(isSlackWebhook(hook.replace('hooks.slack.com', 'hooks.slack.com.fixture.invalid')), false);
  assert.equal(isSlackWebhook(hook + '?forward=other'), false);
  const now = Date.parse('2026-12-08T04:00:00Z');
  let sends = 0;
  const originalTimeout = AbortSignal.timeout;
  const timeoutCalls = [];
  AbortSignal.timeout = timeout => {
    timeoutCalls.push(timeout);
    return originalTimeout(timeout);
  };
  try {
    const result = await postSlack(hook, 'bundled alert', async (url, options) => {
      sends++;
      assert.equal(url, hook);
      assert.equal(options.method, 'POST');
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal instanceof AbortSignal);
      assert.equal(JSON.parse(options.body).text, 'bundled alert');
      return new Response('', { status: 429, headers: { 'Retry-After': '75' } });
    }, () => now);
    assert.deepEqual(result, { status: 429, retryAt: now + 75_000 });
    assert.deepEqual(timeoutCalls, [5000]);
    assert.equal(sends, 1);
  } finally {
    AbortSignal.timeout = originalTimeout;
  }
  assert.equal(retryAfter(new Date(now + 90_000).toUTCString(), now), now + 90_000);
  assert.equal(retryAfter(null, now), now + 300_000);
  assert.deepEqual(await postSlack(hook, 'test', () => Promise.reject(Error('simulated transport failure'))),
    { status: null, retryAt: null });
});

test('monitor rejects unauthorized calls and dry-run writes neither database state nor Slack', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const call = new URL(url).pathname;
    calls.push({ call, args: JSON.parse(options.body) });
    assert.equal(call, '/rest/v1/rpc/scada_alert_snapshot');
    return Response.json(snapshot());
  });
  runtime.set('ALERT_DRY_RUN', 'true');
  assert.equal((await handler(new Request('https://edge.invalid/monitor'))).status, 405);
  assert.equal((await handler(request('sweep', null))).status, 401);
  assert.equal((await handler(request('sweep', 'c'.repeat(64)))).status, 401);
  assert.equal((await handler(request('delivery-test'))).status, 409);
  assert.deepEqual(calls, []);
  const response = await handler(request('dry-run'));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).dryRun, true);
  assert.deepEqual(calls, [{ call: '/rest/v1/rpc/scada_alert_snapshot', args: {} }]);
});

test('a Slack 429 writes its retry timestamp and backoff avoids a second webhook POST', async t => {
  const outgoing = [];
  let persistedRetry = null;
  runtime.set('ALERT_DRY_RUN', 'false');
  // Provide an initialized offline snapshot so each sweep has a bundled warning.
  const initial = Date.now() - 30 * 60_000;
  const evidence = snapshot();
  evidence.states = Object.fromEntries(Object.keys(evidence.evidence).map(station => [station, {
    initializedAt: initial, lastActiveAt: initial, liveAt: initial, transitions: [], tags: {}, lastKnownScaledReadings: {},
  }]));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(options.body);
    if (String(url) === hook) {
      outgoing.push(body.text);
      return new Response('', { status: 429, headers: { 'Retry-After': '75' } });
    }
    if (path.endsWith('/scada_alert_claim')) return Response.json({ status: 'claimed', digestAttemptDay: null });
    if (path.endsWith('/scada_alert_snapshot')) return Response.json(evidence);
    if (path.endsWith('/scada_alert_begin_delivery')) return Response.json(persistedRetry ? 'backoff' : 'ready');
    if (path.endsWith('/scada_alert_finish')) {
      persistedRetry = body.p_retry_at ?? persistedRetry;
      return Response.json(true);
    }
    return new Response('', { status: 404 });
  });
  const first = await handler(request('sweep'));
  assert.equal(first.status, 200);
  const response = await first.json();
  assert.equal(response.slackStatus, 429);
  assert.equal(response.retryAt, persistedRetry);
  assert.ok(Date.parse(persistedRetry) > Date.now() + 70_000);
  assert.equal((await (await handler(request('sweep'))).json()).delivery, 'backoff');
  assert.equal(outgoing.length, 1);
  assert.match(outgoing[0], /Shahpur[\s\S]*(?:collector|site)/i);
});

test('delivery verification sends exactly the authorized test text and persists HTTP 200', async t => {
  const outgoing = [];
  let verified = false;
  runtime.set('ALERT_DRY_RUN', 'false');
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(options.body);
    if (String(url) === hook) {
      outgoing.push(body.text);
      return new Response('ok');
    }
    if (path.endsWith('/scada_alert_claim')) return Response.json({ status: verified ? 'already_verified' : 'claimed' });
    if (path.endsWith('/scada_alert_begin_delivery')) return Response.json('ready');
    if (path.endsWith('/scada_alert_finish')) {
      verified = body.p_delivery_test_ok;
      return Response.json(true);
    }
    return new Response('', { status: 404 });
  });
  assert.equal((await (await handler(request('delivery-test'))).json()).slackStatus, 200);
  assert.equal((await (await handler(request('delivery-test'))).json()).delivery, 'already_verified');
  assert.deepEqual(outgoing, ['[Shahpur] SCADA alert delivery test']);
  assert.equal(verified, true);
});
