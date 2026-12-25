import 'dotenv/config';
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { markdownReportHtml, parseCsvRows } from './agents/common.mjs';
import { selectAuditTarget } from './agents/1-scout.mjs';
import { runAuditPipeline } from './agents/run-audit.mjs';
import {
  createReportOfferEmail,
  createEmailStateHash,
  createUnsubscribeHeaders,
  createUnsubscribeUrl,
  sendAuditEmail,
} from './agents/6-closer.mjs';
import { reviewOutboundEmail } from './agents/7-qa-director.mjs';
import { runPassiveSecurityAudit } from './security-audit.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ALLOWED_CONSENT_SOURCES = new Set([
  'explicit_opt_in',
  'incoming_request',
  'opt_in_form',
  'website_form',
]);

function parseLeadsCsv(contents) {
  const rows = parseCsvRows(contents);
  if (rows.length === 0) {
    throw new Error('The opt-in leads CSV has no header row.');
  }

  const header = rows[0].map((column) => column.trim().toLowerCase());
  if (new Set(header).size !== header.length) {
    throw new Error('The opt-in leads CSV contains duplicate column names.');
  }
  const required = ['company_name', 'website', 'email', 'competitors', 'email_consent', 'consent_source'];
  const missing = required.filter((column) => !header.includes(column));
  if (missing.length > 0) {
    throw new Error(`The opt-in leads CSV is missing required columns: ${missing.join(', ')}.`);
  }

  return rows.slice(1).map((row, rowIndex) => {
    if (row.length > header.length) {
      throw new Error(`Opt-in leads CSV row ${rowIndex + 2} has more fields than its header.`);
    }
    return Object.fromEntries(header.map((column, index) => [column, row[index] ?? '']));
  });
}

function parseCompetitorUrls(value) {
  const text = value.trim();
  if (!text) return [];
  const parsed = text.startsWith('[')
    ? JSON.parse(text)
    : text.split(/[;|]/).map((url) => url.trim()).filter(Boolean);
  if (!Array.isArray(parsed) || parsed.some((url) => typeof url !== 'string')) {
    throw new TypeError('competitors must be a delimited list or JSON array of URLs.');
  }
  return parsed.map((url) => url.trim()).filter(Boolean);
}

function hasExplicitConsent(lead, now) {
  const consent = (lead.email_consent ?? '').trim().toLowerCase();
  const source = (lead.consent_source ?? '').trim().toLowerCase();
  const evidence = (lead.consent_evidence ?? '').trim();
  const consentAtValue = (lead.consent_at ?? '').trim();
  const consentAt = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(consentAtValue)
    ? Date.parse(consentAtValue)
    : Number.NaN;
  return ['yes', 'true', '1', 'opt-in', 'opted-in'].includes(consent)
    && ALLOWED_CONSENT_SOURCES.has(source)
    && evidence.length > 0
    && evidence.length <= 500
    && !/[\u0000-\u001f\u007f]/.test(evidence)
    && Number.isFinite(consentAt)
    && consentAt <= now.getTime();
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
  const temporaryPath = `${filePath}.${process.pid}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await rename(temporaryPath, filePath);
}

function validateSentState(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.sent)) {
    throw new TypeError('sent-leads.json must contain a sent array.');
  }
  for (const entry of value.sent) {
    if (
      !entry
      || typeof entry.emailHash !== 'string'
      || !/^[a-f0-9]{64}$/i.test(entry.emailHash)
      || typeof entry.sentAt !== 'string'
      || !Number.isFinite(Date.parse(entry.sentAt))
    ) {
      throw new TypeError('sent-leads.json contains an invalid entry.');
    }
  }
  return value;
}

function validateSuppressionState(value, label) {
  if (!Array.isArray(value) || value.some((entry) => (
    typeof entry !== 'string' || !/^[a-f0-9]{64}$/i.test(entry)
  ))) {
    throw new TypeError(`${label} must contain HMAC-SHA256 email hashes.`);
  }
  return value;
}

async function fetchRemoteSuppressionHashes() {
  const endpoint = process.env.SUPPRESSION_SYNC_URL?.trim();
  if (!endpoint) return [];
  const token = process.env.STATE_SYNC_TOKEN?.trim();
  if (!token) {
    throw new Error('STATE_SYNC_TOKEN is required when SUPPRESSION_SYNC_URL is configured.');
  }
  const url = new URL(endpoint);
  if (
    (url.protocol !== 'https:' && url.hostname !== 'localhost')
    || url.username
    || url.password
    || url.search
    || url.hash
  ) {
    throw new Error('SUPPRESSION_SYNC_URL must use HTTPS without embedded credentials or fragments.');
  }
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`Suppression synchronization returned HTTP ${response.status}.`);
  }
  const data = await response.json();
  if (!data || !Array.isArray(data.hashes)) {
    throw new TypeError('Suppression synchronization returned an invalid response.');
  }
  return validateSuppressionState(data.hashes, 'remote suppression list');
}

async function loadSuppressionHashes(suppressionPath, legacySuppressionPath) {
  const suppressionRaw = validateSuppressionState(
    await readJsonFile(suppressionPath, []),
    'suppression-list.json',
  );
  const remoteSuppressionRaw = await fetchRemoteSuppressionHashes();
  const legacyRaw = await readJsonFile(legacySuppressionPath, []);
  if (!Array.isArray(legacyRaw) || legacyRaw.some((email) => typeof email !== 'string')) {
    throw new TypeError('unsubscribed-emails.json must contain email address strings.');
  }
  const hashes = new Set([...suppressionRaw, ...remoteSuppressionRaw].map((hash) => hash.toLowerCase()));
  for (const email of legacyRaw) {
    if (EMAIL_PATTERN.test(email.trim())) hashes.add(createEmailStateHash(email));
  }
  return hashes;
}

function isSuppressed(emailHash, suppressionHashes) {
  return suppressionHashes.has(emailHash);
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
  const section = securityAudit
    ? `<section><h2>Passive Security Checks</h2><p>Score: ${securityAudit.securityScore}/100 · Grade ${escapeHtml(securityAudit.grade)}</p><ul>${securityAudit.findings.length
      ? securityAudit.findings.map((finding) => `<li><strong>${escapeHtml(finding.title)}</strong>: ${escapeHtml(finding.evidence)} ${escapeHtml(finding.recommendation)}</li>`).join('')
      : '<li>No issues were detected in the passive checks performed.</li>'}</ul><p>Only public HTTPS response headers and public DNS TXT records were checked.</p></section>`
    : '<section><h2>Passive Security Checks</h2><p>Not performed: explicit authorization for passive security checks was not provided.</p></section>';
  return html.includes('</body>')
    ? html.replace('</body>', `${section}</body>`)
    : `${html}${section}`;
}

function hasSecurityAuditAuthorization(lead, now) {
  const consent = (lead.security_audit_authorized ?? '').trim().toLowerCase();
  const evidence = (lead.security_audit_authorization_evidence ?? '').trim();
  const timestamp = (lead.security_audit_authorized_at ?? '').trim();
  const authorizedAt = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(timestamp)
    ? Date.parse(timestamp)
    : Number.NaN;
  return ['yes', 'true', '1'].includes(consent)
    && evidence.length >= 8
    && evidence.length <= 500
    && !/[\u0000-\u001f\u007f]/.test(evidence)
    && Number.isFinite(authorizedAt)
    && authorizedAt <= now.getTime();
}

async function saveAuditReports(reports, domain, reportsDirectory, securityAudit) {
  await mkdir(reportsDirectory, { recursive: true });
  const slug = domain.replace(/[^a-z0-9.-]/gi, '_');
  const files = [];
  const reportEntries = [
    [
      `${slug}-free-diagnostic-summary.html`,
      appendSecuritySection(
        markdownReportHtml(`Free Diagnostic Summary â€” ${domain}`, reports.freeTeaser.markdown),
        securityAudit,
      ),
    ],
    [
      `${slug}-standard-diagnostic-69.html`,
      appendSecuritySection(reports.standardDiagnostic.html, securityAudit),
    ],
  ];

  for (const [filename, html] of reportEntries) {
    await writeFile(path.join(reportsDirectory, filename), html, 'utf8');
    files.push(filename);
  }
  return files;
}

function getDailyLimit(value) {
  const configured = value ?? process.env.DAILY_LIMIT;
  const limit = configured ? Number(configured) : 25;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new TypeError('DAILY_LIMIT must be a positive integer.');
  }
  return limit;
}

function getTodaySentCount(sentEntries, now) {
  const today = now.toISOString().slice(0, 10);
  return sentEntries.filter((entry) => entry.sentAt.slice(0, 10) === today).length;
}

function getEmailDraft({ businessName, teaser, unsubscribeUrl, securityAudit }) {
  const draft = createReportOfferEmail({ businessName, teaser, unsubscribeUrl });
  if (!securityAudit) return draft;
  const summary = `Passive security scan: ${securityAudit.securityScore}/100 (${securityAudit.grade}); ${securityAudit.findings.length} actionable finding(s).`;
  return draft.replace(`Unsubscribe: ${unsubscribeUrl}`, `${summary}\nUnsubscribe: ${unsubscribeUrl}`);
}

export async function runBatch({
  leadsPath = process.env.LEADS_CSV_PATH || path.join(ROOT, 'leads.csv'),
  sentPath = path.join(ROOT, 'sent-leads.json'),
  suppressionPath = path.join(ROOT, 'suppression-list.json'),
  legacySuppressionPath = path.join(ROOT, 'unsubscribed-emails.json'),
  reportsDirectory = path.join(ROOT, 'reports'),
  auditPipeline = runAuditPipeline,
  targetSelector = selectAuditTarget,
  emailSender = sendAuditEmail,
  securityAuditor = runPassiveSecurityAudit,
  nowFn = () => new Date(),
  sleepFn = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  random = Math.random,
} = {}) {
  const now = nowFn();
  const leads = parseLeadsCsv(await readFile(leadsPath, 'utf8'));
  const sentState = validateSentState(await readJsonFile(sentPath, { sent: [] }));
  const suppressionHashes = await loadSuppressionHashes(suppressionPath, legacySuppressionPath);

  const dailyLimit = getDailyLimit();
  const summary = {
    audited: 0,
    skipped: 0,
    emailSent: 0,
    emailSkipped: 0,
    failed: 0,
    dailyLimit,
    dailyLimitReached: false,
  };
  const sentHashes = new Set(sentState.sent.map((entry) => entry.emailHash.toLowerCase()));
  const attemptedHashes = new Set();
  let sentToday = getTodaySentCount(sentState.sent, now);

  for (const lead of leads) {
    const email = (lead.email ?? '').trim();
    if (!hasExplicitConsent(lead, now) || !EMAIL_PATTERN.test(email)) {
      summary.skipped += 1;
      summary.emailSkipped += 1;
      continue;
    }

    const emailHash = createEmailStateHash(email);
    if (
      isSuppressed(emailHash, suppressionHashes)
      || sentHashes.has(emailHash)
      || attemptedHashes.has(emailHash)
    ) {
      summary.skipped += 1;
      summary.emailSkipped += 1;
      continue;
    }
    attemptedHashes.add(emailHash);

    if (sentToday >= dailyLimit) {
      summary.dailyLimitReached = true;
      summary.emailSkipped += 1;
      continue;
    }

    try {
      const target = await targetSelector({
        businessName: lead.company_name,
        websiteUrl: lead.website,
      });
      const competitorUrls = parseCompetitorUrls(lead.competitors ?? '');
      const result = await auditPipeline({
        businessName: target.businessName,
        websiteUrl: target.websiteUrl,
        competitorUrls,
        requestedTier: 'standard',
      }, { notify: false });
      const securityAudit = hasSecurityAuditAuthorization(lead, now)
        ? await securityAuditor(target.websiteUrl, {
          authorization: {
            allows_automated_scanning: true,
            evidence: lead.security_audit_authorization_evidence.trim(),
          },
        })
        : null;
      const domain = target.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
      await saveAuditReports(result.reports, domain, reportsDirectory, securityAudit);
      summary.audited += 1;

      if (summary.emailSent > 0) {
        const sampled = random();
        const boundedSample = Number.isFinite(sampled) ? Math.max(0, Math.min(1, sampled)) : 0.5;
        const delay = 45_000 + Math.floor(boundedSample * 45_001);
        await sleepFn(delay);
      }

      const currentSuppressionHashes = await loadSuppressionHashes(
        suppressionPath,
        legacySuppressionPath,
      );
      for (const hash of currentSuppressionHashes) suppressionHashes.add(hash);
      if (isSuppressed(emailHash, currentSuppressionHashes)) {
        summary.emailSkipped += 1;
        continue;
      }

      const unsubscribeUrl = createUnsubscribeUrl(email);
      const headers = createUnsubscribeHeaders(unsubscribeUrl);
      const initialDraft = getEmailDraft({
        businessName: target.businessName,
        teaser: result.reports.freeTeaser,
        unsubscribeUrl,
        securityAudit,
      });
      const qaApproval = await reviewOutboundEmail({
        draft: initialDraft,
        businessName: target.businessName,
        inspection: result.inspection,
        unsubscribeUrl,
        headers,
        consentGiven: true,
        suppressed: false,
        rewriteDraft: async () => getEmailDraft({
          businessName: target.businessName,
          teaser: result.reports.freeTeaser,
          unsubscribeUrl,
          securityAudit,
        }),
      });

      await emailSender({
        to: email,
        draft: qaApproval.draft,
        consentGiven: true,
        consentSource: lead.consent_source,
        unsubscribeUrl,
        qaApproval,
      });

      const sentAt = nowFn().toISOString();
      sentState.sent.push({ emailHash, sentAt, domain });
      sentHashes.add(emailHash);
      sentToday += 1;
      summary.emailSent += 1;
      await saveJsonFile(sentPath, sentState);
    } catch (error) {
      summary.failed += 1;
      console.error(`Opt-in audit processing failed: ${error.message}`);
    }
  }

  if (process.env.GITHUB_OUTPUT) {
    await appendFile(
      process.env.GITHUB_OUTPUT,
      `summary=${JSON.stringify(summary)}\n`,
      'utf8',
    );
  }
  const latestSuppressionHashes = await loadSuppressionHashes(
    suppressionPath,
    legacySuppressionPath,
  );
  for (const hash of latestSuppressionHashes) suppressionHashes.add(hash);
  await saveJsonFile(suppressionPath, [...suppressionHashes]);
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const summary = await runBatch();
  console.log(`Daily opt-in audit run: ${JSON.stringify(summary)}`);
  if (summary.failed > 0) process.exitCode = 1;
}




