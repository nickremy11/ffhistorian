// ════════════════════════════════════════════════════════════════════════════
// League Recap — one copy for every league page (Sleeper and ESPN).
//
//   • Playoff picture  — teams currently holding a playoff seed
//   • In the hunt      — outside the seeds, not mathematically eliminated
//   • Eliminated       — can't reach a playoff seed even winning out
//   • Final week only: what each team needs to clinch the 1 seed, a bye, a spot
//   • Projected draft order (dynasty only)
//
// Playoff % is sleeper-helper's simulation, not a copy of it: the engine files
// (shared-utils.js + league-engine.js) are loaded from helper.ffhistorian.com
// on first use, so the odds here are the same numbers League Summaries and the
// League Analyzer show. Inputs are fed exactly as the analyzer feeds them —
// simulate from BANKED weeks (games already in the W/L record), weekly Sleeper
// projections scored with the league's own scoring, median leagues play two
// games a week.
//
// Everything that decides a number is pure (rcBuild*) and runs in Node for
// testing; rcOpen() is the only entry point a page calls.
//
// Page hook:  switchTab(...) { if (tab === "recap") rcOpen({...}); }
//   Sleeper:  rcOpen({ seasons: LEAGUE_CONFIG.seasons, players: () => playerMap })
//   ESPN:     rcOpen({ espnKey: "eliteffl", season: 2026, ownerName: id => nickname(id) })
// ════════════════════════════════════════════════════════════════════════════

const RC_HELPER   = "https://helper.ffhistorian.com";
const RC_ENGINE_V = "20261208"; // bump with helper's ?v= stamp when the engine changes
const RC_SIMS     = 10000;

const RC = { opts: null, model: null, loading: false, round: 1, error: null, last: null, rules: null };

// ── Playoff rules (picked on the page, saved per league page) ────────────────
// tiebreak: 'pf' | 'h2h'      — equal records split on PF, or H2H among the tied teams then PF
// format:   'top' | 'div' | 'pf' — best N records · division winners + best records · best N-1 + most PF
// divSeed:  'top' | 'record'  — under 'div': winners take the top seeds, or just get in
// Seeding itself is helper's playoffSeeds() (league-engine.js), so the order here
// and the simulation's can't disagree.
const RC_RULES_DEFAULT = { tiebreak: "pf", format: "top", divSeed: "top" };
function rcRulesKey() { return `rc_rules_${typeof location !== "undefined" ? location.pathname : ""}`; }
// A league's own defaults (opts.rules, from leagues.js `recapRules`) apply until
// the visitor picks something on the page; a saved pick wins.
function rcLoadRules(defaults) {
  const d = { ...RC_RULES_DEFAULT, ...(defaults || {}) };
  let r = {};
  try { r = JSON.parse(localStorage.getItem(rcRulesKey()) || "null") || {}; } catch {}
  return {
    tiebreak: ["pf", "h2h"].includes(r.tiebreak) ? r.tiebreak : d.tiebreak,
    format: ["top", "div", "pf"].includes(r.format) ? r.format : d.format,
    divSeed: ["top", "record"].includes(r.divSeed) ? r.divSeed : d.divSeed,
  };
}

// ── Small helpers ───────────────────────────────────────────────────────────

function rcEsc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
const rcRec  = r => r ? `${r.w}-${r.l}${r.t ? `-${r.t}` : ""}` : "—";
const rcPts  = v => v == null ? "—" : Number(v).toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
// 100% / 0% are reserved for a mathematical clinch / elimination — a team the
// simulation simply never saw miss (or make) it reads >99% / <1%.
function rcPct(f, t) {
  if (t?.playoff) return "100%";
  if (t?.eliminated) return "0%";
  if (f == null) return "—";
  if (f > 0.995) return ">99%";
  if (f < 0.005) return "<1%";
  return `${Math.round(f * 100)}%`;
}
// Name key shared by ESPN roster names and Sleeper's player map.
function rcNameKey(s) {
  return String(s || "").toLowerCase()
    .replace(/[.'’]/g, "").replace(/[^a-z0-9 ]/g, " ")
    .replace(/\b(jr|sr|ii|iii|iv|v)\b/g, "").replace(/\s+/g, " ").trim();
}

// Load helper's engine once. Classic scripts, in order — league-engine.js
// reads SLOT_ELIG / FLEX_ORDER / crNormPos from shared-utils.js.
let rcEnginePromise = null;
function rcLoadEngine() {
  if (typeof runSimulation === "function" && typeof crParseEspnScoring === "function") return Promise.resolve();
  if (rcEnginePromise) return rcEnginePromise;
  const load = src => new Promise((res, rej) => {
    const s = document.createElement("script");
    s.src = `${RC_HELPER}/${src}?v=${RC_ENGINE_V}`;
    s.onload = res;
    s.onerror = () => rej(new Error(`Couldn't load the odds engine (${src})`));
    document.head.appendChild(s);
  });
  rcEnginePromise = load("shared-utils.js").then(() => load("league-engine.js"))
    .catch(e => { rcEnginePromise = null; throw e; });
  return rcEnginePromise;
}

async function rcJson(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}

// ── Records (pure) ──────────────────────────────────────────────────────────

// weekRows: {week: [{rid, pts, mid}]} — banked weeks only. Returns per-rid
// {h2h, med, ap} records. Median game: the top half of the week's scores win,
// a tie straddling the cut is a tie (same rule as the engine's median sim).
function rcRecords(rids, weekRows) {
  const z = () => ({ w: 0, l: 0, t: 0 });
  const out = {};
  for (const rid of rids) out[rid] = { h2h: z(), med: z(), ap: z() };
  const add = (rec, a, b) => { if (a > b) rec.w++; else if (a < b) rec.l++; else rec.t++; };

  for (const rows of Object.values(weekRows)) {
    const live = rows.filter(r => out[r.rid]);
    if (live.length < 2) continue;
    const groups = {};
    for (const r of live) if (r.mid != null) (groups[r.mid] = groups[r.mid] || []).push(r);
    for (const g of Object.values(groups)) {
      if (g.length !== 2) continue;
      add(out[g[0].rid].h2h, g[0].pts, g[1].pts);
      add(out[g[1].rid].h2h, g[1].pts, g[0].pts);
    }
    const sorted = live.map(r => r.pts).sort((a, b) => b - a);
    const half = Math.floor(sorted.length / 2);
    const hi = sorted[half - 1], lo = sorted[half];   // lowest winning / highest losing score
    for (const r of live) {
      const m = out[r.rid].med;
      if (hi > lo) { if (r.pts >= hi) m.w++; else m.l++; }
      else if (r.pts > hi) m.w++; else if (r.pts < hi) m.l++; else m.t++;
      for (const o of live) if (o !== r) add(out[r.rid].ap, r.pts, o.pts);
    }
  }
  for (const rid of rids) {
    const o = out[rid];
    o.withMed = { w: o.h2h.w + o.med.w, l: o.h2h.l + o.med.l, t: o.h2h.t + o.med.t };
  }
  return out;
}

// Banked head-to-head from weekRows: {a: {b: games a beat b}} (a tie is ½ each).
function rcH2h(weekRows) {
  const h = {};
  const add = (x, y, v) => { (h[x] = h[x] || {})[y] = (h[x][y] || 0) + v; };
  for (const rows of Object.values(weekRows)) {
    const groups = {};
    for (const r of rows) if (r.mid != null) (groups[r.mid] = groups[r.mid] || []).push(r);
    for (const [a, b] of Object.values(groups).filter(g => g.length === 2)) {
      if (a.pts > b.pts) add(a.rid, b.rid, 1);
      else if (b.pts > a.pts) add(b.rid, a.rid, 1);
      else { add(a.rid, b.rid, 0.5); add(b.rid, a.rid, 0.5); }
    }
  }
  return h;
}

// Orders teams by the rules (seeds first, then everyone else by record) and sets
// `standing`. divisions only count under format 'div'.
function rcOrderTeams(teams, playoffTeams, rules, h2h, divisions) {
  const ids = teams.map(t => t.rid);
  const wins = Object.fromEntries(teams.map(t => [t.rid, t.w + t.t / 2]));
  const pts = Object.fromEntries(teams.map(t => [t.rid, t.pf]));
  let order;
  if (typeof playoffSeeds === "function") {
    const { seeds, order: rec } = playoffSeeds(ids, wins, pts, playoffTeams, rules,
      (a, b) => h2h[a]?.[b] || 0, rules.format === "div" ? divisions : null);
    const inSet = new Set(seeds);
    order = seeds.concat(rec.filter(r => !inSet.has(r)));
  } else {
    order = ids.slice().sort((a, b) => wins[b] - wins[a] || pts[b] - pts[a]);
  }
  const byId = Object.fromEntries(teams.map(t => [t.rid, t]));
  const out = order.map(r => byId[r]);
  out.forEach((t, i) => { t.standing = i + 1; });
  return out;
}

// One line for the header: who gets in and how ties break.
function rcRulesText(m) {
  const r = m.rules || RC_RULES_DEFAULT, n = m.playoffTeams;
  const spots = r.format === "pf" ? `Top ${n - 1} records + most PF of the rest make the playoffs`
    : r.format === "div" && m.divisions ? `Division winners${r.divSeed === "record" ? " (seeded by record)" : " (top seeds)"} + best records — ${n} teams`
    : `Top ${n} make the playoffs`;
  return `${spots}${m.byeSlots ? ` · top ${m.byeSlots} get a bye` : ""} · ties: ${r.tiebreak === "h2h" ? "head-to-head, then PF" : "points for"}`;
}

// ── Clinch / elimination (pure, deterministic) ──────────────────────────────

// teams: [{rid, w, t, standing}] in standings order (standing is 1-based).
// gamesLeft: regular-season games each team still plays (2 a week in a median league).
// Conservative both ways — a team that could TIE someone on record counts as
// able to pass them, since the points tiebreaker isn't decided yet. So a clinch
// is never claimed early, and nobody is called eliminated who isn't.
//
// divisions: {rid: divisionId} when division winners are GUARANTEED a playoff
// seed (ESPN — Elite FFL seeds a 5-4 division leader above a 6-3 wildcard), else
// null. Sleeper's divisions don't affect qualification: NCFL and Dynasty 1.0
// took the top 6 by record in every season 2021–2025, so they pass null.
// With guarantees, each rule stays conservative:
//   clinched   = clinched the division, or catchers + every other division's
//                winner (who could get in with a worse record) still < seeds
//   bye        = clinched the division and fewer than byeSlots teams can catch you
//   eliminated = can't win the division AND seeds-many teams are out of reach
//
// rules.format 'pf': only N-1 spots are decided on record (the last goes on PF,
// which no record can rule out), so a clinch needs fewer than N-1 catchers and
// nobody is eliminated until the season ends.
// rules.divSeed 'record': winners only get in, so a bye needs no division title.
function rcClinchStatus(teams, gamesLeft, playoffTeams, byeSlots, divisions = null, rules = RC_RULES_DEFAULT) {
  const pfSpot = rules.format === "pf";
  const recSpots = pfSpot ? playoffTeams - 1 : playoffTeams;
  const v = t => t.w + t.t / 2;
  const numDivs = divisions ? new Set(Object.values(divisions)).size : 0;
  const res = {};
  for (const x of teams) {
    if (gamesLeft <= 0) {   // regular season over — the table is final
      res[x.rid] = {
        playoff: x.standing <= playoffTeams,
        bye: byeSlots > 0 && x.standing <= byeSlots,
        eliminated: x.standing > playoffTeams,
      };
      continue;
    }
    const others = teams.filter(o => o.rid !== x.rid);
    const catchers   = others.filter(o => v(o) + gamesLeft >= v(x)).length;
    const unreachable = others.filter(o => v(o) > v(x) + gamesLeft).length;
    if (!divisions) {
      res[x.rid] = {
        playoff: catchers < recSpots,
        bye: byeSlots > 0 && catchers < byeSlots,
        eliminated: !pfSpot && unreachable >= playoffTeams,
      };
      continue;
    }
    const rivals = others.filter(o => divisions[o.rid] === divisions[x.rid]);
    const divClinched = !rivals.some(o => v(o) + gamesLeft >= v(x));
    const divDead     =  rivals.some(o => v(o) > v(x) + gamesLeft);
    const playoff = divClinched || catchers + (numDivs - 1) < playoffTeams;
    res[x.rid] = {
      playoff,
      bye: byeSlots > 0 && catchers < byeSlots && (rules.divSeed === "record" ? playoff : divClinched),
      eliminated: divDead && unreachable >= playoffTeams,
    };
  }
  return res;
}

// ── Final-week scenarios (pure apart from playoffSeeds) ─────────────────────
//
// With ONE regular-season week left, what each team needs that week to lock up
// the 1 seed, a bye and a playoff spot under the page's rules.
//
// Every win/loss of the week's real matchups is enumerated, and in a median
// league every way the top half can fall (a winner always outscores the team it
// beat, so a loser in the top half means the winner is too). Ties aren't played out.
// Records are then fixed; what's left is points for, which only matters through
// who finishes AHEAD of whom. For a team X and each rival Y that comparison is
//   certain — Y was forced below X this week (X beat Y, or X topped the median
//              and Y didn't) and already trails on PF, or the mirror image
//   depends — on the margin: X ahead iff X outscores Y by more than pfY − pfX.
// A gap of RC_SCEN_REACH (200) or more is treated as settled — nobody makes that
// up in one week — which keeps the lines to the margins that can really happen.
// Seeds are read off helper's playoffSeeds() with a synthetic PF that encodes the
// chosen comparisons, so every rule (H2H tiebreak, divisions, the PF spot) is
// the same code the odds use. Assumed: X's seed depends on how X compares with
// each rival, not on how two rivals compare with each other (always true for
// "top N" with a PF tiebreak; close enough for the others).
//
// Per team and goal, each outcome is yes / no / "yes if X finishes ahead on PF
// of these teams". The answer is the minimal combinations of results (≤ 3) that
// guarantee a yes, then those that guarantee it given a PF condition.
const RC_SCEN_MAX = 3;          // results per combination
const RC_SCEN_SHOW = 4;         // combinations listed per goal
const RC_SCEN_BEAM = 120;       // partial combinations carried to the next length
const RC_SCEN_REACH = 200;
const RC_SCEN_PF_MAX = 4;       // most PF conditions on one line      // a PF gap this big can't be closed in one week

function rcScenarios(inp) {
  const { teams, pairs, median, playoffTeams, byeSlots } = inp;
  const rules = inp.rules || RC_RULES_DEFAULT;
  const div = rules.format === "div" ? inp.divisions || null : null;
  const pfSpot = rules.format === "pf";
  const n = teams.length;
  if (!n || !pairs?.length || typeof playoffSeeds !== "function") return null;
  const ids = teams.map(t => t.rid);
  const idx = new Map(ids.map((r, i) => [r, i]));
  const base = teams.map(t => t.w + (t.t || 0) / 2);
  const pf = teams.map(t => t.pf || 0);
  const P = pairs.filter(([a, b]) => idx.has(a) && idx.has(b) && a !== b).map(([a, b]) => [idx.get(a), idx.get(b)]);
  if (!P.length) return null;
  const opp = new Array(n).fill(-1);
  P.forEach(([a, b]) => { opp[a] = b; opp[b] = a; });
  const loners = ids.map((_, i) => i).filter(i => opp[i] < 0);

  // ── Outcomes: win[o][pair] = 0 (first team won) / 1; above[o][team] = top half.
  const outW = [], outA = [];
  const half = Math.floor(n / 2);
  for (let mask = 0; mask < (1 << P.length); mask++) {
    const w = P.map((_, i) => (mask >> i) & 1);
    if (!median) { outW.push(w); outA.push(null); continue; }
    const ab = new Array(n).fill(0);
    const rec = (i, count) => {
      if (i === P.length) {
        // Teams with no game this week fill whatever's left of the top half.
        const need = half - count;
        if (need < 0 || need > loners.length) return;
        const pick = (j, left) => {
          if (left > loners.length - j) return;
          if (j === loners.length) { if (!left) { outW.push(w); outA.push(ab.slice()); } return; }
          if (left) { ab[loners[j]] = 1; pick(j + 1, left - 1); }
          ab[loners[j]] = 0; pick(j + 1, left);
        };
        pick(0, need);
        return;
      }
      const winner = P[i][w[i]], loser = P[i][1 - w[i]];
      for (const [aw, al] of [[1, 1], [1, 0], [0, 0]]) {
        ab[winner] = aw; ab[loser] = al;
        rec(i + 1, count + aw + al);
      }
      ab[winner] = 0; ab[loser] = 0;
    };
    rec(0, 0);
  }
  const N = outW.length, words = (N + 31) >>> 5;

  // Neighbouring outcomes, to find which results can change an answer: flipping a
  // game (the two teams swap median results too, which keeps it valid), and in a
  // median league two teams trading places across the median line.
  const code = o => {
    let c = 0;
    for (let i = 0; i < P.length; i++) c += outW[o][i] * 2 ** i;
    if (median) for (let t = 0; t < n; t++) c += outA[o][t] * 2 ** (P.length + t);
    return c;
  };
  const byCode = new Map();
  for (let o = 0; o < N; o++) byCode.set(code(o), o);
  const edges = [];          // [o, o2, variable, variable2 (or -1)]
  for (let o = 0; o < N; o++) {
    const c = code(o);
    for (let i = 0; i < P.length; i++) {
      let c2 = c + (outW[o][i] ? -1 : 1) * 2 ** i;
      if (median) {
        const [a, b] = P[i];
        if (outA[o][a] !== outA[o][b]) {
          c2 += (outA[o][b] - outA[o][a]) * 2 ** (P.length + a) + (outA[o][a] - outA[o][b]) * 2 ** (P.length + b);
        }
      }
      const o2 = byCode.get(c2);
      if (o2 > o) edges.push(o, o2, i, -1);
    }
    if (median) for (let t = 0; t < n; t++) {
      if (!outA[o][t]) continue;
      for (let u = 0; u < n; u++) {
        if (outA[o][u]) continue;
        const o2 = byCode.get(c - 2 ** (P.length + t) + 2 ** (P.length + u));
        if (o2 != null) edges.push(o, o2, P.length + t, P.length + u);
      }
    }
  }
  const relevantVars = T => {
    const on = o => (T[o >>> 5] >>> (o & 31)) & 1;
    const out = new Set();
    for (let e = 0; e < edges.length; e += 4) {
      if (on(edges[e]) !== on(edges[e + 1])) { out.add(edges[e + 2]); if (edges[e + 3] >= 0) out.add(edges[e + 3]); }
    }
    return out;
  };
  const bs = () => new Uint32Array(words);
  const set = (b, o) => { b[o >>> 5] |= 1 << (o & 31); };

  // Literals: for pair i, 2i = first team wins, 2i+1 = second; then per team
  // (median only) 2P + 2t = beats the median, +1 = loses to it.
  const lits = [];
  P.forEach(([a, b], i) => {
    for (const [w, l] of [[a, b], [b, a]]) lits.push({ v: i, vars: [i], kind: "h2h", w: ids[w], l: ids[l], m: bs() });
  });
  if (median) for (let t = 0; t < n; t++) {
    for (const up of [true, false]) lits.push({ v: P.length + t, vars: [P.length + t], kind: "med", t: ids[t], up, m: bs() });
  }
  for (let o = 0; o < N; o++) {
    for (let i = 0; i < P.length; i++) set(lits[2 * i + outW[o][i]].m, o);
    if (median) for (let t = 0; t < n; t++) {
      set(lits[2 * P.length + 2 * t + (outA[o][t] ? 0 : 1)].m, o);
    }
  }

  const goals = [{ key: "seed1", k: 1 }];
  if (byeSlots > 1) goals.push({ key: "bye", k: byeSlots });
  goals.push({ key: "playoff", k: playoffTeams });

  // Per team, per goal: yes (guaranteed), possible (best PF case), pf conditions.
  const st = ids.map(() => Object.fromEntries(goals.map(g => [g.key, { yes: bs(), possible: bs(), pf: new Map() }])));
  const wins = {}, pts = {};
  const H = inp.h2h || {};
  const beat = new Array(n).fill(-1);
  const h2hFn = (a, b) => (H[a]?.[b] || 0) + (beat[idx.get(a)] === idx.get(b) ? 1 : 0);
  const useH2h = rules.tiebreak === "h2h";
  const W = new Array(n).fill(0), PT = new Array(n).fill(0);
  const seedSlow = (x, ahead) => {
    for (let y = 0; y < n; y++) pts[ids[y]] = PT[y];
    const { seeds } = playoffSeeds(ids, wins, pts, playoffTeams, rules, h2hFn, div);
    const p = seeds.indexOf(ids[x]);
    return p < 0 ? Infinity : p;
  };
  // Same order as helper's recordOrder()/playoffSeeds() without divisions, on
  // plain arrays (this runs hundreds of thousands of times in a median league).
  // H2H restarts after each team is placed (as recordOrder does), so a team's
  // place in its block is found by picking the block's teams off one at a time.
  const recRank = a => {
    let r = 0;
    const rem = [];
    for (let b = 0; b < n; b++) if (W[b] > W[a]) r++; else if (W[b] === W[a]) rem.push(b);
    if (!useH2h) { for (const b of rem) if (b !== a && PT[b] > PT[a]) r++; return r; }
    while (rem.length > 1) {
      let best = 0, bh = -1;
      for (let k = 0; k < rem.length; k++) {
        let h = 0;
        for (const c of rem) if (c !== rem[k]) h += h2hFn(ids[rem[k]], ids[c]);
        if (h > bh || (h === bh && PT[rem[k]] > PT[rem[best]])) { best = k; bh = h; }
      }
      if (rem[best] === a) return r;
      r++; rem.splice(best, 1);
    }
    return r;
  };
  const nSeeds = Math.min(playoffTeams, n);
  const seedFast = x => {
    const r = recRank(x);
    if (!pfSpot || nSeeds <= 1) return r < nSeeds ? r : Infinity;
    if (r < nSeeds - 1) return r;
    for (let y = 0; y < n; y++) if (y !== x && PT[y] > 0 && recRank(y) >= nSeeds - 1) return Infinity;
    return nSeeds - 1;
  };
  const seedOf = (x, ahead) => {
    for (let y = 0; y < n; y++) PT[y] = y === x ? 0 : (ahead[y] ? 1000 : -1000) + pf[y] * 1e-4;
    if (div || inp.slow) return seedSlow(x, ahead);
    const f = seedFast(x);
    if (inp.check && f !== seedSlow(x, ahead)) throw new Error("fast seed mismatch");
    return f;
  };

  for (let o = 0; o < N; o++) {
    const w = outW[o], ab = outA[o];
    beat.fill(-1);
    const won = new Array(n).fill(0);
    P.forEach(([a, b], i) => { const W = w[i] ? b : a, L = w[i] ? a : b; won[W] = 1; beat[W] = L; });
    for (let t = 0; t < n; t++) wins[ids[t]] = W[t] = base[t] + won[t] + (ab ? ab[t] : 0);
    // Under the PF spot: the record of the (N-1)th best team; anyone at or below
    // it can land in the pool that the last spot is decided on PF from.
    const poolCut = pfSpot ? ids.map(r => wins[r]).sort((a, b) => b - a)[Math.max(0, playoffTeams - 2)] : 0;

    for (let x = 0; x < n; x++) {
      // rel[y]: 1 = Y certainly behind X on PF, -1 = certainly ahead, 0 = depends.
      const rel = new Array(n).fill(0), D = [];
      for (let y = 0; y < n; y++) {
        if (y === x) continue;
        const below = (opp[x] === y && won[x]) || (ab && ab[x] && !ab[y]);
        const over  = (opp[x] === y && won[y]) || (ab && !ab[x] && ab[y]);
        if (pf[x] - pf[y] >= RC_SCEN_REACH) rel[y] = 1;          // too far to bridge
        else if (pf[y] - pf[x] >= RC_SCEN_REACH) rel[y] = -1;
        else if (below && pf[x] >= pf[y]) rel[y] = 1;
        else if (over && pf[y] >= pf[x]) rel[y] = -1;
        else D.push(y);
      }
      const best = rel.map(r => r === -1), worst = rel.map((r, y) => y !== x && r !== 1);
      const sBest = seedOf(x, best), sWorst = seedOf(x, worst);
      for (const g of goals) {
        const s = st[x][g.key];
        const gb = sBest < g.k, gw = sWorst < g.k;
        if (gb) set(s.possible, o);
        if (gw) { set(s.yes, o); continue; }
        if (!gb) continue;
        // Depends on PF. Only rivals who can meet X on PF matter: equal records
        // (the tiebreak), plus, under the PF spot, anyone who can end up in the
        // pool outside the top N-1 records.
        let R = D.filter(y => wins[ids[y]] === wins[ids[x]] || (pfSpot && wins[ids[y]] <= poolCut));
        R = R.sort((a, b) => Math.abs(pf[a] - pf[x]) - Math.abs(pf[b] - pf[x])).slice(0, 8);
        const inR = new Set(R);
        const restAhead = rel.map((r, y) => y !== x && (r === -1 || (r === 0 && !inR.has(y))));
        // Threshold m: every way up to m of R pass X still works. Passing never
        // helps X, so checking each subset of exactly size k is enough.
        let m = -1;
        const combos = (k, from, cur, fn) => {
          if (cur.length === k) return fn(cur);
          for (let i = from; i <= R.length - (k - cur.length); i++) if (!combos(k, i + 1, cur.concat(R[i]), fn)) return false;
          return true;
        };
        for (let k = 0; k <= R.length; k++) {
          const ok = combos(k, 0, [], sub => {
            const ahead = restAhead.slice();
            for (const y of sub) ahead[y] = true;
            return seedOf(x, ahead) < g.k;
          });
          if (!ok) break;
          m = k;
        }
        if (m < 0) continue;                      // no PF finish among R guarantees it
        if (m >= R.length) { set(s.yes, o); continue; }
        const key = `${R.map(y => ids[y]).sort((a, b) => String(a).localeCompare(String(b))).join(",")}|${m}`;
        if (!s.pf.has(key)) s.pf.set(key, { R: R.map(y => ids[y]), m, mask: bs() });
        set(s.pf.get(key).mask, o);
      }
    }
  }

  // ── Minimal combinations of results that put every outcome inside T.
  const any = b => { for (let i = 0; i < words; i++) if (b[i]) return true; return false; };
  const full = bs();
  for (let o = 0; o < N; o++) set(full, o);
  const isAll = b => { for (let i = 0; i < words; i++) if (b[i] !== full[i]) return false; return true; };
  const scratch = bs(), scratch2 = bs();
  const andInto = (a, b) => { for (let i = 0; i < words; i++) scratch2[i] = a[i] & b[i]; return scratch2; };
  const pop = b => { let c = 0; for (let i = 0; i < words; i++) { let v = b[i]; v -= (v >>> 1) & 0x55555555; v = (v & 0x33333333) + ((v >>> 2) & 0x33333333); c += (((v + (v >>> 4)) & 0x0F0F0F0F) * 0x01010101) >>> 24; } return c; };
  const inside = (a, T) => { for (let i = 0; i < words; i++) if (a[i] & ~T[i]) return false; return true; };
  const hits = (a, b) => { for (let i = 0; i < words; i++) if (a[i] & b[i]) return true; return false; };

  function covers(T, must, skip) {
    const rv = relevantVars(T);
    const usable = lits.map((_, j) => j).filter(j => lits[j].vars.some(v => rv.has(v)) && hits(lits[j].m, T));
    const masks = [];
    const found = [], keys = new Set(skip || []);
    const covered = bs();
    let frontier = [{ l: [], m: full }];
    if (inside(full, T) && (!must || any(must))) {   // the PF finish alone does it
      keys.add(""); found.push([]); masks.push(full); frontier = [];
      for (let i = 0; i < words; i++) covered[i] = full[i];
    }
    for (let size = 1; size <= RC_SCEN_MAX && frontier.length; size++) {
      const next = [];
      for (const f of frontier) {
        const last = f.l.length ? f.l[f.l.length - 1] : -1;
        for (const j of usable) {
          if (j <= last || f.l.some(i => lits[i].v === lits[j].v)) continue;
          const l = f.l.concat(j);
          if (l.some((_, k) => keys.has(l.filter((__, q) => q !== k).join(",")))) continue;
          const lm = lits[j].m;
          for (let i = 0; i < words; i++) scratch[i] = f.m[i] & lm[i];
          if (!any(scratch) || !hits(scratch, T) || (must && !hits(scratch, must))) continue;
          const m = scratch.slice();
          if (inside(m, T)) {
            keys.add(l.join(","));
            // Same outcomes as one already listed ("a loss + a median win" vs
            // "a loss + at least one win") — keep the first.
            if (masks.some(x => x.every((v, i) => v === m[i]))) continue;
            masks.push(m);
            found.push(l);
            for (let i = 0; i < words; i++) covered[i] |= m[i];
          } else next.push({ l, m });
        }
      }
      // Beam: in a 14-team median league there are ~100k three-result combinations
      // per answer; carry on only with the pairs that already decide the most.
      if (next.length > RC_SCEN_BEAM) {
        for (const f of next) f.q = pop(andInto(f.m, T)) / pop(f.m);
        next.sort((a, b) => b.q - a.q).length = RC_SCEN_BEAM;
      }
      frontier = next;
    }
    // A line implied by another one no longer than it says nothing new ("a win"
    // next to "at least one win").
    const keep = found.map((_, i) => !found.some((g, j) => j !== i && g.length <= found[i].length
      && inside(masks[i], masks[j]) && (j < i || !inside(masks[j], masks[i]))));
    const kept = found.filter((_, i) => keep[i]);
    found.length = 0; found.push(...kept);
    // "…or other combinations" when the short lists don't reach every way in.
    const target = must || T;
    let complete = true;
    for (let i = 0; i < words; i++) if (target[i] & ~covered[i]) { complete = false; break; }
    return { found, complete, keys };
  }

  // PF lines. Each outcome that comes down to PF needs X ahead of all but m of a
  // set R of rivals — and that set changes with every other game, which is how
  // "a win" used to split into five lines of "at least 1 of these". Instead, for
  // each combination of results, find the SMALLEST set S of rivals such that
  // "X finishes ahead of everyone in S" settles every outcome under it
  // (|R \ S| <= m each time). One plain condition per line, always enough on
  // its own; occasionally stricter than the bare minimum in a corner case.
  function pfLines(s, yesFound) {
    const pfs = [...s.pf.values()];
    const lines = [];
    if (!pfs.length) return lines;
    const pfAny = bs(), T = bs();
    for (const c of pfs) for (let i = 0; i < words; i++) pfAny[i] |= c.mask[i];
    for (let i = 0; i < words; i++) T[i] = s.yes[i] | pfAny[i];
    const maskOf = l => { const m = full.slice(); for (const j of l) for (let i = 0; i < words; i++) m[i] &= lits[j].m[i]; return m; };
    const yesMasks = yesFound.map(maskOf);
    // Not pruned with relevantVars(T): a result can leave T unchanged and still
    // make the PF condition cheaper ("D beats C" drops C from the tie).
    const usable = lits.map((_, j) => j).filter(j => hits(lits[j].m, pfAny));
    const minS = m => {
      const cs = pfs.filter(c => hits(c.mask, m));
      const cand = [...new Set(cs.flatMap(c => c.R))].sort((a, b) => Math.abs(pfOf0[a] - pfOf0[ids[x0]]) - Math.abs(pfOf0[b] - pfOf0[ids[x0]]));
      const ok = S => cs.every(c => c.R.filter(y => !S.includes(y)).length <= c.m);
      for (let k = 0; k <= Math.min(RC_SCEN_PF_MAX, cand.length); k++) {
        let hit = null;
        const pick = (from, cur) => {
          if (hit) return;
          if (cur.length === k) { if (ok(cur)) hit = cur.slice(); return; }
          for (let i = from; i <= cand.length - (k - cur.length); i++) pick(i + 1, cur.concat(cand[i]));
        };
        pick(0, []);
        if (hit) return hit;
      }
      return null;
    };
    const covered = bs();
    yesMasks.forEach(m => { for (let i = 0; i < words; i++) covered[i] |= m[i]; });
    let frontier = [{ l: [], m: full }];
    for (let size = 0; frontier.length; size++) {
      for (const f of frontier) {
        if (!inside(f.m, T) || !hits(f.m, pfAny)) continue;
        if (yesMasks.some(Y => inside(f.m, Y))) continue;
        const S = minS(f.m);
        if (!S || !S.length) continue;
        if (lines.some(o => inside(f.m, o.m) && o.pf.R.every(y => S.includes(y)))) continue;
        lines.push({ lits: f.l, m: f.m, pf: { R: S, m: 0 } });
        for (let i = 0; i < words; i++) covered[i] |= f.m[i];
      }
      if (size === RC_SCEN_MAX) break;
      const next = [];
      for (const f of frontier) {
        const last = f.l.length ? f.l[f.l.length - 1] : -1;
        for (const j of usable) {
          if (j <= last || f.l.some(i => lits[i].v === lits[j].v)) continue;
          const m = bs();
          for (let i = 0; i < words; i++) m[i] = f.m[i] & lits[j].m[i];
          if (!hits(m, pfAny)) continue;
          next.push({ l: f.l.concat(j), m });
        }
      }
      if (next.length > RC_SCEN_BEAM) {
        for (const f of next) f.q = pop(andInto(f.m, T)) / pop(f.m);
        next.sort((a, b) => b.q - a.q).length = RC_SCEN_BEAM;
      }
      frontier = next;
    }
    // Keep the simplest: fewest results, then fewest PF conditions.
    lines.sort((a, b) => a.lits.length + a.pf.R.length - b.lits.length - b.pf.R.length || a.lits.length - b.lits.length);
    // "…+ Mattrk23 beats Tlermageeler" only to drop one of an existing line's PF
    // conditions is a variant of that line, not a new way in: hide it.
    const plain = lines.filter((B, bi) => !lines.some((A, ai) => ai !== bi && A.lits.length < B.lits.length
      && A.lits.every(j => B.lits.includes(j)) && B.pf.R.every(y => A.pf.R.includes(y))));
    const shown = plain.slice(0, Math.max(2, RC_SCEN_SHOW - yesFound.length));
    let more = plain.length > shown.length;
    for (let i = 0; i < words && !more; i++) if (T[i] & ~covered[i]) more = true;
    shown.more = more;
    return shown;
  }

  const out = {};
  const pfOf0 = Object.fromEntries(teams.map(t => [t.rid, t.pf || 0]));
  let x0 = 0;
  teams.forEach((t, x) => {
    x0 = x;
    const res = {};
    for (const g of goals) {
      const s = st[x][g.key];
      if (isAll(s.yes)) { res[g.key] = { clinched: true }; continue; }
      if (!any(s.possible)) { res[g.key] = { out: true }; continue; }
      const yes = covers(s.yes);
      const cond = pfLines(s, yes.found);
      // Shortest first; among equals, the ones about this team's own game first.
      const own = l => l.filter(i => { const L = lits[i]; return L.w === t.rid || L.l === t.rid || L.t === t.rid; }).length;
      const rank = (a, b) => a.length - b.length || own(b) - own(a);
      const orderLits = l => l.slice().sort((a, b) => own([b]) - own([a]));
      res[g.key] = {
        yes: yes.found.sort(rank).map(l => ({ lits: orderLits(l) })),
        pf: cond.map(c => ({ ...c, lits: orderLits(c.lits) })),
        more: cond.more || !yes.complete || (!yes.found.length && !cond.length),
      };
    }
    out[t.rid] = res;
  });

  const pfOf = Object.fromEntries(teams.map(t => [t.rid, t.pf || 0]));
  return {
    goals: goals.map(g => g.key), byRid: out, lits, pfOf, median,
    opp: Object.fromEntries(ids.map((r, i) => [r, opp[i] >= 0 ? ids[opp[i]] : null])),
    outcomes: N,
  };
}

// Plain words for a scenario, from team `rid`'s point of view.
function rcScenLitText(sc, lit, rid, name) {
  if (lit.kind === "h2h") {
    if (lit.w === rid) return "a win";
    if (lit.l === rid) return "a loss";
    return `${name(lit.w)} beats ${name(lit.l)}`;
  }
  if (lit.t === rid) return lit.up ? "a median win" : "a median loss";
  return `${name(lit.t)} ${lit.up ? "beats" : "loses to"} the median`;
}
// "if X outscores Y by more than 10.0" when X trails Y on PF; "unless Y outscores
// X by 40.0+" when X leads (the same condition, said the way it reads).
function rcScenPfText(c, rid, pfOf, name) {
  const need = [], unless = [];
  for (const y of c.R) {
    const d = pfOf[rid] - pfOf[y];
    if (d > 0) unless.push({ y, d, t: `${name(y)} outscores ${name(rid)} by ${rcPts(d)}+` });
    else need.push({ y, d, t: d < 0 ? `${name(rid)} outscores ${name(y)} by ${rcPts(-d)}+` : `${name(rid)} outscores ${name(y)}` });
  }
  if (c.m > 0) {
    const parts = need.map(x => x.t).concat(unless.map(x => `${name(x.y)} doesn't outscore ${name(rid)} by ${rcPts(x.d)}+`));
    return `if at least ${c.R.length - c.m} of these: ${parts.join("; ")}`;
  }
  need.sort((a, b) => b.d - a.d);
  unless.sort((a, b) => a.d - b.d);
  const ifs = need.map((x, i) => i ? (x.d < 0 ? `${name(x.y)} by ${rcPts(-x.d)}+` : name(x.y)) : x.t);
  return [need.length ? `if ${ifs.length > 1 ? ifs.slice(0, -1).join(", ") + " and " + ifs.at(-1) : ifs[0]}` : "",
          unless.length ? `unless ${unless.map(x => x.t).join(" or ")}` : ""].filter(Boolean).join(", ");
}
// [{goal, label, clinched?, out?, lines: [text]}] for one team.
function rcScenLines(sc, rid, name, playoffTeams) {
  const res = sc.byRid[rid];
  const labels = { seed1: sc.goals.includes("bye") ? "The 1 seed" : "The 1 seed (bye)", bye: "A bye", playoff: "A playoff spot" };
  const order = sc.goals.slice();                         // best goal first
  const firstClinched = order.findIndex(g => res[g].clinched);
  const show = firstClinched < 0 ? order : order.slice(0, firstClinched + 1);
  return show.map(g => {
    const r = res[g];
    if (r.clinched) return { goal: g, label: labels[g], clinched: true, lines: [] };
    if (r.out) return { goal: g, label: labels[g], out: true, lines: [] };
    const txt = l => l.map(i => rcScenLitText(sc, sc.lits[i], rid, name)).join(" + ");
    const lines = r.yes.map(s => txt(s.lits))
      .concat(r.pf.map(s => `${s.lits.length ? txt(s.lits) : "any result"}, ${rcScenPfText(s.pf, rid, sc.pfOf, name)}`));
    return { goal: g, label: labels[g], lines: lines.slice(0, RC_SCEN_SHOW), more: r.more || lines.length > RC_SCEN_SHOW };
  });
}

// ── Playoff odds (pure apart from the engine globals) ───────────────────────

// simTeams: [{rosterId, wins, fpts, maxPf?}]. pidsByRid: {rid: [sleeperPid]}.
// projByWeek: {week: projection map}. Mirrors analyzer.html's sim inputs; when the
// projections are empty (avg < 20 pts) every team plays at its banked weekly
// average instead, and `fallback` says so.
function rcSimulate({ simTeams, pidsByRid, projByWeek, futureWeeks, matchupsByWeek, scoring,
                      rosterPositions, players, playoffTeams, median, avgPts, sims = RC_SIMS,
                      rules = RC_RULES_DEFAULT, h2h = {}, divisions = null }) {
  const muMap = {}, sigmaMap = {};
  for (const t of simTeams) {
    muMap[t.rosterId] = {}; sigmaMap[t.rosterId] = {};
    for (const w of futureWeeks) {
      const { mu, sigma } = optimalLineupAndSigma(pidsByRid[t.rosterId] || [], projByWeek[w] || {},
        scoring, rosterPositions, players);
      muMap[t.rosterId][w] = mu; sigmaMap[t.rosterId][w] = sigma;
    }
  }
  const avgMu = simTeams.reduce((s, t) => s + futureWeeks.reduce((a, w) => a + muMap[t.rosterId][w], 0), 0)
    / Math.max(1, simTeams.length * futureWeeks.length);
  const fallback = avgMu < 20;
  if (fallback) {
    for (const t of simTeams) {
      const mu = Math.max(60, Math.min(200, avgPts[t.rosterId] || 110));
      for (const w of futureWeeks) { muMap[t.rosterId][w] = mu; sigmaMap[t.rosterId][w] = Math.max(12, mu * 0.2); }
    }
  }
  const res = runSimulation(simTeams, matchupsByWeek, muMap, sigmaMap, futureWeeks, playoffTeams,
    { median, rules, h2h, division: rules.format === "div" ? divisions : null }, sims);
  return { ...res, fallback };
}

// ── Draft order (pure) ──────────────────────────────────────────────────────

// Playoff teams pick last, in reverse of their finish (champion last). Before the
// bracket is decided, finish = seed. Everyone else picks by Max PF, lowest first.
// finishOrder: rids of the playoff teams, best first. Returns [{slot, orig}].
function rcDraftSlots(teams, finishOrder) {
  const n = teams.length;
  const inPlayoffs = new Set(finishOrder);
  const rest = teams.filter(t => !inPlayoffs.has(t.rid))
    .sort((a, b) => (a.maxPf ?? a.pf) - (b.maxPf ?? b.pf) || a.pf - b.pf);
  const slots = rest.map((t, i) => ({ slot: i + 1, orig: t.rid }));
  finishOrder.forEach((rid, i) => slots.push({ slot: n - i, orig: rid }));
  return slots.sort((a, b) => a.slot - b.slot);
}

// Final placements out of Sleeper's winners_bracket ({p} games: winner takes p,
// loser p+1). Returns rids best first for the placements decided so far, then the
// remaining playoff teams by seed. Undecided bracket → seed order.
function rcPlayoffFinish(seedOrder, bracket) {
  const place = {};
  for (const g of bracket || []) {
    if (!g.p || g.w == null || g.l == null) continue;
    place[g.w] = g.p; place[g.l] = g.p + 1;
  }
  const seedIdx = Object.fromEntries(seedOrder.map((rid, i) => [rid, i]));
  return [...seedOrder].sort((a, b) =>
    (place[a] ?? 100 + seedIdx[a]) - (place[b] ?? 100 + seedIdx[b]));
}

// Who holds each pick of `season`: traded_picks rows (roster_id = original slot
// owner, owner_id = current holder) override "everyone holds their own".
function rcPickHolder(tradedPicks, season, round, origRid) {
  const tp = (tradedPicks || []).find(p => String(p.season) === String(season)
    && Number(p.round) === round && Number(p.roster_id) === Number(origRid));
  return tp ? Number(tp.owner_id) : Number(origRid);
}

// ── Model assembly (pure) ───────────────────────────────────────────────────

// Shared tail for both sources: records → statuses → odds → groups.
// base.teams: [{rid, owner, team, w, l, t, pf, maxPf, avgPts, standing}] in standings order.
function rcFinishModel(base, weekRows, sim) {
  const recs = rcRecords(base.teams.map(t => t.rid), weekRows);
  const gamesLeft = base.futureWeeks.length * (base.median ? 2 : 1);
  const rules = base.rules || RC_RULES_DEFAULT;
  const status = rcClinchStatus(base.teams, gamesLeft, base.playoffTeams, base.byeSlots,
    rules.format === "div" ? base.divisions || null : null, rules);
  // Final week: exact scenarios (PF and the schedule included) — they also settle
  // clinches and eliminations the conservative record-only test can't see.
  const scen = base.futureWeeks.length === 1 && base.finalPairs?.length
    ? rcScenarios({ teams: base.teams, pairs: base.finalPairs, median: base.median, playoffTeams: base.playoffTeams,
        byeSlots: base.byeSlots, rules, h2h: base.h2h, divisions: base.divisions }) : null;
  if (scen) {
    const byeKey = scen.goals.includes("bye") ? "bye" : "seed1";
    for (const t of base.teams) {
      const r = scen.byRid[t.rid], s = status[t.rid];
      if (r.playoff.clinched) s.playoff = true;
      if (r.playoff.out) s.eliminated = true;
      if (base.byeSlots > 0 && r[byeKey].clinched) s.bye = true;
    }
  }
  for (const t of base.teams) {
    Object.assign(t, recs[t.rid], status[t.rid]);
    t.odds = sim?.odds?.[t.rid] ?? null;
    t.byeOdds = sim?.bye?.[t.rid] ?? null;
    // The sim can't see a clinch/elimination it happened not to draw — the
    // deterministic answer wins where it exists.
    if (t.playoff) t.odds = 1;
    if (t.eliminated) t.odds = 0;
  }
  const seeded = base.teams.filter(t => t.standing <= base.playoffTeams);
  return {
    ...base,
    gamesLeft,
    scenarios: scen, scenWeek: scen ? base.futureWeeks[0] : null,
    oddsFallback: !!sim?.fallback,
    groups: {
      playoff: seeded,
      hunt: base.teams.filter(t => t.standing > base.playoffTeams && !t.eliminated),
      out: base.teams.filter(t => t.standing > base.playoffTeams && t.eliminated),
    },
  };
}

// Sleeper matchup rows → [[rosterA, rosterB]] (rows without a pair are byes).
function rcPairsFromRows(rows) {
  const g = {};
  for (const r of rows) if (r.matchup_id != null && r.roster_id != null) (g[r.matchup_id] = g[r.matchup_id] || []).push(r.roster_id);
  return Object.values(g).filter(p => p.length === 2);
}

// raw: {league, rosters, users, matchups:{week: rows}, projByWeek, tradedPicks, bracket, players}
function rcBuildSleeper(raw) {
  const { league, rosters, users } = raw;
  const st = league.settings || {};
  const median = st.league_average_match === 1;
  const regWeeks = Math.max(1, (st.playoff_week_start || 15) - 1);
  const playoffTeams = st.playoff_teams || Math.floor(rosters.length / 2);
  const userById = Object.fromEntries((users || []).map(u => [u.user_id, u]));
  const dec = (s, k) => (s?.[k] || 0) + (s?.[`${k}_decimal`] || 0) / 100;

  // Banked weeks = games inside the records (÷2 in a median league), never more
  // than Sleeper has scored — the analyzer's rule, so the odds match it.
  const banked = Math.min(regWeeks, Math.round(
    Math.max(0, ...rosters.map(r => (r.settings?.wins || 0) + (r.settings?.losses || 0) + (r.settings?.ties || 0)))
    / (median ? 2 : 1)));
  const weekRows = {}, futureWeeks = [];
  for (let w = 1; w <= regWeeks; w++) {
    const rows = raw.matchups[w] || [];
    const scored = rows.some(m => (m.points || 0) > 0);
    if (scored && w <= banked) weekRows[w] = rows.filter(m => m.roster_id != null)
      .map(m => ({ rid: m.roster_id, pts: m.points || 0, mid: m.matchup_id }));
    else futureWeeks.push(w);
  }

  const rules = raw.rules || RC_RULES_DEFAULT;
  const h2h = rcH2h(weekRows);
  const divisions = (st.divisions || 0) > 1 && rosters.every(r => r.settings?.division)
    ? Object.fromEntries(rosters.map(r => [r.roster_id, r.settings.division])) : null;
  const teamsRaw = rosters.map(r => {
    const s = r.settings || {}, u = userById[r.owner_id];
    const pf = dec(s, "fpts");
    const weeks = Object.values(weekRows).map(rows => rows.find(x => x.rid === r.roster_id)?.pts).filter(p => p != null);
    return {
      rid: r.roster_id,
      owner: u?.display_name || (r.owner_id ? `User ${r.owner_id}` : `Roster ${r.roster_id} (no owner)`),
      team: u?.metadata?.team_name || "",
      w: s.wins || 0, l: s.losses || 0, t: s.ties || 0,
      pf, maxPf: s.ppts ? dec(s, "ppts") : null,
      avgPts: weeks.length ? weeks.reduce((a, b) => a + b, 0) / weeks.length : null,
    };
  });
  const teams = rcOrderTeams(teamsRaw, playoffTeams, rules, h2h, divisions);

  const base = {
    source: "sleeper", teams, rules, divisions, h2h,
    finalPairs: futureWeeks.length === 1 ? rcPairsFromRows(raw.matchups[futureWeeks[0]] || []) : null, leagueName: league.name, season: league.season, status: league.status,
    lastWeek: banked, regWeeks, futureWeeks, playoffTeams, median,
    byeSlots: bracketByeSlots(playoffTeams), numTeams: rosters.length,
    dynasty: st.type === 2, bestBall: st.best_ball === 1,
  };

  let sim = null;
  if (futureWeeks.length && raw.projByWeek) {
    sim = rcSimulate({
      simTeams: teams.map(t => ({ rosterId: t.rid, wins: t.w, fpts: t.pf, maxPf: t.maxPf })),
      pidsByRid: Object.fromEntries(rosters.map(r => [r.roster_id, r.players || []])),
      projByWeek: raw.projByWeek, futureWeeks,
      matchupsByWeek: Object.fromEntries(futureWeeks.map(w => [w, raw.matchups[w] || []])),
      scoring: league.scoring_settings || {}, rosterPositions: league.roster_positions || [],
      players: raw.players || {}, playoffTeams, median,
      avgPts: Object.fromEntries(teams.map(t => [t.rid, t.avgPts])),
      sims: raw.sims, rules, h2h, divisions,
    });
  }
  const model = rcFinishModel(base, weekRows, sim);

  if (model.dynasty) {
    const seedOrder = model.groups.playoff.map(t => t.rid);
    const nextSeason = String(Number(league.season) + 1);
    const rounds = Math.max(1, st.draft_rounds || 4,
      ...(raw.tradedPicks || []).filter(p => String(p.season) === nextSeason).map(p => Number(p.round)));
    const byRid = Object.fromEntries(teams.map(t => [t.rid, t]));
    const slots = rcDraftSlots(teams, rcPlayoffFinish(seedOrder, raw.bracket));
    model.draft = {
      season: nextSeason, rounds,
      byRound: Array.from({ length: rounds }, (_, i) => slots.map(s => {
        const holder = rcPickHolder(raw.tradedPicks, nextSeason, i + 1, s.orig);
        return { slot: s.slot, orig: byRid[s.orig], holder: byRid[holder] || byRid[s.orig], traded: holder !== s.orig };
      })),
    };
  }
  return model;
}

// raw: {data (worker /api/espn/:key/recap/:season), projByWeek, players, ownerName(id)}
function rcBuildEspn(raw) {
  const d = raw.data;
  const sched = d.settings?.scheduleSettings || {};
  const regWeeks = sched.matchupPeriodCount || 14;
  const playoffTeams = sched.playoffTeamCount || Math.floor(d.teams.length / 2);
  const reg = (d.schedule || []).filter(m => m.matchupPeriodId <= regWeeks
    && (!m.playoffTierType || m.playoffTierType === "NONE"));

  // A week is banked once every one of its games is decided.
  const weekRows = {}, futureWeeks = [];
  for (let w = 1; w <= regWeeks; w++) {
    const games = reg.filter(m => m.matchupPeriodId === w);
    const done = games.length && games.every(m => m.winner && m.winner !== "UNDECIDED");
    if (!done) { futureWeeks.push(w); continue; }
    weekRows[w] = [];
    for (const m of games) {
      for (const side of [m.home, m.away]) {
        if (side) weekRows[w].push({ rid: side.teamId, pts: side.totalPoints || 0, mid: m.away ? m.id ?? `${w}_${m.home.teamId}` : null });
      }
    }
  }

  // Sleeper ids by name, so Sleeper projections can price ESPN rosters.
  const byName = {};
  for (const [pid, p] of Object.entries(raw.players || {})) {
    if (!["QB", "RB", "WR", "TE"].includes(p.position)) continue;
    const k = rcNameKey(p.full_name || `${p.first_name} ${p.last_name}`);
    if (!byName[k] || (p.team && !raw.players[byName[k]].team)) byName[k] = pid;
  }

  // The page's name map fills in as the archive loads, so a Recap opened before
  // that finishes gets back the raw SWID. Fall back to the season's own members,
  // named the way the archive names them (First Last, else ESPN display name).
  const cap = s => String(s || "").trim().toLowerCase().replace(/(^|[\s'-])\w/g, c => c.toUpperCase());
  const memberName = id => {
    const m = (d.members || []).find(x => x.id === id);
    return m ? `${cap(m.firstName)} ${cap(m.lastName)}`.trim() || m.displayName || null : null;
  };
  const ownerName = id => {
    const n = raw.ownerName ? raw.ownerName(id) : null;
    return n && n !== id ? n : memberName(id) || id;
  };
  const rules = raw.rules || RC_RULES_DEFAULT;
  const h2h = rcH2h(weekRows);
  const divisions = new Set(d.teams.map(t => t.divisionId)).size > 1
    ? Object.fromEntries(d.teams.map(t => [t.id, t.divisionId])) : null;
  const teamsRaw = d.teams.map(t => {
    const o = t.record?.overall || {};
    const weeks = Object.values(weekRows).map(rows => rows.find(x => x.rid === t.id)?.pts).filter(p => p != null);
    return {
      rid: t.id, owner: ownerName(t.primaryOwner), team: t.name || "",
      w: o.wins || 0, l: o.losses || 0, t: o.ties || 0,
      pf: o.pointsFor || weeks.reduce((a, b) => a + b, 0), maxPf: null, seed: t.playoffSeed,
      avgPts: weeks.length ? weeks.reduce((a, b) => a + b, 0) / weeks.length : null,
      pids: (t.roster || []).map(p => byName[rcNameKey(p.name)]).filter(Boolean),
    };
  });
  // Ordered by the page's playoff rules, not ESPN's playoffSeed — the toggles decide.
  const teams = rcOrderTeams(teamsRaw, playoffTeams, rules, h2h, divisions);

  const base = {
    source: "espn", teams, leagueName: raw.leagueName || "", season: d.seasonId,
    rules, divisions, h2h,
    finalPairs: futureWeeks.length === 1 ? reg.filter(m => m.matchupPeriodId === futureWeeks[0] && m.home && m.away)
      .map(m => [m.home.teamId, m.away.teamId]) : null,
    lastWeek: regWeeks - futureWeeks.length, regWeeks, futureWeeks, playoffTeams, median: false,
    byeSlots: bracketByeSlots(playoffTeams), numTeams: d.teams.length, dynasty: false,
  };

  let sim = null;
  if (futureWeeks.length && raw.projByWeek) {
    sim = rcSimulate({
      simTeams: teams.map(t => ({ rosterId: t.rid, wins: t.w, fpts: t.pf })),
      pidsByRid: Object.fromEntries(teams.map(t => [t.rid, t.pids])),
      projByWeek: raw.projByWeek, futureWeeks,
      matchupsByWeek: crEspnScheduleToMatchupsByWeek(reg, futureWeeks),
      scoring: crParseEspnScoring(d.settings).scoring,
      rosterPositions: espnRosterPositionsFromSlotCounts(d.settings?.rosterSettings?.lineupSlotCounts),
      players: raw.players || {}, playoffTeams, median: false,
      avgPts: Object.fromEntries(teams.map(t => [t.rid, t.avgPts])),
      sims: raw.sims, rules, h2h, divisions,
    });
  }
  const model = rcFinishModel(base, weekRows, sim);
  model.unmatched = d.teams.reduce((n, t) => n + (t.roster || []).filter(p =>
    [1, 2, 3, 4].includes(p.pos) && !byName[rcNameKey(p.name)]).length, 0);
  return model;
}

// ── Fetching ────────────────────────────────────────────────────────────────

async function rcProjections(season, weeks) {
  const maps = await Promise.all(weeks.map(w => rcJson(`/api/projections/${season}/${w}`).catch(() => ({}))));
  return Object.fromEntries(weeks.map((w, i) => [w, maps[i]]));
}

async function rcPlayers(opts) {
  const have = opts.players?.();
  if (have && Object.keys(have).length) return have;
  return rcJson("/api/players");
}

// The newest season that has actually started.
async function rcCurrentSleeperLeague(seasons) {
  for (const yr of Object.keys(seasons).sort().reverse()) {
    const league = await rcJson(`/api/league/${seasons[yr]}/info`).catch(() => null);
    if (league && !["pre_draft", "drafting"].includes(league.status)) return league;
  }
  return null;
}

async function rcLoadSleeper(opts) {
  const league = await rcCurrentSleeperLeague(opts.seasons);
  if (!league) throw new Error("No season has started yet.");
  const lid = league.league_id;
  const regWeeks = Math.max(1, (league.settings?.playoff_week_start || 15) - 1);
  const [rosters, users, tradedPicks, bracket, players, matchupList] = await Promise.all([
    rcJson(`/api/league/${lid}/rosters`),
    rcJson(`/api/league/${lid}/users`),
    league.settings?.type === 2 ? rcJson(`/api/league/${lid}/traded_picks`).catch(() => []) : [],
    rcJson(`/api/league/${lid}/winners_bracket`).catch(() => []),
    rcPlayers(opts),
    Promise.all(Array.from({ length: regWeeks }, (_, i) => rcJson(`/api/league/${lid}/matchups/${i + 1}`).catch(() => []))),
  ]);
  const matchups = Object.fromEntries(matchupList.map((m, i) => [i + 1, m || []]));
  const raw = { league, rosters, users, matchups, tradedPicks, bracket, players };
  // First pass finds the unplayed weeks; projections are fetched for just those.
  const pre = rcBuildSleeper({ ...raw, projByWeek: null });
  raw.projByWeek = pre.futureWeeks.length ? await rcProjections(league.season, pre.futureWeeks) : null;
  RC.last = { build: rcBuildSleeper, raw };
  return rcBuildSleeper({ ...raw, rules: RC.rules });
}

async function rcLoadEspn(opts) {
  const [data, players] = await Promise.all([
    rcJson(`/api/espn/${opts.espnKey}/recap/${opts.season}`),
    rcPlayers(opts),
  ]);
  const raw = { data, players, ownerName: opts.ownerName, leagueName: opts.leagueName };
  const pre = rcBuildEspn({ ...raw, projByWeek: null });
  raw.projByWeek = pre.futureWeeks.length ? await rcProjections(opts.season, pre.futureWeeks) : null;
  RC.last = { build: rcBuildEspn, raw };
  return rcBuildEspn({ ...raw, rules: RC.rules });
}

// ── Rendering ───────────────────────────────────────────────────────────────

function rcTag(t, m) {
  if (m.gamesLeft <= 0) return "";
  if (t.bye) return `<span class="rc-tag rc-tag-bye">Clinched bye</span>`;
  if (t.playoff) return `<span class="rc-tag rc-tag-in">Clinched playoff berth</span>`;
  return "";
}

function rcTeamTable(rows, m) {
  if (!rows.length) return `<p class="rc-empty">Nobody.</p>`;
  const body = rows.map(t => `<tr>
      <td class="rc-pos">${t.standing}</td>
      <td class="rc-owner"><span class="rc-owner-name">${rcEsc(t.owner)}</span>${rcTag(t, m)}
        ${t.team && t.team !== t.owner ? `<span class="rc-team">${rcEsc(t.team)}</span>` : ""}</td>
      ${m.median
        // Median league: the median game counts in the standings, so the record WITH it is
        // the record; head-to-head alone and all-play ride along in parentheses.
        ? `<td class="rc-rec">${rcRec(t.withMed)} <span class="rc-rec-sub">(${rcRec(t.h2h)} w/o median · ${rcRec(t.ap)} all-play)</span></td>`
        : `<td>${rcRec(t.h2h)}</td><td>${rcRec(t.withMed)}</td><td>${rcRec(t.ap)}</td>`}
      <td>${rcPts(t.pf)}</td>
      <td class="rc-odds">${rcPct(t.odds, t)}</td>
    </tr>`).join("");
  return `<div class="standings-wrap"><table class="standings-table rc-table">
    <thead><tr><th>#</th><th>Owner</th>${m.median
      ? `<th title="Head-to-head plus the weekly game against the league median — what the standings count. In parentheses: head-to-head only, and all-play (every team, every week)">Record</th>`
      : `<th>Record</th><th title="Head-to-head plus a game against the league median each week (doesn't count in this league)">w/ Median</th>
      <th title="Record if you played every team every week">All-Play</th>`}<th>PF</th><th>Playoff %</th></tr></thead>
    <tbody>${body}</tbody></table></div>`;
}

function rcDraftHtml(m) {
  const d = m.draft;
  const rnd = Math.min(RC.round, d.rounds);
  const pills = d.rounds > 1 ? `<div class="year-pills rc-round-pills">${Array.from({ length: d.rounds }, (_, i) =>
    `<button class="year-pill${i + 1 === rnd ? " active" : ""}" onclick="rcSetRound(${i + 1})">Round ${i + 1}</button>`).join("")}</div>` : "";
  const rows = d.byRound[rnd - 1].map(p => `<tr>
      <td class="rc-pos">${rnd}.${String(p.slot).padStart(2, "0")}</td>
      <td class="rc-owner"><span class="rc-owner-name">${rcEsc(p.holder.owner)}</span>${p.traded
        ? `<span class="rc-via">via ${rcEsc(p.orig.owner)}</span>` : ""}</td>
      <td>${rcPts(p.orig.maxPf ?? p.orig.pf)}${p.orig.maxPf == null ? "*" : ""}</td>
    </tr>`).join("");
  return `${pills}<div class="standings-wrap"><table class="standings-table rc-table">
    <thead><tr><th>Pick</th><th>Owner</th><th title="Max PF of the team the pick originally belonged to">Max PF (orig. owner)</th></tr></thead>
    <tbody>${rows}</tbody></table></div>
    <p class="rc-note">Playoff teams pick last in reverse order of finish${m.status === "complete" ? "" : " (current seed until the bracket is decided)"};
      everyone else by Max PF, lowest first.${d.byRound.some(r => r.some(p => p.orig.maxPf == null)) ? " * Max PF not available yet — points for shown." : ""}</p>`;
}

function rcHtml(m) {
  const left = m.futureWeeks.length;
  const sub = [
    left ? `Through week ${m.lastWeek} · ${left} week${left === 1 ? "" : "s"} left in the regular season`
         : `Regular season complete (${m.regWeeks} weeks)`,
    rcRulesText(m),
    m.median ? "Median league — two games a week" : "",
  ].filter(Boolean).join(" · ");
  const section = (title, html) => `<div class="rc-section"><h3 class="rc-h">${title}</h3>${html}</div>`;
  return `
    <div class="rc-head">
      <div>
        <div class="rc-title">${rcEsc(m.season)} Week ${m.lastWeek} Recap</div>
        <div class="rc-sub">${rcEsc(sub)}</div>
      </div>
      <div class="rc-actions">
        <button class="lookup-btn rc-btn" onclick="rcCopy()">⧉ Copy recap</button>
        ${m.scenarios && rcScenRows(m).live.length ? `<button class="lookup-btn rc-btn" onclick="rcCopy('scen')">⧉ Copy What It Takes</button>` : ""}
        <button class="lookup-btn rc-btn" onclick="rcGenerate(true)">↻ Regenerate</button>
      </div>
    </div>
    ${rcRulesHtml(m)}
    ${section("🏆 Playoff Picture", rcTeamTable(m.groups.playoff, m))}
    ${section("🔥 Still in the Hunt", rcTeamTable(m.groups.hunt, m))}
    ${section("💀 Eliminated", rcTeamTable(m.groups.out, m))}
    ${m.scenarios ? section(`🧮 Week ${m.scenWeek}: What It Takes`, rcScenHtml(m)) : ""}
    ${m.draft ? section(`📋 Projected ${rcEsc(m.draft.season)} Draft Order`, rcDraftHtml(m)) : ""}
    <p class="rc-note">Playoff % — ${RC_SIMS.toLocaleString()} simulations of the remaining schedule from each team's
      current record, using ${m.oddsFallback ? "each team's average score so far (weekly projections weren't available)"
      : "Sleeper's weekly projections for each roster's best lineup, scored with this league's settings"} — the same
      engine as helper.ffhistorian.com. Clinched / eliminated are mathematical: a team that could still tie on record counts as able to pass you.
      ${m.unmatched ? `${m.unmatched} rostered ESPN player${m.unmatched === 1 ? "" : "s"} couldn't be matched to a projection.` : ""}</p>`;
}

// Teams in standings order with something still to clinch; the rest in one line.
function rcScenRows(m) {
  const sc = m.scenarios;
  const byRid = Object.fromEntries(m.teams.map(t => [t.rid, t]));
  const name = rid => byRid[rid]?.owner || String(rid);
  const live = [], settled = [];
  for (const t of m.teams) {
    const g = rcScenLines(sc, t.rid, name, m.playoffTeams);
    if (g.some(x => !x.clinched && !x.out)) live.push({ t, g });
    else settled.push({ t, g });
  }
  return { live, settled, name };
}
function rcScenSettledText(g) {
  const c = g.find(x => x.clinched);
  return c ? `${c.label.replace(/^The /, "the ").replace(/^A /, "a ")} locked` : "eliminated";
}
function rcScenHtml(m) {
  const sc = m.scenarios;
  const { live, settled, name } = rcScenRows(m);
  const goalHtml = x => x.clinched ? `<div class="rc-sc-goal"><span class="rc-sc-lbl">${x.label}</span><span class="rc-tag rc-tag-in">Clinched</span></div>`
    : x.out ? `<div class="rc-sc-goal rc-sc-out"><span class="rc-sc-lbl">${x.label}</span><span>Out of reach</span></div>`
    : `<div class="rc-sc-goal"><span class="rc-sc-lbl">${x.label}</span><ul class="rc-sc-list">${
        x.lines.map((l, i) => `<li>${i ? "<em>or</em> " : ""}${rcEsc(l)}</li>`).join("")}${
        x.more ? `<li class="rc-sc-more">${x.lines.length ? "<em>or</em> other combinations" : "Needs four or more results to go their way"}</li>` : ""}</ul></div>`;
  const cards = live.map(({ t, g }) => {
    const o = sc.opp[t.rid];
    return `<div class="rc-sc-card">
      <div class="rc-sc-head"><span class="rc-owner-name">${t.standing}. ${rcEsc(t.owner)}</span>
        <span class="rc-sc-meta">${rcRec(m.median ? t.withMed : t.h2h)} · ${rcPts(t.pf)} PF${o != null ? ` · vs ${rcEsc(name(o))}` : " · no game"}</span></div>
      ${g.filter(x => !x.out || x.goal === "playoff").map(goalHtml).join("")}
    </div>`;
  }).join("");
  const rest = settled.length ? `<p class="rc-note">Nothing left to decide: ${settled.map(({ t, g }) =>
    `${rcEsc(t.owner)} (${rcScenSettledText(g)})`).join(" · ")}.</p>` : "";
  return `<div class="rc-sc-grid">${cards || `<p class="rc-empty">Every spot is already decided.</p>`}</div>${rest}
    <p class="rc-note">Each line is enough on its own. Every result of week ${m.scenWeek}'s real matchups${m.median ? " and the median games" : ""}
      was played out (${sc.outcomes.toLocaleString()} combinations) under the rules above; where records end level, the PF line
      says the points margin that decides it. Ties aren't counted.</p>`;
}

function rcRulesHtml(m) {
  const r = m.rules || RC_RULES_DEFAULT;
  const pill = (key, v, label, title) => `<button class="year-pill${r[key] === v ? " active" : ""}" onclick="rcSetRule('${key}','${v}')" title="${rcEsc(title)}">${label}</button>`;
  const row = (label, pills) => `<div class="rc-rule-row"><span class="rc-rule-lbl">${label}</span><div class="year-pills">${pills}</div></div>`;
  return `<div class="rc-rules">
    ${row("Tiebreaker", pill("tiebreak", "pf", "Points For", "Equal records split on points for")
      + pill("tiebreak", "h2h", "H2H, then PF", "Head-to-head wins among the tied teams, then points for"))}
    ${row("Playoff spots", pill("format", "top", `Top ${m.playoffTeams} Records`, "The best records")
      + pill("format", "div", "Division Winners + Records", "Every division winner, then the best remaining records")
      + pill("format", "pf", `Top ${m.playoffTeams - 1} + Most PF`, "The best records, then the most points for among everyone left"))}
    ${r.format === "div" ? (m.divisions
      ? row("Division winners", pill("divSeed", "top", "Top Seeds", "Division winners take the top seeds (and any byes), whatever their record")
        + pill("divSeed", "record", "Just Get In", "Division winners are guaranteed a spot, but every team is seeded by record"))
      : `<p class="rc-note" style="margin-top:0">This league has no divisions — the best records get in.</p>`) : ""}
  </div>`;
}

// Re-seed and re-simulate from the data already loaded — no refetch.
function rcSetRule(key, val) {
  if (!RC.rules || RC.rules[key] === val || RC.loading) return;
  RC.rules = { ...RC.rules, [key]: val };
  try { localStorage.setItem(rcRulesKey(), JSON.stringify(RC.rules)); } catch {}
  if (!RC.last) return rcGenerate(true);
  RC.loading = true;
  rcRoot().innerHTML = `<div class="loading"><div class="spinner"></div><br/>Re-seeding and re-simulating…</div>`;
  setTimeout(() => {
    try {
      RC.model = RC.last.build({ ...RC.last.raw, rules: RC.rules });
      rcRoot().innerHTML = rcHtml(RC.model);
    } catch (e) {
      console.error("[Recap]", e);
      rcRoot().innerHTML = `<div class="error-msg">Couldn't build the recap: ${rcEsc(e.message)}</div>`;
    } finally { RC.loading = false; }
  }, 30);
}

// What It Takes as data, shared by the plain-text and the formatted copy.
// [{owner, goals: [{label, text} | {label, ways: [..]}]}]
function rcScenCopyRows(m) {
  return rcScenRows(m).live.map(({ t, g }) => ({
    owner: t.owner,
    goals: g.flatMap(x => {
      if (x.clinched) return [{ label: x.label, text: "✅ clinched" }];
      if (x.out) return x.goal === "playoff" ? [{ label: x.label, text: "❌ out of reach" }] : [];
      if (!x.lines.length) return [{ label: x.label, text: "needs four or more results to go their way" }];
      if (x.lines.length === 1 && !x.more) return [{ label: x.label, text: x.lines[0] }];
      return [{ label: x.label, ways: x.lines.concat(x.more ? ["…or other combinations"] : []) }];
    }),
  }));
}
// The same, as HTML for apps that take formatted paste (Docs, email, Notes).
function rcScenCopyHtml(m) {
  const e = rcEsc;
  const body = rcScenCopyRows(m).map(({ owner, goals }) => `<p><b>${e(owner)}</b></p><ul>${goals.map(x =>
    x.text != null ? `<li><b>${e(x.label)}:</b> ${e(x.text)}</li>`
      : `<li><b>${e(x.label)}</b>, any of:<ul>${x.ways.map(w => `<li>${e(w)}</li>`).join("")}</ul></li>`).join("")}</ul>`).join("");
  return `<p><b>🧮 Week ${m.scenWeek}: What It Takes</b></p>${body}`;
}
// part: "recap" (standings + draft order) or "scen" (the What It Takes block on
// its own — no title, since it's posted after the recap in the same thread).
function rcText(m, part = "recap") {
  const rec = t => m.median
    ? `${rcRec(t.withMed)} (w/o med ${rcRec(t.h2h)}, AP ${rcRec(t.ap)})`
    : `${rcRec(t.h2h)} (w/ med ${rcRec(t.withMed)}, AP ${rcRec(t.ap)})`;
  const line = t => `${t.standing}. ${t.owner} — ${rec(t)} · ${rcPts(t.pf)} PF · ${rcPct(t.odds, t)}`
    + (m.gamesLeft > 0 && t.bye ? " · CLINCHED BYE" : m.gamesLeft > 0 && t.playoff ? " · CLINCHED" : "");
  const block = (title, rows) => rows.length ? [`${title}`, ...rows.map(line), ""] : [];
  const title = `${m.leagueName ? m.leagueName + " — " : ""}${m.season} Week ${m.lastWeek} Recap`;
  const out = part === "scen" ? [] : [
    title, rcRulesText(m), "",
    ...block("🏆 PLAYOFF PICTURE", m.groups.playoff),
    ...block("🔥 STILL IN THE HUNT", m.groups.hunt),
    ...block("💀 ELIMINATED", m.groups.out),
  ];
  if (m.scenarios && part === "scen") {
    out.push(`🧮 WEEK ${m.scenWeek}: WHAT IT TAKES`, "");
    const { live } = rcScenRows(m);
    for (const { owner, goals } of rcScenCopyRows(m)) {
      out.push(owner);
      for (const x of goals) {
        if (x.text != null) out.push(`• ${x.label}: ${x.text}`);
        else { out.push(`• ${x.label}, any of:`); x.ways.forEach(w => out.push(`    ◦ ${w}`)); }
      }
      out.push("");
    }
  }
  if (m.draft && part !== "scen") {
    out.push(`📋 PROJECTED ${m.draft.season} DRAFT ORDER (Round 1)`);
    for (const p of m.draft.byRound[0]) {
      out.push(`1.${String(p.slot).padStart(2, "0")} ${p.holder.owner}${p.traded ? ` (via ${p.orig.owner})` : ""} — ${rcPts(p.orig.maxPf ?? p.orig.pf)} Max PF`);
    }
  }
  return out.join("\n").trim();
}

// ── Page entry points ───────────────────────────────────────────────────────

function rcRoot() { return document.getElementById("recapContent"); }

// The recap's own styles, injected once so every league page shares one copy.
// Everything else (tables, buttons, pills, loading/error states) is the page's own.
const RC_CSS = `
  .rc-head { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; flex-wrap: wrap; margin-bottom: 24px; }
  .rc-title { font-family: var(--font-head), serif; font-weight: 700; font-size: 1.5rem; color: var(--brown-dark); }
  .rc-sub { font-family: var(--font-body), serif; font-size: 1rem; color: var(--brown-light); margin-top: 2px; }
  .rc-actions { display: flex; gap: 8px; flex-wrap: wrap; }
  .rc-actions .lookup-btn { margin-top: 0; padding: 8px 14px; }
  .rc-section { margin-bottom: 32px; }
  .rc-h { font-family: var(--font-display), serif; font-size: 0.8rem; letter-spacing: 0.15em; text-transform: uppercase; color: var(--brown-dark); margin-bottom: 10px; }
  .rc-table th { cursor: default; }
  .rc-table th:hover { color: var(--gold-light); }
  .rc-table th:nth-child(2), .rc-table td.rc-owner { text-align: left !important; }
  .standings-table td.rc-pos { min-width: 0; width: 52px; font-family: var(--font-display), serif; font-size: 0.75rem; color: var(--gold-light); }
  .standings-table td.rc-owner { min-width: 170px; max-width: 280px; white-space: normal; }
  .rc-owner-name { font-family: var(--font-head), serif; font-weight: 700; color: var(--cream); }
  .rc-rec-sub { font-size: 0.82em; opacity: 0.65; white-space: nowrap; }
  .rc-team, .rc-via { display: block; font-size: 0.82rem; color: var(--parchment); opacity: 0.6; font-style: italic; }
  .rc-via { opacity: 0.85; color: var(--gold-light); }
  .rc-odds { color: var(--gold-light) !important; font-weight: 600; }
  .rc-tag { display: inline-block; margin-left: 8px; padding: 1px 7px; border-radius: 10px; font-family: var(--font-body), serif; font-size: 0.72rem; font-weight: 700; vertical-align: middle; white-space: nowrap; }
  .rc-tag-bye { background: var(--gold); color: var(--brown-dark); }
  .rc-tag-in  { background: var(--green-light); color: var(--cream); }
  .rc-empty { font-family: var(--font-head), serif; font-style: italic; color: var(--brown-light); }
  .rc-round-pills { margin-bottom: 12px; }
  .rc-rules { display: flex; flex-direction: column; gap: 8px; margin: -8px 0 24px; }
  .rc-rule-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .rc-rule-row .year-pills { margin: 0; flex-wrap: wrap; }
  .rc-rule-lbl { font-family: var(--font-display), serif; font-size: 0.7rem; letter-spacing: 0.12em; text-transform: uppercase; color: var(--brown-light); min-width: 120px; }
  .rc-sc-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 12px; }
  .rc-sc-card { background: var(--card); border: 1px solid var(--edge); border-radius: 10px; padding: 12px 14px; color: var(--card-text); }
  .rc-sc-head { display: flex; flex-direction: column; gap: 2px; margin-bottom: 8px; }
  .rc-sc-card .rc-owner-name { color: var(--card-text); }
  .rc-sc-meta { font-size: 0.82rem; color: var(--card-muted); }
  .rc-sc-goal { margin-top: 6px; font-size: 0.88rem; }
  .rc-sc-goal .rc-tag { margin-left: 0; }
  .rc-sc-lbl { display: block; font-family: var(--font-display), serif; font-size: 0.66rem; letter-spacing: 0.12em; text-transform: uppercase; color: var(--card-gold); margin-bottom: 2px; }
  .rc-sc-out { color: var(--card-muted); }
  .rc-sc-list { margin: 0; padding-left: 16px; }
  .rc-sc-list li { margin: 1px 0; }
  .rc-sc-list em { color: var(--card-muted); font-style: italic; }
  .rc-sc-more { color: var(--card-muted); }
  .rc-note { margin-top: 10px; font-family: var(--font-body), serif; font-size: 0.85rem; font-style: italic; color: var(--brown-light); }
  @media (max-width: 600px) {
    .standings-table td.rc-pos { width: 34px; }
    .standings-table td.rc-rec { white-space: normal; }
    .rc-rec-sub { display: block; white-space: normal; }
    .standings-table td.rc-owner { min-width: 120px; }
    .rc-tag { margin-left: 0; margin-top: 2px; }
  }
`;
function rcInjectCss() {
  if (document.getElementById("rc-css")) return;
  const s = document.createElement("style");
  s.id = "rc-css"; s.textContent = RC_CSS;
  document.head.appendChild(s);
}

function rcOpen(opts) {
  rcInjectCss();
  if (!RC.rules) RC.rules = rcLoadRules(opts.rules);
  RC.opts = opts;
  if (!RC.model && !RC.loading) rcGenerate(false);
}

async function rcGenerate(force) {
  if (RC.loading) return;
  if (force) RC.model = null;
  RC.loading = true;
  rcRoot().innerHTML = `<div class="loading"><div class="spinner"></div><br/>Simulating the rest of the season…</div>`;
  try {
    await rcLoadEngine();
    RC.model = RC.opts.espnKey ? await rcLoadEspn(RC.opts) : await rcLoadSleeper(RC.opts);
    rcRoot().innerHTML = rcHtml(RC.model);
  } catch (e) {
    console.error("[Recap]", e);
    rcRoot().innerHTML = `<div class="error-msg">Couldn't build the recap: ${rcEsc(e.message)}</div>`;
  } finally {
    RC.loading = false;
  }
}

function rcSetRound(r) {
  RC.round = r;
  if (RC.model) rcRoot().innerHTML = rcHtml(RC.model);
}

async function rcCopy(part = "recap") {
  if (!RC.model) return;
  const text = rcText(RC.model, part);
  try {
    // What It Takes goes on the clipboard twice: formatted (bold, bullets) for
    // apps that take it, plain text with • / ◦ bullets for everywhere else.
    if (part === "scen" && typeof ClipboardItem === "function") {
      await navigator.clipboard.write([new ClipboardItem({
        "text/plain": new Blob([text], { type: "text/plain" }),
        "text/html": new Blob([rcScenCopyHtml(RC.model)], { type: "text/html" }),
      })]);
    } else await navigator.clipboard.writeText(text);
    if (typeof showToast === "function") showToast(part === "scen" ? "What It Takes copied" : "Recap copied");
  } catch {
    window.prompt("Copy the recap:", text);
  }
}

if (typeof module !== "undefined") {
  module.exports = { rcScenarios, rcScenLines, rcPairsFromRows, rcRecords, rcClinchStatus, rcH2h, rcOrderTeams, rcRulesText, rcDraftSlots, rcPlayoffFinish, rcPickHolder,
                     rcBuildSleeper, rcBuildEspn, rcText, rcHtml, rcNameKey };
}
