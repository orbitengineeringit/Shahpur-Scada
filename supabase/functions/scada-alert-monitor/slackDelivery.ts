const SLACK_TIMEOUT_MS = 5000;
const BACKOFF_DEFAULT_MS = 5 * 60 * 1000;

export function retryAfter(value: string | null, now: number): number {
  const delay = value?.trim() || "";
  const retryAt = /^\d+$/.test(delay) ? now + Number(delay) * 1000 : Date.parse(delay);
  return Number.isFinite(retryAt) && retryAt < 8.64e15
    ? Math.max(now + 1000, retryAt)
    : now + BACKOFF_DEFAULT_MS;
}

export function isSlackWebhook(value: string | undefined): value is string {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.origin === "https://hooks.slack.com" && !url.username && !url.password && !url.search && !url.hash &&
      /^\/services\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/.test(url.pathname);
  } catch {
    return false;
  }
}

export async function postSlack(webhook: string, text: string, send: typeof fetch = fetch, clock = Date.now) {
  try {
    const result = await send(webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, mrkdwn: false, unfurl_links: false, unfurl_media: false }),
      redirect: "error",
      signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
    });
    const retryAt = result.status === 429 ? retryAfter(result.headers.get("Retry-After"), clock()) : null;
    void result.body?.cancel().catch(() => {});
    return { status: result.status, retryAt };
  } catch {
    // HTTP client exceptions can include the webhook URL.
    return { status: null, retryAt: null };
  }
}
