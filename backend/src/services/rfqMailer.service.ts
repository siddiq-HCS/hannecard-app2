import { createHash } from 'node:crypto';
import { config } from '../config.js';

type MailMessage = {
  to: string[];
  subject: string;
  html: string;
  text: string;
  idempotencyKey: string;
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]!);
}

function idempotencyKey(value: string): string {
  return `rfq-${createHash('sha256').update(value).digest('hex')}`;
}

function getManagerEmails(): string[] {
  const entries = (config.managerEmail ?? '').split(/[;,]/).map((email) => email.trim()).filter(Boolean);
  const valid = entries.filter((email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email));
  if (valid.length !== entries.length) {
    console.warn('[rfq-mailer] One or more MANAGER_EMAIL addresses are invalid and were skipped.');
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
  if (!config.resendApiKey || !config.fromEmail) {
    console.warn('[rfq-mailer] Email skipped: RESEND_API_KEY or FROM_EMAIL is not configured.');
    return;
  }

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.resendApiKey}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': idempotencyKey(message.idempotencyKey),
    },
    body: JSON.stringify({
      from: config.fromEmail,
      to: message.to,
      subject: message.subject.replace(/[\r\n]/g, ' '),
      html: message.html,
      text: message.text,
    }),
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    throw new Error(`Resend request failed with status ${response.status}.`);
  }
}

function dispatchEmail(message: MailMessage, eventName: string): void {
  void sendEmail(message).catch((error: unknown) => {
    console.error(`[rfq-mailer] Failed to send ${eventName} email.`, error);
  });
}

export function notifyManagersOfNewRfq(details: {
  rfqId: string;
  serialNumber: string;
  representativeName: string;
  clientName: string;
}): void {
  const to = getManagerEmails();
  if (to.length === 0) {
    console.warn('[rfq-mailer] New RFQ email skipped: no valid MANAGER_EMAIL addresses are configured.');
    return;
  }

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
  }, 'new RFQ');
}

export function notifyRepresentativeOfRfqUpdate(details: {
  rfqId: string;
  serialNumber: string;
  representativeEmail: string | null;
  updateType: 'pricing' | 'reply';
  value: string;
  currency?: string;
  eventId: string;
}): void {
  const to = details.representativeEmail?.trim();
  if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    console.warn(`[rfq-mailer] ${details.updateType} email skipped: RFQ owner has no valid email address.`);
    return;
  }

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
  }, details.updateType);
}
