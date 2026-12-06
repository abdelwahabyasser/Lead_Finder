// Lead Finder: local web app. Run `npm start` and open http://localhost:4300
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv, readBody, normDomain, uid, sleep } from './src/util.js';
import { Store, STAGES } from './src/store.js';
import { scoreLead, DEFAULT_WEIGHTS } from './src/score.js';
import { enrichWebsite } from './src/enrich.js';
import { collectSignals } from './src/sources/signals.js';
import { discoverWikidata, lookalikesWikidata } from './src/sources/wikidata.js';
import { discoverGithub } from './src/sources/github.js';
import { aiStatus, icpWizard, analyzeLead, writeOutreach } from './src/ai.js';
import { toCsv, parseImport } from './src/csv.js';
import { demoProfile, demoLeads } from './src/demo.js';
import { todayPlan, learnFromWins, applySuggestion } from './src/insights.js';

const here = path.dirname(fileURLToPath(import.meta.url));
loadEnv(path.join(here, '.env'));
const PORT = Number(process.env.PORT) || 4300;
const store = new Store(process.env.LEADFINDER_DB || path.join(here, 'data', 'db.json'));

// ---------------- scoring ----------------
function rescore(lead) {
  const s = scoreLead(lead, store.activeProfile());
  lead.score = s.score; lead.grade = s.grade; lead.breakdown = s.breakdown; lead.reasons = s.reasons; lead.gaps = s.gaps;
  return lead;
}
const rescoreAll = () => store.listLeads().forEach(rescore);

// ---------------- background jobs ----------------
const jobs = new Map();
function startJob(title, fn) {
  const job = { id: uid(), title, status: 'running', progress: 0, total: 0, log: [], result: null, startedAt: Date.now() };
  jobs.set(job.id, job);
  const ctx = {
    log: (m) => { job.log.push(m); if (job.log.length > 200) job.log.shift(); },
    setTotal: (n) => { job.total = n; },
    tick: () => { job.progress++; },
  };
  Promise.resolve().then(() => fn(ctx)).then((r) => { job.status = 'done'; job.result = r; store.save(); })
    .catch((e) => { job.status = 'error'; job.log.push('Error: ' + e.message); });
  // keep only recent jobs
  if (jobs.size > 50) jobs.delete(jobs.keys().next().value);
  return job;
}

async function enrichLead(lead, ctx) {
  try {
    const info = await enrichWebsite(lead);
    const patch = { enrichedAt: new Date().toISOString(), enrichNotes: info.notes || [] };
    if (info.title !== undefined) {
      Object.assign(patch, {
        siteTitle: info.title, siteDescription: info.description, lang: info.lang, pageText: info.text,
        tech: info.tech, careers: info.careers, contactPage: info.contactPage, pricingPage: info.pricing, aboutPage: info.aboutPage,
        socials: { ...(lead.socials || {}), ...info.socials },
        contacts: [...new Set([...(lead.contacts || []), ...info.emails])],
      });
      if (!lead.description && info.description) patch.description = info.description;
      if ((!lead.name || lead.name === lead.domain) && (info.siteName || info.title)) patch.name = (info.siteName || info.title.split(/[|\-–—:]/)[0]).trim();
    }
    store.updateLead(lead.id, patch);
    store.log(lead.id, 'enrich', `Website enriched: ${info.tech?.length || 0} technologies, ${info.emails?.length || 0} public contacts${info.careers?.length ? ', careers page found' : ''}.`);
    ctx?.log(`Enriched ${lead.name}`);
  } catch (e) {
    store.updateLead(lead.id, { enrichedAt: new Date().toISOString(), enrichNotes: [e.message] });
    ctx?.log(`Could not enrich ${lead.name}: ${e.message}`);
  }
  rescore(lead);
}

async function signalLead(lead, ctx) {
  const before = new Set((lead.signals || []).map((s) => s.type + '|' + s.url));
  const { signals, errors } = await collectSignals(lead);
  const keepManual = (lead.signals || []).filter((s) => s.via === 'Manual' || s.via === 'Demo');
  const merged = [...signals, ...keepManual];
  const fresh = merged.filter((s) => !before.has(s.type + '|' + s.url));
  store.updateLead(lead.id, { signals: merged, signalsAt: new Date().toISOString() });
  for (const s of fresh.slice(0, 5)) store.log(lead.id, 'signal', `${s.label}: ${s.title}`);
  if (errors.length) ctx?.log(`${lead.name}: some sources failed (${errors.join('; ')})`);
  ctx?.log(`${lead.name}: ${signals.length} signals (${fresh.length} new)`);
  rescore(lead);
  return fresh;
}

function addDiscovered(list, ctx) {
  let created = 0; const ids = [];
  for (const c of list) {
    if (!c.domain && !c.name) continue;
    const { lead, created: isNew } = store.addOrMergeLead({ ...c, domain: normDomain(c.domain || c.website) || '', name: c.name || normDomain(c.domain), profileId: store.activeProfile()?.id });
    rescore(lead); ids.push(lead.id);
    if (isNew) created++;
  }
  ctx?.log(`${list.length} companies found, ${created} new leads added.`);
  return { ids, created };
}

// ---------------- autopilot ----------------
const AUTOPILOT_MS = Math.max(1, Number(process.env.AUTOPILOT_HOURS) || 12) * 3600 * 1000;
let autopilotRunning = false;
async function autopilot() {
  if (autopilotRunning) return;
  autopilotRunning = true;
  try {
    for (const lead of store.listLeads().filter((l) => l.watch)) {
      const fresh = await signalLead(lead).catch(() => []);
      if (fresh.some((s) => s.weight >= 6)) {
        store.updateLead(lead.id, { alert: { at: new Date().toISOString(), text: fresh[0].label + ': ' + fresh[0].title } });
      }
      await sleep(1500);
    }
    store.data.settings.autopilotLastRun = new Date().toISOString();
    store.save();
  } finally { autopilotRunning = false; }
}
setInterval(autopilot, AUTOPILOT_MS).unref();

// ---------------- HTTP plumbing ----------------
const send = (res, code, data, type = 'application/json') => {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(data) : data);
};
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

const routes = [];
const route = (method, pattern, handler) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), handler });

function leadOr404(id) {
  const l = store.getLead(id);
  if (!l) { const e = new Error('Lead not found'); e.status = 404; throw e; }
  return l;
}
const publicLead = (l) => { const { pageText, ...rest } = l; return rest; };

// --- state & profiles
route('GET', '/api/state', async () => ({
  profiles: store.listProfiles(), activeProfileId: store.activeProfile()?.id || null, stages: STAGES,
  ai: await aiStatus(), defaultWeights: DEFAULT_WEIGHTS, leadCount: store.listLeads().length,
  autopilot: { hours: AUTOPILOT_MS / 3600000, lastRun: store.data.settings.autopilotLastRun || null, watched: store.listLeads().filter((l) => l.watch).length },
}));
route('POST', '/api/profiles', async (req, body) => { const p = store.upsertProfile(body); rescoreAll(); return p; });
route('POST', '/api/profiles/:id/activate', async (req, body, { id }) => { store.data.settings.activeProfileId = id; store.save(); rescoreAll(); return { ok: true }; });
route('DELETE', '/api/profiles/:id', async (req, body, { id }) => { store.deleteProfile(id); rescoreAll(); return { ok: true }; });
route('POST', '/api/ai/icp', async (req, body) => icpWizard(String(body.description || '')));

// --- leads
route('GET', '/api/leads', async () => store.listLeads().map((l) => publicLead(l.score === undefined ? rescore(l) : l)).sort((a, b) => (b.score || 0) - (a.score || 0)));
route('POST', '/api/leads', async (req, body) => {
  const domain = normDomain(body.domain || body.website);
  const { lead } = store.addOrMergeLead({ ...body, domain, name: body.name || domain, sources: ['Manual'] });
  rescore(lead);
  if (body.autoEnrich && domain) startJob(`Enrich ${lead.name}`, (ctx) => enrichLead(lead, ctx));
  return publicLead(lead);
});
route('GET', '/api/leads/:id', async (req, body, { id }) => ({ ...publicLead(rescore(leadOr404(id))), activity: store.activityFor(id) }));
route('PATCH', '/api/leads/:id', async (req, body, { id }) => {
  leadOr404(id);
  const allowed = ['stage', 'tags', 'notes', 'watch', 'nextStep', 'nextStepDate', 'dealValue', 'name', 'description', 'country', 'employees', 'industries', 'contacts', 'alert', 'domain', 'website', 'sequence'];
  const patch = Object.fromEntries(Object.entries(body).filter(([k]) => allowed.includes(k)));
  return publicLead(rescore(store.updateLead(id, patch)));
});
route('DELETE', '/api/leads/:id', async (req, body, { id }) => { store.deleteLead(id); return { ok: true }; });
route('POST', '/api/leads/:id/note', async (req, body, { id }) => { leadOr404(id); store.log(id, 'note', String(body.text || '').slice(0, 4000)); return { ok: true }; });
route('POST', '/api/leads/:id/signal', async (req, body, { id }) => {
  const l = leadOr404(id);
  const s = { type: body.type || 'news', label: body.label || 'Manual signal', weight: Number(body.weight) || 5, title: body.title || '', url: body.url || '', source: 'manual', at: new Date().toISOString(), ageDays: 0, via: 'Manual' };
  store.updateLead(id, { signals: [s, ...(l.signals || [])] }); store.log(id, 'signal', `${s.label}: ${s.title}`);
  return publicLead(rescore(l));
});
route('POST', '/api/leads/:id/enrich', async (req, body, { id }) => { const l = leadOr404(id); await enrichLead(l); return publicLead(l); });
route('POST', '/api/leads/:id/signals', async (req, body, { id }) => { const l = leadOr404(id); await signalLead(l); return publicLead(l); });
route('POST', '/api/leads/:id/analyze', async (req, body, { id }) => {
  const l = rescore(leadOr404(id));
  const a = await analyzeLead(l, store.activeProfile() || {});
  store.updateLead(id, { analysis: { ...a, at: new Date().toISOString() } });
  store.log(id, 'ai', `Account analysis: ${a.verdict}`);
  return a;
});
route('POST', '/api/leads/:id/outreach', async (req, body, { id }) => {
  const l = rescore(leadOr404(id));
  const o = await writeOutreach(l, store.activeProfile() || { name: 'our product' }, body || {});
  store.updateLead(id, { outreach: { ...o, at: new Date().toISOString() } });
  store.log(id, 'ai', 'Outreach sequence drafted');
  return o;
});
route('POST', '/api/leads/:id/lookalikes', async (req, body, { id }) => {
  const l = leadOr404(id);
  return startJob(`Lookalikes of ${l.name}`, async (ctx) => {
    let found = [];
    if (l.wikidataId) found = await lookalikesWikidata(l.wikidataId, { countryCode: body.countryCode, limit: 30 });
    else if ((l.industries || []).length) found = await discoverWikidata({ industry: l.industries[0], countryCode: body.countryCode, limit: 30 });
    else throw new Error('This lead has no industry or Wikidata link to find lookalikes from. Add an industry first.');
    return addDiscovered(found.map((f) => ({ ...f, sources: [`Lookalike of ${l.name}`] })), ctx);
  });
});

// --- discovery & import (background jobs)
route('POST', '/api/discover', async (req, body) => startJob('Discover companies', async (ctx) => {
  const all = [];
  const sources = body.sources || ['wikidata'];
  const industries = (body.industries || []).length ? body.industries : [body.industry].filter(Boolean);
  const countries = (body.countryCodes || []).length ? body.countryCodes : [body.countryCode || ''];
  if (sources.includes('wikidata')) {
    for (const industry of industries) for (const cc of countries) {
      ctx.log(`Searching Wikidata: "${industry}"${cc ? ' in ' + cc : ''}...`);
      try { const r = await discoverWikidata({ industry, countryCode: cc, minEmployees: body.minEmployees, maxEmployees: body.maxEmployees, limit: body.limit || 40 }); ctx.log(`  ${r.length} found`); all.push(...r); }
      catch (e) { ctx.log(`  Wikidata failed: ${e.message}`); }
    }
  }
  if (sources.includes('github') && body.githubKeywords) {
    ctx.log(`Searching GitHub organisations: "${body.githubKeywords}"...`);
    try { const r = await discoverGithub({ keywords: body.githubKeywords, location: body.githubLocation, limit: body.githubLimit || 15 }); ctx.log(`  ${r.length} found`); all.push(...r); }
    catch (e) { ctx.log(`  GitHub failed: ${e.message}`); }
  }
  const res = addDiscovered(all, ctx);
  if (body.autoEnrich) {
    const leads = res.ids.map((i) => store.getLead(i)).filter((l) => l && !l.enrichedAt && l.domain).slice(0, 25);
    ctx.setTotal(leads.length);
    for (const l of leads) { await enrichLead(l, ctx); ctx.tick(); }
  }
  return res;
}));
route('POST', '/api/import', async (req, body) => startJob('Import leads', async (ctx) => {
  const rows = parseImport(String(body.text || ''));
  const res = addDiscovered(rows.map((r) => ({ ...r, sources: ['Import'] })), ctx);
  if (body.autoEnrich) {
    const leads = res.ids.map((i) => store.getLead(i)).filter((l) => l?.domain && !l.enrichedAt);
    ctx.setTotal(leads.length);
    for (const l of leads) { await enrichLead(l, ctx); ctx.tick(); }
  }
  return res;
}));
route('POST', '/api/bulk', async (req, body) => {
  const leads = (body.ids || []).map((i) => store.getLead(i)).filter(Boolean);
  switch (body.action) {
    case 'stage': leads.forEach((l) => store.updateLead(l.id, { stage: body.value })); return { ok: true };
    case 'watch': leads.forEach((l) => store.updateLead(l.id, { watch: !!body.value })); return { ok: true };
    case 'tag': leads.forEach((l) => store.updateLead(l.id, { tags: [...new Set([...(l.tags || []), body.value])] })); return { ok: true };
    case 'delete': leads.forEach((l) => store.deleteLead(l.id)); return { ok: true };
    case 'enrich': return startJob(`Enrich ${leads.length} leads`, async (ctx) => { ctx.setTotal(leads.length); for (const l of leads) { await enrichLead(l, ctx); ctx.tick(); } return { ok: true }; });
    case 'signals': return startJob(`Find signals for ${leads.length} leads`, async (ctx) => { ctx.setTotal(leads.length); for (const l of leads) { await signalLead(l, ctx).catch((e) => ctx.log(e.message)); ctx.tick(); await sleep(800); } return { ok: true }; });
    default: { const e = new Error('Unknown action'); e.status = 400; throw e; }
  }
});
route('GET', '/api/jobs/:id', async (req, body, { id }) => jobs.get(id) || { status: 'unknown' });
route('POST', '/api/autopilot/run', async () => { autopilot(); return { ok: true }; });

// --- dashboard & export
route('GET', '/api/dashboard', async () => {
  const leads = store.listLeads().map((l) => (l.score === undefined ? rescore(l) : l));
  const byStage = Object.fromEntries(STAGES.map((s) => [s, 0]));
  const byGrade = { A: 0, B: 0, C: 0, D: 0 };
  const byIndustry = {}; const byTech = {}; const pipelineValue = {};
  for (const l of leads) {
    byStage[l.stage] = (byStage[l.stage] || 0) + 1;
    if (byGrade[l.grade] !== undefined) byGrade[l.grade]++;
    for (const i of (l.industries || []).slice(0, 2)) byIndustry[i] = (byIndustry[i] || 0) + 1;
    for (const t of l.tech || []) byTech[t.name] = (byTech[t.name] || 0) + 1;
    if (l.dealValue) pipelineValue[l.stage] = (pipelineValue[l.stage] || 0) + Number(l.dealValue);
  }
  const top = (o, n) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n);
  const today = new Date().toISOString().slice(0, 10);
  return {
    plan: todayPlan(leads),
    total: leads.length,
    avgScore: leads.length ? Math.round(leads.reduce((s, l) => s + (l.score || 0), 0) / leads.length) : 0,
    hot: leads.filter((l) => l.score >= 75).length,
    withSignals: leads.filter((l) => (l.signals || []).some((s) => s.weight > 0 && s.ageDays <= 90)).length,
    byStage, byGrade, industries: top(byIndustry, 8), tech: top(byTech, 10), pipelineValue,
    topLeads: [...leads].filter((l) => !['Won', 'Lost'].includes(l.stage)).sort((a, b) => b.score - a.score).slice(0, 8).map((l) => ({ id: l.id, name: l.name, domain: l.domain, score: l.score, grade: l.grade, stage: l.stage, reason: l.reasons?.[0] })),
    dueToday: leads.filter((l) => l.nextStepDate && l.nextStepDate <= today && !['Won', 'Lost'].includes(l.stage)).map((l) => ({ id: l.id, name: l.name, nextStep: l.nextStep, nextStepDate: l.nextStepDate })),
    alerts: leads.filter((l) => l.alert).map((l) => ({ id: l.id, name: l.name, ...l.alert })),
    feed: store.data.activity.filter((a) => a.type === 'signal').slice(0, 15).map((a) => ({ ...a, name: store.getLead(a.leadId)?.name })),
  };
});
route('GET', '/api/learn', async () => learnFromWins(store.listLeads().map((l) => (l.score === undefined ? rescore(l) : l)), store.activeProfile()));
route('POST', '/api/learn/apply', async (req, body) => {
  const p = store.activeProfile();
  if (!p) { const e = new Error('Create a product profile first'); e.status = 400; throw e; }
  const saved = store.upsertProfile(applySuggestion(p, body));
  rescoreAll();
  return saved;
});
route('GET', '/api/export.csv', async () => {
  const rows = store.listLeads().map((l) => (l.score === undefined ? rescore(l) : l)).sort((a, b) => b.score - a.score);
  return { __raw: toCsv(rows, [
    { label: 'Name', get: (l) => l.name }, { label: 'Domain', get: (l) => l.domain }, { label: 'Score', get: (l) => l.score }, { label: 'Grade', get: (l) => l.grade },
    { label: 'Stage', get: (l) => l.stage }, { label: 'Country', get: (l) => l.country }, { label: 'Employees', get: (l) => l.employees },
    { label: 'Industries', get: (l) => l.industries }, { label: 'Description', get: (l) => l.description }, { label: 'Tech', get: (l) => (l.tech || []).map((t) => t.name) },
    { label: 'Public contacts', get: (l) => l.contacts }, { label: 'LinkedIn', get: (l) => l.socials?.linkedin }, { label: 'Top reason', get: (l) => l.reasons?.[0] },
    { label: 'Latest signal', get: (l) => (l.signals || [])[0]?.title }, { label: 'Tags', get: (l) => l.tags }, { label: 'Next step', get: (l) => l.nextStep }, { label: 'Next step date', get: (l) => l.nextStepDate },
    { label: 'Deal value', get: (l) => l.dealValue }, { label: 'Sources', get: (l) => l.sources },
  ]), type: 'text/csv; charset=utf-8', filename: `leads-${new Date().toISOString().slice(0, 10)}.csv` };
});
route('POST', '/api/demo', async () => {
  const p = store.upsertProfile({ ...demoProfile });
  store.data.settings.activeProfileId = p.id;
  for (const l of demoLeads) store.addOrMergeLead({ ...structuredClone(l), sources: ['Demo'], profileId: p.id });
  rescoreAll();
  return { ok: true };
});

// ---------------- server ----------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname.startsWith('/api/')) {
    // Only accept requests from this app (blocks other websites from driving your local API).
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.headers.host) return send(res, 403, { error: 'Cross-origin requests are not allowed' });
    const r = routes.find((x) => x.method === req.method && x.re.test(url.pathname));
    if (!r) return send(res, 404, { error: 'Not found' });
    try {
      const raw = ['POST', 'PATCH', 'PUT'].includes(req.method) ? await readBody(req) : '';
      const body = raw ? JSON.parse(raw) : {};
      const out = await r.handler(req, body, url.pathname.match(r.re).groups || {});
      if (out && out.__raw !== undefined) {
        res.writeHead(200, { 'Content-Type': out.type, 'Content-Disposition': `attachment; filename="${out.filename}"` });
        return res.end('﻿' + out.__raw);
      }
      return send(res, 200, out ?? { ok: true });
    } catch (e) {
      console.error(e);
      return send(res, e.status || 500, { error: e.message });
    }
  }
  // static files
  let file = path.normalize(path.join(here, 'public', url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname)));
  if (!file.startsWith(path.join(here, 'public'))) return send(res, 403, 'Forbidden', 'text/plain');
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, 'Not found', 'text/plain');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});

const HOST = process.env.HOST || '127.0.0.1';
server.listen(PORT, HOST, () => {
  console.log(`\n  Lead Finder is running at http://localhost:${PORT}\n`);
});
process.on('SIGINT', () => { store.flush(); process.exit(0); });
