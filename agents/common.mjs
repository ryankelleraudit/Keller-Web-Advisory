import 'dotenv/config';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

const DISALLOWED_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.test',
  '.invalid',
  '.home',
  '.lan',
  '.intranet',
  '.onion',
];

export class PublicHostResolutionError extends Error {}

function isPublicIpv4(address) {
  const [first, second, third] = address.split('.').map(Number);
  if ([first, second, third].some((part) => !Number.isInteger(part))) {
    return false;
  }

  return !(
    first === 0
    || first === 10
    || first === 127
    || (first === 100 && second >= 64 && second <= 127)
    || (first === 169 && second === 254)
    || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 0 && (third === 0 || third === 2))
    || (first === 192 && second === 88 && third === 99)
    || (first === 192 && second === 168)
    || (first === 198 && (second === 18 || second === 19))
    || (first === 198 && second === 51 && third === 100)
    || (first === 203 && second === 0 && third === 113)
    || first >= 224
  );
}

function isPublicIpv6(address) {
  const normalized = address.toLowerCase().split('%')[0];
  if (normalized.startsWith('::ffff:')) {
    const mapped = normalized.slice('::ffff:'.length);
    if (isIP(mapped) === 4) {
      return isPublicIpv4(mapped);
    }

    const parts = mapped.split(':');
    if (parts.length === 2) {
      const high = Number.parseInt(parts[0], 16);
      const low = Number.parseInt(parts[1], 16);
      return isPublicIpv4([
        high >> 8,
        high & 255,
        low >> 8,
        low & 255,
      ].join('.'));
    }
    return false;
  }

  const [firstText, secondText] = normalized.split(':');
  const first = Number.parseInt(firstText, 16);
  const second = Number.parseInt(secondText || '0', 16);
  return Number.isInteger(first)
    && first >= 0x2000
    && first <= 0x3fff
    && !normalized.startsWith('2001:db8:')
    && !(first === 0x2001 && second <= 0x01ff)
    && !(first === 0x3fff && (second & 0xf000) === 0);
}

function isPublicAddress(address) {
  return isIP(address) === 4
    ? isPublicIpv4(address)
    : isIP(address) === 6 && isPublicIpv6(address);
}

export async function assertPublicAuditUrl(value, resolveHost = lookup) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError('Provide a valid website URL.');
  }

  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  if (
    url.protocol !== 'https:'
    || url.username
    || url.password
    || (url.port && url.port !== '443')
    || isIP(url.hostname)
    || hostname === 'localhost'
    || DISALLOWED_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  ) {
    throw new Error('Audit URLs must be public HTTPS hostnames without credentials or custom ports.');
  }

  let addresses;
  try {
    addresses = await resolveHost(hostname, { all: true, verbatim: true });
  } catch (error) {
    throw new PublicHostResolutionError(
      `Could not resolve public website hostname: ${hostname}.`,
      { cause: error },
    );
  }
  if (
    !Array.isArray(addresses)
    || addresses.length === 0
    || addresses.some(({ address }) => !isPublicAddress(address))
  ) {
    throw new Error(`Website hostname does not resolve exclusively to public IP addresses: ${hostname}.`);
  }

  url.hash = '';
  return url;
}

export function parseCsvRows(text) {
  text = text.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];

    if (quoted) {
      if (character === '"' && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (character === '"') {
        quoted = false;
      } else {
        field += character;
      }
      continue;
    }

    if (character === '"' && field.length === 0) {
      quoted = true;
    } else if (character === ',') {
      row.push(field);
      field = '';
    } else if (character === '\n' || character === '\r') {
      if (character === '\r' && text[index + 1] === '\n') {
        index += 1;
      }
      row.push(field);
      if (row.some((value) => value !== '')) {
        rows.push(row);
      }
      row = [];
      field = '';
    } else {
      field += character;
    }
  }

  if (quoted) {
    throw new Error('CSV contains an unterminated quoted field.');
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((value) => value !== '')) {
      rows.push(row);
    }
  }

  return rows;
}

export function serializeCsvRow(values) {
  return values.map((value) => {
    let text = String(value ?? '');
    if (/^[\t\r\n ]*[=+@-]/.test(text)) {
      text = `'${text}`;
    }
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }).join(',');
}

export async function readTextWithLimit(response, maxBytes) {
  if (!response.body) {
    return '';
  }

  const reader = response.body.getReader();
  const chunks = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }

    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel();
      throw new Error(`Response exceeded the ${maxBytes}-byte inspection limit.`);
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder().decode(bytes);
}

export function plainTextFromHtml(html) {
  return html
    .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;|&#34;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export async function fetchAuditPage(url, resolveHost = lookup) {
  let currentUrl = url;
  const redirectStatuses = new Set([301, 302, 303, 307, 308]);

  for (let redirectCount = 0; redirectCount <= 5; redirectCount += 1) {
    currentUrl = await assertPublicAuditUrl(currentUrl.href, resolveHost);
    const response = await fetch(currentUrl.href, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
    });

    if (!redirectStatuses.has(response.status)) {
      return { response, url: currentUrl };
    }
    if (redirectCount === 5) {
      await response.body?.cancel();
      throw new Error('Website exceeded the five-redirect audit limit.');
    }

    const location = response.headers.get('location');
    if (!location) {
      await response.body?.cancel();
      throw new Error(`Website returned redirect HTTP ${response.status} without a Location header.`);
    }
    await response.body?.cancel();
    currentUrl = new URL(location, currentUrl);
  }

  throw new Error('Website redirect handling ended unexpectedly.');
}

export function markdownReportHtml(title, markdown) {
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8">',
    `<meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>`,
    '<style>body{font:16px/1.6 system-ui,sans-serif;max-width:900px;margin:3rem auto;padding:0 1rem;color:#202124}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit}</style>',
    `</head><body><pre>${escapeHtml(markdown)}</pre></body></html>`,
  ].join('');
}
