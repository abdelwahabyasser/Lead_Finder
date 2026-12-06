# Lead Finder

Find companies that are likely to buy what you sell, learn why they fit, catch the moment they're ready to buy, and reach out with messages written for them.

It's a local web app. Your data stays on your machine in `data/db.json`.

## Quick start (Windows)

1. Install [Node.js](https://nodejs.org) 18 or newer.
2. Double-click `start.bat`, or run this in a terminal:

```bat
cd D:\projects\lead-finder
npm install
npm start
```

3. Open http://localhost:4300 and click **Load demo data** to try everything, or **Describe my product** to start for real.

## Optional: switch on Claude AI

Without AI the app still works and uses built-in templates. With Claude, the profile wizard, account analysis and outreach are written for each company.

- Easiest: run `ant auth login` (Anthropic CLI browser sign-in). Or:
- Copy `.env.example` to `.env` and set `ANTHROPIC_API_KEY=...` (from https://platform.claude.com).

The default model is `claude-opus-5-5` (change with `LEADFINDER_MODEL` in `.env`). Server-side fallbacks are switched on, so a declined request is retried automatically on a suitable fallback model.

## Features

| Area | What it does |
|---|---|
| **AI product profile wizard** | Describe your product in plain words. It returns target industries, website keywords, buyer roles, pain points, tech a good fit already uses, competitors to displace, and a size range. You can keep several product profiles and switch between them; all leads are re-scored instantly. |
| **Discovery** | Searches **Wikidata** (open company database) by industry, country and headcount, and **GitHub organisations** by keyword (great for tech buyers). Also: paste domains, import CSV, or add one company. Duplicates merge by domain. |
| **Lookalikes** | Found a perfect customer? "Find lookalikes" pulls companies in the same industries. |
| **Website enrichment** | Reads each company's public homepage plus its contact/careers page. Detects **60+ technologies** (Shopify, HubSpot, Salesforce, Intercom, Stripe, Segment, ATS systems...), social profiles, pricing/contact/careers pages, and **role-based** public addresses like sales@ or info@. |
| **Buying-intent signals** | Scans news (GDELT) and Hacker News for funding rounds, hiring, expansion, new leadership, launches, partnerships, M&A, and risk signals like layoffs. Signals decay with age. Add your own signals manually. |
| **Explainable scoring (0-100, grade A-D)** | Six weighted parts: industry fit, size, geography, tech fit (including competitor displacement), buying intent and reachability. Every point comes with a sentence explaining it. Tune the weights per profile. |
| **AI account analysis** | Pre-call brief: Hot/Warm/Nurture/Disqualify verdict, why now, likely pains, angles, objections, roles to target, discovery questions, and labelled assumptions. |
| **Outreach sequences** | Email (with subject line options), LinkedIn note, cold-call opener and a 3-step follow-up cadence, personalised with the company's signals and tech stack. Copy, open in your email app, or mark as contacted (auto-schedules follow-up). |
| **Today's plan** | The home screen ranks the most valuable things to do today: overdue follow-ups, leads that replied, hot leads with a fresh buying signal, deals going quiet, and promising leads still to research. One tap opens the right tab. |
| **Learn from your wins** | Looks at the leads you moved to Replied, Meeting or Won (and the ones you Lost) and suggests profile changes: industries, tech and company size your best deals share, plus which buying signal shows up most. One tap applies a suggestion and re-scores everything. |
| **Sequence tracker** | Tick each outreach step as you send it. The next follow-up date is set automatically and shows up on Today's plan. |
| **"To raise it" hints** | Each lead shows what is holding its score down and how to fix it. |
| **Pipeline board** | Drag-and-drop kanban (New, Researching, Contacted, Replied, Meeting, Won, Lost) with deal values per stage. |
| **Autopilot** | Tick "Autopilot watch" on a lead. While the app runs, it re-checks watched leads for new signals (every 12h by default) and raises alerts on the dashboard. |
| **Dashboard** | Hot leads, best leads to contact now, follow-ups due, live signal feed, pipeline/grade/industry/tech breakdowns. |
| **Bulk actions & export** | Select many leads to enrich, find signals, tag, move stage, watch or delete. Export everything to CSV (opens in Excel). |

Keyboard: `/` focuses search, `Esc` closes the lead panel. There's a dark mode toggle (◐). On a phone the app switches to lead cards and a bottom tab bar.

## Data sources and responsible use

- **Wikidata** (CC0 open data), **GitHub REST API**, **GDELT** news API and the **Hacker News Algolia API** are all public APIs. Set `GITHUB_TOKEN` in `.env` for a higher GitHub rate limit.
- Website reading identifies itself as `LeadFinderBot`, **obeys robots.txt**, reads at most 3 pages per company and pauses between requests.
- Only **generic role addresses** (sales@, info@, hello@...) on the company's own domain are kept. Personal email addresses are dropped on purpose, to stay on the right side of GDPR and similar laws. Use LinkedIn or the company contact page to find individuals.
- Before sending cold email, follow the rules where you and the recipient are (CAN-SPAM in the US, GDPR/PECR in the EU/UK, CASL in Canada), identify yourself, and honour opt-outs. The generated first email includes an opt-out line.
- The server listens on `127.0.0.1` only and rejects requests from other websites.

## Project layout

```
server.js               HTTP server + API routes + background jobs + autopilot
src/store.js            JSON-file database (no database server needed)
src/score.js            explainable scoring
src/enrich.js           website reader + tech detection
src/sources/wikidata.js company discovery + lookalikes
src/sources/github.js   GitHub organisation discovery
src/sources/signals.js  news + Hacker News buying signals
src/ai.js               Claude features with template fallbacks
src/insights.js         Today's plan + learn-from-wins
src/csv.js, demo.js     import/export, demo data
public/                 the web UI (plain HTML/CSS/JS, no build step)
test/                   unit tests (npm test)
```

## Ideas for next steps

- More discovery sources (OpenCorporates, Companies House, Crunchbase or Apollo with your own API keys)
- Email sending + reply tracking via Gmail/Outlook
- Chrome extension: "add this company" from any website
- Team mode with a shared database
