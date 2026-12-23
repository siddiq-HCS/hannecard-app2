import { createHash } from 'node:crypto';
import nodemailer from 'nodemailer';
import { config } from '../config.js';
import { prisma } from '../lib/prisma.js';

type MailMessage = {
  to: string[];
  subject: string;
  html: string;
  text: string;
  idempotencyKey: string;
  eventType: string;
  rfqId: string;
  preflightErrors?: string[];
};

type DeliveryResult = {
  provider: 'smtp' | 'resend';
  providerId: string | null;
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

function sanitizeErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, maskEmail);
}

function idempotencyKey(value: string): string {
  return `rfq-${createHash('sha256').update(value).digest('hex')}`;
}

function cleanHeader(value: string | undefined): string {
  return (value ?? '').replace(/[\r\n]/g, '').trim();
}

function getMailFrom(): string {
  return cleanHeader(config.mailFrom) || cleanHeader(config.fromEmail) || cleanHeader(config.smtpUser);
}

function getReplyTo(): string {
  return cleanHeader(config.mailReplyTo) || 'siddiq@hannecardsaudi.com';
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

function getSmtpMissingConfig(): string[] {
  return [
    !config.smtpHost?.trim() ? 'SMTP_HOST' : null,
    !config.smtpUser?.trim() ? 'SMTP_USER' : null,
    !config.smtpPass ? 'SMTP_PASS' : null,
    !getMailFrom() ? 'MAIL_FROM/FROM_EMAIL/SMTP_USER' : null,
  ].filter((value): value is string => value !== null);
}

async function sendEmail(message: MailMessage): Promise<DeliveryResult> {
  const smtpMissingConfig = getSmtpMissingConfig();
  const from = getMailFrom();
  const replyTo = getReplyTo();
  const invalidRecipients = message.to.filter((recipient) => !emailPattern.test(recipient));
  const errors = [
    ...(message.preflightErrors ?? []),
    ...(message.to.length === 0 ? ['no_valid_recipient'] : []),
    ...(invalidRecipients.length > 0 ? ['invalid_recipient_email'] : []),
  ];
  if (errors.length > 0) throw new Error(errors.join(', '));

  const mailOptions = {
    from,
    to: message.to,
    replyTo,
    subject: message.subject.replace(/[\r\n]/g, ' '),
    html: message.html,
    text: message.text,
  };

  if (smtpMissingConfig.length === 0) {
    const port = config.smtpPort;
    const transporter = nodemailer.createTransport({
      host: config.smtpHost,
      port,
      secure: port === 465,
      auth: { user: config.smtpUser, pass: config.smtpPass },
    });
    const result = await transporter.sendMail(mailOptions);
    return { provider: 'smtp', providerId: result.messageId || null };
  }

  if (!config.resendApiKey?.trim()) {
    throw new Error(`SMTP configuration incomplete (${smtpMissingConfig.join(', ')}) and RESEND_API_KEY is not configured.`);
  }
  return sendWithResend(message);
}

async function sendWithResend(message: MailMessage): Promise<DeliveryResult> {
  const resendApiKey = config.resendApiKey?.trim();
  if (!resendApiKey) {
    throw new Error('RESEND_API_KEY is not configured.');
  }
  const from = cleanHeader(config.fromEmail) || getMailFrom();
  if (!from) {
    throw new Error('No sender address is configured for Resend.');
  }
  const replyTo = getReplyTo();

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${resendApiKey}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': idempotencyKey(message.idempotencyKey),
    },
    body: JSON.stringify({
      from,
      to: message.to,
      reply_to: replyTo,
      subject: message.subject.replace(/[\r\n]/g, ' '),
      html: message.html,
      text: message.text,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`Resend fallback returned HTTP ${response.status} ${response.statusText}.`);
  }

  const result = await response.json() as { id?: string };
  return { provider: 'resend', providerId: result.id ?? null };
}

function canAttemptResendFallback(message: MailMessage): boolean {
  return (message.preflightErrors?.length ?? 0) === 0
    && message.to.length > 0
    && message.to.every((recipient) => emailPattern.test(recipient));
}

async function createPendingNotificationLog(message: MailMessage): Promise<string | null> {
  try {
    const recipients = maskedRecipients(message.to);
    const log = await prisma.notificationLog.create({
      data: {
        eventType: message.eventType,
        rfqId: message.rfqId,
        recipient: recipients.length > 0 ? recipients.join(', ') : '[no-valid-recipient]',
      },
      select: { id: true },
    });
    return log.id;
  } catch (error) {
    console.error('[rfq-mailer] Failed to create pending notification log.', {
      eventType: message.eventType,
      reason: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

async function updateNotificationLog(
  logId: string | null,
  status: 'SENT' | 'FAILED',
  providerId: string | null,
  errorMessage: string | null,
): Promise<void> {
  if (!logId) return;
  await prisma.notificationLog.update({
    where: { id: logId },
    data: {
      status,
      providerId,
      errorMessage,
    },
  });
}

function dispatchEmail(message: MailMessage): void {
  void (async () => {
    const logId = await createPendingNotificationLog(message);
    const smtpWasConfigured = getSmtpMissingConfig().length === 0;
    let delivery: DeliveryResult | null = null;
    let deliveryError: unknown;
    try {
      delivery = await sendEmail(message);
    } catch (error) {
      deliveryError = error;
      if (
        smtpWasConfigured
        && canAttemptResendFallback(message)
      ) {
        if (config.resendApiKey?.trim()) {
          console.warn('[rfq-mailer] SMTP delivery failed; attempting Resend fallback.', {
            eventType: message.eventType,
            recipients: maskedRecipients(message.to),
            reason: sanitizeErrorMessage(error),
          });
          try {
            delivery = await sendWithResend(message);
            console.info('[rfq-mailer] Resend fallback accepted the email.', {
              eventType: message.eventType,
              providerId: delivery.providerId,
              recipients: maskedRecipients(message.to),
              replyTo: getReplyTo(),
            });
          } catch (fallbackError) {
            deliveryError = new Error(
              `SMTP delivery failed: ${sanitizeErrorMessage(error)}; Resend fallback failed: ${sanitizeErrorMessage(fallbackError)}`,
            );
          }
        } else {
          deliveryError = new Error(
            `SMTP delivery failed: ${sanitizeErrorMessage(error)}; Resend fallback unavailable: RESEND_API_KEY is not configured.`,
          );
        }
      }
    }

    if (!delivery) {
      const errorMessage = sanitizeErrorMessage(deliveryError ?? new Error('Unknown email delivery failure.'));
      console.error('[rfq-mailer] Email delivery failed.', {
        eventType: message.eventType,
        recipients: maskedRecipients(message.to),
        reason: errorMessage,
      });
      try {
        await updateNotificationLog(logId, 'FAILED', null, errorMessage);
      } catch (logError) {
        console.error('[rfq-mailer] Failed to persist failed notification log.', sanitizeErrorMessage(logError));
      }
      return;
    }

    try {
      await updateNotificationLog(logId, 'SENT', delivery.providerId, null);
    } catch (error) {
      console.error('[rfq-mailer] Email sent but success log could not be persisted.', {
        eventType: message.eventType,
        provider: delivery.provider,
        providerId: delivery.providerId,
        reason: sanitizeErrorMessage(error),
      });
    }
    console.info('[rfq-mailer] Email accepted by provider.', {
      eventType: message.eventType,
      provider: delivery.provider,
      providerId: delivery.providerId,
      recipients: maskedRecipients(message.to),
      replyTo: getReplyTo(),
      status: 'SENT',
    });
  })().catch((error: unknown) => {
    console.error('[rfq-mailer] Unexpected notification processing failure.', {
      eventType: message.eventType,
      recipients: maskedRecipients(message.to),
      reason: sanitizeErrorMessage(error),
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
    rfqId: details.rfqId,
    ...(to.length === 0 ? { preflightErrors: ['no_valid_manager_email'] } : {}),
  });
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
    rfqId: details.rfqId,
    ...(skipReasons.length > 0 ? { preflightErrors: skipReasons } : {}),
  });
}
