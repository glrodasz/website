import { checkRateLimit } from '@vercel/firewall';
import type { VercelRequest, VercelResponse } from '@vercel/node';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_FIELD_LENGTH = 200;
// Must match the Rate limit ID and Time Window of the Vercel Firewall rule.
const RATE_LIMIT_ID = 'subscribe';
const RATE_LIMIT_WINDOW_SECONDS = 600;
const RATE_LIMIT_TIMEOUT_MS = 2000;

interface SubscribeBody {
  email?: unknown;
  firstName?: unknown;
  lang?: unknown;
  referralCode?: unknown;
}

function asTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ ok: false, message: 'Method not allowed' });
  }

  const apiKey = process.env.BREVO_API_KEY;
  const listIdEnRaw = process.env.BREVO_AI_COURSE_LIST_ID_EN;
  const listIdEsRaw = process.env.BREVO_AI_COURSE_LIST_ID_ES;

  const body: SubscribeBody =
    typeof req.body === 'string' ? safeJsonParse(req.body) : req.body ?? {};

  const lang = asTrimmedString(body.lang);
  const listIdRaw = lang === 'es' ? (listIdEsRaw ?? listIdEnRaw) : listIdEnRaw;
  const listId = Number(listIdRaw);

  if (!apiKey || !listIdRaw || !Number.isFinite(listId)) {
    console.error('[subscribe] Missing or invalid Brevo env vars');
    return res
      .status(500)
      .json({ ok: false, message: 'Subscription service is not configured.' });
  }

  const email = asTrimmedString(body.email);
  const firstName = asTrimmedString(body.firstName);

  if (
    !email ||
    email.length > MAX_FIELD_LENGTH ||
    !EMAIL_REGEX.test(email) ||
    firstName.length > MAX_FIELD_LENGTH
  ) {
    return res
      .status(400)
      .json({ ok: false, message: 'Please provide a valid email.' });
  }

  // Honeypot: people never see this field. Answer as a success so bots don't adapt.
  if (asTrimmedString(body.referralCode)) {
    console.warn('[subscribe] Honeypot field filled, request ignored');
    return res.status(200).json({ ok: true });
  }

  if (await isRateLimited(req)) {
    res.setHeader('Retry-After', String(RATE_LIMIT_WINDOW_SECONDS));
    return res
      .status(429)
      .json({ ok: false, message: 'Too many attempts, please try again later.' });
  }

  try {
    const brevoRes = await fetch('https://api.brevo.com/v3/contacts', {
      method: 'POST',
      headers: {
        'api-key': apiKey,
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        email,
        ...(firstName && { attributes: { FIRSTNAME: firstName } }),
        listIds: [listId],
        updateEnabled: true,
      }),
    });

    if (brevoRes.ok) {
      return res.status(200).json({ ok: true });
    }

    const upstreamBody = await brevoRes.text().catch(() => '');
    console.error(
      `[subscribe] Brevo responded ${brevoRes.status}: ${upstreamBody.slice(0, 500)}`,
    );
    return res
      .status(502)
      .json({ ok: false, message: 'Subscription failed, please try again.' });
  } catch (err) {
    console.error('[subscribe] Brevo request error', err);
    return res
      .status(502)
      .json({ ok: false, message: 'Subscription failed, please try again.' });
  }
}

/** Fails open, so a missing rule or a Firewall outage never blocks real sign-ups. */
async function isRateLimited(req: VercelRequest): Promise<boolean> {
  try {
    const { rateLimited, error } = await checkRateLimit(RATE_LIMIT_ID, {
      headers: req.headers as Record<string, string | string[]>,
      timeout: RATE_LIMIT_TIMEOUT_MS,
    });
    if (error === 'not-found') {
      console.error(`[subscribe] Firewall rule "${RATE_LIMIT_ID}" not found`);
    }
    return rateLimited;
  } catch (err) {
    console.error('[subscribe] Rate limit check failed', err);
    return false;
  }
}

function safeJsonParse(raw: string): SubscribeBody {
  try {
    return JSON.parse(raw) as SubscribeBody;
  } catch {
    return {};
  }
}
