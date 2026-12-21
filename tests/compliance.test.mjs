import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createEmailStateHash,
  createUnsubscribeHeaders,
  createUnsubscribeUrl,
  sendAuditEmail,
} from '../agents/6-closer.mjs';
import { reviewOutboundEmail } from '../agents/7-qa-director.mjs';
import { createWebhookServer, verifyLemonSignature } from '../webhook-delivery.mjs';
import { runBatch } from '../run-batch.mjs';

test('email delivery falls back from Brevo to turboSMTP and normalizes its host', async () => {
  const envNames = [
    'SMTP_HOST',
    'SMTP_PORT',
    'SMTP_USER',
    'SMTP_PASS',
    'SMTP_FROM',
    'TURBO_SMTP_HOST',
    'TURBO_SMTP_PORT',
    'TURBO_SMTP_USER',
    'TURBO_SMTP_PASS',
    'TURBO_SMTP_FROM',
  ];
  const previousEnv = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
  Object.assign(process.env, {
    SMTP_HOST: 'smtp.brevo.example',
    SMTP_PORT: '587',
    SMTP_USER: 'brevo-user',
    SMTP_PASS: 'brevo-pass',
    SMTP_FROM: 'Brevo <sender@example.com>',
    TURBO_SMTP_HOST: 'https://smtp.turbo.example/',
    TURBO_SMTP_PORT: '465',
    TURBO_SMTP_USER: 'turbo-user',
    TURBO_SMTP_PASS: 'turbo-pass',
    TURBO_SMTP_FROM: 'Turbo <sender@example.com>',
  });

  const unsubscribeUrl = 'https://audit.example/unsubscribe?token=test';
  const headers = createUnsubscribeHeaders(unsubscribeUrl);
  const attemptedHosts = [];
  let closedTransports = 0;
  try {
    const result = await sendAuditEmail({
      to: 'client@example.com',
      draft: `Subject: Requested website diagnostic\nUnsubscribe: ${unsubscribeUrl}`,
      consentGiven: true,
      consentSource: 'incoming_request',
      qaApproval: { approved: true, score: 100, headers },
      unsubscribeUrl,
      createTransport: ({ host }) => {
        attemptedHosts.push(host);
        return {
          sendMail: async () => {
            if (host === 'smtp.brevo.example') throw new Error('Brevo unavailable');
            return { accepted: ['client@example.com'] };
          },
          close: () => { closedTransports += 1; },
        };
      },
    });

    assert.deepEqual(attemptedHosts, ['smtp.brevo.example', 'smtp.turbo.example']);
    assert.equal(closedTransports, 2);
    assert.deepEqual(result.accepted, ['client@example.com']);
  } finally {
    for (const name of envNames) {
      if (previousEnv[name] === undefined) delete process.env[name];
      else process.env[name] = previousEnv[name];
    }
  }
});

test('email delivery does not attempt SMTP when consent is missing', async () => {
  let transportAttempts = 0;
  await assert.rejects(
    sendAuditEmail({
      to: 'client@example.com',
      draft: 'Subject: Requested website diagnostic',
      consentGiven: false,
      consentSource: '',
      createTransport: () => {
        transportAttempts += 1;
        throw new Error('SMTP must not be reached.');
      },
    }),
    /requires documented opt-in/,
  );
  assert.equal(transportAttempts, 0);
});

test('QA approves a concise email with cited findings, address, and one-click unsubscribe', async () => {
  const unsubscribeUrl = 'https://audit.example/unsubscribe?email=client%40example.com&token=abc';
  const headers = createUnsubscribeHeaders(unsubscribeUrl);
  const finding = {
    title: 'Missing page title',
    evidence: 'No non-empty <title> tag was found.',
  };
  const draft = [
    'Subject: Requested website diagnostic',
    'Hello Acme Company,',
    'Verified finding: Missing page title — No non-empty <title> tag was found.',
    'Keller Web Advisory',
    '350 Fifth Ave, New York, NY 10118',
    `Unsubscribe: ${unsubscribeUrl}`,
  ].join('\n');

  const result = await reviewOutboundEmail({
    draft,
    businessName: 'Acme Company',
    inspection: { findings: [finding] },
    unsubscribeUrl,
    headers,
    consentGiven: true,
    suppressed: false,
    rewriteDraft: async () => draft,
  });

  assert.equal(result.approved, true);
  assert.equal(result.score, 100);
  assert.equal(result.refined, false);
  assert.equal(result.checks.under110Words, true);
});

test('QA performs one rewrite when the initial message does not pass', async () => {
  const unsubscribeUrl = 'https://audit.example/unsubscribe?email=client%40example.com&token=abc';
  const headers = createUnsubscribeHeaders(unsubscribeUrl);
  const safeDraft = [
    'Subject: Requested website diagnostic',
    'Hello Acme Company,',
    'No critical technical errors were verified in the inspected page.',
    'Keller Web Advisory',
    '350 Fifth Ave, New York, NY 10118',
    `Unsubscribe: ${unsubscribeUrl}`,
  ].join('\n');
  let rewrites = 0;
  const result = await reviewOutboundEmail({
    draft: 'Subject: Unreviewed\nHello.',
    businessName: 'Acme Company',
    inspection: { findings: [] },
    unsubscribeUrl,
    headers,
    consentGiven: true,
    suppressed: false,
    rewriteDraft: async () => {
      rewrites += 1;
      return safeDraft;
    },
  });

  assert.equal(rewrites, 1);
  assert.equal(result.refined, true);
  assert.equal(result.score, 100);
});

test('webhook signature verification accepts only the matching HMAC', async () => {
  const body = Buffer.from('{"meta":{"event_name":"order_created"}}');
  const secret = 'test-secret';
  const signature = createHmac('sha256', secret).update(body).digest('hex');
  assert.equal(verifyLemonSignature(body, signature, secret), true);
  assert.equal(verifyLemonSignature(body, signature, 'wrong-secret'), false);
  assert.equal(verifyLemonSignature(body, 'not-a-signature', secret), false);
});

test('one-click unsubscribe writes a normalized hash to suppression state', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'keller-audit-unsubscribe-'));
  const priorEnv = {
    STATE_DIRECTORY: process.env.STATE_DIRECTORY,
    SENT_LEADS_HASH_SECRET: process.env.SENT_LEADS_HASH_SECRET,
    UNSUBSCRIBE_SECRET: process.env.UNSUBSCRIBE_SECRET,
    PUBLIC_BASE_URL: process.env.PUBLIC_BASE_URL,
    STATE_SYNC_TOKEN: process.env.STATE_SYNC_TOKEN,
  };
  process.env.STATE_DIRECTORY = directory;
  process.env.SENT_LEADS_HASH_SECRET = 'test-hash-secret';
  process.env.UNSUBSCRIBE_SECRET = 'test-unsubscribe-secret';
  process.env.PUBLIC_BASE_URL = 'https://audit.example';
  const server = createWebhookServer();

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const unsubscribeUrl = new URL(createUnsubscribeUrl('Client@Example.com'));
    const localUrl = new URL(unsubscribeUrl.pathname + unsubscribeUrl.search, `http://127.0.0.1:${address.port}`);
    const landingResponse = await fetch(localUrl);
    assert.equal(landingResponse.status, 200);
    assert.match(await landingResponse.text(), /Confirm that you no longer want audit emails/);

    const unsubscribeResponse = await fetch(localUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    });
    assert.equal(unsubscribeResponse.status, 200);
    assert.deepEqual(await unsubscribeResponse.json(), { status: 'unsubscribed' });

    const syncResponse = await fetch(
      `http://127.0.0.1:${address.port}/suppression-list`,
      { headers: { Authorization: 'Bearer state-token' } },
    );
    assert.equal(syncResponse.status, 401);
    process.env.STATE_SYNC_TOKEN = 'state-token';
    const authorizedSyncResponse = await fetch(
      `http://127.0.0.1:${address.port}/suppression-list`,
      { headers: { Authorization: 'Bearer state-token' } },
    );
    assert.equal(authorizedSyncResponse.status, 200);
    assert.deepEqual((await authorizedSyncResponse.json()).hashes, [
      createEmailStateHash('client@example.com'),
    ]);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    for (const [key, value] of Object.entries(priorEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
  }
});

test('batch skips suppressed contacts and does not exceed the daily send limit', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'keller-audit-limits-'));
  const previousHashSecret = process.env.SENT_LEADS_HASH_SECRET;
  process.env.SENT_LEADS_HASH_SECRET = 'test-hash-secret';
  try {
    const leadsPath = path.join(directory, 'leads.csv');
    const sentPath = path.join(directory, 'sent-leads.json');
    const suppressionPath = path.join(directory, 'suppression-list.json');
    const legacySuppressionPath = path.join(directory, 'unsubscribed-emails.json');
    const suppressHash = (email) => createHmac('sha256', 'test-hash-secret')
      .update(email)
      .digest('hex');
    const now = '2026-12-21T00:00:00.000Z';
    await writeFile(
      leadsPath,
      [
        'company_name,website,email,competitors,email_consent,consent_source,consent_at,consent_evidence',
        'Suppressed Co,https://suppressed.example,suppressed@example.com,,yes,incoming_request,2026-12-20T10:00:00Z,request-1',
        'Limit Co,https://limit.example,limit@example.com,,yes,website_form,2026-12-20T11:00:00Z,form-2',
      ].join('\n'),
    );
    await writeFile(suppressionPath, JSON.stringify([suppressHash('suppressed@example.com')]));
    await writeFile(legacySuppressionPath, '[]');
    await writeFile(sentPath, JSON.stringify({
      sent: Array.from({ length: 25 }, (_, index) => ({
        emailHash: (index.toString(16).padStart(2, '0')).repeat(32),
        sentAt: now,
      })),
    }));

    let audits = 0;
    const summary = await runBatch({
      leadsPath,
      sentPath,
      suppressionPath,
      legacySuppressionPath,
      reportsDirectory: path.join(directory, 'reports'),
      auditPipeline: async () => {
        audits += 1;
        throw new Error('Suppressed or capped contacts must not be audited.');
      },
      nowFn: () => new Date(now),
    });

    assert.equal(summary.skipped, 1);
    assert.equal(summary.emailSkipped, 2);
    assert.equal(summary.dailyLimitReached, true);
    assert.equal(audits, 0);
  } finally {
    if (previousHashSecret === undefined) delete process.env.SENT_LEADS_HASH_SECRET;
    else process.env.SENT_LEADS_HASH_SECRET = previousHashSecret;
    await rm(directory, { recursive: true, force: true });
  }
});

test('batch skips directory-sourced leads even when marked as opted in', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'keller-audit-test-'));
  try {
    const leadsPath = path.join(directory, 'leads.csv');
    const sentPath = path.join(directory, 'sent-leads.json');
    const suppressionPath = path.join(directory, 'suppression-list.json');
    const legacySuppressionPath = path.join(directory, 'unsubscribed-emails.json');
    await writeFile(
      leadsPath,
      [
        'company_name,website,email,competitors,email_consent,consent_source,consent_at,consent_evidence',
        'Example Co,https://example.com,contact@example.com,,yes,osm,2026-12-20T10:00:00Z,public-directory',
      ].join('\n'),
    );
    await writeFile(suppressionPath, '[]');
    await writeFile(legacySuppressionPath, '[]');

    let audits = 0;
    let sends = 0;
    const summary = await runBatch({
      leadsPath,
      sentPath,
      suppressionPath,
      legacySuppressionPath,
      reportsDirectory: path.join(directory, 'reports'),
      auditPipeline: async () => {
        audits += 1;
        throw new Error('Unconsented contact must not be audited.');
      },
      emailSender: async () => { sends += 1; },
      nowFn: () => new Date('2026-12-21T00:00:00Z'),
    });

    assert.equal(summary.skipped, 1);
    assert.equal(summary.emailSkipped, 1);
    assert.equal(audits, 0);
    assert.equal(sends, 0);
    await assert.rejects(readFile(sentPath, 'utf8'), { code: 'ENOENT' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('batch sends eligible contacts once, QA-gates messages, and paces sends', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'keller-audit-opt-in-'));
  const priorEnv = {
    SENT_LEADS_HASH_SECRET: process.env.SENT_LEADS_HASH_SECRET,
    UNSUBSCRIBE_SECRET: process.env.UNSUBSCRIBE_SECRET,
    PUBLIC_BASE_URL: process.env.PUBLIC_BASE_URL,
  };
  process.env.SENT_LEADS_HASH_SECRET = 'test-hash-secret';
  process.env.UNSUBSCRIBE_SECRET = 'test-unsubscribe-secret';
  process.env.PUBLIC_BASE_URL = 'https://audit.example';

  try {
    const leadsPath = path.join(directory, 'leads.csv');
    const sentPath = path.join(directory, 'sent-leads.json');
    const suppressionPath = path.join(directory, 'suppression-list.json');
    const legacySuppressionPath = path.join(directory, 'unsubscribed-emails.json');
    await writeFile(
      leadsPath,
      [
        'company_name,website,email,competitors,email_consent,consent_source,consent_at,consent_evidence',
        'Acme One,https://one.example,one@example.com,,yes,incoming_request,2026-12-20T10:00:00Z,request-1',
        'Acme Two,https://two.example,two@example.com,,yes,website_form,2026-12-20T11:00:00Z,form-2',
      ].join('\n'),
    );
    await writeFile(suppressionPath, '[]');
    await writeFile(legacySuppressionPath, '[]');

    let audits = 0;
    const recipients = [];
    const delays = [];
    const options = {
      leadsPath,
      sentPath,
      suppressionPath,
      legacySuppressionPath,
      reportsDirectory: path.join(directory, 'reports'),
      targetSelector: async ({ businessName, websiteUrl }) => ({
        businessName,
        websiteUrl,
        hostname: new URL(websiteUrl).hostname,
      }),
      auditPipeline: async ({ businessName, websiteUrl }) => {
        audits += 1;
        return {
          target: { businessName, websiteUrl },
          inspection: { findings: [], pageUnavailable: false },
          reports: {
            freeTeaser: { criticalErrors: [], status: 'no_verified_errors', markdown: `No errors: ${businessName}` },
            standardDiagnostic: { html: `<html>${businessName}</html>` },
          },
        };
      },
      emailSender: async (message) => {
        assert.equal(message.qaApproval.approved, true);
        assert.ok(message.qaApproval.score >= 90);
        recipients.push(message.to);
      },
      nowFn: () => new Date('2026-12-21T00:00:00Z'),
      sleepFn: async (milliseconds) => { delays.push(milliseconds); },
      random: () => 0,
    };

    const firstRun = await runBatch(options);
    assert.equal(firstRun.emailSent, 2);
    assert.equal(audits, 2);
    assert.deepEqual(recipients, ['one@example.com', 'two@example.com']);
    assert.deepEqual(delays, [45_000]);

    const state = JSON.parse(await readFile(sentPath, 'utf8'));
    assert.equal(state.sent.length, 2);
    assert.equal(JSON.stringify(state).includes('one@example.com'), false);

    const secondRun = await runBatch(options);
    assert.equal(secondRun.skipped, 2);
    assert.equal(secondRun.emailSent, 0);
    assert.equal(audits, 2);
  } finally {
    for (const [key, value] of Object.entries(priorEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
  }
});
