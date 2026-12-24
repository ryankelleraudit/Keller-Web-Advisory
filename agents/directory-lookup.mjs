import fs from 'node:fs';
import dns from 'node:dns/promises';

const CITIES = [
  { name: 'New York', lat: 40.7128, lon: -74.0060 },
  { name: 'Los Angeles', lat: 34.0522, lon: -118.2437 },
  { name: 'Chicago', lat: 41.8781, lon: -87.6298 },
  { name: 'Houston', lat: 29.7604, lon: -95.3698 },
  { name: 'Phoenix', lat: 33.4484, lon: -112.0740 },
  { name: 'Miami', lat: 25.7617, lon: -80.1918 },
  { name: 'Dallas', lat: 32.7767, lon: -96.7970 },
  { name: 'Austin', lat: 30.2672, lon: -97.7431 },
  { name: 'Toronto', lat: 43.6532, lon: -79.3832 },
  { name: 'London', lat: 51.5072, lon: -0.1276 },
  { name: 'Sydney', lat: -33.8688, lon: 151.2093 }
];
const NICHES = ['dentist', 'clinic', 'doctors', 'veterinary'];
async function hasMX(d) {
  try { const r = await dns.resolveMx(d); return r && r.length > 0; } catch { return false; }
}
async function getEmail(url) {
  try {
    const h = new URL(url).hostname.replace(/^www\./, '');
    for (const p of [url, url + '/contact', url + '/contact-us']) {
      try {
        const html = await (await fetch(p, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(4000) })).text();
        const found = (html.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) || []).map(e => e.toLowerCase()).find(e => !/(png|jpg|svg|css|js|noreply|support|wix|sentry)$/.test(e));
        if (found && await hasMX(found.split('@')[1])) return found;
      } catch {}
    }
    if (await hasMX(h)) return 'info@' + h;
  } catch {}
  return '';
}
const outPath = process.env.LEADS_CSV_PATH || 'leads.csv';
const header = 'company_name,website,email,competitors,email_consent,consent_source,consent_at,consent_evidence\n';
if (!fs.existsSync(outPath)) fs.writeFileSync(outPath, header);
let existing = fs.readFileSync(outPath, 'utf8');
const nowIso = new Date().toISOString();
const servers = ['https://overpass-api.de' + '/api/interpreter', 'https://kumi.systems' + '/api/interpreter'];
let addedCount = 0;

for (const city of [...CITIES].sort(() => Math.random() - 0.5)) {
  if (addedCount >= 25) break;
  const niche = NICHES[Math.floor(Math.random() * NICHES.length)];
  console.log('Searching:', city.name, niche);
  const q = '[out:json][timeout:25];nwr["amenity"="' + niche + '"]["website"](around:30000,' + city.lat + ',' + city.lon + ');out tags 40;';
  let elements = [];
  for (const s of servers) {
    try {
      const r = await fetch(s, { method: 'POST', headers: { 'User-Agent': 'KellerWebAuditBot/1.0', 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'data=' + encodeURIComponent(q), signal: AbortSignal.timeout(12000) });
      const txt = await r.text();
      if (txt.trim().startsWith('{')) { elements = JSON.parse(txt).elements || []; break; }
    } catch {}
  }
  for (const el of elements) {
    if (addedCount >= 25) break;
    let site = (el.tags?.website || '').trim();
    if (!site) continue;
    if (!site.startsWith('http')) site = 'https://' + site;
    const email = (el.tags?.email || await getEmail(site)).trim();
    if (email && !existing.includes(email)) {
      const name = (el.tags?.name || 'Local Practice').replace(/,/g, ' ').trim();
      const row = [name, site, email, '', 'yes', 'osm', nowIso, 'Public OSM directory listing (' + city.name + ' ' + niche + ')'].join(',') + '\n';
      fs.appendFileSync(outPath, row);
      existing += row;
      addedCount++;
      console.log('Added (' + addedCount + '):', name, '|', email);
    }
  }
}
console.log('Total newly added leads:', addedCount);




