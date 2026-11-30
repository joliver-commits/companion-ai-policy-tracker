/* Weekly LegiScan watch for the tracker. Writes review/WEEKLY-REVIEW.md, a
   worklist for a person to read. It never edits data.js: every record needs
   definitional coding (term, test, narrowing device, reach, mechanisms) that
   has to come from reading the bill.

   It reports three things:
     1. Tracked records with action on LegiScan newer than chron.latest, or
        that LegiScan shows as passed, vetoed or failed.
     2. Pending, moving or stalled records missing from their state's current
        session. If the session has closed, the bill may have died and need
        pruning.
     3. New bills matching the search queries below that are neither tracked
        nor already reviewed.

   Run from the repository root:

       LEGISCAN_API_KEY=... node tools/legiscan-watch.mjs
       LEGISCAN_FIXTURES=tools/fixtures node tools/legiscan-watch.mjs   # offline test

   Bills listed under (3) are added to tools/legiscan-seen.json, so merging
   the weekly pull request marks them reviewed and they do not come back.
   An unmerged PR is overwritten by the next week's run.

   No dependencies and no build step, like the rest of the repo. */
import fs from 'fs';
import path from 'path';

/* ---------------------------------------------------------------- config
   LegiScan full-text syntax: AND / OR / NOT, "exact phrases", parentheses.
   Every query runs against all 50 states, DC and Congress, current sessions. */
const QUERIES = [
  '"companion chatbot" OR "AI companion" OR "companion AI" OR "artificial intelligence companion"',
  '"conversational AI" OR "conversational artificial intelligence"',
  '(chatbot OR chatbots) AND (minor OR minors OR child OR children OR youth OR teen OR teenager)',
  '(chatbot OR chatbots) AND ("self-harm" OR suicide OR "mental health" OR emotional)',
  '"AI chatbot" OR "artificial intelligence chatbot"',
];
/* Titles matching this go under "Likely in scope". Everything else goes into
   a collapsed list: keyword search cannot settle the definitional question. */
const LIKELY = /companion|chat ?bot|conversational|social ai|relational ai|emotional (support )?ai/i;
const NEGATIVE = /companion animal|animal companion|service animal|pet\b/i;
const MAX_PAGES = 10;          // 50 results a page; caps one query at 500 bills
const YEAR = 2;                // LegiScan: 1 all, 2 current, 3 recent, 4 prior
const SEEN_FILE   = 'tools/legiscan-seen.json';
const MAP_FILE    = 'tools/legiscan-map.json';
const REPORT_FILE = 'review/WEEKLY-REVIEW.md';

const STATE_CODES = {
  'Alabama':'AL','Alaska':'AK','Arizona':'AZ','Arkansas':'AR','California':'CA','Colorado':'CO',
  'Connecticut':'CT','Delaware':'DE','District of Columbia':'DC','Florida':'FL','Georgia':'GA',
  'Hawaii':'HI','Idaho':'ID','Illinois':'IL','Indiana':'IN','Iowa':'IA','Kansas':'KS',
  'Kentucky':'KY','Louisiana':'LA','Maine':'ME','Maryland':'MD','Massachusetts':'MA',
  'Michigan':'MI','Minnesota':'MN','Mississippi':'MS','Missouri':'MO','Montana':'MT',
  'Nebraska':'NE','Nevada':'NV','New Hampshire':'NH','New Jersey':'NJ','New Mexico':'NM',
  'New York':'NY','North Carolina':'NC','North Dakota':'ND','Ohio':'OH','Oklahoma':'OK',
  'Oregon':'OR','Pennsylvania':'PA','Rhode Island':'RI','South Carolina':'SC',
  'South Dakota':'SD','Tennessee':'TN','Texas':'TX','Utah':'UT','Vermont':'VT',
  'Virginia':'VA','Washington':'WA','West Virginia':'WV','Wisconsin':'WI','Wyoming':'WY',
};
const STATUS = {1:'Introduced',2:'Engrossed',3:'Enrolled',4:'Passed',5:'Vetoed',6:'Failed'};

/* ---------------------------------------------------------------- API */
const KEY = process.env.LEGISCAN_API_KEY;
const FIX = process.env.LEGISCAN_FIXTURES;
if (!KEY && !FIX) { console.error('Set LEGISCAN_API_KEY (or LEGISCAN_FIXTURES for an offline run).'); process.exit(1); }
let calls = 0;

async function api(params) {
  calls++;
  if (FIX) {                                   // offline: fixtures/<op>[-<state>][-p<page>].json
    const name = [params.op, params.state, params.page && 'p' + params.page].filter(Boolean).join('-');
    const f = path.join(FIX, name + '.json');
    return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {status:'OK', searchresult:{summary:{page_total:1}}, masterlist:{}};
  }
  const qs = new URLSearchParams({key: KEY, ...params});
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch('https://api.legiscan.com/?' + qs);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      if (j.status !== 'OK') throw new Error('LegiScan: ' + JSON.stringify(j.alert || j).slice(0, 200));
      return j;
    } catch (e) {
      // never print qs: it carries the key
      if (attempt >= 3) throw new Error(`${params.op}${params.state ? ' ' + params.state : ''} failed: ${e.message}`);
      await new Promise(res => setTimeout(res, 2000 * attempt));
    }
  }
}
const rows = obj => Object.entries(obj || {}).filter(([k]) => /^\d+$/.test(k)).map(([, v]) => v);

/* ---------------------------------------------------------------- bill numbers
   LegiScan writes "SB243", "S03008" (NY pads), "HB8623" or "HR8623" for the
   House in Congress. Normalise to prefix + unpadded number, and treat S/SB
   (and HR/HB in Congress) as the same thing. */
function norm(state, num) {
  const m = String(num).toUpperCase().replace(/[.\s]/g, '').match(/^([A-Z]+)0*(\d+)/);
  if (!m) return null;
  let [, p, n] = m;
  if (p === 'SB') p = 'S';
  if (state === 'US' && (p === 'HR' || p === 'HB')) p = 'H';
  return `${state}:${p}${n}`;
}
function citeNumbers(cite) {            // "S. 3062 / H.R. 8623" -> ["S3062","HR8623"]
  return [...String(cite).matchAll(/\b((?:[A-Z]\.){1,2}|[A-Z]{1,3})\s*(\d{1,5})(?![\d.])/g)]
    .map(m => m[1] + m[2]);
}
const stateOf = d => d.juris === 'US Federal' ? 'US' : STATE_CODES[d.body];

/* ---------------------------------------------------------------- load */
const {DATA} = new Function(fs.readFileSync('data.js', 'utf8') + ';return {DATA}')();
const readJSON = (f, dflt) => fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : dflt;
const seen = readJSON(SEEN_FILE, {});
const manual = readJSON(MAP_FILE, {});           // { recordId: ["US:HB1234", ...] } for cites with no number

const tracked = new Map();                       // norm key -> record
const unmapped = [];
for (const d of DATA) {
  const st = stateOf(d);
  const keys = (manual[d.id] || citeNumbers(d.cite).map(n => norm(st, n))).filter(Boolean);
  if (!st || !keys.length) { unmapped.push(d); continue; }
  for (const k of keys) tracked.set(k, d);
}

/* ---------------------------------------------------------------- 1 & 2: tracked records */
const today = new Date().toISOString().slice(0, 10);
const updates = [], missing = [], sessions = {};
const byState = {};
for (const [k, d] of tracked) (byState[k.split(':')[0]] ||= []).push([k, d]);

for (const st of Object.keys(byState).sort()) {
  let ml;
  try { ml = (await api({op: 'getMasterList', state: st})).masterlist; }
  catch (e) { console.error(e.message); continue; }
  sessions[st] = ml.session ? `${ml.session.session_name || ml.session.year_start}` : '?';
  const index = new Map(rows(ml).map(b => [norm(st, b.number), b]));
  if (!index.size) { console.error(`${st}: empty master list, skipped`); continue; }
  const done = new Set();
  for (const [k, d] of byState[st]) {
    const b = index.get(k);
    if (!b) {
      if (d.statusClass !== 'law' && !done.has(d.id)) missing.push({d, st});
      done.add(d.id); continue;
    }
    done.add(d.id);
    const latest = (d.chron && d.chron.latest) || '';
    const lsDate = b.last_action_date || '';
    // compare at the precision the record holds: a month-only "2026-05" only
    // registers actions from June on
    const newer = lsDate && latest && lsDate.slice(0, latest.length) > latest;
    const s = Number(b.status);
    const dead = s === 5 || s === 6;
    const passedUntracked = s === 4 && d.statusClass !== 'law';
    if (newer || dead || passedUntracked)
      updates.push({d, b, st, newer, dead, passedUntracked});
  }
}

/* ---------------------------------------------------------------- 3: new bills */
const found = new Map();                         // bill_id -> result
for (const q of QUERIES) {
  for (let page = 1; page <= MAX_PAGES; page++) {
    let sr;
    try { sr = (await api({op: 'getSearch', state: 'ALL', year: YEAR, query: q, page})).searchresult; }
    catch (e) { console.error(e.message); break; }
    for (const b of rows(sr)) {
      if (!found.has(b.bill_id)) found.set(b.bill_id, {...b, queries: []});
      found.get(b.bill_id).queries.push(QUERIES.indexOf(q) + 1);
    }
    if (page >= (sr.summary && sr.summary.page_total || 1)) break;
  }
}

const fresh = [], advanced = [];
for (const b of found.values()) {
  const k = norm(b.state, b.bill_number);
  if (tracked.has(k)) continue;
  const prev = seen[b.bill_id];
  if (!prev) { fresh.push(b); continue; }
  // a bill reviewed and left out earlier comes back only if it has since moved
  // a long way: passed a chamber, enrolled, signed
  if (b.last_action !== prev.last_action && /pass|enrol|signed|chapter|approved by (the )?governor|enacted|act no|public act/i.test(b.last_action))
    advanced.push({b, prev});
}
for (const b of fresh) seen[b.bill_id] = {state: b.state, number: b.bill_number, title: b.title, first_seen: today, last_action: b.last_action};
for (const {b} of advanced) seen[b.bill_id].last_action = b.last_action;

/* ---------------------------------------------------------------- report */
const esc = s => String(s ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
const link = b => `[${b.state} ${b.bill_number || b.number}](${b.url})`;
const likely = fresh.filter(b => LIKELY.test(b.title) && !NEGATIVE.test(b.title));
const other  = fresh.filter(b => !likely.includes(b));
const byDate = (a, b) => String(b.last_action_date).localeCompare(String(a.last_action_date));

/* a record with no parseable number (e.g. cited by short title) may still be
   the same bill; say so rather than silently hiding or double-listing it */
const maybe = b => {
  const d = unmapped.find(d => stateOf(d) === b.state && b.title.toLowerCase().includes(d.name.toLowerCase()));
  return d ? ` _(may already be tracked as \`${d.id}\`; if so, add it to \`${MAP_FILE}\`)_` : '';
};
const candTable = list => [
  '| Bill | Title | Last action | Matched query |', '|---|---|---|---|',
  ...list.sort(byDate).map(b => `| ${link(b)} | ${esc(b.title)}${maybe(b)} | ${esc(b.last_action_date)}: ${esc(b.last_action)} | ${b.queries.join(', ')} |`),
].join('\n');

const sections = [];
if (updates.length) sections.push(`## 1. Tracked records with new activity (${updates.length})

LegiScan shows action newer than the record's \`chron.latest\`, or a status the record does not reflect. Check the bill history, then update \`status\`, \`statusClass\`, \`dates\` and \`chron\` together. A vetoed or failed bill comes out of \`data.js\` and goes into the removal table in the README.

| Record | Tracker says | LegiScan says | Flag |
|---|---|---|---|
${updates.map(({d, b, newer, dead, passedUntracked}) => `| **${esc(d.body)} ${esc(d.cite)}** (\`${d.id}\`) | ${esc(d.status)} · latest \`${esc(d.chron && d.chron.latest)}\` | ${esc(STATUS[b.status] || b.status)} · ${esc(b.last_action_date)}: ${esc(b.last_action)} · [LegiScan](${b.url}) | ${[
    dead && '**Vetoed/failed: remove?**',
    passedUntracked && '**Passed: now law?**',
    newer && 'New action',
  ].filter(Boolean).join('<br>')} |`).join('\n')}`);

if (missing.length) sections.push(`## 2. Pending records missing from the current session (${missing.length})

These records are not \`law\`, but their bill number is not in LegiScan's current session for that jurisdiction. If the session has ended and the state does not carry bills over, the bill has probably died. Confirm against the legislature's site before removing it. It may also mean the cite is formatted in a way this script cannot parse. If so, add the record to \`${MAP_FILE}\`.

| Record | Status in tracker | Current LegiScan session |
|---|---|---|
${missing.map(({d, st}) => `| **${esc(d.body)} ${esc(d.cite)}** (\`${d.id}\`) | ${esc(d.status)} | ${esc(sessions[st])} |`).join('\n')}`);

if (likely.length || other.length) sections.push(`## 3. New bills to review (${fresh.length})

New bills matching the search queries that are not in \`data.js\` and were not in an earlier review. Merging this PR marks all of them reviewed, so add any you want to track before merging, or take a note of them. A bill being listed here does not mean it is in scope: it matched a keyword, not the definition.

### Likely in scope: the title mentions companions, chatbots or conversational AI (${likely.length})

${likely.length ? candTable(likely) : '_None this week._'}

<details><summary>Other keyword matches (${other.length})</summary>

${other.length ? candTable(other) : '_None._'}

</details>`);

if (advanced.length) sections.push(`## 4. Bills reviewed earlier and left out, now advancing (${advanced.length})

These bills were in an earlier review and not added. Since then they have passed a chamber or been enacted, so they may be worth a second look.

| Bill | Title | Was | Now |
|---|---|---|---|
${advanced.map(({b, prev}) => `| ${link(b)} | ${esc(b.title)} | ${esc(prev.last_action)} | ${esc(b.last_action_date)}: ${esc(b.last_action)} |`).join('\n')}`);

const footer = `---

<sub>Generated ${today} by \`tools/legiscan-watch.mjs\` · ${calls} LegiScan API calls · queries: ${QUERIES.map((q, i) => `(${i + 1}) \`${q}\``).join(' · ')}${unmapped.length ? ` · not checked (no bill number parsed; add to \`${MAP_FILE}\`): ${unmapped.map(d => '`' + d.id + '`').join(', ')}` : ''}. Data from [LegiScan](https://legiscan.com), CC BY 4.0.</sub>`;

const has = sections.length > 0;
if (has) {
  fs.mkdirSync(path.dirname(REPORT_FILE), {recursive: true});
  fs.writeFileSync(REPORT_FILE, `# Weekly legislation review: ${today}\n\n${sections.join('\n\n')}\n\n${footer}\n`);
  fs.writeFileSync(SEEN_FILE, JSON.stringify(Object.fromEntries(Object.entries(seen).sort(([a], [b]) => a - b)), null, 1) + '\n');
}
console.log(`${updates.length} updates · ${missing.length} missing · ${likely.length} likely + ${other.length} other new · ${advanced.length} re-advancing · ${calls} calls${has ? ` -> ${REPORT_FILE}` : ' -> nothing to report'}`);
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `has_findings=${has}\n`);
