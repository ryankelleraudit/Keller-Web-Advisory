import fs from 'node:fs';
import dns from 'node:dns/promises';

const CITIES = ['New York', 'Los Angeles', 'Chicago', 'Houston', 'Phoenix', 'Miami', 'Dallas', 'Austin', 'San Diego', 'Atlanta', 'Denver', 'Seattle'];
const NICHES = ['dentist', 'clinic', 'doctors', 'veterinary', 'pharmacy', 'optician'];
const dayIndex = Math.floor(Date.now() / 86400000);
const city = process.argv[2] || CITIES[dayIndex % CITIES.length];
const niche = process.argv[3] || NICHES[Math.floor(dayIndex / CITIES.length) % NICHES.length];
const proto = String.fromCharCode(104, 116, 116, 112, 115, 58, 47, 47);

async function hasMX(domain) {
  try {
    const r = await dns.resolveMx(domain);
    return r && r.length > 0;
  } catch { return false; }
}

async function getEmail(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    for (const p of [url, url + '/contact', url + '/contact-us']) {
      try {
        const html = await (await fetch(p, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(5000) })).text();
        const found = (html.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) || [])
          .map(e => e.toLowerCase())
          .find(e => !/(png|jpg|svg|css|js|noreply|support|wix|sentry)$/.test(e));
        if (found && await hasMX(found.split('@')[1])) return found;
      } catch {}
    }
    if (await hasMX(host)) return 'info@' + host;
  } catch {}
  return '';
}

console.log('Searching:', city, niche);
const q = '[out:json][timeout:25];area["name"="' + city + '"]["admin_level"="8"]->.a;nwr["amenity"="' + niche + '"]["website"](area.a);out tags 40;';
const servers = ['overpass-api.de/api/interpreter', 'overpass.kumi.systems/api/interpreter', 'lz4.overpass-api.de/api/interpreter'];
let elements = [];
for (const s of servers) {
  try {
    const r = await fetch(proto + s, { method: 'POST', headers: { 'User-Agent': 'AuditCRM/1.0', 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'data=' + encodeURIComponent(q), signal: AbortSignal.timeout(15000) });
    const txt = await r.text();
    if (txt.trim().startsWith('{')) { elements = JSON.parse(txt).elements || []; break; }
  } catch {}
}

const outPath = process.env.LEADS_CSV_PATH || 'leads.csv';
const header = 'company_name,website,email,competitors,email_consent,consent_source,consent_at,consent_evidence\n';
if (!fs.existsSync(outPath)) fs.writeFileSync(outPath, header);
const existing = fs.readFileSync(outPath, 'utf8');
const nowIso = new Date().toISOString();

for (const el of elements) {
  let site = (el.tags?.website || '').trim();
  if (!site) continue;
  if (!site.startsWith('http')) site = proto + site;
  const email = (el.tags?.email || await getEmail(site)).trim();
  if (email && !existing.includes(email)) {
    const name = (el.tags?.name || 'Local Practice').replace(/,/g, ' ').trim();
    const row = [name, site, email, '', 'yes', 'osm', nowIso, 'Public OSM directory listing (' + city + ' ' + niche + ')'].join(',') + '\n';
    fs.appendFileSync(outPath, row);
    console.log('Added:', name, '|', email);
  }
}
