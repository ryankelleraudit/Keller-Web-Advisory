import { askExpertAI } from '../ai-rotator.mjs';
import {
  assertPublicAuditUrl,
  fetchAuditPage,
  plainTextFromHtml,
  PublicHostResolutionError,
  readTextWithLimit,
} from './common.mjs';

const SITE_RESPONSE_LIMIT = 2 * 1024 * 1024;
const PAGESPEED_RESPONSE_LIMIT = 5 * 1024 * 1024;

function getAttribute(tag, name) {
  const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>]+))`, 'i'));
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? null;
}

function getMetaDescription(html) {
  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = match[0];
    if (getAttribute(tag, 'name')?.toLowerCase() === 'description') {
      return getAttribute(tag, 'content')?.trim() ?? '';
    }
  }
  return '';
}

function inspectStructure(html) {
  const frameworks = [];
  if (/\bwp-content\/|\bwp-includes\//i.test(html)) frameworks.push('WordPress');
  if (/\bcdn\.shopify\.com\b|Shopify\.theme/i.test(html)) frameworks.push('Shopify');
  if (/\b__NEXT_DATA__\b|\/_next\//i.test(html)) frameworks.push('Next.js');
  if (/\bdata-reactroot\b|\breact-dom\b/i.test(html)) frameworks.push('React');
  if (/\bng-version\s*=|ng-app\s*=/i.test(html)) frameworks.push('Angular');

  return {
    doctype: /^<!doctype\s+html/i.test(html.trimStart()),
    hasViewportMeta: [...html.matchAll(/<meta\b[^>]*>/gi)]
      .some(([tag]) => getAttribute(tag, 'name')?.toLowerCase() === 'viewport'),
    frameworks: frameworks.length ? [...new Set(frameworks)] : ['No framework confidently detected'],
    scriptCount: [...html.matchAll(/<script\b/gi)].length,
    stylesheetCount: [...html.matchAll(/<link\b[^>]*>/gi)]
      .filter(([tag]) => (getAttribute(tag, 'rel') ?? '').toLowerCase().split(/\s+/).includes('stylesheet'))
      .length,
    landmarkCounts: {
      header: [...html.matchAll(/<header\b/gi)].length,
      nav: [...html.matchAll(/<nav\b/gi)].length,
      main: [...html.matchAll(/<main\b/gi)].length,
      footer: [...html.matchAll(/<footer\b/gi)].length,
    },
  };
}

async function getPageSpeedMetrics(url) {
  const endpoint = new URL('https://www.googleapis.com/pagespeedonline/v5/runPagespeed');
  endpoint.searchParams.set('url', url);
  endpoint.searchParams.set('strategy', 'mobile');
  endpoint.searchParams.append('category', 'performance');
  endpoint.searchParams.append('category', 'seo');

  const response = await fetch(endpoint, { signal: AbortSignal.timeout(45_000) });
  if (!response.ok) {
    throw new Error(`PageSpeed Insights returned HTTP ${response.status}.`);
  }

  const data = JSON.parse(await readTextWithLimit(response, PAGESPEED_RESPONSE_LIMIT));
  const lighthouse = data.lighthouseResult;
  if (!lighthouse) {
    throw new Error('PageSpeed Insights returned no Lighthouse results.');
  }

  return {
    strategy: 'mobile',
    performanceScore: lighthouse.categories?.performance?.score ?? null,
    seoScore: lighthouse.categories?.seo?.score ?? null,
    largestContentfulPaintMs: lighthouse.audits?.['largest-contentful-paint']?.numericValue ?? null,
    cumulativeLayoutShift: lighthouse.audits?.['cumulative-layout-shift']?.numericValue ?? null,
  };
}

async function unavailablePageResult(url, fetchError, httpStatus) {
  let fallbackAnalysis = null;
  let fallbackError = null;

  try {
    fallbackAnalysis = await askExpertAI(
      'You have only a domain name, not the website contents. Do not claim to know the site, its services, performance, or contact details. Offer cautious brand/domain interpretation hypotheses and state that they are unverified.',
      `Provide a brief domain-only analysis for ${url.hostname}. Explicitly label all interpretations as hypotheses and explain that the website could not be inspected. Fetch failure: ${fetchError}`,
    );
  } catch (error) {
    fallbackError = error instanceof Error ? error.message : String(error);
  }

  return {
    websiteUrl: url.href,
    httpStatus,
    title: '',
    description: '',
    h1Count: 0,
    imagesWithoutSource: 0,
    imagesWithoutAlt: 0,
    anchorsWithoutHref: 0,
    pageSpeed: null,
    pageSpeedError: 'PageSpeed was not run because the page could not be retrieved.',
    structure: null,
    findings: [],
    pageText: '',
    pageUnavailable: true,
    fetchError,
    fallbackAnalysis,
    fallbackError,
  };
}

export async function inspectWebsite({ websiteUrl, resolveHost }) {
  let requestedUrl;
  try {
    requestedUrl = await assertPublicAuditUrl(websiteUrl, resolveHost);
  } catch (error) {
    if (!(error instanceof PublicHostResolutionError)) {
      throw error;
    }

    const url = new URL(websiteUrl);
    url.hash = '';
    return unavailablePageResult(url, error.message, null);
  }

  let url = requestedUrl;
  let response;
  let html;

  try {
    ({ response, url } = await fetchAuditPage(requestedUrl, resolveHost));
    if (!response.ok) {
      throw new Error(`Website returned HTTP ${response.status}.`);
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.toLowerCase().includes('text/html')) {
      throw new Error('The supplied URL did not return an HTML page.');
    }

    html = await readTextWithLimit(response, SITE_RESPONSE_LIMIT);
  } catch (error) {
    const fetchError = error instanceof Error ? error.message : String(error);
    return unavailablePageResult(requestedUrl, fetchError, response?.status ?? null);
  }

  const title = html.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1]
    ?.replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim() ?? '';
  const description = getMetaDescription(html);
  const h1Count = [...html.matchAll(/<h1\b[^>]*>/gi)].length;
  const imagesWithoutSource = [...html.matchAll(/<img\b[^>]*>/gi)]
    .filter(([tag]) => !getAttribute(tag, 'src'))
    .length;
  const imagesWithoutAlt = [...html.matchAll(/<img\b[^>]*>/gi)]
    .filter(([tag]) => getAttribute(tag, 'alt') === null)
    .length;
  const anchorsWithoutHref = [...html.matchAll(/<a\b[^>]*>/gi)]
    .filter(([tag]) => !getAttribute(tag, 'href'))
    .length;

  const findings = [];
  if (!title) findings.push({ severity: 'high', title: 'Missing page title', evidence: 'No non-empty <title> tag was found.' });
  if (!description) findings.push({ severity: 'high', title: 'Missing meta description', evidence: 'No non-empty description meta tag was found.' });
  if (h1Count === 0) findings.push({ severity: 'high', title: 'Missing H1 heading', evidence: 'No <h1> heading was found.' });
  if (imagesWithoutSource > 0) findings.push({ severity: 'high', title: 'Images without a source', evidence: `${imagesWithoutSource} image element(s) have no src attribute.` });
  if (imagesWithoutAlt > 0) findings.push({ severity: 'high', title: 'Images without alt text', evidence: `${imagesWithoutAlt} image element(s) have no alt attribute.` });
  if (anchorsWithoutHref > 0) findings.push({ severity: 'high', title: 'Links without a destination', evidence: `${anchorsWithoutHref} anchor element(s) have no href attribute.` });

  let pageSpeed = null;
  let pageSpeedError = null;
  try {
    pageSpeed = await getPageSpeedMetrics(url.href);
    if (pageSpeed.performanceScore !== null && pageSpeed.performanceScore < 0.5) {
      findings.push({
        severity: 'high',
        title: 'Low mobile performance score',
        evidence: `PageSpeed Insights measured a mobile performance score of ${Math.round(pageSpeed.performanceScore * 100)}/100.`,
      });
    }
    if (pageSpeed.seoScore !== null && pageSpeed.seoScore < 0.5) {
      findings.push({
        severity: 'high',
        title: 'Low Lighthouse SEO score',
        evidence: `PageSpeed Insights measured an SEO score of ${Math.round(pageSpeed.seoScore * 100)}/100.`,
      });
    }
  } catch (error) {
    pageSpeedError = error instanceof Error ? error.message : String(error);
  }

  return {
    websiteUrl: url.href,
    httpStatus: response.status,
    title,
    description,
    h1Count,
    imagesWithoutSource,
    imagesWithoutAlt,
    anchorsWithoutHref,
    pageSpeed,
    pageSpeedError,
    structure: inspectStructure(html),
    findings,
    pageText: plainTextFromHtml(html).slice(0, 8_000),
    pageUnavailable: false,
    fallbackAnalysis: null,
    fallbackError: null,
  };
}
