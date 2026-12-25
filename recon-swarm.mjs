import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertPublicAuditUrl, readTextWithLimit } from './agents/common.mjs';
import { sendTelegramSummary } from './agents/6-closer.mjs';
import { askSmartAI } from './ai-router.mjs';
import { runPassiveSecurityAudit } from './security-audit.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MANIFEST = path.join(ROOT, 'authorized-targets.json');
const MAX_FEED_BYTES = 500_000;
const MAX_HACKERONE_FEED_BYTES = 25_000_000;
const MAX_TARGETS_PER_RUN = 35;

function validateEvidence(value, label) {
  if (
    typeof value !== 'string'
    || value.trim().length < 8
    || value.length > 500
    || /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new TypeError(`${label} requires explicit authorization evidence.`);
  }
  return value.trim();
}

function validateTargetRecord(record, label) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new TypeError(`${label} must be an object.`);
  }
  if (record.sample_only === true) return null;
  if (record.allows_automated_scanning !== true) return null;
  const evidence = validateEvidence(record.authorization_evidence, label);
  if (
    typeof record.domain !== 'string'
    || record.domain.length > 253
    || record.domain.includes('/')
    || record.domain.includes('*')
    || record.domain.includes('@')
    || record.domain.includes(':')
  ) {
    throw new TypeError(`${label} must specify one exact authorized hostname.`);
  }
  if (record.scope_source !== undefined && record.scope_source !== 'hackerone') {
    throw new TypeError(`${label} has an unsupported scope_source.`);
  }
  return {
    domain: record.domain.toLowerCase().replace(/\.$/, ''),
    evidence,
    ...(record.scope_source === 'hackerone' ? { scopeSource: 'hackerone' } : {}),
  };
}

async function readManifest(filePath) {
  const contents = (await readFile(filePath, 'utf8')).replace(/^\uFEFF/, '');
  const parsed = JSON.parse(contents);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.version !== 1) {
    throw new TypeError('authorized-targets.json must be a version 1 object.');
  }
  if (!Array.isArray(parsed.targets) || !Array.isArray(parsed.feeds ?? [])) {
    throw new TypeError('authorized-targets.json targets and feeds must be arrays.');
  }
  return parsed;
}

function getExactScopeHostname(asset) {
  if (typeof asset !== 'string' || asset.length === 0 || asset.length > 2_048 || asset.includes('*')) {
    return null;
  }
  let url;
  try {
    url = /^https:\/\//i.test(asset)
      ? new URL(asset)
      : new URL(`https://${asset}`);
  } catch {
    return null;
  }
  if (
    url.protocol !== 'https:'
    || url.username
    || url.password
    || url.port
    || url.pathname !== '/'
    || url.search
    || url.hash
  ) {
    return null;
  }
  return url.hostname.toLowerCase().replace(/\.$/, '');
}

function isOutOfScope(domain, assets) {
  return assets.some((asset) => {
    if (!asset || typeof asset.asset_identifier !== 'string') return false;
    const identifier = asset.asset_identifier.trim().toLowerCase();
    if (identifier === '*') return true;
    if (identifier.startsWith('*.')) {
      const suffix = identifier.slice(1);
      return domain.endsWith(suffix) && domain !== suffix.slice(1);
    }
    return getExactScopeHostname(identifier) === domain;
  });
}

async function readHackerOneScopeFeed(feed, { fetchImpl, resolveHost }) {
  if (!feed || typeof feed !== 'object' || feed.enabled !== true) return new Set();
  if (
    feed.requires_explicit_target_authorization !== true
    || typeof feed.url !== 'string'
  ) {
    throw new TypeError('HackerOne scope feed must require explicit manifest authorization and provide a URL.');
  }
  const url = await assertPublicAuditUrl(feed.url, resolveHost);
  const response = await fetchImpl(url, {
    method: 'GET',
    redirect: 'error',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`HackerOne scope feed returned HTTP ${response.status}.`);
  const programs = JSON.parse(await readTextWithLimit(response, MAX_HACKERONE_FEED_BYTES));
  if (!Array.isArray(programs)) throw new Error('HackerOne scope feed must contain a JSON array.');

  const domains = new Set();
  for (const program of programs) {
    if (
      !program
      || program.offers_bounties !== true
      || program.submission_state !== 'open'
      || !Array.isArray(program.targets?.in_scope)
    ) {
      continue;
    }
    const outOfScope = Array.isArray(program.targets.out_of_scope)
      ? program.targets.out_of_scope
      : [];
    for (const asset of program.targets.in_scope) {
      if (
        !asset
        || String(asset.asset_type).toUpperCase() !== 'URL'
        || asset.eligible_for_submission !== true
      ) {
        continue;
      }
      const domain = getExactScopeHostname(asset.asset_identifier);
      if (domain && !isOutOfScope(domain, outOfScope)) domains.add(domain);
    }
  }
  return domains;
}

async function readAuthorizedFeed(feed, { fetchImpl, resolveHost }) {
  if (!feed || typeof feed !== 'object' || feed.allows_automated_scanning !== true) return [];
  const evidence = validateEvidence(feed.authorization_evidence, 'VDP feed');
  if (typeof feed.url !== 'string') throw new TypeError('Authorized VDP feed requires an HTTPS URL.');
  const url = await assertPublicAuditUrl(feed.url, resolveHost);
  const response = await fetchImpl(url, {
    method: 'GET',
    redirect: 'error',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Authorized VDP feed returned HTTP ${response.status}.`);
  const parsed = JSON.parse(await readTextWithLimit(response, MAX_FEED_BYTES));
  if (
    !parsed
    || typeof parsed !== 'object'
    || parsed.allows_automated_scanning !== true
    || !Array.isArray(parsed.targets)
  ) {
    throw new Error('VDP feed must explicitly allow automated scanning and provide a targets array.');
  }
  return parsed.targets
    .map((record, index) => validateTargetRecord(record, `VDP feed target ${index + 1}`))
    .filter(Boolean)
    .map((target) => ({
      ...target,
      evidence: `${evidence}; ${target.evidence}`,
    }));
}

export async function loadAuthorizedTargets({
  manifestPath = DEFAULT_MANIFEST,
  fetchImpl = fetch,
  resolveHost,
} = {}) {
  const manifest = await readManifest(manifestPath);
  const records = manifest.targets
    .map((record, index) => validateTargetRecord(record, `Authorized target ${index + 1}`))
    .filter(Boolean);
  for (const feed of manifest.feeds ?? []) {
    records.push(...await readAuthorizedFeed(feed, { fetchImpl, resolveHost }));
  }
  const hackerOneDomains = await readHackerOneScopeFeed(
    manifest.hackerone_scope_feed,
    { fetchImpl, resolveHost },
  );

  const unique = new Map();
  for (const record of records) {
    if (record.scopeSource === 'hackerone' && !hackerOneDomains.has(record.domain)) continue;
    const url = await assertPublicAuditUrl(`https://${record.domain}/`, resolveHost);
    if (!unique.has(url.hostname)) unique.set(url.hostname, { ...record, domain: url.hostname });
  }
  return [...unique.values()];
}

function getTargetLimit(value = process.env.RECON_MAX_TARGETS) {
  const configured = value === undefined || value === '' ? 35 : Number(value);
  if (!Number.isSafeInteger(configured) || configured < 1 || configured > MAX_TARGETS_PER_RUN) {
    throw new TypeError(`RECON_MAX_TARGETS must be an integer between 1 and ${MAX_TARGETS_PER_RUN}.`);
  }
  return configured;
}

function createSummaryPrompt(results) {
  const compact = results.map(({ domain, securityScore, grade, findings }) => ({
    domain,
    securityScore,
    grade,
    findings: findings.map(({ severity, title, recommendation }) => ({
      severity,
      title: String(title).slice(0, 160),
      recommendation: String(recommendation).slice(0, 240),
    })),
  }));
  return [
    'Summarize these results from explicitly authorized passive public-asset audits.',
    'Report only supplied findings; do not add claims or ask for secrets.',
    'Keep the summary under 1200 characters and group results by domain.',
    JSON.stringify(compact),
  ].join('\n');
}

export async function runReconSwarm({
  manifestPath = DEFAULT_MANIFEST,
  fetchImpl = fetch,
  securityAuditor = runPassiveSecurityAudit,
  aiSummarizer = askSmartAI,
  telegramNotifier = sendTelegramSummary,
  resolveHost,
  maxTargets,
  log = console,
} = {}) {
  const limit = getTargetLimit(maxTargets);
  const targets = (await loadAuthorizedTargets({ manifestPath, fetchImpl, resolveHost })).slice(0, limit);
  if (targets.length === 0) {
    log.info('No explicitly authorized automated-scanning targets are configured; no assets were scanned.');
    return { scanned: 0, findings: 0, alertsSent: 0 };
  }

  const results = [];
  const failures = [];
  for (const target of targets) {
    try {
      const audit = await securityAuditor(`https://${target.domain}/`, {
        authorization: {
          allows_automated_scanning: true,
          evidence: target.evidence,
        },
      });
      results.push({ domain: target.domain, ...audit });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push({ domain: target.domain, message });
      log.error(`Authorized passive audit failed for ${target.domain}: ${message}`);
    }
  }

  const actionable = results.filter((result) => result.findings.length > 0);
  if (actionable.length === 0 && failures.length === 0) {
    return { scanned: results.length, findings: 0, alertsSent: 0 };
  }

  let summary = actionable.map((result) => (
    `${result.domain}: ${result.securityScore}/100 (${result.grade}); ${result.findings.length} finding(s): `
    + result.findings.slice(0, 4).map((finding) => finding.title).join('; ')
  )).join('\n');
  if (failures.length > 0) {
    summary += `${summary ? '\n' : ''}Audit errors: ${failures.map(({ domain }) => domain).join(', ')}`;
  }
  if (actionable.length > 0) {
    try {
      summary = await aiSummarizer(createSummaryPrompt(actionable));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.error(`AI audit summary unavailable; sending evidence-only alert: ${message}`);
    }
  }
  await telegramNotifier(summary.slice(0, 3_500));
  return {
    scanned: results.length,
    findings: actionable.reduce((count, result) => count + result.findings.length, 0),
    alertsSent: 1,
    failed: failures.length,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const result = await runReconSwarm();
  console.log(`Authorized passive audit complete: ${JSON.stringify(result)}`);
}
