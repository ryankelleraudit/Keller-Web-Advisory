import { askExpertAI } from '../ai-rotator.mjs';
import { inspectWebsite } from './2-inspector.mjs';

export async function compareCompetitors({ tier, targetInspection, competitorUrls }) {
  if (tier !== 'full_blueprint') {
    throw new Error('Competitor analysis is available only in the Full Blueprint tier.');
  }
  if (!Array.isArray(competitorUrls) || competitorUrls.length !== 3) {
    throw new TypeError('Full Blueprint requires exactly three customer-supplied competitor URLs.');
  }

  const uniqueUrls = new Set(competitorUrls.map((url) => (
    new URL(url).hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '')
  )));
  if (uniqueUrls.size !== 3) {
    throw new Error('The three competitor URLs must use distinct hostnames.');
  }

  const competitors = [];
  for (const websiteUrl of competitorUrls) {
    competitors.push(await inspectWebsite({ websiteUrl }));
  }

  const evidence = {
    subject: {
      url: targetInspection.websiteUrl,
      title: targetInspection.title,
      description: targetInspection.description,
      pageSpeed: targetInspection.pageSpeed,
      findings: targetInspection.findings,
    },
    competitors: competitors.map(({
      websiteUrl,
      title,
      description,
      pageSpeed,
      findings,
      pageUnavailable,
      fallbackAnalysis,
      fetchError,
    }) => ({
      websiteUrl,
      title,
      description,
      pageSpeed,
      findings,
      pageUnavailable,
      fallbackAnalysis,
      fetchError,
    })),
  };

  const analysis = await askExpertAI(
    'You are a competitive website analyst. Compare only the supplied public-page evidence. Do not infer traffic, revenue, ranking, or private business information. Cite which site supports each comparison and clearly state when evidence is unavailable.',
    `Compare the subject business against its three nominated competitors. Identify differentiators, gaps, and actionable opportunities for the subject; avoid unsupported claims. Return concise Markdown. Evidence:\n${JSON.stringify(evidence)}`,
  );

  return { competitors: evidence.competitors, analysis };
}
