import { createHash } from 'node:crypto';
import { config } from '../config.js';

type MailMessage = {
  to: string[];
  subject: string;
  html: string;
  text: string;
  idempotencyKey: string;
  eventType: string;
};

const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]!);
}

function maskEmail(email: string): string {
  const [localPart, domain] = email.split('@');
  if (!localPart || !domain) return email ? '[invalid-email]' : '[missing-email]';
  const [domainName, ...domainSuffix] = domain.split('.');
  return `${localPart[0]}***@${domainName?.[0] ?? '*'}***${domainSuffix.length ? `.${domainSuffix.join('.')}` : ''}`;
}

function maskedRecipients(recipients: string[]): string[] {
  return recipients.map(maskEmail);
}

function idempotencyKey(value: string): string {
  return `rfq-${createHash('sha256').update(value).digest('hex')}`;
}

function getManagerEmails(): string[] {
  const entries = (config.managerEmail?.trim() ?? '').split(/[;,]/).map((email) => email.trim()).filter(Boolean);
  const valid = entries.filter((email) => emailPattern.test(email));
  const invalid = entries.filter((email) => !emailPattern.test(email));
  for (const email of invalid) {
    console.warn('[rfq-mailer] Manager notification recipient skipped.', {
      eventType: 'new-rfq',
      recipient: maskEmail(email),
      reason: 'invalid_manager_email',
    });
  }
  return [...new Set(valid.map((email) => email.toLowerCase()))];
}

function getReviewUrl(): string | null {
  if (!config.appUrl) return null;
  try {
    const appUrl = new URL(config.appUrl);
    if (appUrl.protocol !== 'https:' && appUrl.protocol !== 'http:') return null;
    return new URL('/rfqs', appUrl.origin).toString();
  } catch {
    console.warn('[rfq-mailer] APP_URL is invalid; RFQ email will not include a review link.');
    return null;
  }
}

async function sendEmail(message: MailMessage): Promise<void> {
  const resendApiKey = config.resendApiKey?.trim();
  const fromEmail = config.fromEmail?.trim();
  const missingConfig = [
    !resendApiKey ? 'RESEND_API_KEY' : null,
    !fromEmail ? 'FROM_EMAIL' : null,
  ].filter((value): value is string => value !== null);
  if (missingConfig.length > 0) {
    console.warn('[rfq-mailer] Email skipped.', {
      eventType: message.eventType,
      recipients: maskedRecipients(message.to),
      reason: 'missing_configuration',
      missing: missingConfig,
    });
    return;
  }

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${resendApiKey}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': idempotencyKey(message.idempotencyKey),
    },
    body: JSON.stringify({
      from: fromEmail,
      to: message.to,
      subject: message.subject.replace(/[\r\n]/g, ' '),
      html: message.html,
      text: message.text,
    }),
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    throw new Error(`Resend returned HTTP ${response.status} ${response.statusText}.`);
  }
  console.info('[rfq-mailer] Email accepted by Resend.', {
    eventType: message.eventType,
    recipients: maskedRecipients(message.to),
    status: response.status,
  });
}

function dispatchEmail(message: MailMessage, eventName: string): void {
  void sendEmail(message).catch((error: unknown) => {
    console.error('[rfq-mailer] Email delivery failed.', {
      eventType: eventName,
      recipients: maskedRecipients(message.to),
      reason: error instanceof Error ? error.message : String(error),
    });
  });
}

export function notifyManagersOfNewRfq(details: {
  rfqId: string;
  serialNumber: string;
  representativeName: string;
  representativeEmail: string | null;
  representativeIsActive: boolean;
  clientName: string;
}): void {
  const to = getManagerEmails();
  if (to.length === 0) {
    console.warn('[rfq-mailer] Email skipped.', {
      eventType: 'new-rfq',
      recipients: [],
      reason: 'no_valid_manager_email',
      missingConfiguration: [
        !config.managerEmail?.trim() ? 'MANAGER_EMAIL' : null,
        !config.resendApiKey?.trim() ? 'RESEND_API_KEY' : null,
        !config.fromEmail?.trim() ? 'FROM_EMAIL' : null,
      ].filter((value): value is string => value !== null),
      representativeEmail: details.representativeEmail
        ? maskEmail(details.representativeEmail)
        : '[missing-email]',
      representativeIsActive: details.representativeIsActive,
    });
    return;
  }

  console.info('[rfq-mailer] Preparing manager notification.', {
    eventType: 'new-rfq',
    recipients: maskedRecipients(to),
    representativeEmail: details.representativeEmail
      ? maskEmail(details.representativeEmail)
      : '[missing-email]',
    representativeIsActive: details.representativeIsActive,
  });
  const reviewUrl = getReviewUrl();
  const fields = [
    ['المندوب', details.representativeName],
    ['رقم الطلب', details.serialNumber],
    ['العميل', details.clientName],
  ] as const;
  const htmlFields = fields.map(([label, value]) =>
    `<p><strong>${escapeHtml(label)}:</strong> ${escapeHtml(value)}</p>`,
  ).join('');
  const reviewLink = reviewUrl
    ? `<p><a href="${escapeHtml(reviewUrl)}">مراجعة طلبات التسعير</a></p>`
    : '';
  const textFields = fields.map(([label, value]) => `${label}: ${value}`).join('\n');

  dispatchEmail({
    to,
    subject: `طلب تسعير جديد ${details.serialNumber}`,
    html: `<div dir="rtl"><h2>تم استلام طلب تسعير جديد</h2>${htmlFields}${reviewLink}</div>`,
    text: `تم استلام طلب تسعير جديد\n${textFields}${reviewUrl ? `\nرابط المراجعة: ${reviewUrl}` : ''}`,
    idempotencyKey: `created:${details.rfqId}`,
    eventType: 'new-rfq',
  }, 'new RFQ');
}

export function notifyRepresentativeOfRfqUpdate(details: {
  rfqId: string;
  serialNumber: string;
  representativeEmail: string | null;
  representativeIsActive: boolean;
  updateType: 'pricing' | 'reply';
  value: string;
  currency?: string;
  eventId: string;
}): void {
  const to = details.representativeEmail?.trim() ?? '';
  const eventType = `rfq-${details.updateType}`;
  const skipReasons: string[] = [];
  if (!details.representativeIsActive) skipReasons.push('representative_inactive');
  if (!to) skipReasons.push('missing_representative_email');
  else if (!emailPattern.test(to)) skipReasons.push('invalid_representative_email');
  if (skipReasons.length > 0) {
    console.warn('[rfq-mailer] Email skipped.', {
      eventType,
      recipients: to ? [maskEmail(to)] : ['[missing-email]'],
      reasons: skipReasons,
    });
    return;
  }

  // Prisma User has no email verification field; delivery requires only a valid email and an active owner.
  const isPricing = details.updateType === 'pricing';
  const updateLabel = isPricing ? 'تسعير' : 'رد الإدارة';
  const updateValue = isPricing && details.currency
    ? `${details.value} ${details.currency}`
    : details.value;
  const safeValue = escapeHtml(updateValue);
  const safeSerialNumber = escapeHtml(details.serialNumber);

  dispatchEmail({
    to: [to],
    subject: `تحديث ${updateLabel} لطلب ${details.serialNumber}`,
    html: `<div dir="rtl"><h2>تحديث على طلب التسعير</h2><p><strong>نوع التحديث:</strong> ${escapeHtml(updateLabel)}</p><p><strong>رقم الطلب:</strong> ${safeSerialNumber}</p><p><strong>التفاصيل:</strong> ${safeValue}</p></div>`,
    text: `تحديث على طلب التسعير\nنوع التحديث: ${updateLabel}\nرقم الطلب: ${details.serialNumber}\nالتفاصيل: ${updateValue}`,
    idempotencyKey: `${details.updateType}:${details.rfqId}:${details.eventId}`,
    eventType,
  }, eventType);
}
