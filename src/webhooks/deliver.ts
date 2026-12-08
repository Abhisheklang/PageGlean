import { createHmac, randomUUID } from 'node:crypto';
import type { AppConfig } from '../config.js';
import { ScrapeError } from '../guard/errors.js';
import { validateUrl } from '../guard/checkUrl.js';
import { postGuardedJson } from '../net/httpClient.js';
import { logEvent } from '../security/log.js';

// Webhooks: PageGlean calls a caller supplied URL when a job finishes
// or a monitor sees a change. The receiver URL goes through the same
// address policy as a scrape target, once when it is registered and
// again on every delivery attempt, so a webhook can never be a
// side door to an internal address. Each delivery is signed with
// HMAC-SHA256 over the exact body sent, keyed by the per-webhook
// secret the caller chose at registration; the signature travels in
// the X-PageGlean-Signature header as sha256=<hex>.

export interface WebhookConfig {
  url: string;
  secret: string;
}

export interface WebhookDelivery {
  id: string;
  event: string;
  url: string;
  status: 'delivered' | 'failed';
  attempts: number;
  lastStatus: number | null;
  deliveredAt: string | null;
  // The failure in plain terms: a receiver status, or a delivery
  // error code. Never an address or a network detail.
  error?: string;
}

export function signPayload(secret: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
}

export function verifySignature(secret: string, body: string, header: string): boolean {
  const expected = signPayload(secret, body);
  if (header.length !== expected.length) return false;
  let difference = 0;
  for (let index = 0; index < expected.length; index += 1) {
    difference |= expected.charCodeAt(index) ^ header.charCodeAt(index);
  }
  return difference === 0;
}

const RETRY_DELAY_MS = 150;

export class WebhookService {
  constructor(private readonly config: AppConfig) {}

  // Registration time check: a webhook URL that the address policy
  // refuses is refused here, with the guard's own error, before any
  // job or monitor is created with it.
  async assertRegistrable(url: string): Promise<void> {
    await validateUrl(url, {
      allowPrivate: this.config.allowPrivateAddresses,
      allowBenchmarkRange: this.config.allowBenchmarkRange,
    });
  }

  async deliver(
    webhook: WebhookConfig,
    event: string,
    data: Record<string, unknown>,
  ): Promise<WebhookDelivery> {
    const delivery: WebhookDelivery = {
      id: randomUUID(),
      event,
      url: webhook.url,
      status: 'failed',
      attempts: 0,
      lastStatus: null,
      deliveredAt: null,
    };
    const body = JSON.stringify({
      event,
      deliveryId: delivery.id,
      sentAt: new Date().toISOString(),
      data,
    });
    const headers = {
      'x-pageglean-event': event,
      'x-pageglean-delivery': delivery.id,
      'x-pageglean-signature': signPayload(webhook.secret, body),
    };
    for (let attempt = 1; attempt <= this.config.webhookMaxAttempts; attempt += 1) {
      delivery.attempts = attempt;
      try {
        const result = await postGuardedJson(webhook.url, body, headers, this.config);
        delivery.lastStatus = result.status;
        if (result.status >= 200 && result.status < 400) {
          delivery.status = 'delivered';
          delivery.deliveredAt = new Date().toISOString();
          delete delivery.error;
          logEvent('info', 'webhook_delivered', {
            deliveryId: delivery.id,
            event,
            attempts: attempt,
            status: result.status,
          });
          return delivery;
        }
        delivery.error = `The receiver answered ${result.status}.`;
        if (result.status >= 400 && result.status < 500) break;
      } catch (error) {
        delivery.error =
          error instanceof ScrapeError ? `Delivery failed (${error.code}).` : 'Delivery failed.';
        // A blocked address is a policy answer, not a transient one:
        // retrying it would only repeat the block.
        if (error instanceof ScrapeError && error.code === 'BLOCKED_ADDRESS') break;
      }
      if (attempt < this.config.webhookMaxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS * attempt));
      }
    }
    logEvent('warn', 'webhook_failed', {
      deliveryId: delivery.id,
      event,
      attempts: delivery.attempts,
      status: delivery.lastStatus ?? undefined,
    });
    return delivery;
  }
}
