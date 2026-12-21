import { markdownReportHtml } from './common.mjs';

function renderFindings(findings, pageUnavailable = false) {
  if (findings.length === 0) {
    if (pageUnavailable) {
      return 'No page-level findings can be verified because the page could not be retrieved.';
    }
    return 'No critical technical errors were verified in the inspected page.';
  }
  return findings.map((finding) => `- **${finding.title}:** ${finding.evidence}`).join('\n');
}

function buildReport({ title, businessName, price, inspection, sections }) {
  const markdown = [
    `# ${title} — ${businessName} ($${price})`,
    '',
    `Inspected page: ${inspection.websiteUrl}`,
    '',
    inspection.pageUnavailable ? `Page retrieval failed: ${inspection.fetchError}` : '',
    '## Verified technical findings',
    renderFindings(inspection.findings, inspection.pageUnavailable),
    ...sections.flat(),
  ].filter(Boolean).join('\n');

  return {
    price,
    markdown,
    html: markdownReportHtml(`${title} — ${businessName}`, markdown),
  };
}

export async function generateTierOutputs({
  businessName,
  inspection,
  conversionAnalysis,
  competitorAnalysis,
  autoFixPlan,
}) {
  const teaserFindings = inspection.findings.slice(0, 3);
  const freeTeaser = {
    price: 0,
    criticalErrors: teaserFindings,
    status: inspection.pageUnavailable
      ? 'page_unavailable'
      : teaserFindings.length === 0
        ? 'no_verified_errors'
        : 'ready',
    markdown: [
      `# Free Diagnostic Summary — ${businessName} ($0)`,
      '',
      inspection.pageUnavailable
        ? `The page could not be retrieved, so no page-level errors are claimed. ${inspection.fetchError}`
        : '',
      renderFindings(teaserFindings, inspection.pageUnavailable),
      teaserFindings.length < 2
        ? '\nOnly verified findings are shown; no additional errors were fabricated.'
        : '',
    ].filter(Boolean).join('\n'),
  };

  const standardDiagnostic = buildReport({
    title: 'Website Speed & Conversion Diagnostic',
    businessName,
    price: 69,
    inspection,
    sections: [[
      '',
      '## Page and mobile metrics',
      `- HTTP status: ${inspection.httpStatus ?? 'Unavailable'}`,
      `- Mobile performance: ${inspection.pageSpeed?.performanceScore == null ? 'Unavailable' : `${Math.round(inspection.pageSpeed.performanceScore * 100)}/100`}`,
      `- Lighthouse SEO: ${inspection.pageSpeed?.seoScore == null ? 'Unavailable' : `${Math.round(inspection.pageSpeed.seoScore * 100)}/100`}`,
      `- Largest Contentful Paint: ${inspection.pageSpeed?.largestContentfulPaintMs ?? 'Unavailable'} ms`,
      `- Cumulative Layout Shift: ${inspection.pageSpeed?.cumulativeLayoutShift ?? 'Unavailable'}`,
      inspection.pageSpeedError ? `- PageSpeed note: ${inspection.pageSpeedError}` : '',
      '',
      '## Conversion and copy analysis',
      conversionAnalysis,
    ]],
  });

  let fullBlueprint = null;
  if (competitorAnalysis) {
    fullBlueprint = buildReport({
      title: 'Full Conversion & Competitor Blueprint',
      businessName,
      price: 199,
      inspection,
      sections: [[
        '',
        '## Conversion analysis',
        conversionAnalysis,
        '',
        '## Three customer-nominated competitors',
        competitorAnalysis.competitors.map((competitor, index) => (
          `${index + 1}. ${competitor.websiteUrl} — ${competitor.title || 'No page title detected'}`
        )).join('\n'),
        '',
        '## Competitor analysis',
        competitorAnalysis.analysis,
      ]],
    });
  }

  let autoFixKit = null;
  if (autoFixPlan) {
    autoFixKit = buildReport({
      title: '8-Agent Auto-Fix Ready-to-Deploy Kit',
      businessName,
      price: 449,
      inspection,
      sections: [[
        '',
        '## Conversion analysis',
        conversionAnalysis,
        '',
        '## Inspected page structure',
        JSON.stringify(inspection.structure ?? 'Structure unavailable because the page could not be retrieved.', null, 2),
        '',
        '## Developer-reviewed implementation kit',
        autoFixPlan,
        '',
        'Review and test all code in staging before production deployment.',
      ]],
    });
  }

  return { freeTeaser, standardDiagnostic, fullBlueprint, autoFixKit };
}
