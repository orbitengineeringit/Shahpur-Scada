import { timingSafeEqual } from "node:crypto";
import {
  confirmDelivery,
  evaluateSweep,
  type SiteState,
  type StationEvidence,
  type StationState,
} from "../_shared/scadaAlerts.ts";
import { isSlackWebhook, postSlack } from "./slackDelivery.ts";

const VERIFY_MESSAGE = "[Shahpur] SCADA alert delivery test";

type Snapshot = {
  evidence: Record<string, StationEvidence>;
  states: Record<string, StationState>;
  site: SiteState | null;
  collectorHealthy: boolean;
};

type Claim = {
  status: "already_verified" | "verification_unconfirmed" | "busy" | "claimed";
  digestAttemptDay: string | null;
};

type Finish = {
  p_token: string;
  p_states: Record<string, StationState> | null;
  p_site: SiteState | null;
  p_retry_at: string | null;
  p_delivery_test_ok: boolean;
  p_clear_digest_attempt: boolean;
  p_clear_test_attempt: boolean;
};

function authorized(header: string | null, secret: string | undefined) {
  if (!header || !secret || !/^[a-f0-9]{32,}$/.test(secret)) return false;
  const encoder = new TextEncoder();
  const received = encoder.encode(header);
  const expected = encoder.encode(secret);
  return received.length === expected.length && timingSafeEqual(received, expected);
}

async function rpc<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const projectUrl = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!projectUrl || !key) throw new Error("Alert database configuration is incomplete");
  const result = await fetch(new URL(`/rest/v1/rpc/${name}`, projectUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json", "apikey": key, "Authorization": `Bearer ${key}` },
    body: JSON.stringify(args),
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  if (!result.ok) {
    void result.body?.cancel().catch(() => {});
    throw new Error("Alert database request failed");
  }
  return await result.json() as T;
}

async function evaluate(digestMinute: number) {
  const { evidence, states, site, collectorHealthy } = await rpc<Snapshot>("scada_alert_snapshot");
  return evaluateSweep({ now: Date.now(), evidence, states, site: site ?? undefined, collectorHealthy, digestMinute });
}

async function finish(parameters: Finish) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (await rpc<boolean>("scada_alert_finish", parameters)) return;
      break;
    } catch {
      // Retry the same fenced write if the database response was interrupted.
    }
  }
  throw new Error("Alert sweep acknowledgement failed");
}

async function sweep(token: string, digestMinute: number, webhook: string, isTest: boolean) {
  const claim = await rpc<Claim>("scada_alert_claim", { p_mode: isTest ? "test" : "sweep", p_token: token });
  if (claim.status === "busy") return Response.json({ ok: true, delivery: "busy" }, { status: 202 });
  if (claim.status === "already_verified") {
    return Response.json({ ok: true, delivery: "already_verified", slackStatus: 200 });
  }
  if (claim.status === "verification_unconfirmed") {
    return Response.json({ ok: false, delivery: "verification_unconfirmed" }, { status: 409 });
  }

  const update: Finish = {
    p_token: token,
    p_states: null,
    p_site: null,
    p_retry_at: null,
    p_delivery_test_ok: false,
    p_clear_digest_attempt: false,
    p_clear_test_attempt: false,
  };
  let response: Response;
  try {
    const result = isTest ? null : await evaluate(digestMinute);
    if (result) {
      result.events = result.events.filter(event => event.kind !== "digest" || event.date !== claim.digestAttemptDay);
      update.p_states = result.states;
      update.p_site = result.site;
    }
    const text = isTest ? VERIFY_MESSAGE : result?.events.map(event => event.text).join("\n\n");
    const digest = result?.events.find(event => event.kind === "digest");
    let delivery = "no_alerts";
    let slackStatus: number | null = null;
    if (text) {
      delivery = await rpc<string>("scada_alert_begin_delivery", {
        p_token: token, p_digest_day: digest?.date ?? null, p_is_test: isTest,
      });
      if (delivery === "ready") {
        const { status, retryAt } = await postSlack(webhook, text);
        slackStatus = status;
        if (status === 200) {
          delivery = "delivered";
          if (result) {
            const delivered = confirmDelivery(result, Date.now());
            update.p_states = delivered.states;
            update.p_site = delivered.site;
          }
          update.p_delivery_test_ok = isTest;
        } else {
          delivery = status === 429 ? "rate_limited" : "failed";
          // A definite rejection permits a later digest/test attempt. An ambiguous
          // network failure leaves its durable attempt marker in place.
          const rejected = status !== null && status >= 400 && status < 500;
          update.p_clear_digest_attempt = digest !== undefined && rejected;
          update.p_clear_test_attempt = isTest && rejected;
          update.p_retry_at = retryAt === null ? null : new Date(retryAt).toISOString();
        }
      }
    }
    const ok = !isTest || slackStatus === 200;
    response = Response.json({
      ok,
      delivery,
      slackStatus,
      retryAt: update.p_retry_at,
      events: result?.events.length ?? 0,
      online: result?.onlineCount,
      offline: result?.offlineCount,
      pending: result?.pendingCount,
    }, { status: ok ? 200 : slackStatus === 429 || delivery === "backoff" ? 429 : 502 });
  } catch {
    response = Response.json({ ok: false, error: "Alert sweep failed" }, { status: 500 });
  }
  await finish(update);
  return response;
}

Deno.serve(async (request) => {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  if (!authorized(request.headers.get("x-alert-cron-secret"), Deno.env.get("ALERT_CRON_SECRET"))) {
    return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  let payload: unknown;
  try {
    const body = await request.text();
    payload = body ? JSON.parse(body) : {};
  } catch {
    return Response.json({ ok: false, error: "Invalid JSON" }, { status: 400 });
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return Response.json({ ok: false, error: "Invalid request body" }, { status: 400 });
  }
  const mode = "mode" in payload ? payload.mode : "sweep";
  if (mode !== "sweep" && mode !== "dry-run" && mode !== "delivery-test") {
    return Response.json({ ok: false, error: "Invalid mode" }, { status: 400 });
  }

  try {
    const isTest = mode === "delivery-test";
    const dryRun = Deno.env.get("ALERT_DRY_RUN") !== "false";
    const digestMinute = Number(Deno.env.get("ALERT_DAILY_DIGEST_MINUTE_OFFSET") ?? "12");
    if (Deno.env.get("ALERT_SITE_NAME") !== "Shahpur" || !Number.isInteger(digestMinute) || digestMinute < 12 || digestMinute > 35) {
      return Response.json({ ok: false, error: "Invalid Shahpur alert configuration" }, { status: 503 });
    }
    if (isTest && dryRun) return Response.json({ ok: false, error: "Live delivery is disabled" }, { status: 409 });
    if (dryRun || mode === "dry-run") {
      const { events, onlineCount, offlineCount, pendingCount } = await evaluate(digestMinute);
      return Response.json({ ok: true, dryRun: true, online: onlineCount, offline: offlineCount, pending: pendingCount, events });
    }
    const webhook = Deno.env.get("SLACK_ALERT_WEBHOOK_URL");
    if (!isSlackWebhook(webhook)) {
      return Response.json({ ok: false, error: "Slack alert delivery configuration is invalid" }, { status: 503 });
    }
    return await sweep(crypto.randomUUID(), digestMinute, webhook, isTest);
  } catch {
    // Do not expose PostgREST response bodies, environment values or HTTP client errors.
    console.error("Shahpur SCADA alert monitor request failed");
    return Response.json({ ok: false, error: "Alert monitor request failed" }, { status: 500 });
  }
});
