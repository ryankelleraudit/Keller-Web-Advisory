export const BUSINESS_MAILING_ADDRESS = '350 Fifth Ave, New York, NY 10118';

function countWords(value) {
  return value.trim().split(/\s+/).filter(Boolean).length;
}

function reviewEmail({ draft, businessName, inspection, unsubscribeUrl, headers, consentGiven, suppressed }) {
  const findings = inspection?.findings ?? [];
  const citedFindings = draft.split(/\r?\n/)
    .filter((line) => line.startsWith('Verified finding:'));
  const findingsAreAccurate = findings.length === 0
    ? citedFindings.length === 0
      && /no (?:critical )?(?:technical )?errors (?:were )?verified|could not be retrieved/i.test(draft)
    : citedFindings.length === 1
      && findings.some(({ title, evidence }) => (
        citedFindings[0] === `Verified finding: ${title} — ${evidence}`
      ));
  const checks = {
    companyName: typeof businessName === 'string'
      && businessName.trim().length > 0
      && draft.includes(businessName.trim()),
    verifiedFindings: findingsAreAccurate,
    under110Words: countWords(draft) < 110,
    mailingAddress: draft.includes(BUSINESS_MAILING_ADDRESS),
    unsubscribeAndSuppression: consentGiven === true
      && suppressed !== true
      && typeof unsubscribeUrl === 'string'
      && draft.includes(unsubscribeUrl)
      && headers?.['List-Unsubscribe'] === `<${unsubscribeUrl}>`
      && headers?.['List-Unsubscribe-Post'] === 'List-Unsubscribe=One-Click',
  };
  const passed = Object.values(checks).filter(Boolean).length;
  return { score: passed * 20, checks, wordCount: countWords(draft) };
}

export async function reviewOutboundEmail({
  draft,
  businessName,
  inspection,
  unsubscribeUrl,
  headers,
  consentGiven,
  suppressed,
  rewriteDraft,
}) {
  if (typeof draft !== 'string' || typeof businessName !== 'string') {
    throw new TypeError('An email draft and company name are required for QA.');
  }
  if (suppressed === true || consentGiven !== true) {
    throw new Error('Email QA blocked delivery because consent is missing or the address is suppressed.');
  }
  if (typeof unsubscribeUrl !== 'string' || !unsubscribeUrl) {
    throw new Error('Email QA requires a valid one-click unsubscribe URL.');
  }

  let finalDraft = draft;
  let result = reviewEmail({
    draft: finalDraft,
    businessName,
    inspection,
    unsubscribeUrl,
    headers,
    consentGiven,
    suppressed,
  });
  let refined = false;

  if (result.score < 90) {
    if (typeof rewriteDraft !== 'function') {
      throw new Error(`Email QA score ${result.score} is below the 90-point approval threshold.`);
    }
    finalDraft = await rewriteDraft();
    refined = true;
    result = reviewEmail({
      draft: finalDraft,
      businessName,
      inspection,
      unsubscribeUrl,
      headers,
      consentGiven,
      suppressed,
    });
  }

  if (result.score < 90) {
    throw new Error(`Email QA did not approve the refined message (score ${result.score}).`);
  }

  return {
    approved: true,
    score: result.score,
    checks: result.checks,
    wordCount: result.wordCount,
    refined,
    draft: finalDraft,
    headers: { ...headers },
  };
}

export function reviewAuditReports({ businessName, inspection, reports }) {
  if (typeof businessName !== 'string' || !Array.isArray(inspection?.findings)) {
    throw new TypeError('Company name and verified inspection findings are required for report QA.');
  }
  const reportEntries = Object.entries(reports).filter(([, report]) => report);
  if (reportEntries.length === 0) {
    throw new Error('At least one audit report is required for report QA.');
  }

  for (const [tier, report] of reportEntries) {
    const markdown = report.markdown;
    if (typeof markdown !== 'string' || !markdown.includes(businessName)) {
      throw new Error(`Report QA failed for ${tier}: the verified company name is missing.`);
    }
    const expectedFindings = Array.isArray(report.criticalErrors)
      ? report.criticalErrors
      : inspection.findings;
    for (const finding of expectedFindings) {
      if (!markdown.includes(finding.title) || !markdown.includes(finding.evidence)) {
        throw new Error(`Report QA failed for ${tier}: a verified technical finding is missing.`);
      }
    }
  }
  return { approved: true, score: 100, reportsReviewed: reportEntries.length };
}
