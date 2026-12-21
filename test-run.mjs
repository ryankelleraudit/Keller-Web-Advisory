import 'dotenv/config';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { markdownReportHtml } from './agents/common.mjs';
import { runAuditPipeline } from './agents/run-audit.mjs';

const websiteUrl = process.env.AUDIT_TEST_URL?.trim();
const businessName = process.env.AUDIT_TEST_BUSINESS_NAME?.trim() || 'Authorized audit test';
const requestedTier = process.env.AUDIT_TEST_TIER?.trim() || 'full_blueprint';
const competitorUrls = (process.env.AUDIT_TEST_COMPETITORS ?? '')
  .split(',')
  .map((url) => url.trim())
  .filter(Boolean);

if (!websiteUrl) {
  throw new Error('Set AUDIT_TEST_URL to a website you are authorized to assess.');
}
if (requestedTier === 'full_blueprint' && competitorUrls.length !== 3) {
  throw new Error('A Full Blueprint test requires exactly three authorized competitor URLs.');
}
if (!['standard', 'full_blueprint', 'auto_fix'].includes(requestedTier)) {
  throw new Error('AUDIT_TEST_TIER must be standard, full_blueprint, or auto_fix.');
}

const result = await runAuditPipeline(
  { businessName, websiteUrl, competitorUrls, requestedTier },
  { notify: false },
);
const reportsDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), 'reports');
await mkdir(reportsDirectory, { recursive: true });

const reportFiles = [
  ['free-diagnostic-summary.html', markdownReportHtml(
    `Free Diagnostic Summary — ${businessName}`,
    result.reports.freeTeaser.markdown,
  )],
  ['standard-diagnostic-69.html', result.reports.standardDiagnostic.html],
];
if (result.reports.fullBlueprint) {
  reportFiles.push(['full-blueprint-199.html', result.reports.fullBlueprint.html]);
}
if (result.reports.autoFixKit) {
  reportFiles.push(['auto-fix-kit-449.html', result.reports.autoFixKit.html]);
}

for (const [filename, content] of reportFiles) {
  await writeFile(path.join(reportsDirectory, filename), content, 'utf8');
}

console.log(`Saved ${reportFiles.length} QA-approved report(s) to ${reportsDirectory}`);
