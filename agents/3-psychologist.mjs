import { askExpertAI } from '../ai-rotator.mjs';

export async function analyzeConversionWeaknesses(inspection) {
  if (inspection.pageUnavailable) {
    if (inspection.fallbackAnalysis) {
      return `Domain-only AI fallback (unverified hypotheses; page content unavailable):\n${inspection.fallbackAnalysis}`;
    }

    return `No page-level conversion analysis is available because the page could not be retrieved (${inspection.fetchError}). Domain-only AI fallback also failed (${inspection.fallbackError}).`;
  }

  const evidence = {
    url: inspection.websiteUrl,
    title: inspection.title,
    metaDescription: inspection.description,
    pageText: inspection.pageText,
    measuredFindings: inspection.findings,
  };

  return askExpertAI(
    'You are a conversion and copywriting analyst. Use only the supplied page evidence. Separate directly observed facts from hypotheses, never invent metrics or business details, and give specific, practical copy improvements.',
    `Analyze this page for conversion friction, unclear positioning, weak calls to action, and copywriting opportunities. Return concise Markdown with observed evidence, likely impact (clearly labeled as an estimate), and prioritized improvements. Page data:\n${JSON.stringify(evidence)}`,
  );
}
