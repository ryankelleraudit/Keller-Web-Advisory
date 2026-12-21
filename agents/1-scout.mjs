import { assertPublicAuditUrl } from './common.mjs';

export async function selectAuditTarget({ businessName, websiteUrl }, { resolveHost } = {}) {
  if (
    typeof businessName !== 'string'
    || businessName.trim() === ''
    || businessName.trim().length > 120
    || /[\u0000-\u001f\u007f]/.test(businessName)
  ) {
    throw new TypeError('businessName must be 1 to 120 characters without control characters.');
  }
  if (typeof websiteUrl !== 'string' || websiteUrl.length > 2_048) {
    throw new TypeError('websiteUrl must be a URL no longer than 2048 characters.');
  }

  const url = await assertPublicAuditUrl(websiteUrl, resolveHost);
  return {
    businessName: businessName.trim(),
    websiteUrl: url.href,
    hostname: url.hostname,
  };
}
