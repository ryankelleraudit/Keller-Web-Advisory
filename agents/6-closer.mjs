import 'dotenv/config';
import { createHmac } from 'node:crypto';
import nodemailer from 'nodemailer';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function createUnsubscribeUrl(email) {
  if (typeof email !== 'string' || !EMAIL_PATTERN.test(email)) {
    throw new TypeError('A valid email address is required to create an unsubscribe URL.');
  }
  const secret = process.env.UNSUBSCRIBE_SECRET?.trim();
  const base = process.env.PUBLIC_BASE_URL?.trim();
  if (!secret || !base) {
    throw new Error('Set UNSUBSCRIBE_SECRET and PUBLIC_BASE_URL for compliant email delivery.');
  }

  const baseUrl = new URL(base);
  if (
    (baseUrl.protocol !== 'https:' && baseUrl.hostname !== 'localhost')
    || baseUrl.username
    || baseUrl.password
    || baseUrl.pathname !== '/'
    || baseUrl.search
    || baseUrl.hash
  ) {
    throw new Error('PUBLIC_BASE_URL must be an HTTPS origin without credentials or URL parameters.');
  }
  const normalizedEmail = email.trim().toLowerCase();
  const token = createHmac('sha256', secret).update(normalizedEmail).digest('hex');
  const unsubscribeUrl = new URL('/unsubscribe', baseUrl);
  unsubscribeUrl.searchParams.set('email', normalizedEmail);
  unsubscribeUrl.searchParams.set('token', token);
  return unsubscribeUrl.href;
}

export function createEmailStateHash(email) {
  if (typeof email !== 'string' || !EMAIL_PATTERN.test(email.trim())) {
    throw new TypeError('A valid email address is required to create a state hash.');
  }
  const secret = process.env.SENT_LEADS_HASH_SECRET?.trim()
    || process.env.UNSUBSCRIBE_SECRET?.trim();
  if (!secret) {
    throw new Error('Set SENT_LEADS_HASH_SECRET or UNSUBSCRIBE_SECRET to protect email state hashes.');
  }
  return createHmac('sha256', secret).update(email.trim().toLowerCase()).digest('hex');
}

export function createUnsubscribeHeaders(unsubscribeUrl) {
  if (typeof unsubscribeUrl !== 'string' || !unsubscribeUrl) {
    throw new TypeError('A one-click unsubscribe URL is required.');
  }
  return {
    'List-Unsubscribe': `<${unsubscribeUrl}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
}

export function createReportOfferEmail({ businessName, teaser, unsubscribeUrl }) {
  if (typeof businessName !== 'string' || businessName.trim() === '') {
    throw new TypeError('A verified company name is required.');
  }
  if (!Array.isArray(teaser?.criticalErrors)) {
    throw new TypeError('teaser.criticalErrors must be an array.');
  }
  if (!unsubscribeUrl) {
    throw new TypeError('An unsubscribe URL is required.');
  }

  const finding = teaser.criticalErrors[0];
  const findingLine = finding
    ? `Verified finding: ${finding.title} — ${finding.evidence}`
    : teaser.status === 'page_unavailable'
      ? 'The website could not be retrieved; no page-level errors are claimed.'
      : 'No critical technical errors were verified in the inspected page.';
  return [
    `Subject: Free website diagnostic for ${businessName.trim()}`,
    '',
    `Hello ${businessName.trim()},`,
    'Your Free Diagnostic Summary ($0) is ready:',
    findingLine,
    '',
    'Standard Diagnostic: $69.',
    'Full Conversion & Competitor Blueprint: $199.',
    '8-Agent Auto-Fix Ready-to-Deploy Kit: $449.',
    'Reply to request a paid service or ask a question.',
    '',
    'Keller Web Advisory',
    '350 Fifth Ave, New York, NY 10118',
    `Unsubscribe: ${unsubscribeUrl}`,
  ].join('\n');
}

function getSmtpProviders() {
  const definitions = [
    { name: 'Brevo', prefix: 'SMTP' },
    { name: 'turboSMTP', prefix: 'TURBO_SMTP' },
  ];
  const providers = [];
  const configurationErrors = [];

  for (const { name, prefix } of definitions) {
    const rawHost = process.env[`${prefix}_HOST`]?.trim() ?? '';
    const portValue = process.env[`${prefix}_PORT`]?.trim() ?? '';
    const user = process.env[`${prefix}_USER`]?.trim() ?? '';
    const pass = process.env[`${prefix}_PASS`] ?? '';
    if (![rawHost, portValue, user, pass].some(Boolean)) continue;

    if (!rawHost || !portValue || !user || !pass) {
      configurationErrors.push(`${name} requires ${prefix}_HOST, ${prefix}_PORT, ${prefix}_USER, and ${prefix}_PASS.`);
      continue;
    }

    const host = rawHost.replace(/^https:\/\//i, '').replace(/\/+$/, '');
    const port = Number(portValue);
    if (!host || /[/?#]/.test(host) || !Number.isInteger(port) || port < 1 || port > 65_535) {
      configurationErrors.push(`${name} has an invalid SMTP host or port.`);
      continue;
    }

    providers.push({
      name,
      host,
      port,
      user,
      pass,
      from: process.env[`${prefix}_FROM`]?.trim() || process.env.SMTP_FROM?.trim() || user,
    });
  }

  for (const error of configurationErrors) {
    console.error(`SMTP provider configuration skipped: ${error}`);
  }
  if (providers.length === 0) {
    throw new Error(
      'Configure Brevo SMTP_* or turboSMTP TURBO_SMTP_* host, port, user, and password settings.',
    );
  }
  return providers;
}

export async function sendAuditEmail({
  to,
  draft,
  consentGiven,
  consentSource,
  qaApproval,
  unsubscribeUrl,
  attachments = [],
  createTransport = nodemailer.createTransport,
}) {
  if (consentGiven !== true || typeof consentSource !== 'string' || consentSource.trim() === '') {
    throw new Error('Email delivery requires documented opt-in or a paid customer request.');
  }
  if (qaApproval?.approved !== true || qaApproval.score < 90) {
    throw new Error('Email delivery requires an approved quality review scoring at least 90.');
  }
  if (typeof to !== 'string' || !EMAIL_PATTERN.test(to)) {
    throw new TypeError('A valid recipient email address is required.');
  }
  if (typeof draft !== 'string' || !draft.startsWith('Subject: ')) {
    throw new TypeError('Email draft must start with a Subject line.');
  }
  const requiredHeaders = createUnsubscribeHeaders(unsubscribeUrl);
  const headers = qaApproval.headers;
  if (
    headers?.['List-Unsubscribe'] !== requiredHeaders['List-Unsubscribe']
    || headers?.['List-Unsubscribe-Post'] !== requiredHeaders['List-Unsubscribe-Post']
    || !draft.includes(unsubscribeUrl)
  ) {
    throw new Error('Email delivery requires matching, verified one-click unsubscribe details.');
  }

  const [subjectLine, ...bodyLines] = draft.split(/\r?\n/);
  const failures = [];
  for (const provider of getSmtpProviders()) {
    let transporter;
    let result;
    let deliveryError;
    let delivered = false;
    try {
      transporter = createTransport({
        host: provider.host,
        port: provider.port,
        secure: provider.port === 465,
        requireTLS: provider.port !== 465,
        auth: { user: provider.user, pass: provider.pass },
      });
      result = await transporter.sendMail({
        from: provider.from,
        to,
        replyTo: provider.user,
        subject: subjectLine.slice('Subject: '.length),
        text: bodyLines.join('\n'),
        attachments,
        headers: { ...requiredHeaders },
      });
      delivered = true;
    } catch (error) {
      deliveryError = error;
    } finally {
      try {
        transporter?.close();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`${provider.name} SMTP connection cleanup failed: ${message}`);
      }
    }

    if (delivered) {
      return result;
    }
    failures.push({ name: provider.name, error: deliveryError });
    const message = deliveryError instanceof Error ? deliveryError.message : String(deliveryError);
    console.error(`${provider.name} SMTP delivery failed: ${message}`);
  }

  const providers = failures.map(({ name }) => name).join(', ');
  throw new AggregateError(
    failures.map(({ error }) => error),
    `Email delivery failed through all configured SMTP providers: ${providers}.`,
  );
}

async function postTelegramMessage(text) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const chatId = process.env.TELEGRAM_CHAT_ID?.trim();
  if (!botToken || !chatId) {
    throw new Error('Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID to enable Telegram notifications.');
  }
  const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`Telegram notification returned HTTP ${response.status}.`);
  }
  const result = await response.json();
  if (result.ok !== true) {
    throw new Error('Telegram rejected the notification.');
  }
}

export async function sendTelegramNotification({ businessName, teaser, emailStatus }) {
  if (!Array.isArray(teaser?.criticalErrors)) {
    throw new TypeError('A teaser with verified findings is required for Telegram notification.');
  }
  await postTelegramMessage([
    `Website audit complete: ${businessName}`,
    `Verified teaser findings: ${teaser.criticalErrors.length}`,
    `Email status: ${emailStatus ?? 'not sent'}`,
    'Services: Free ($0), Standard ($69), Full Blueprint ($199), Auto-Fix Kit ($449).',
  ].join('\n'));
}

export async function sendTelegramSummary(summary) {
  await postTelegramMessage(`Daily opt-in audit run\n${summary}`);
}
