// Final-week clinch scenarios (pages/recap.js → rcScenarios).
// Run: node --test tests/*.test.js   (needs the sleeper-helper repo beside this one for the engine)
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs"), path = require("path"), vm = require("vm");

const HELPER = path.join(__dirname, "../../sleeper-helper/pages");
const have = fs.existsSync(path.join(HELPER, "league-engine.js"));

function load() {
  const stub = { addEventListener() {}, getElementById: () => null };
  const ctx = { window: stub, document: stub, addEventListener() {}, console, Math, module: { exports: {} },
                localStorage: { getItem: () => null } };
  vm.createContext(ctx);
  for (const f of ["shared-utils.js", "league-engine.js", "league-scenarios.js"]) vm.runInContext(fs.readFileSync(path.join(HELPER, f), "utf8"), ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../pages/recap.js"), "utf8") + ";this.X = module.exports", ctx);
  return ctx.X;
}

// A 3-0 (300 PF), B 2-1 (290), C 2-1 (250), D 0-3; week: A v B, C v D; top 2 get in.
const TEAMS = [
  { rid: 1, owner: "A", w: 3, t: 0, pf: 300 }, { rid: 2, owner: "B", w: 2, t: 0, pf: 290 },
  { rid: 3, owner: "C", w: 2, t: 0, pf: 250 }, { rid: 4, owner: "D", w: 0, t: 0, pf: 100 },
];
const name = r => TEAMS.find(t => t.rid === r).owner;

test("worked 4-team example", { skip: !have && "sleeper-helper not beside this repo" }, () => {
  const X = load();
  const sc = X.rcScenarios({ teams: TEAMS, pairs: [[1, 2], [3, 4]], median: false, playoffTeams: 2, byeSlots: 0 });
  const lines = rid => Object.fromEntries(X.rcScenLines(sc, rid, name, 2).map(g => [g.goal, g]));
  const a = lines(1);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(a.seed1.lines)), ["a win",
    "any result, unless B outscores A by 10.0+ or C outscores A by 50.0+"]);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(a.playoff.lines.slice(0, 2))), ["a win", "D beats C"]);
  // B: a loss and a C win leave B 2-2 behind A and C — only a win or a C loss gets B in.
  assert.ok(lines(2).playoff.lines.includes("a win + D beats C"));
  assert.ok(lines(4).playoff.out);
});

test("median league: results stay binary (H2H, median)", { skip: !have && "sleeper-helper not beside this repo" }, () => {
  const X = load();
  const sc = X.rcScenarios({ teams: TEAMS, pairs: [[1, 2], [3, 4]], median: true, playoffTeams: 2, byeSlots: 0 });
  const all = TEAMS.flatMap(t => X.rcScenLines(sc, t.rid, name, 2).flatMap(g => g.lines || []));
  assert.ok(all.length);
  assert.ok(all.every(l => !/2-0|0-2|at least one/.test(l)), all.join("\n"));
});

test("a 200+ PF gap counts as settled", { skip: !have && "sleeper-helper not beside this repo" }, () => {
  const X = load();
  // B trails A by 210: a B win ties the records, but A keeps the 1 seed on PF.
  const teams = [{ rid: 1, owner: "A", w: 3, t: 0, pf: 500 }, { rid: 2, owner: "B", w: 2, t: 0, pf: 290 },
                 { rid: 3, owner: "C", w: 1, t: 0, pf: 250 }, { rid: 4, owner: "D", w: 0, t: 0, pf: 100 }];
  const sc = X.rcScenarios({ teams, pairs: [[1, 2], [3, 4]], median: false, playoffTeams: 2, byeSlots: 0 });
  assert.ok(sc.byRid[1].seed1.clinched);
  assert.ok(sc.byRid[2].seed1.out);
});

test("fast seeding matches helper's playoffSeeds", { skip: !have && "sleeper-helper not beside this repo" }, () => {
  const X = load();
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let it = 0; it < 40; it++) {
    const n = [6, 8, 10][it % 3], teams = [];
    for (let i = 1; i <= n; i++) teams.push({ rid: i, owner: "T" + i, w: Math.floor(rnd() * 6) + 3, t: 0, pf: 1000 + Math.round(rnd() * 300) });
    const ids = teams.map(t => t.rid).sort(() => rnd() - 0.5), pairs = [];
    for (let i = 0; i < n; i += 2) pairs.push([ids[i], ids[i + 1]]);
    const h2h = {};
    for (const a of ids) for (const b of ids) if (a < b && rnd() < 0.5) (h2h[a] = h2h[a] || {})[b] = 1;
    const inp = { teams, pairs, median: it % 4 < 2, playoffTeams: n / 2, byeSlots: n > 6 ? 2 : 0, h2h,
      rules: { tiebreak: it % 2 ? "h2h" : "pf", format: ["top", "pf"][(it >> 1) % 2], divSeed: "top" } };
    assert.strictEqual(JSON.stringify(X.rcScenarios({ ...inp, check: true }).byRid),
                           JSON.stringify(X.rcScenarios({ ...inp, slow: true }).byRid));
  }
});

test("H2H tiebreak counts the final week's own game", { skip: !have && "sleeper-helper not beside this repo" }, () => {
  const X = load();
  // A 3-0 vs B 2-1 this week, no earlier meetings. If B wins, B is 3-1 with the
  // only win inside any tied group (over A, this week) — the 1 seed, PF aside.
  const h2hRules = { tiebreak: "h2h", format: "top", divSeed: "top" };
  const sc = X.rcScenarios({ teams: TEAMS, pairs: [[1, 2], [3, 4]], median: false, playoffTeams: 2, byeSlots: 0, rules: h2hRules, h2h: {} });
  const b = X.rcScenLines(sc, 2, name, 2).find(g => g.goal === "seed1");
  assert.strictEqual(b.lines[0], "a win");
  // With PF as the tiebreak a win isn't enough on its own (B trails A by 10).
  const sp = X.rcScenarios({ teams: TEAMS, pairs: [[1, 2], [3, 4]], median: false, playoffTeams: 2, byeSlots: 0 });
  assert.ok(!X.rcScenLines(sp, 2, name, 2).find(g => g.goal === "seed1").lines.includes("a win"));
});

test("H2H tiebreak uses earlier meetings", { skip: !have && "sleeper-helper not beside this repo" }, () => {
  const X = load();
  // C beat B earlier in the season. If A beats B, C is in either way: a C win
  // makes it 3-1, a C loss ties B at 2-2 and C owns the head-to-head — even
  // though B leads on PF by 40.
  const sc = X.rcScenarios({ teams: TEAMS, pairs: [[1, 2], [3, 4]], median: false, playoffTeams: 2, byeSlots: 0,
    rules: { tiebreak: "h2h", format: "top", divSeed: "top" }, h2h: { 3: { 2: 1 } } });
  const c = X.rcScenLines(sc, 3, name, 2).find(g => g.goal === "playoff");
  assert.ok(c.lines.includes("A beats B"), c.lines.join(" | "));
  const sp = X.rcScenarios({ teams: TEAMS, pairs: [[1, 2], [3, 4]], median: false, playoffTeams: 2, byeSlots: 0 });
  assert.ok(!X.rcScenLines(sp, 3, name, 2).find(g => g.goal === "playoff").lines.includes("A beats B"));
});

test("weekly high scorers: top score per banked week, ties listed, @ only for Sleeper", { skip: !have && "sleeper-helper not beside this repo" }, () => {
  const X = load();
  const teams = [{ rid: 1, owner: "alice" }, { rid: 2, owner: "bob" }, { rid: 3, owner: "cy" }];
  const weekRows = {
    2: [{ rid: 1, pts: 100 }, { rid: 2, pts: 140.5 }, { rid: 3, pts: 90 }],
    1: [{ rid: 1, pts: 120.25 }, { rid: 2, pts: 120.25 }, { rid: 3, pts: 80 }],
  };
  const m = { source: "sleeper", teams, weekRows };
  assert.strictEqual(X.rcHighText(m), "Weekly High Scorers\n\n1. @alice & @bob 120.25\n2. @bob 140.50");
  assert.strictEqual(X.rcHighText({ ...m, source: "espn" }), "Weekly High Scorers\n\n1. alice & bob 120.25\n2. bob 140.50");
});
