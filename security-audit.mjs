import 'dotenv/config';
import { resolveTxt } from 'node:dns/promises';
import { assertPublicAuditUrl } from './agents/common.mjs';

const SECURITY_HEADERS = [
  {
    name: 'strict-transport-security',
    label: 'Strict-Transport-Security',
    deduction: 20,
    severity: 'high',
    recommendation: 'Enable HSTS with a suitable max-age after confirming HTTPS works across the site.',
  },
  {
    name: 'content-security-policy',
    label: 'Content-Security-Policy',
    deduction: 20,
    severity: 'high',
    recommendation: 'Define a Content Security Policy that limits script, style, image, and connection sources.',
  },
  {
    name: 'x-frame-options',
    label: 'X-Frame-Options',
    deduction: 15,
    severity: 'medium',
    recommendation: 'Set X-Frame-Options or use CSP frame-ancestors to control embedding.',
  },
  {
    name: 'x-content-type-options',
    label: 'X-Content-Type-Options',
    deduction: 10,
    severity: 'medium',
    recommendation: 'Set X-Content-Type-Options: nosniff.',
  },
  {
    name: 'referrer-policy',
    label: 'Referrer-Policy',
    deduction: 10,
    severity: 'low',
    recommendation: 'Set a Referrer-Policy that limits cross-origin referrer detail.',
  },
  {
    name: 'permissions-policy',
    label: 'Permissions-Policy',
    deduction: 10,
    severity: 'low',
    recommendation: 'Define a Permissions-Policy that disables browser features the site does not use.',
  },
];

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function assertScanAuthorization(authorization) {
  if (
    !authorization
    || authorization.allows_automated_scanning !== true
    || typeof authorization.evidence !== 'string'
    || authorization.evidence.trim().length < 8
    || authorization.evidence.length > 500
    || /[\u0000-\u001f\u007f]/.test(authorization.evidence)
  ) {
    throw new Error('Passive security scans require explicit automated-scanning authorization evidence.');
  }
}

function gradeForScore(score) {
  if (score >= 90) return 'A';
  if (score >= 80) return 'B';
  if (score >= 70) return 'C';
  if (score >= 60) return 'D';
  return 'F';
}

function addFinding(findings, { id, severity, title, evidence, recommendation }) {
  findings.push({ id, severity, title, evidence, recommendation });
}

async function fetchPublicHeaders(startUrl, { fetchImpl, resolveHost }) {
  let currentUrl = await assertPublicAuditUrl(startUrl, resolveHost);
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    const response = await fetchImpl(currentUrl, {
      method: 'HEAD',
      redirect: 'manual',
      headers: { 'User-Agent': 'KellerPassiveSecurityAudit/1.0' },
      signal: AbortSignal.timeout(12_000),
    });
    if (!REDIRECT_STATUSES.has(response.status)) {
      return { response, url: currentUrl };
    }
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (!location) throw new Error(`HTTP ${response.status} redirect did not include a Location header.`);
    if (redirects === 5) throw new Error('Website exceeded the five-redirect security audit limit.');
    currentUrl = await assertPublicAuditUrl(new URL(location, currentUrl).href, resolveHost);
  }
  throw new Error('Website redirect handling ended unexpectedly.');
}

export async function runPassiveSecurityAudit(targetUrl, {
  authorization,
  fetchImpl = fetch,
  resolveHost,
  resolveTxtFn = resolveTxt,
} = {}) {
  assertScanAuthorization(authorization);
  if (typeof fetchImpl !== 'function' || typeof resolveTxtFn !== 'function') {
    throw new TypeError('Security audit dependencies must be functions.');
  }

  const url = await assertPublicAuditUrl(targetUrl, resolveHost);
  const findings = [];
  let securityScore = 100;
  let headers;

  try {
    const result = await fetchPublicHeaders(url.href, { fetchImpl, resolveHost });
    headers = result.response.headers;
    if (result.response.status < 200 || result.response.status >= 400) {
      securityScore -= 10;
      addFinding(findings, {
        id: 'http-response-status',
        severity: 'medium',
        title: 'HTTP header check returned an error status',
        evidence: `The public HEAD request returned HTTP ${result.response.status}.`,
        recommendation: 'Confirm that the public website is available and accepts standard HEAD requests.',
      });
    }
    await result.response.body?.cancel();
  } catch (error) {
    securityScore -= 15;
    addFinding(findings, {
      id: 'http-headers-unavailable',
      severity: 'medium',
      title: 'HTTP security headers could not be checked',
      evidence: error instanceof Error ? error.message : 'The public HTTPS header request failed.',
      recommendation: 'Confirm the authorized website is available over public HTTPS and permits HEAD requests.',
    });
  }

  if (headers) {
    for (const header of SECURITY_HEADERS) {
      if (!headers.has(header.name)) {
        securityScore -= header.deduction;
        addFinding(findings, {
          id: `missing-${header.name}`,
          severity: header.severity,
          title: `Missing ${header.label} header`,
          evidence: `The public HTTPS response did not include ${header.label}.`,
          recommendation: header.recommendation,
        });
      }
    }

    for (const name of ['server', 'x-powered-by']) {
      const value = headers.get(name);
      if (value) {
        securityScore -= 5;
        addFinding(findings, {
          id: `exposed-${name}`,
          severity: 'low',
          title: `Technology disclosure in ${name}`,
          evidence: `${name} is present in the public response headers.`,
          recommendation: `Remove or minimize the ${name} response header where practical.`,
        });
      }
    }
  }

  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  try {
    const records = await resolveTxtFn(hostname);
    const spfRecords = records
      .map((record) => record.join(''))
      .filter((record) => /^v=spf1(?:\s|$)/i.test(record));
    if (spfRecords.length === 0) {
      securityScore -= 5;
      addFinding(findings, {
        id: 'missing-spf',
        severity: 'low',
        title: 'No SPF TXT record found',
        evidence: 'Public DNS TXT lookup returned no v=spf1 record for the website domain.',
        recommendation: 'If this domain sends email, publish one SPF record that authorizes its legitimate senders.',
      });
    } else if (spfRecords.length > 1) {
      securityScore -= 5;
      addFinding(findings, {
        id: 'multiple-spf',
        severity: 'medium',
        title: 'Multiple SPF TXT records found',
        evidence: 'Public DNS returned more than one v=spf1 record for the website domain.',
        recommendation: 'Combine authorized email senders into a single SPF record.',
      });
    }
  } catch (error) {
    securityScore -= 5;
    addFinding(findings, {
      id: 'spf-lookup-unavailable',
      severity: 'low',
      title: 'SPF DNS lookup could not be completed',
      evidence: error instanceof Error ? error.message : 'Public TXT lookup failed.',
      recommendation: 'Check public DNS availability and verify the domain SPF record separately.',
    });
  }

  securityScore = Math.max(0, Math.min(100, securityScore));
  return {
    targetUrl: url.href,
    securityScore,
    grade: gradeForScore(securityScore),
    findings,
    scannedAt: new Date().toISOString(),
  };
}
