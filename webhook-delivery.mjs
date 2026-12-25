import 'dotenv/config';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createUnsubscribeHeaders, createUnsubscribeUrl, createEmailStateHash, sendAuditEmail, sendTelegramSummary } from './agents/6-closer.mjs';
import { reviewOutboundEmail } from './agents/7-qa-director.mjs';
import { runAuditPipeline } from './agents/run-audit.mjs';
import { runPassiveSecurityAudit } from './security-audit.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const MAX_BODY_BYTES = 1_000_000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const inFlightOrders = new Set();
let suppressionUpdateQueue = Promise.resolve();
let orderStateQueue = Promise.resolve();
const TIERS = {
  '69': {
    priceEnv: 'PADDLE_PRICE_69',
    price: 69,
    title: 'Website Speed & Conversion Diagnostic',
    pipelineTier: 'standard',
    reportKey: 'standardDiagnostic',
  },
  '199': {
    priceEnv: 'PADDLE_PRICE_199',
    price: 199,
    title: 'Full Conversion & Competitor Blueprint',
    pipelineTier: 'full_blueprint',
    reportKey: 'fullBlueprint',
  },
  '449': {
    priceEnv: 'PADDLE_PRICE_449',
    price: 449,
    title: '8-Agent Auto-Fix Ready-to-Deploy Kit',
    pipelineTier: 'auto_fix',
    reportKey: 'autoFixKit',
  },
};

function getStateDirectory() {
  return process.env.STATE_DIRECTORY || ROOT;
}

function jsonResponse(response, status, value) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(value));
}

function verifyPaddleSignature(rawBody, signature, secret) {
  if (
    !Buffer.isBuffer(rawBody)
    || typeof signature !== 'string'
    || typeof secret !== 'string'
    || !secret
  ) return false;
  const fields = signature.split(';').map((field) => field.trim());
  const timestamps = fields.filter((field) => field.startsWith('ts='));
  const signatures = fields
    .filter((field) => field.startsWith('h1='))
    .map((field) => field.slice(3));
  if (
    timestamps.length !== 1
    || !/^ts=\d+$/.test(timestamps[0])
    || signatures.length === 0
    || signatures.some((value) => !/^[a-f0-9]{64}$/i.test(value))
  ) {
    return false;
  }
  const timestamp = timestamps[0].slice(3);
  const expected = createHmac('sha256', secret)
    .update(`${timestamp}:${rawBody.toString('utf8')}`, 'utf8')
    .digest();
  return signatures.some((signatureValue) => {
    const supplied = Buffer.from(signatureValue, 'hex');
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  });
}

async function readRequestBody(request, limit = MAX_BODY_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > limit) {
      const error = new Error('Request body exceeds the allowed size.');
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJsonFile(filePath, fallback) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

async function saveJsonFile(filePath, data) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await rename(temporaryPath, filePath);
}

function getPriceTier(priceId) {
  const matches = Object.entries(TIERS).filter(([key, tier]) => {
    const configuredId = process.env[tier.priceEnv]?.trim();
    return configuredId && String(priceId) === configuredId;
  });
  if (matches.length !== 1) {
    throw new Error('The transaction price does not match exactly one configured Paddle tier.');
  }
  return matches[0][1];
}

function getCustomerOrderDetails(payload) {
  const data = payload?.data;
  if (payload?.event_type !== 'transaction.completed' || !data || typeof data !== 'object') {
    throw new TypeError('Webhook payload is not a Paddle transaction.completed event.');
  }
  if (data.status !== 'completed') {
    throw new Error('Paddle transaction is not completed.');
  }
  const customData = data.custom_data && typeof data.custom_data === 'object' && !Array.isArray(data.custom_data)
    ? data.custom_data
    : {};
  const companyName = typeof customData.company_name === 'string'
    ? customData.company_name.trim()
    : '';
  const websiteUrl = typeof customData.website === 'string'
    ? customData.website.trim()
    : '';
  const emailValue = data.customer?.email
    || customData.customer_email
    || data.details?.customer?.email;
  const email = typeof emailValue === 'string'
    ? emailValue.trim()
    : '';
  const priceId = data.items?.[0]?.price?.id;
  if (!companyName || !websiteUrl || !EMAIL_PATTERN.test(email) || !priceId) {
    throw new Error('Paddle transaction is missing a company name, public website, valid customer email, or price ID.');
  }
  const tier = getPriceTier(priceId);
  const competitorUrls = [
    customData.competitor_1,
    customData.competitor_2,
    customData.competitor_3,
  ].filter((value) => typeof value === 'string' && value.trim()).map((value) => value.trim());
  if (tier.pipelineTier === 'full_blueprint' && competitorUrls.length !== 3) {
    throw new Error('Full Blueprint checkout requires three customer-provided competitor URLs.');
  }
  return {
    data,
    companyName,
    websiteUrl,
    email,
    securityAuditAuthorized: customData.security_audit_authorized === true
      && customData.security_audit_authorization === 'owner_or_authorized_operator',
    tier,
    competitorUrls,
    orderId: String(data.id || ''),
  };
}

function validateOrderState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new TypeError('order-delivery-state.json must contain an object.');
  }
  if (!state.orders || typeof state.orders !== 'object' || Array.isArray(state.orders)) {
    state.orders = {};
  }
  return state;
}

function validUnsubscribeToken(email, token) {
  const secret = process.env.UNSUBSCRIBE_SECRET?.trim();
  if (!secret || typeof email !== 'string' || typeof token !== 'string' || !/^[a-f0-9]{64}$/i.test(token)) {
    return false;
  }
  const expected = createHmac('sha256', secret).update(email.trim().toLowerCase()).digest();
  const supplied = Buffer.from(token, 'hex');
  return supplied.length === expected.length && timingSafeEqual(expected, supplied);
}

function validStateSyncAuthorization(value) {
  const expected = process.env.STATE_SYNC_TOKEN?.trim();
  const supplied = typeof value === 'string' ? value.replace(/^Bearer\s+/i, '').trim() : '';
  if (!expected) return false;
  const expectedBuffer = Buffer.from(expected);
  const suppliedBuffer = Buffer.from(supplied);
  return expectedBuffer.length === suppliedBuffer.length
    && timingSafeEqual(expectedBuffer, suppliedBuffer);
}

async function readSuppressionHashes() {
  const suppressionPath = path.join(getStateDirectory(), 'suppression-list.json');
  const legacyPath = path.join(getStateDirectory(), 'unsubscribed-emails.json');
  const hashes = await readJsonFile(suppressionPath, []);
  const legacy = await readJsonFile(legacyPath, []);
  if (!Array.isArray(hashes) || hashes.some((hash) => (
    typeof hash !== 'string' || !/^[a-f0-9]{64}$/i.test(hash)
  ))) {
    throw new TypeError('suppression-list.json must contain HMAC-SHA256 email hashes.');
  }
  if (!Array.isArray(legacy) || legacy.some((email) => typeof email !== 'string')) {
    throw new TypeError('unsubscribed-emails.json must contain email address strings.');
  }
  const result = new Set(hashes.map((hash) => hash.toLowerCase()));
  for (const email of legacy) {
    if (EMAIL_PATTERN.test(email.trim())) result.add(createEmailStateHash(email));
  }
  return result;
}

async function addToSuppressionList(email) {
  const update = async () => {
    const filePath = path.join(getStateDirectory(), 'suppression-list.json');
    const current = await readJsonFile(filePath, []);
    if (!Array.isArray(current) || current.some((hash) => (
      typeof hash !== 'string' || !/^[a-f0-9]{64}$/i.test(hash)
    ))) {
      throw new TypeError('suppression-list.json must contain HMAC-SHA256 email hashes.');
    }
    const emailHash = createEmailStateHash(email);
    if (!current.includes(emailHash)) {
      current.push(emailHash);
      await saveJsonFile(filePath, current);
    }
  };
  suppressionUpdateQueue = suppressionUpdateQueue.catch(() => {}).then(update);
  return suppressionUpdateQueue;
}

async function updateOrderState(statePath, update) {
  const task = orderStateQueue.catch(() => {}).then(async () => {
    const state = validateOrderState(await readJsonFile(statePath, { orders: {} }));
    const result = await update(state);
    await saveJsonFile(statePath, state);
    return result;
  });
  orderStateQueue = task;
  return task;
}

async function claimOrder(orderId, statePath) {
  return updateOrderState(statePath, (state) => {
    const existing = state.orders[orderId];
    if (existing?.status === 'sent') return 'already_delivered';
    if (
      existing?.status === 'processing'
      && Date.now() - Date.parse(existing.updatedAt) < 10 * 60 * 1000
    ) {
      return 'already_processing';
    }
    state.orders[orderId] = { status: 'processing', updatedAt: new Date().toISOString() };
    return 'claimed';
  });
}

function htmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function unsubscribePage(email, token) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Email preferences</title><body><main><h1>Unsubscribe</h1><p>Confirm that you no longer want audit emails at ${htmlEscape(email)}.</p><form method="post" action="/unsubscribe?email=${encodeURIComponent(email)}&amp;token=${encodeURIComponent(token)}"><button type="submit">Unsubscribe</button></form></main></body></html>`;
}

async function handleUnsubscribe(request, response, url) {
  const email = url.searchParams.get('email') ?? '';
  const token = url.searchParams.get('token') ?? '';
  if (!EMAIL_PATTERN.test(email) || !validUnsubscribeToken(email, token)) {
    jsonResponse(response, 400, { error: 'Invalid unsubscribe request.' });
    return;
  }
  if (request.method === 'GET') {
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(unsubscribePage(email, token));
    return;
  }
  if (request.method !== 'POST') {
    response.writeHead(405, { Allow: 'GET, POST' });
    response.end();
    return;
  }

  await readRequestBody(request, 4_096);
  await addToSuppressionList(email);
  jsonResponse(response, 200, { status: 'unsubscribed' });
}

function reportDeliveryEmail({ businessName, tier, inspection, unsubscribeUrl, securityAudit }) {
  const finding = inspection.findings[0];
  const findingLine = finding
    ? `Verified finding: ${finding.title} — ${finding.evidence}`
    : inspection.pageUnavailable
      ? 'The website could not be retrieved; no page-level errors are claimed.'
      : 'No critical technical errors were verified in the inspected page.';
  const securitySummary = securityAudit
    ? `Passive security scan: ${securityAudit.securityScore}/100 (${securityAudit.grade}); ${securityAudit.findings.length} actionable finding(s).`
    : 'Passive security checks were not run because explicit authorization was not provided.';
  return [
    `Subject: Your $${tier.price} website report is ready — ${businessName}`,
    '',
    `Hello ${businessName},`,
    `Your ${tier.title} report is attached.`,
    findingLine,
    securitySummary,
    'Review suggested code in a staging environment before deployment.',
    '',
    'Keller Web Advisory',
    '350 Fifth Ave, New York, NY 10118',
    `Unsubscribe: ${unsubscribeUrl}`,
  ].join('\n');
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function appendSecuritySection(html, securityAudit) {
  const findings = securityAudit?.findings ?? [];
  const content = securityAudit
    ? `<p>Score: ${securityAudit.securityScore}/100 · Grade ${escapeHtml(securityAudit.grade)}</p>${findings.length
      ? `<ul>${findings.map((finding) => `<li><strong>${escapeHtml(finding.title)}</strong>: ${escapeHtml(finding.evidence)} ${escapeHtml(finding.recommendation)}</li>`).join('')}</ul>`
      : '<p>No issues were detected in the passive checks performed.</p>'}`
    : '<p>Not performed: explicit authorization for passive security checks was not provided at checkout.</p>';
  const section = `<section><h2>Passive Security Checks</h2>${content}<p>Checks cover only public HTTPS response headers and public DNS TXT records; no active exploitation or private resources were accessed.</p></section>`;
  return html.includes('</body>')
    ? html.replace('</body>', `${section}</body>`)
    : `${html}${section}`;
}

async function deliverPaidOrder(payload, {
  runPipeline = runAuditPipeline,
  securityAuditor = runPassiveSecurityAudit,
  emailSender = sendAuditEmail,
  telegramNotifier = sendTelegramSummary,
  statePath = path.join(getStateDirectory(), 'order-delivery-state.json'),
} = {}) {
  const orderId = String(payload?.data?.id || '');
  if (payload?.event_type !== 'transaction.completed' || payload?.data?.status !== 'completed') {
    return { status: 'not_completed', orderId };
  }
  const {
    companyName,
    websiteUrl,
    email,
    tier,
    competitorUrls,
    securityAuditAuthorized,
  } = getCustomerOrderDetails(payload);
  if (!orderId) throw new Error('Order is missing a stable order identifier.');
  const suppression = await readSuppressionHashes();
  const emailHash = createEmailStateHash(email);
  if (suppression.has(emailHash)) {
    try {
      await telegramNotifier(`Paid order ${orderId} was not emailed because the address is suppressed.`);
    } catch (error) {
      console.error(`Suppression alert failed for an order: ${error.message}`);
    }
    return { status: 'suppressed', orderId };
  }

  const claimStatus = await claimOrder(orderId, statePath);
  if (claimStatus !== 'claimed') return { status: claimStatus, orderId };

  try {
    const securityAudit = securityAuditAuthorized
      ? await securityAuditor(websiteUrl, {
        authorization: {
          allows_automated_scanning: true,
          evidence: 'Customer confirmed control of or authorization for this asset in Paddle checkout.',
        },
      })
      : null;
    const result = await runPipeline({
      businessName: companyName,
      websiteUrl,
      competitorUrls,
      requestedTier: tier.pipelineTier,
    }, { notify: false });
    const report = result.reports[tier.reportKey];
    if (!report?.html || result.reportQA?.approved !== true) {
      throw new Error('Paid report generation or report quality review failed.');
    }
    const reportHtml = appendSecuritySection(report.html, securityAudit);

    const unsubscribeUrl = createUnsubscribeUrl(email);
    const headers = createUnsubscribeHeaders(unsubscribeUrl);
    const draft = reportDeliveryEmail({
      businessName: companyName,
      tier,
      inspection: result.inspection,
      unsubscribeUrl,
      securityAudit,
    });
    const qaApproval = await reviewOutboundEmail({
      draft,
      businessName: companyName,
      inspection: result.inspection,
      unsubscribeUrl,
      headers,
      consentGiven: true,
      suppressed: false,
      rewriteDraft: async () => reportDeliveryEmail({
        businessName: companyName,
        tier,
        inspection: result.inspection,
        unsubscribeUrl,
        securityAudit,
      }),
    });
    const suppressionAtSend = await readSuppressionHashes();
    if (suppressionAtSend.has(emailHash)) {
      await updateOrderState(statePath, (currentState) => {
        currentState.orders[orderId] = {
          status: 'suppressed',
          updatedAt: new Date().toISOString(),
          tier: tier.price,
        };
      });
      try {
        await telegramNotifier(`Paid order ${orderId} was not emailed because the address became suppressed.`);
      } catch (error) {
        console.error(`Suppression alert failed for an order: ${error.message}`);
      }
      return { status: 'suppressed', orderId };
    }
    await emailSender({
      to: email,
      draft: qaApproval.draft,
      consentGiven: true,
      consentSource: 'paid_order',
      unsubscribeUrl,
      qaApproval,
      attachments: [{
        filename: `website-audit-${tier.price}.html`,
        content: reportHtml,
        contentType: 'text/html; charset=utf-8',
      }],
    });

    await updateOrderState(statePath, (state) => {
      state.orders[orderId] = {
        status: 'sent',
        updatedAt: new Date().toISOString(),
        tier: tier.price,
      };
    });
    try {
      await telegramNotifier(`Paid ${tier.price} order ${orderId}: report delivered.`);
    } catch (error) {
      console.error(`Order delivery alert failed: ${error.message}`);
    }
    return { status: 'sent', orderId };
  } catch (error) {
    await updateOrderState(statePath, (state) => {
      state.orders[orderId] = { status: 'failed', updatedAt: new Date().toISOString() };
    });
    throw error;
  }
}

async function handleWebhook(request, response, options) {
  const secret = process.env.PADDLE_WEBHOOK_SECRET?.trim();
  if (!secret) throw new Error('PADDLE_WEBHOOK_SECRET is not configured.');
  const rawBody = await readRequestBody(request);
  if (!verifyPaddleSignature(rawBody, request.headers['paddle-signature'], secret)) {
    jsonResponse(response, 401, { error: 'Invalid webhook signature.' });
    return;
  }

  let payload;
  try {
    payload = JSON.parse(rawBody.toString('utf8'));
  } catch {
    jsonResponse(response, 400, { error: 'Webhook body must be valid JSON.' });
    return;
  }
  if (payload?.event_type !== 'transaction.completed') {
    jsonResponse(response, 200, { status: 'ignored_event' });
    return;
  }

  const orderId = String(payload?.data?.id || '');
  if (payload?.data?.status !== 'completed') {
    jsonResponse(response, 200, { status: 'not_completed', orderId });
    return;
  }
  if (orderId && inFlightOrders.has(orderId)) {
    jsonResponse(response, 200, { status: 'already_processing' });
    return;
  }
  if (orderId) inFlightOrders.add(orderId);
  try {
    const result = await deliverPaidOrder(payload, options);
    jsonResponse(response, 200, result);
  } finally {
    if (orderId) inFlightOrders.delete(orderId);
  }
}

export function createWebhookServer(options = {}) {
  return createServer(async (request, response) => {
    try {
      const base = `http://${request.headers.host || 'localhost'}`;
      const url = new URL(request.url || '/', base);
      if (request.method === 'GET' && url.pathname === '/payment-links') {
        response.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*',
        });
        const config = {
          PADDLE_LINK_69: process.env.PADDLE_LINK_69?.trim() || '',
          PADDLE_LINK_199: process.env.PADDLE_LINK_199?.trim() || '',
          PADDLE_LINK_449: process.env.PADDLE_LINK_449?.trim() || '',
        };
        for (const name of [
          'PADDLE_CLIENT_TOKEN',
          'PADDLE_PRICE_69',
          'PADDLE_PRICE_199',
          'PADDLE_PRICE_449',
        ]) {
          const value = process.env[name]?.trim();
          if (value) config[name] = value;
        }
        response.end(JSON.stringify(config));
        return;
      }
      if (request.method === 'GET' && url.pathname === '/suppression-list') {
        if (!validStateSyncAuthorization(request.headers.authorization)) {
          jsonResponse(response, 401, { error: 'Unauthorized.' });
          return;
        }
        const hashes = await readSuppressionHashes();
        jsonResponse(response, 200, { hashes: [...hashes] });
        return;
      }
      if (url.pathname === '/unsubscribe') {
        await handleUnsubscribe(request, response, url);
        return;
      }
      if (url.pathname === '/webhook-delivery' && request.method === 'POST') {
        await handleWebhook(request, response, options);
        return;
      }
      jsonResponse(response, 404, { error: 'Not found.' });
    } catch (error) {
      const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
      if (!response.headersSent) {
        jsonResponse(response, status, { error: status === 500 ? 'Request processing failed.' : error.message });
      } else {
        response.destroy();
      }
      if (status === 500) console.error(`Webhook request failed: ${error.message}`);
    }
  });
}

export { deliverPaidOrder, getCustomerOrderDetails, verifyPaddleSignature };

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const port = Number(process.env.PORT ?? 3000);
  const host = process.env.HOST?.trim() || '0.0.0.0';
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new TypeError('PORT must be an integer between 1 and 65535.');
  }
  const server = createWebhookServer();
  server.listen(port, host, () => {
    console.log(`Order delivery and unsubscribe server listening on ${host}:${port}.`);
  });
}
