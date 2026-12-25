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
import {
  createWebhookServer,
  getCustomerOrderDetails,
  verifyPaddleSignature,
} from '../webhook-delivery.mjs';
import { runBatch } from '../run-batch.mjs';
import { askSmartAI } from '../ai-router.mjs';
import { loadAuthorizedTargets, runReconSwarm } from '../recon-swarm.mjs';
import { runPassiveSecurityAudit } from '../security-audit.mjs';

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

test('AI router falls through Groq, Gemini, and OpenRouter model fallbacks in order', async () => {
  const names = [
    'GROQ_API_KEYS',
    'GROQ_API_KEY',
    'GEMINI_API_KEYS',
    'GEMINI_API_KEY',
    'OPENROUTER_API_KEY',
    'MISTRAL_API_KEYS',
    'MISTRAL_API_KEY',
    'COHERE_API_KEYS',
    'COHERE_API_KEY',
  ];
  const previousEnv = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  Object.assign(process.env, {
    GROQ_API_KEY: 'groq-test-key',
    GEMINI_API_KEY: 'gemini-test-key',
    OPENROUTER_API_KEY: 'openrouter-test-key',
    MISTRAL_API_KEY: 'mistral-test-key',
  });
  const calls = [];
  try {
    const result = await askSmartAI('Summarize a missing public response header.', {
      fetchImpl: async (url, options) => {
        const endpoint = String(url);
        const request = JSON.parse(options.body);
        calls.push({ endpoint, model: request.model, headers: options.headers });
        if (endpoint.includes('openrouter.ai') && request.model === 'openrouter/free') {
          return new Response(JSON.stringify({
            choices: [{ message: { content: 'The report should note the missing header.' } }],
          }), { status: 200 });
        }
        return new Response('{}', { status: 503 });
      },
    });

    assert.equal(result, 'The report should note the missing header.');
    assert.deepEqual(calls.map(({ endpoint, model }) => [
      endpoint.includes('groq.com') ? 'groq' : endpoint.includes('googleapis.com') ? 'gemini' : 'openrouter',
      model,
    ]), [
      ['groq', 'openai/gpt-oss-120b'],
      ['groq', 'qwen/qwen3.8-27b'],
      ['gemini', undefined],
      ['openrouter', 'nvidia/nemotron-3-ultra-550b-a55b:free'],
      ['openrouter', 'openrouter/free'],
    ]);
    assert.equal(calls[2].headers['x-goog-api-key'], 'gemini-test-key');
    assert.equal(calls[2].endpoint.includes('gemini-test-key'), false);
  } finally {
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('AI router selects the first usable plural key and falls back to singular provider keys', async () => {
  const cases = [
    {
      pluralName: 'GROQ_API_KEYS',
      singularName: 'GROQ_API_KEY',
      pluralValue: ' ,\nYOUR_GROQ_API_KEY\r\ngroq-first-key,groq-second-key',
      singularValue: 'groq-singular-key',
      expectedKey: 'groq-first-key',
      endpoint: 'https://api.groq.com/openai/v1/chat/completions',
      response: { choices: [{ message: { content: 'Groq key selected.' } }] },
      authHeader: 'Authorization',
    },
    {
      pluralName: 'GEMINI_API_KEYS',
      singularName: 'GEMINI_API_KEY',
      pluralValue: ', \n # no key here \n',
      singularValue: 'gemini-singular-key',
      expectedKey: 'gemini-singular-key',
      endpoint: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent',
      response: { candidates: [{ content: { parts: [{ text: 'Gemini key selected.' }] } }] },
      authHeader: 'x-goog-api-key',
    },
    {
      pluralName: 'MISTRAL_API_KEYS',
      singularName: 'MISTRAL_API_KEY',
      pluralValue: 'mistral-first-key\nmistral-second-key',
      singularValue: 'mistral-singular-key',
      expectedKey: 'mistral-first-key',
      endpoint: 'https://api.mistral.ai/v1/chat/completions',
      response: { choices: [{ message: { content: 'Mistral key selected.' } }] },
      authHeader: 'Authorization',
    },
    {
      pluralName: 'COHERE_API_KEYS',
      singularName: 'COHERE_API_KEY',
      pluralValue: ',\nYOUR_COHERE_API_KEY\ncohere-first-key,cohere-second-key',
      singularValue: 'cohere-singular-key',
      expectedKey: 'cohere-first-key',
      endpoint: 'https://api.cohere.ai/v2/chat',
      response: { message: { content: [{ type: 'text', text: 'Cohere key selected.' }] } },
      authHeader: 'Authorization',
    },
  ];
  const allNames = [
    'GROQ_API_KEYS',
    'GROQ_API_KEY',
    'GEMINI_API_KEYS',
    'GEMINI_API_KEY',
    'OPENROUTER_API_KEY',
    'MISTRAL_API_KEYS',
    'MISTRAL_API_KEY',
    'COHERE_API_KEYS',
    'COHERE_API_KEY',
  ];
  const previousEnv = Object.fromEntries(allNames.map((name) => [name, process.env[name]]));
  try {
    for (const testCase of cases) {
      for (const name of allNames) delete process.env[name];
      process.env[testCase.pluralName] = testCase.pluralValue;
      process.env[testCase.singularName] = testCase.singularValue;
      let callCount = 0;
      const result = await askSmartAI('Test key selection.', {
        fetchImpl: async (url, options) => {
          assert.equal(String(url), testCase.endpoint);
          callCount += 1;
          assert.equal(
            options.headers[testCase.authHeader],
            testCase.authHeader === 'Authorization'
              ? `Bearer ${testCase.expectedKey}`
              : testCase.expectedKey,
          );
          return new Response(JSON.stringify(testCase.response), { status: 200 });
        },
      });
      assert.equal(callCount, 1);
      assert.equal(result, testCase.response.choices?.[0]?.message?.content
        ?? testCase.response.candidates?.[0]?.content?.parts?.[0]?.text
        ?? testCase.response.message?.content?.[0]?.text);
    }
  } finally {
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('passive security audit requires authorization and checks only public HEAD headers and SPF', async () => {
  const auth = {
    allows_automated_scanning: true,
    evidence: 'Owner approved passive checks.',
  };
  const headersSeen = [];
  await assert.rejects(
    runPassiveSecurityAudit('https://audit.example/', {
      fetchImpl: async () => {
        throw new Error('An unauthorized URL must not be requested.');
      },
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      resolveTxtFn: async () => [['v=spf1', ' -all']],
    }),
    /explicit automated-scanning authorization evidence/,
  );

  const result = await runPassiveSecurityAudit('https://audit.example/', {
    authorization: auth,
    fetchImpl: async (url, options) => {
      headersSeen.push({ url: String(url), method: options.method });
      return new Response(null, {
        status: 200,
        headers: {
          'strict-transport-security': 'max-age=31536000',
          'content-security-policy': "default-src 'self'",
          'x-frame-options': 'DENY',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'strict-origin-when-cross-origin',
          'server': 'ExampleServer',
        },
      });
    },
    resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
    resolveTxtFn: async () => [['v=spf1', ' include:mail.example', ' -all']],
  });

  assert.deepEqual(headersSeen, [{ url: 'https://audit.example/', method: 'HEAD' }]);
  assert.ok(result.securityScore >= 0 && result.securityScore <= 100);
  assert.match(result.grade, /^[A-F]$/);
  assert.ok(result.findings.some((finding) => finding.id === 'missing-permissions-policy'));
  assert.ok(result.findings.some((finding) => finding.id === 'exposed-server'));
  assert.equal(result.findings.some((finding) => finding.id === 'missing-spf'), false);
});

test('recon swarm scans only exact targets and VDP feeds with explicit authorization', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'keller-authorized-swarm-'));
  const manifestPath = path.join(directory, 'authorized-targets.json');
  await writeFile(manifestPath, JSON.stringify({
    version: 1,
    targets: [
      {
        domain: 'owner.example',
        allows_automated_scanning: true,
        authorization_evidence: 'Signed owner approval 2026-12-20.',
      },
      {
        domain: 'not-authorized.example',
        allows_automated_scanning: false,
        authorization_evidence: 'No authorization.',
      },
      {
        domain: 'sample.example',
        allows_automated_scanning: true,
        authorization_evidence: 'Placeholder sample only.',
        sample_only: true,
      },
    ],
    feeds: [{
      url: 'https://vdp.example/authorized-scope.json',
      allows_automated_scanning: true,
      authorization_evidence: 'VDP feed explicitly permits automated passive checks.',
    }],
  }));
  const audited = [];
  const summaries = [];
  const logs = { info() {}, error() {} };
  try {
    const result = await runReconSwarm({
      manifestPath,
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async (url, options) => {
        assert.equal(options.redirect, 'error');
        assert.equal(String(url), 'https://vdp.example/authorized-scope.json');
        return new Response(JSON.stringify({
          allows_automated_scanning: true,
          targets: [{
            domain: 'program.example',
            allows_automated_scanning: true,
            authorization_evidence: 'Program VDP scope permits automation.',
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
      securityAuditor: async (url, options) => {
        audited.push({ url, authorization: options.authorization });
        return {
          targetUrl: url,
          securityScore: 75,
          grade: 'C',
          findings: [{
            id: 'missing-csp',
            severity: 'high',
            title: 'Missing Content-Security-Policy header',
            evidence: 'The public HTTPS response did not include Content-Security-Policy.',
            recommendation: 'Configure a restrictive content policy.',
          }],
        };
      },
      aiSummarizer: async () => 'Two authorized domains have header hardening opportunities.',
      telegramNotifier: async (summary) => summaries.push(summary),
      maxTargets: 10,
      log: logs,
    });
    assert.deepEqual(audited.map(({ url }) => url), [
      'https://owner.example/',
      'https://program.example/',
    ]);
    assert.ok(audited.every(({ authorization }) => authorization.allows_automated_scanning === true));
    assert.equal(result.scanned, 2);
    assert.equal(result.findings, 2);
    assert.equal(summaries.length, 1);
    assert.match(summaries[0], /authorized domains/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('HackerOne bounty scope only admits explicitly authorized matching targets', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'keller-hackerone-scope-'));
  const manifestPath = path.join(directory, 'authorized-targets.json');
  await writeFile(manifestPath, JSON.stringify({
    version: 1,
    targets: [
      {
        domain: 'eligible.example',
        allows_automated_scanning: true,
        authorization_evidence: 'Owner-approved automated scan.',
        scope_source: 'hackerone',
      },
      {
        domain: 'sub.excluded.example',
        allows_automated_scanning: true,
        authorization_evidence: 'Owner-approved automated scan.',
        scope_source: 'hackerone',
      },
      {
        domain: 'not-listed.example',
        allows_automated_scanning: true,
        authorization_evidence: 'Owner-approved automated scan.',
        scope_source: 'hackerone',
      },
      {
        domain: 'manual.example',
        allows_automated_scanning: true,
        authorization_evidence: 'Signed owner approval.',
      },
    ],
    feeds: [],
    hackerone_scope_feed: {
      url: 'https://raw.githubusercontent.com/arkadiyt/bounty-targets-data/main/data/hackerone_data.json',
      enabled: true,
      requires_explicit_target_authorization: true,
    },
  }));
  const audited = [];
  try {
    const result = await runReconSwarm({
      manifestPath,
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async (url, options) => {
        assert.equal(String(url), 'https://raw.githubusercontent.com/arkadiyt/bounty-targets-data/main/data/hackerone_data.json');
        assert.equal(options.redirect, 'error');
        return new Response(JSON.stringify([
          {
            offers_bounties: true,
            submission_state: 'open',
            targets: {
              in_scope: [
                { asset_type: 'URL', asset_identifier: 'eligible.example', eligible_for_submission: true },
                { asset_type: 'WILDCARD', asset_identifier: '*.wildcard.example', eligible_for_submission: true },
                { asset_type: 'URL', asset_identifier: 'not-eligible.example', eligible_for_submission: false },
                { asset_type: 'URL', asset_identifier: 'sub.excluded.example', eligible_for_submission: true },
                { asset_type: 'URL', asset_identifier: 'https://path-only.example/account', eligible_for_submission: true },
              ],
              out_of_scope: [
                { asset_type: 'WILDCARD', asset_identifier: '*.excluded.example' },
              ],
            },
          },
          {
            offers_bounties: false,
            submission_state: 'open',
            targets: {
              in_scope: [
                { asset_type: 'URL', asset_identifier: 'not-listed.example', eligible_for_submission: true },
              ],
              out_of_scope: [],
            },
          },
          {
            offers_bounties: true,
            submission_state: 'closed',
            targets: {
              in_scope: [
                { asset_type: 'URL', asset_identifier: 'closed.example', eligible_for_submission: true },
              ],
              out_of_scope: [],
            },
          },
        ]), { status: 200, headers: { 'content-type': 'application/json' } });
      },
      securityAuditor: async (url, options) => {
        audited.push({ url, authorization: options.authorization });
        return { securityScore: 100, grade: 'A', findings: [] };
      },
      telegramNotifier: async () => {},
      log: { info() {}, error() {} },
    });

    assert.deepEqual(audited.map(({ url }) => url), [
      'https://eligible.example/',
      'https://manual.example/',
    ]);
    assert.ok(audited.every(({ authorization }) => authorization.allows_automated_scanning));
    assert.equal(result.scanned, 2);
    await assert.rejects(
      runReconSwarm({ manifestPath, maxTargets: 36 }),
      /between 1 and 35/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('recon manifest parsing accepts a UTF-8 BOM without weakening authorization checks', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'keller-manifest-bom-'));
  const manifestPath = path.join(directory, 'authorized-targets.json');
  await writeFile(manifestPath, `\uFEFF${JSON.stringify({
    version: 1,
    targets: [{
      domain: 'kelleraudit.software',
      allows_automated_scanning: true,
      authorization_evidence: 'Owner-authorized self-audit confirmed in this session.',
    }],
    feeds: [],
  })}`);
  try {
    const targets = await loadAuthorizedTargets({
      manifestPath,
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    assert.deepEqual(targets.map(({ domain }) => domain), ['kelleraudit.software']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('recon swarm caps each run at 35 unique authorized domains', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'keller-swarm-limit-'));
  const manifestPath = path.join(directory, 'authorized-targets.json');
  const targets = Array.from({ length: 40 }, (_, index) => ({
    domain: `authorized-${index}.example`,
    allows_automated_scanning: true,
    authorization_evidence: 'Signed owner authorization.',
  }));
  targets.push(targets[0]);
  await writeFile(manifestPath, JSON.stringify({ version: 1, targets, feeds: [] }));
  let auditCount = 0;
  try {
    const result = await runReconSwarm({
      manifestPath,
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      securityAuditor: async () => {
        auditCount += 1;
        return { securityScore: 100, grade: 'A', findings: [] };
      },
      log: { info() {}, error() {} },
    });
    assert.equal(result.scanned, 35);
    assert.equal(auditCount, 35);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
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

test('Paddle webhook signature verification checks the timestamped body HMAC', async () => {
  const body = Buffer.from('{"event_type":"transaction.completed"}');
  const secret = 'test-paddle-secret';
  const timestamp = '1734748800';
  const digest = createHmac('sha256', secret)
    .update(`${timestamp}:${body.toString('utf8')}`)
    .digest('hex');
  const signature = `ts=${timestamp};h1=${digest}`;
  assert.equal(verifyPaddleSignature(body, signature, secret), true);
  assert.equal(verifyPaddleSignature(body, signature, 'wrong-secret'), false);
  assert.equal(verifyPaddleSignature(body, `ts=${timestamp};h1=not-a-signature`, secret), false);
  assert.equal(verifyPaddleSignature(body, `ts=${timestamp};${signature}`, secret), false);
});

test('Paddle transaction parsing selects configured price tiers and customer email fallbacks', () => {
  const priceEnv = {
    PADDLE_PRICE_69: 'pri_test_69',
    PADDLE_PRICE_199: 'pri_test_199',
    PADDLE_PRICE_449: 'pri_test_449',
  };
  const previousEnv = Object.fromEntries(Object.keys(priceEnv).map((name) => [name, process.env[name]]));
  Object.assign(process.env, priceEnv);
  const base = {
    event_type: 'transaction.completed',
    data: {
      id: 'txn_test',
      status: 'completed',
      custom_data: {
        company_name: 'Acme',
        website: 'https://acme.example',
        competitor_1: 'https://one.example',
        competitor_2: 'https://two.example',
        competitor_3: 'https://three.example',
      },
    },
  };

  try {
    for (const [price, priceId] of [['69', 'pri_test_69'], ['199', 'pri_test_199'], ['449', 'pri_test_449']]) {
      const details = getCustomerOrderDetails({
        ...base,
        data: {
          ...base.data,
          customer: { email: 'customer@example.com' },
          items: [{ price: { id: priceId } }],
        },
      });
      assert.equal(details.tier.price, Number(price));
      assert.equal(details.email, 'customer@example.com');
      assert.equal(details.orderId, 'txn_test');
      if (price === '199') assert.deepEqual(details.competitorUrls, [
        'https://one.example',
        'https://two.example',
        'https://three.example',
      ]);
    }

    const customEmailDetails = getCustomerOrderDetails({
      ...base,
      data: {
        ...base.data,
        custom_data: { ...base.data.custom_data, customer_email: 'custom@example.com' },
        items: [{ price: { id: 'pri_test_69' } }],
      },
    });
    assert.equal(customEmailDetails.email, 'custom@example.com');

    const detailsEmail = getCustomerOrderDetails({
      ...base,
      data: {
        ...base.data,
        details: { customer: { email: 'details@example.com' } },
        items: [{ price: { id: 'pri_test_69' } }],
      },
    });
    assert.equal(detailsEmail.email, 'details@example.com');
  } finally {
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('Paddle transaction.completed webhook fulfills once and exposes payment configuration', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'keller-paddle-webhook-'));
  const envNames = [
    'STATE_DIRECTORY',
    'PADDLE_WEBHOOK_SECRET',
    'PADDLE_CLIENT_TOKEN',
    'PADDLE_LINK_69',
    'PADDLE_LINK_199',
    'PADDLE_LINK_449',
    'PADDLE_PRICE_69',
    'PADDLE_PRICE_199',
    'PADDLE_PRICE_449',
    'SENT_LEADS_HASH_SECRET',
    'UNSUBSCRIBE_SECRET',
    'PUBLIC_BASE_URL',
  ];
  const previousEnv = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
  Object.assign(process.env, {
    STATE_DIRECTORY: directory,
    PADDLE_WEBHOOK_SECRET: 'paddle-test-secret',
    PADDLE_CLIENT_TOKEN: 'test_client_token',
    PADDLE_LINK_69: 'https://checkout.paddle.com/link_69',
    PADDLE_LINK_199: 'https://checkout.paddle.com/link_199',
    PADDLE_LINK_449: 'https://checkout.paddle.com/link_449',
    PADDLE_PRICE_69: 'pri_test_69',
    PADDLE_PRICE_199: 'pri_test_199',
    PADDLE_PRICE_449: 'pri_test_449',
    SENT_LEADS_HASH_SECRET: 'test-order-hash-secret',
    UNSUBSCRIBE_SECRET: 'test-order-unsubscribe-secret',
    PUBLIC_BASE_URL: 'https://audit.example',
  });
  const pipelineCalls = [];
  const securityAudits = [];
  const sentEmails = [];
  const telegramMessages = [];
  const server = createWebhookServer({
    runPipeline: async (input) => {
      pipelineCalls.push(input);
      return {
        reports: { fullBlueprint: { html: '<html><body>report</body></html>' } },
        reportQA: { approved: true },
        inspection: { findings: [], pageUnavailable: false },
      };
    },
    securityAuditor: async (url, options) => {
      securityAudits.push({ url, authorization: options.authorization });
      return {
        targetUrl: url,
        securityScore: 82,
        grade: 'B',
        findings: [{
          id: 'missing-csp',
          severity: 'high',
          title: 'Missing Content-Security-Policy header',
          evidence: 'The authorized public HTTPS response lacked Content-Security-Policy.',
          recommendation: 'Add a site-specific Content Security Policy.',
        }],
      };
    },
    emailSender: async (message) => { sentEmails.push(message); },
    telegramNotifier: async (message) => { telegramMessages.push(message); },
  });

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const configResponse = await fetch(`${baseUrl}/payment-links`);
    assert.equal(configResponse.status, 200);
    assert.deepEqual(await configResponse.json(), {
      PADDLE_LINK_69: 'https://checkout.paddle.com/link_69',
      PADDLE_LINK_199: 'https://checkout.paddle.com/link_199',
      PADDLE_LINK_449: 'https://checkout.paddle.com/link_449',
      PADDLE_CLIENT_TOKEN: 'test_client_token',
      PADDLE_PRICE_69: 'pri_test_69',
      PADDLE_PRICE_199: 'pri_test_199',
      PADDLE_PRICE_449: 'pri_test_449',
    });

    const payload = {
      event_type: 'transaction.completed',
      data: {
        id: 'txn_full_blueprint_test',
        status: 'completed',
        customer: { email: 'buyer@example.com' },
        custom_data: {
          company_name: 'Acme Company',
          website: 'https://acme.example',
          competitor_1: 'https://one.example',
          competitor_2: 'https://two.example',
          competitor_3: 'https://three.example',
          security_audit_authorized: true,
          security_audit_authorization: 'owner_or_authorized_operator',
        },
        items: [{ price: { id: 'pri_test_199' } }],
      },
    };
    const body = JSON.stringify(payload);
    const signedHeaders = (signedBody) => {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const digest = createHmac('sha256', process.env.PADDLE_WEBHOOK_SECRET)
        .update(`${timestamp}:${signedBody}`)
        .digest('hex');
      return {
        'Content-Type': 'application/json',
        'Paddle-Signature': `ts=${timestamp};h1=${digest}`,
      };
    };
    const headers = signedHeaders(body);

    const invalidSignatureResponse = await fetch(`${baseUrl}/webhook-delivery`, {
      method: 'POST',
      headers: { ...headers, 'Paddle-Signature': 'ts=1;h1=invalid' },
      body,
    });
    assert.equal(invalidSignatureResponse.status, 401);

    const incompleteBody = JSON.stringify({
      ...payload,
      data: { ...payload.data, id: 'txn_not_completed', status: 'draft' },
    });
    const incompleteResponse = await fetch(`${baseUrl}/webhook-delivery`, {
      method: 'POST',
      headers: signedHeaders(incompleteBody),
      body: incompleteBody,
    });
    assert.equal(incompleteResponse.status, 200);
    assert.deepEqual(await incompleteResponse.json(), {
      status: 'not_completed',
      orderId: 'txn_not_completed',
    });
    assert.equal(pipelineCalls.length, 0);

    const deliveryResponse = await fetch(`${baseUrl}/webhook-delivery`, {
      method: 'POST',
      headers,
      body,
    });
    assert.equal(deliveryResponse.status, 200);
    assert.deepEqual(await deliveryResponse.json(), {
      status: 'sent',
      orderId: 'txn_full_blueprint_test',
    });
    assert.equal(pipelineCalls.length, 1);
    assert.equal(securityAudits.length, 1);
    assert.equal(securityAudits[0].authorization.allows_automated_scanning, true);
    assert.equal(pipelineCalls[0].requestedTier, 'full_blueprint');
    assert.deepEqual(pipelineCalls[0].competitorUrls, [
      'https://one.example',
      'https://two.example',
      'https://three.example',
    ]);
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].to, 'buyer@example.com');
    assert.equal(sentEmails[0].consentSource, 'paid_order');
    assert.match(sentEmails[0].attachments[0].content, /Passive Security Checks/);
    assert.match(sentEmails[0].attachments[0].content, /Missing Content-Security-Policy header/);
    assert.match(sentEmails[0].draft, /Passive security scan: 82\/100 \(B\)/);
    assert.equal(telegramMessages.length, 1);

    const duplicateResponse = await fetch(`${baseUrl}/webhook-delivery`, {
      method: 'POST',
      headers,
      body,
    });
    assert.equal(duplicateResponse.status, 200);
    assert.deepEqual(await duplicateResponse.json(), {
      status: 'already_delivered',
      orderId: 'txn_full_blueprint_test',
    });
    assert.equal(pipelineCalls.length, 1);
    assert.equal(sentEmails.length, 1);

    await writeFile(
      path.join(directory, 'suppression-list.json'),
      JSON.stringify([createEmailStateHash('blocked@example.com')]),
    );
    const suppressedPayload = {
      ...payload,
      data: {
        ...payload.data,
        id: 'txn_suppressed_test',
        customer: { email: 'blocked@example.com' },
      },
    };
    const suppressedBody = JSON.stringify(suppressedPayload);
    const suppressedResponse = await fetch(`${baseUrl}/webhook-delivery`, {
      method: 'POST',
      headers: signedHeaders(suppressedBody),
      body: suppressedBody,
    });
    assert.equal(suppressedResponse.status, 200);
    assert.deepEqual(await suppressedResponse.json(), {
      status: 'suppressed',
      orderId: 'txn_suppressed_test',
    });
    assert.equal(pipelineCalls.length, 1);
    assert.equal(sentEmails.length, 1);
    assert.equal(telegramMessages.length, 2);
    assert.match(telegramMessages[1], /address is suppressed/);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(directory, { recursive: true, force: true });
  }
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
  const previousHashSecret = process.env.SENT_LEADS_HASH_SECRET;
  process.env.SENT_LEADS_HASH_SECRET = 'test-directory-hash-secret';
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
    if (previousHashSecret === undefined) delete process.env.SENT_LEADS_HASH_SECRET;
    else process.env.SENT_LEADS_HASH_SECRET = previousHashSecret;
    await rm(directory, { recursive: true, force: true });
  }
});

test('batch includes passive security evidence only for separately authorized lead assets', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'keller-audit-security-batch-'));
  const previousEnv = {
    SENT_LEADS_HASH_SECRET: process.env.SENT_LEADS_HASH_SECRET,
    UNSUBSCRIBE_SECRET: process.env.UNSUBSCRIBE_SECRET,
    PUBLIC_BASE_URL: process.env.PUBLIC_BASE_URL,
  };
  process.env.SENT_LEADS_HASH_SECRET = 'test-security-batch-hash';
  process.env.UNSUBSCRIBE_SECRET = 'test-security-batch-unsubscribe';
  process.env.PUBLIC_BASE_URL = 'https://audit.example';
  try {
    const leadsPath = path.join(directory, 'leads.csv');
    const sentPath = path.join(directory, 'sent-leads.json');
    const suppressionPath = path.join(directory, 'suppression-list.json');
    const legacySuppressionPath = path.join(directory, 'unsubscribed-emails.json');
    await writeFile(
      leadsPath,
      [
        'company_name,website,email,competitors,email_consent,consent_source,consent_at,consent_evidence,security_audit_authorized,security_audit_authorized_at,security_audit_authorization_evidence',
        'Authorized Co,https://authorized.example,authorized@example.com,,yes,incoming_request,2026-12-20T10:00:00Z,request-1,yes,2026-12-20T10:01:00Z,Owner authorized passive checks.',
        'Opt-in Only Co,https://optin-only.example,optin@example.com,,yes,incoming_request,2026-12-20T10:02:00Z,request-2,,,',
      ].join('\n'),
    );
    await writeFile(suppressionPath, '[]');
    await writeFile(legacySuppressionPath, '[]');
    const audits = [];
    const emails = [];
    const summary = await runBatch({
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
      auditPipeline: async ({ businessName, websiteUrl }) => ({
        target: { businessName, websiteUrl },
        inspection: { findings: [], pageUnavailable: false },
        reports: {
          freeTeaser: {
            criticalErrors: [],
            status: 'no_verified_errors',
            markdown: `No errors: ${businessName}`,
          },
          standardDiagnostic: { html: `<html><body>${businessName}</body></html>` },
        },
      }),
      securityAuditor: async (url, options) => {
        audits.push({ url, authorization: options.authorization });
        return {
          targetUrl: url,
          securityScore: 82,
          grade: 'B',
          findings: [{
            id: 'missing-csp',
            severity: 'high',
            title: 'Missing Content-Security-Policy header',
            evidence: 'The authorized public HTTPS response lacked Content-Security-Policy.',
            recommendation: 'Configure a site-specific content policy.',
          }],
        };
      },
      emailSender: async (message) => emails.push(message),
      nowFn: () => new Date('2026-12-21T00:00:00Z'),
      sleepFn: async () => {},
    });

    assert.equal(summary.emailSent, 2);
    assert.deepEqual(audits.map(({ url }) => url), ['https://authorized.example']);
    assert.equal(audits[0].authorization.allows_automated_scanning, true);
    const authorizedEmail = emails.find((message) => message.to === 'authorized@example.com');
    assert.match(authorizedEmail.draft, /Passive security scan: 82\/100 \(B\); 1 actionable finding\(s\)\./);
    const report = await readFile(
      path.join(directory, 'reports', 'authorized.example-standard-diagnostic-69.html'),
      'utf8',
    );
    assert.match(report, /Passive Security Checks/);
    assert.match(report, /Missing Content-Security-Policy header/);
    const unapprovedReport = await readFile(
      path.join(directory, 'reports', 'optin-only.example-standard-diagnostic-69.html'),
      'utf8',
    );
    assert.match(unapprovedReport, /Not performed: explicit authorization/);
    assert.doesNotMatch(unapprovedReport, /Missing Content-Security-Policy header/);
  } finally {
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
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
