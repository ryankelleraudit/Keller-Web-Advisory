import { selectAuditTarget } from './1-scout.mjs';
import { inspectWebsite } from './2-inspector.mjs';
import { analyzeConversionWeaknesses } from './3-psychologist.mjs';
import { compareCompetitors } from './4-competitor-spy.mjs';
import { generateTierOutputs } from './5-architect.mjs';
import { generateAutoFixPlan } from './8-autofix-engineer.mjs';
import { reviewAuditReports } from './7-qa-director.mjs';
import { sendTelegramNotification } from './6-closer.mjs';

const PAID_TIERS = new Set(['standard', 'full_blueprint', 'auto_fix']);

export async function runAuditPipeline(
  {
    businessName,
    websiteUrl,
    competitorUrls = [],
    requestedTier = 'standard',
  },
  { notify = true } = {},
) {
  if (!PAID_TIERS.has(requestedTier)) {
    throw new TypeError(`Unsupported audit tier: ${requestedTier}.`);
  }

  const target = await selectAuditTarget({ businessName, websiteUrl });
  const inspection = await inspectWebsite({ websiteUrl: target.websiteUrl });
  const conversionAnalysis = await analyzeConversionWeaknesses(inspection);
  let competitorAnalysis = null;
  let autoFixPlan = null;

  if (requestedTier === 'full_blueprint') {
    competitorAnalysis = await compareCompetitors({
      tier: 'full_blueprint',
      targetInspection: inspection,
      competitorUrls,
    });
  } else if (requestedTier === 'auto_fix') {
    autoFixPlan = await generateAutoFixPlan({
      businessName: target.businessName,
      inspection,
      conversionAnalysis,
    });
  }

  const reports = await generateTierOutputs({
    businessName: target.businessName,
    inspection,
    conversionAnalysis,
    competitorAnalysis,
    autoFixPlan,
  });
  const reportQA = reviewAuditReports({
    businessName: target.businessName,
    inspection,
    reports,
  });

  if (notify) {
    await sendTelegramNotification({
      businessName: target.businessName,
      teaser: reports.freeTeaser,
      emailStatus: 'not sent by audit pipeline',
    });
  }

  return { target, inspection, reports, reportQA };
}
