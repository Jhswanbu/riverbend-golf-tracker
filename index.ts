// groupme-bot: the B Group GroupMe chat as an interface to the Riverbend
// apps. GroupMe POSTs every message in the group to this function's
// callback URL; the bot (1) auto-sets-up the round from a captain-format
// setup message, (2) reads scorecard photos and enters verified rows,
// replying with totals/standing/settlement, (3) accepts correction
// strings, and (4) answers audit questions computed ONLY from the
// embedded settlement ENGINE (verbatim from scorekeeper/index.html, so
// the chat, the tracker, and the scorekeeper can never disagree).
//
// AUTH MODEL: GroupMe cannot send Supabase headers, so this ONE function
// deploys with Verify JWT OFF. The gate is instead: (a) a secret key in
// the callback URL query (?k=GROUPME_CALLBACK_KEY), (b) a group_id
// allowlist (GROUPME_GROUP_IDS), (c) sender_type bot/system ignored,
// (d) message-id dedupe. The bot_id lives only in function secrets.
// Writes go through the service role; live_round / round_draft /
// groupme_bot_state keep RLS on with no anon policies.
//
// TEST CHAT: group ids in GROUPME_DRY_RUN_GROUPS never write live_round
// or round_draft. Their round lives in groupme_bot_state.test_rounds
// (in-memory fallback if that table is not migrated yet), so the whole
// flow — setup, photos, corrections, audit — can be rehearsed in a
// test chat without touching the real round. Remove the test group id
// from that secret (or just use the real chat's id, not listed there)
// to go live.
//
// The bot NEVER saves/finalizes a round to `games`. When every score is
// in, the captain confirmation gate posts every total plus the
// PROVISIONAL settlement; only a "confirm" reply makes it FINAL and
// ready to save in the app (a consistent card misread can pass every
// internal check — Dec 19, 2026 Hunter 84 vs 86 — so a human glances
// at the totals before money is final).
import { createClient } from "jsr:@supabase/supabase-js@2";

/* === BOT CORE BEGIN === */
// Everything between the BOT CORE markers is plain JS with no Deno or
// network dependencies, so tests/test_groupme_bot.mjs can extract and
// run it offline with mocked deps. Do not add TS annotations in here.

const PARS = [5, 4, 4, 3, 4, 4, 3, 5, 4, 4, 4, 5, 4, 3, 4, 4, 3, 5];
const APP_URL = "https://jhswanbu.github.io/riverbend-golf-tracker/";
const SCOREKEEPER_URL = "https://jhswanbu.github.io/riverbend-golf-tracker/scorekeeper.html";
const moneyFmt = (n) => (n < 0 ? "-$" : "$") + Math.abs(n).toFixed(2).replace(/\.00$/, "");
const sum = (a) => a.reduce((x, y) => x + y, 0);

// --- setup parser (verbatim from proactivity/groupme-bgroup-auto-setup/
//     setup-parser.mjs, `export` keywords stripped) ---
const TEE = { w: "White", white: "White", whites: "White",
  b: "Blue", blue: "Blue", blues: "Blue",
  c: "Combo", combo: "Combo", combos: "Combo",
  r: "Red", red: "Red", reds: "Red" };
const norm = (s) =>
  (s || "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();

// Short chat names that are ambiguous or nickname-only on the roster.
// Verified from the Dec 18, 2026 setup (Jon confirmed the read).
const ALIASES = {
  mark: "Mark Elliott", // not Mark Waldheim
  tate: "Kirk Tate", // Kyle Tate is "Kyle"
  kyle: "Kyle Tate",
  nobles: "Mike Nobles",
  jon: "Jon Swanburg",
  kk: "Kevin Kothari", // confirmed Dec 23, 2026
  stepp: "Tom Stepp", // added to roster Dec 23, 2026
};

// A message is a setup candidate only with strong structure, so normal
// chat about teams never triggers it. An explicit SETUP first line also works.
function looksLikeSetup(text) {
  if (!text) return false;
  if (/^\s*setup\b/i.test(text)) return true;
  const hasBets = /^\s*bets?\b/im.test(text);
  const hasGroups = /^\s*group\s*\d+/im.test(text);
  const hasTeams = /^\s*team\s*[12]\b/im.test(text);
  const teeLines = (text.match(/[-–—]\s*(?:w|whites?|b|blues?|c|combos?|r|reds?)\b/gim) || []).length;
  return (hasTeams && (hasBets || hasGroups)) || (teeLines >= 8 && hasBets && hasGroups);
}

function nameEntries(raw) {
  // "Tate/Jay - r (1 a side each)" -> two entries, tee Red, stroke note kept.
  let s = raw.replace(/\s+/g, " ").trim();
  let note = null;
  const paren = s.match(/\(([^)]*)\)\s*$/);
  if (paren) { note = paren[1].trim(); s = s.slice(0, paren.index).trim(); }
  let tee = null;
  const tm = s.match(/^(.+?)\s*[-–—]\s*(w|whites?|b|blues?|c|combos?|r|reds?)$/i);
  if (tm) { s = tm[1].trim(); tee = TEE[tm[2].toLowerCase()]; }
  return s.split("/").map((n) => ({ name: n.replace(/[.,;]+$/, "").trim(), tee, note }))
    .filter((e) => e.name);
}

function parseSetup(text) {
  const out = { team1: [], team2: [], groups: [], bets: [], allBalls: [],
    betAmount: null, birdieBonus: null, parOrBetterBonus: null, notes: [] };
  let section = null, groupIdx = -1, unlabeledBlock = 1;
  const push = (arr, content) =>
    (content || "").split(",").map((x) => x.trim()).filter(Boolean)
      .forEach((n) => arr.push(...nameEntries(n)));
  const parseBets = (content) => {
    // "1/2-3/4-5/6-7" slash pairs separated by dashes; "1-2, 3-4" comma pairs.
    const toks = (content || "").includes("/")
      ? (content || "").split(/[-,]/)
      : (content || "").split(",");
    toks.map((x) => x.trim()).filter(Boolean).forEach((tok) => {
      const nums = (tok.match(/\d+/g) || []).map(Number).filter((n) => n >= 1 && n <= 18);
      if (!nums.length) return;
      const idx = [...new Set(nums.map((n) => n - 1))].sort((a, b) => a - b);
      if (idx.length && !out.bets.some((b) => b.join(",") === idx.join(","))) out.bets.push(idx);
    });
  };

  for (const rawLine of (text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (section === "unlabeled" && unlabeledBlock === 1 && out.team1.length) unlabeledBlock = 2;
      continue;
    }
    let m;
    if (/^setup\b/i.test(line)) continue;
    if ((m = line.match(/^team\s*1\b\s*:?\s*(.*)$/i))) { section = "team1"; if (m[1]) push(out.team1, m[1]); continue; }
    if ((m = line.match(/^team\s*2\b\s*:?\s*(.*)$/i))) { section = "team2"; if (m[1]) push(out.team2, m[1]); continue; }
    if ((m = line.match(/^bets?\b\s*:?\s*(.*)$/i))) { section = "bets"; if (m[1]) parseBets(m[1]); continue; }
    if ((m = line.match(/^all\s*balls?\b\s*:?\s*(.*)$/i))) {
      section = "allballs";
      ((m[1] || "").match(/\d+/g) || []).map(Number).filter((n) => n >= 1 && n <= 18)
        .forEach((h) => { if (!out.allBalls.includes(h)) out.allBalls.push(h); });
      continue;
    }
    if ((m = line.match(/^group\s*(\d+)\s*:?\s*(.*)$/i))) {
      section = "group"; groupIdx = out.groups.length; out.groups.push([]);
      if (m[2]) push(out.groups[groupIdx], m[2]);
      continue;
    }
    const money = line.match(/\$\s*(\d+(?:\.\d+)?)/);
    if (money && /\bbet/i.test(line)) out.betAmount = Number(money[1]);
    if (/birdie/i.test(line)) out.birdieBonus = !/\b(no|off|without)\b/i.test(line);
    if (/par or better/i.test(line)) out.parOrBetterBonus = !/\b(no|off|without)\b/i.test(line);
    if (section === "team1") { push(out.team1, line); continue; }
    if (section === "team2") { push(out.team2, line); continue; }
    if (section === "bets" && /\d/.test(line)) { parseBets(line); continue; }
    if (section === "bets") { section = null; out.notes.push(line); continue; }
    if (section === "group" && groupIdx >= 0) { push(out.groups[groupIdx], line); continue; }
    // Unlabeled captain format: name lines before any header are team
    // blocks, but only lines that look like names (optional tee mark).
    // Anything else ("Play the ball up everywhere") is a note.
    if (/^[A-Za-z][A-Za-z .'/]*(\s*[-–—]\s*(?:w|whites?|b|blues?|c|combos?|r|reds?))?(\s*\([^)]*\))?$/i.test(line) &&
        line.replace(/\([^)]*\)/, "").trim().split(/\s+/).length <= 4) {
      section = "unlabeled";
      push(unlabeledBlock === 2 ? out.team2 : out.team1, line);
      continue;
    }
    out.notes.push(line);
  }
  out.groups = out.groups.filter((g) => g.length);
  return out;
}

// Resolve a chat name to exactly one roster player, or report why not.
// Never guesses between two plausible players.
function matchName(raw, players) {
  const n = norm(raw);
  const exact = players.filter((p) => norm(p.name) === n);
  if (exact.length === 1) return { player: exact[0], how: "exact" };
  if (ALIASES[n]) {
    const a = players.filter((p) => norm(p.name) === norm(ALIASES[n]));
    if (a.length === 1) return { player: a[0], how: "alias" };
  }
  const parts = n.split(" ");
  const first = parts[0], last = parts[parts.length - 1];
  const cands = (fn) => players.filter(fn);
  const tries = [
    ["first+last", (p) => { const t = norm(p.name).split(" "); return parts.length >= 2 && t[0] === first && t[t.length - 1] === last; }],
    ["first+initial", (p) => { const t = norm(p.name).split(" "); return parts.length >= 2 && last.length === 1 && t[0] === first && t[t.length - 1][0] === last; }],
    ["first", (p) => parts.length === 1 && norm(p.name).split(" ")[0] === first],
    ["surname", (p) => { const t = norm(p.name).split(" "); return parts.length === 1 && t[t.length - 1] === last; }],
  ];
  for (const [how, fn] of tries) {
    const hits = cands(fn);
    if (hits.length === 1) return { player: hits[0], how };
    if (hits.length > 1) return { player: null, how, ambiguous: hits.map((p) => p.name) };
  }
  return { player: null, how: "none", ambiguous: [] };
}

// Full resolution: teams + groups to roster ids, with every problem listed.
// The bot only writes the round when problems is empty; otherwise it
// replies in GroupMe naming what it could not resolve.
function resolveSetup(parsed, players) {
  const problems = [], assumptions = [];
  const resolveList = (list, label) => list.map((e) => {
    const r = matchName(e.name, players);
    if (!r.player) {
      problems.push(r.ambiguous?.length
        ? `${label}: "${e.name}" could be ${r.ambiguous.join(" or ")}`
        : `${label}: "${e.name}" is not on the roster`);
      return null;
    }
    if (r.how === "alias") assumptions.push(`${e.name} = ${r.player.name}`);
    return { id: r.player.id, name: r.player.name, tee: e.tee || r.player.tees || "White", note: e.note || null };
  }).filter(Boolean);

  const team1 = resolveList(parsed.team1, "Team 1");
  const team2 = resolveList(parsed.team2, "Team 2");
  const teamIds = new Set([...team1, ...team2].map((p) => p.id));
  if (teamIds.size !== team1.length + team2.length) problems.push("A player appears on both teams (or twice)");
  if (team1.length < 2 || team2.length < 2) problems.push("Each team needs at least 2 players");

  let groups = parsed.groups.map((g, i) => {
    // "(not in the game)" riders (e.g. Gio, Job's son) play along but are
    // never in the gambling game: skip them, roster or not.
    const inGame = g.filter((e) => {
      if (/not in (the )?game/i.test(e.note || "")) {
        assumptions.push(`${e.name} not in the game (skipped)`);
        return false;
      }
      return true;
    });
    return {
      id: i + 1, time: "",
      playerIds: [...new Set(resolveList(inGame, `Group ${i + 1}`).map((p) => p.id).filter((id) => teamIds.has(id)))],
    };
  }).filter((g) => g.playerIds.length);
  if (groups.length) {
    const byIdAll = Object.fromEntries([...team1, ...team2].map((p) => [p.id, p.name]));
    const seenIn = new Map();
    for (const g of groups) for (const id of g.playerIds) {
      if (seenIn.has(id)) problems.push(`${byIdAll[id]} is in both Group ${seenIn.get(id)} and Group ${g.id}`);
      else seenIn.set(id, g.id);
    }
    const grouped = new Set(groups.flatMap((g) => g.playerIds));
    const missing = [...teamIds].filter((id) => !grouped.has(id));
    if (missing.length) {
      const byId = Object.fromEntries([...team1, ...team2].map((p) => [p.id, p.name]));
      problems.push(`Not in any group: ${missing.map((id) => byId[id]).join(", ")}`);
    }
  }
  const strokeNotes = [...team1, ...team2].filter((p) => p.note)
    .map((p) => `${p.name}: ${p.note} (bake into entered scores, no app setting)`);
  return { team1, team2, groups, problems, assumptions: [...new Set(assumptions)], strokeNotes };
}

// --- settlement ENGINE (verbatim from scorekeeper/index.html) ---
/* === ENGINE BEGIN ===
   The settlement engine, originally copied from the tracker app
   (index.html): describe, generateBetConfiguration, sanitizeConfig, sc,
   holeComplete, getHoleWinner, settle, tally, calcMoney — plus
   auditTrail (scorekeeper only). Plumbing: the app reads the component
   state variables teams / scores / settings / COURSE directly; here
   createEngine(pars, teams, scores, settings) binds those same names
   in a closure, with COURSE rebuilt from the round's (editable) par
   row. DIVERGED from the app 2026-11-20 at Jon's direction, to match
   the workbook: Team Par or Better is the aggregate all-balls rule,
   ball bets field from the scores present (a blank voids only the
   Par or Better bet, and only for the team with the blank), and
   auditTrail replays the press walk for the Audit view.
   The offline test harness extracts this block and runs it under node. */
var describe = (players) => `Best ${players.map(p => p + 1).join(' & ')} ball${players.length > 1 ? 's' : ''}`;

// Default split: e.g. 4 per team, 2 bets -> bet 1 = balls 1&2, bet 2 = balls 3&4
function generateBetConfiguration(numBets, N) {
  N = Math.max(1, N);
  numBets = Math.max(1, Math.min(numBets, N));
  const per = Math.max(1, Math.floor(N / numBets));
  const config = [];
  for (let i = 0; i < numBets; i++) {
    const players = [];
    for (let j = i * per; j < (i + 1) * per && j < N; j++) players.push(j);
    config.push({ betNumber: i + 1, players, description: describe(players) });
  }
  return config;
}

// Keep a manual configuration valid when team sizes change
function sanitizeConfig(config, N, numBets) {
  const cfg = (config || []).map(b => ({ players: (b.players || []).filter(p => p < N) })).filter(b => b.players.length);
  if (!cfg.length) return generateBetConfiguration(numBets, N);
  return cfg.map((b, i) => ({ betNumber: i + 1, players: b.players, description: describe(b.players) }));
}

function createEngine(pars, teams, scores, settings) {
  const COURSE = { holes: pars.map((par, i) => ({ hole: i + 1, par })) };
  const allTeamPlayers = [...teams.team1, ...teams.team2];

  const sc = (pid, i) => (scores[pid] ? scores[pid][i] : null);

  // holeComplete marks a fully-entered hole; getHoleWinner uses it for
  // the odd-player trim. (Team Par or Better checks each team's own
  // completeness separately, inside settle.)
  const holeComplete = (i) => allTeamPlayers.length > 0 && allTeamPlayers.every(p => sc(p.id, i) !== null);

  // Ball bets follow the workbook (Jon's call, 2026-11-20): a bet scores
  // on a hole whenever both teams can field that bet's balls from the
  // scores present — a blank score drops out instead of voiding the
  // hole. A bet a team cannot field (too few scores in) is void on that
  // hole and reported as a tie, so it moves no press. On a complete
  // hole this is exactly the old behavior, odd-player trim included.
  const getHoleWinner = (hole) => {
    const i = hole - 1;
    let t1 = teams.team1.map(p => sc(p.id, i)).filter(s => s !== null).sort((a, b) => a - b);
    let t2 = teams.team2.map(p => sc(p.id, i)).filter(s => s !== null).sort((a, b) => a - b);
    if (!t1.length || !t2.length) return null;
    if (holeComplete(i) && teams.hasOddPlayers) {
      if (teams.teamWithExtra === 'team1' && t1.length > t2.length) t1 = t1.slice(0, -1);
      else if (teams.teamWithExtra === 'team2' && t2.length > t1.length) t2 = t2.slice(0, -1);
    }
    return settings.betConfiguration.map((bc, betIndex) => {
      const a = bc.players.filter(p => p < t1.length).map(p => t1[p]);
      const b = bc.players.filter(p => p < t2.length).map(p => t2[p]);
      if (a.length < bc.players.length || b.length < bc.players.length) return { betIndex, winner: 'tie' };
      const ta = a.reduce((x, y) => x + y, 0), tb = b.reduce((x, y) => x + y, 0);
      return { betIndex, winner: ta < tb ? 'team1' : tb < ta ? 'team2' : 'tie' };
    });
  };

  // Settle everything through a hole. Returns bets won per category and the dollars each
  // player on a team wins/loses (identical for everyone on the same team, whatever their tee time).
  const settle = (throughHole = 18) => {
    const amt = settings.betAmount;
    const ball = settings.betConfiguration.map(b => ({ key: 'ball', label: `Bet ${b.betNumber}: ${b.description}`, t1: 0, t2: 0 }));
    const bonus = { key: 'birdie', label: 'Birdie bonus', t1: 0, t2: 0 };
    const par = { key: 'par', label: 'Team Par or Better', t1: 0, t2: 0 };
    const allb = { key: 'allballs', label: 'All balls', t1: 0, t2: 0 };
    const side = { team1: 't1', team2: 't2' };
    // Bet structure (Jon's rule, 2026-10-30): Nassau with automatic two-down
    // presses, scored separately on each nine. Each ball bet starts a nine as one
    // running bet; holes won/lost move its differential and ties change nothing.
    // Whenever a bet newly reaches two down (either side), a press bet starts on
    // the next hole and runs alongside it to the end of the nine. At the end of a
    // nine, every running bet goes to whichever team is up in it; a level bet is a
    // push. Mid-nine standings show the bets as they currently stand.
    const openBets = settings.betConfiguration.map(() => [0]);
    const awardOpenBets = () => { openBets.forEach((bets, bi) => { bets.forEach(d => { if (d > 0) ball[bi].t1++; else if (d < 0) ball[bi].t2++; }); }); };
    for (let hole = 1; hole <= throughHole; hole++) {
      const i = hole - 1, hp = COURSE.holes[i].par;
      if (hole === 10) { awardOpenBets(); openBets.forEach((bets, bi) => { openBets[bi] = [0]; }); }
      (getHoleWinner(hole) || []).forEach(x => {
        const delta = x.winner === 'team1' ? 1 : x.winner === 'team2' ? -1 : 0;
        if (delta === 0) return;
        const bets = openBets[x.betIndex];
        let presses = 0;
        for (let k = 0; k < bets.length; k++) {
          const prev = bets[k];
          bets[k] = prev + delta;
          if (Math.abs(bets[k]) === 2 && Math.abs(prev) < 2) presses++;
        }
        for (let k = 0; k < presses; k++) bets.push(0);
      });
      ['team1', 'team2'].forEach(t => {
        if (settings.birdieBonus) teams[t].forEach(p => { const s = sc(p.id, i); if (s !== null) { const u = hp - s; if (u >= 1) bonus[side[t]] += Math.min(u, 3); } });
        if (settings.parOrBetterBonus) {
          // Jon's rule (2026-11-19, matching the workbook's Team Par or
          // Better): ONE extra bet for the team when the sum of ALL its
          // players' scores on the hole is at or under par times the
          // number of players on the team. Every ball counts, not just
          // the balls carrying bets. This is the ONLY award a blank
          // score can void (Jon, 2026-11-20): the team's own card must
          // be complete — a blank anywhere on the OTHER team does not
          // cost this team its bonus, exactly as on the workbook's
          // per-team cards.
          const mine = teams[t].map(p => sc(p.id, i));
          if (mine.length > 0 && mine.every(s => s !== null) && mine.reduce((x, y) => x + y, 0) <= hp * mine.length) par[side[t]] += 1;
        }
      });
    }
    awardOpenBets();
    if (settings.allBalls) {
      [settings.allBallsFront, settings.allBallsBack].forEach(h => {
        if (!h || throughHole < h) return;
        const a = teams.team1.map(p => sc(p.id, h - 1)).filter(s => s !== null);
        const b = teams.team2.map(p => sc(p.id, h - 1)).filter(s => s !== null);
        if (a.length === teams.team1.length && b.length === teams.team2.length) {
          const ta = a.reduce((x, y) => x + y, 0), tb = b.reduce((x, y) => x + y, 0);
          if (ta < tb) allb.t1++; else if (tb < ta) allb.t2++;
        }
      });
    }
    const rows = [...ball, ...(settings.birdieBonus ? [bonus] : []), ...(settings.parOrBetterBonus ? [par] : []), ...(settings.allBalls ? [allb] : [])]
      .map(r => ({ ...r, net: r.t1 - r.t2 }));
    const t1Bets = rows.reduce((a, r) => a + r.t1, 0), t2Bets = rows.reduce((a, r) => a + r.t2, 0);
    const totalNet = t1Bets - t2Bets;
    const n1 = teams.team1.length, n2 = teams.team2.length;
    // The losing side pays `amt` per net bet each; the winning side splits the pot evenly among its players.
    const f1 = totalNet > 0 && n1 ? amt * n2 / n1 : amt;
    const f2 = totalNet < 0 && n2 ? amt * n1 / n2 : amt;
    const r2 = (v) => Math.round(v * 100) / 100;
    rows.forEach(r => { r.team1Amt = r2(r.net * f1); r.team2Amt = r2(-r.net * f2); });
    const team1Amt = r2(totalNet * f1), team2Amt = r2(-totalNet * f2);
    const moneyMap = {};
    teams.team1.forEach(p => { moneyMap[p.id] = team1Amt; });
    teams.team2.forEach(p => { moneyMap[p.id] = team2Amt; });
    return { rows, t1Bets, t2Bets, totalNet, team1Amt, team2Amt, betAmount: amt, money: moneyMap };
  };
  // Bet-by-bet audit trail (scorekeeper only, 2026-11-20 — the online
  // version of the workbook's Audit tab): replay the same press walk
  // settle() runs and record, for every bet and hole, the two ball
  // sums, who won the hole, the original bet's running status, how
  // many presses are running, and the running tally of bets won in
  // that nine. A bet a team cannot field on a hole is void there
  // (an all-null row), exactly as the workbook's Audit tab shows it.
  const auditTrail = () => {
    const openBets = settings.betConfiguration.map(() => [0]);
    const betsOut = settings.betConfiguration.map((bc) => ({ betNumber: bc.betNumber, description: bc.description, holes: [], total: { t1: 0, t2: 0 } }));
    const counts = (bets) => ({ t1: bets.filter(d => d > 0).length, t2: bets.filter(d => d < 0).length });
    let frontFinal = null;
    for (let hole = 1; hole <= 18; hole++) {
      const i = hole - 1, hp = COURSE.holes[i].par;
      if (hole === 10) { frontFinal = openBets.map(counts); openBets.forEach((bets, bi) => { openBets[bi] = [0]; }); }
      const winners = getHoleWinner(hole) || [];
      const spawned = settings.betConfiguration.map(() => 0);
      winners.forEach(x => {
        const delta = x.winner === 'team1' ? 1 : x.winner === 'team2' ? -1 : 0;
        if (delta === 0) return;
        const bets = openBets[x.betIndex];
        let presses = 0;
        for (let k = 0; k < bets.length; k++) {
          const prev = bets[k];
          bets[k] = prev + delta;
          if (Math.abs(bets[k]) === 2 && Math.abs(prev) < 2) presses++;
        }
        for (let k = 0; k < presses; k++) bets.push(0);
        spawned[x.betIndex] = presses;
      });
      // Display sums, fielded exactly as getHoleWinner fields them.
      let s1 = teams.team1.map(p => sc(p.id, i)).filter(s => s !== null).sort((a, b) => a - b);
      let s2 = teams.team2.map(p => sc(p.id, i)).filter(s => s !== null).sort((a, b) => a - b);
      if (holeComplete(i) && teams.hasOddPlayers) {
        if (teams.teamWithExtra === 'team1' && s1.length > s2.length) s1 = s1.slice(0, -1);
        else if (teams.teamWithExtra === 'team2' && s2.length > s1.length) s2 = s2.slice(0, -1);
      }
      settings.betConfiguration.forEach((bc, bi) => {
        const a = bc.players.filter(p => p < s1.length).map(p => s1[p]);
        const b = bc.players.filter(p => p < s2.length).map(p => s2[p]);
        if (a.length < bc.players.length || b.length < bc.players.length) {
          betsOut[bi].holes.push({ hole: hole, par: hp, t1: null, t2: null, winner: 'void', orig: null, presses: null, tally: null });
          return;
        }
        const w = winners.find(x => x.betIndex === bi);
        const c = counts(openBets[bi]);
        betsOut[bi].holes.push({
          hole: hole, par: hp,
          t1: a.reduce((x, y) => x + y, 0), t2: b.reduce((x, y) => x + y, 0),
          winner: w ? w.winner : 'tie',
          orig: openBets[bi][0],
          // Presses RUNNING on this hole, the workbook Audit tab's
          // count: a press spawned by this hole starts play on the
          // NEXT hole, so it is not counted yet. (A just-spawned
          // press sits at 0, so the tally needs no such adjustment.)
          presses: openBets[bi].length - 1 - spawned[bi],
          tally: [c.t1, c.t2]
        });
      });
    }
    const backFinal = openBets.map(counts);
    betsOut.forEach((bo, bi) => { bo.total = { t1: (frontFinal ? frontFinal[bi].t1 : 0) + backFinal[bi].t1, t2: (frontFinal ? frontFinal[bi].t2 : 0) + backFinal[bi].t2 }; });
    return { bets: betsOut };
  };
  const tally = (h) => { const r = settle(h); return { team1: r.t1Bets, team2: r.t2Bets }; };
  const calcMoney = (h = 18) => settle(h).money;

  return { getHoleWinner: getHoleWinner, settle: settle, tally: tally, calcMoney: calcMoney, sc: sc, holeComplete: holeComplete, auditTrail: auditTrail };
}
/* === ENGINE END === */

// ---------- dates (America/Chicago, the group's timezone) ----------
function chicagoToday(nowIso) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(nowIso || Date.now()));
  const g = (t) => parts.find((p) => p.type === t).value;
  return `${g("year")}-${g("month")}-${g("day")}`;
}
function addDays(ymd, n) {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.toISOString().slice(0, 10);
}
// The tracker compares roundDate against new Date().toDateString()
// ("Sat Dec 19 2026"), so live state must carry that exact format.
function trackerDateStr(ymd) {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const wd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][dt.getUTCDay()];
  const mo = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][m - 1];
  return `${wd} ${mo} ${String(d).padStart(2, "0")} ${y}`;
}
function ymdFromTrackerDate(s) {
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  if (isNaN(d)) return null;
  // toDateString strings carry no tz; read the calendar fields directly.
  const m = String(s).match(/(\w{3}) (\d{1,2}) (\d{4})/);
  if (!m) return null;
  const months = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };
  if (!months[m[1]]) return null;
  return `${m[3]}-${String(months[m[1]]).padStart(2, "0")}-${String(Number(m[2])).padStart(2, "0")}`;
}

// ---------- player / settings shapes ----------
function rowToPlayer(r) {
  const st = r.stats || {};
  return {
    id: Number(r.id), name: r.name, tees: r.tees || "White",
    ghinNumber: r.ghin_number || r.ghinNumber || "",
    handicapIndex: (r.handicap_index ?? r.handicapIndex) == null ? null : Number(r.handicap_index ?? r.handicapIndex),
    photoUrl: r.photo_url || r.photoUrl || "", email: r.email || "",
    appRole: r.app_role || r.appRole || "player",
    stats: {
      rounds: st.rounds ?? r.rounds ?? 0,
      avgScore: Number(st.avgScore ?? r.avg_score) || 0,
      lowScore: st.lowScore ?? r.low_score ?? null,
      highScore: st.highScore ?? r.high_score ?? null,
      moneyWon: Number(st.moneyWon ?? r.money_won) || 0,
    },
  };
}

// Defaults match the usual game unless the setup text says otherwise.
function buildBotSettings(parsed, teamSizes) {
  let bets = parsed.bets && parsed.bets.length ? parsed.bets : null;
  if (!bets) {
    const pairs = Math.min(Math.floor(Math.min(teamSizes[0], teamSizes[1]) / 2), 8);
    bets = Array.from({ length: pairs }, (_, i) => [2 * i, 2 * i + 1]);
  }
  const allBalls = parsed.allBalls && parsed.allBalls.length >= 2;
  return {
    betAmount: parsed.betAmount != null ? parsed.betAmount : 5,
    birdieBonus: parsed.birdieBonus != null ? parsed.birdieBonus : true,
    parOrBetterBonus: parsed.parOrBetterBonus != null ? parsed.parOrBetterBonus : false,
    allBalls: !!allBalls,
    allBallsFront: allBalls ? parsed.allBalls[0] : 5,
    allBallsBack: allBalls ? parsed.allBalls[1] : 18,
    bets, // 0-based ball index pairs, parser shape
  };
}
function trackerSettings(s) {
  return {
    numBets: s.bets.length, betAmount: s.betAmount,
    betConfiguration: s.bets.map((pl, i) => ({ betNumber: i + 1, players: pl.slice(), description: describe(pl) })),
    birdieBonus: s.birdieBonus, parOrBetterBonus: s.parOrBetterBonus,
    allBalls: s.allBalls, allBallsFront: s.allBallsFront, allBallsBack: s.allBallsBack,
  };
}
function engineSettings(s) {
  return {
    betAmount: s.betAmount,
    betConfiguration: s.bets.map((pl, i) => ({ betNumber: i + 1, players: pl.slice(), description: describe(pl) })),
    birdieBonus: s.birdieBonus, parOrBetterBonus: s.parOrBetterBonus,
    allBalls: s.allBalls, allBallsFront: s.allBallsFront, allBallsBack: s.allBallsBack,
  };
}
// Inverse of trackerSettings, for reading a live state someone else wrote.
function settingsFromTracker(ts) {
  const s = ts || {};
  let bets = null;
  if (Array.isArray(s.betConfiguration)) bets = s.betConfiguration.map((b) => (b.players || []).slice());
  else if (Array.isArray(s.betConfig)) bets = s.betConfig.map((pl) => (pl || []).map((n) => n - 1));
  const holes = Array.isArray(s.allBallsHoles) ? s.allBallsHoles : [];
  return {
    betAmount: Number(s.betAmount) || 5,
    birdieBonus: !!s.birdieBonus, parOrBetterBonus: !!s.parOrBetterBonus,
    allBalls: !!s.allBalls,
    allBallsFront: s.allBallsFront != null ? s.allBallsFront : holes[0],
    allBallsBack: s.allBallsBack != null ? s.allBallsBack : holes[1],
    bets: bets || [],
  };
}

// A "round" is the bot's canonical in-memory shape; both app states are
// projections of it, so tracker and scorekeeper always agree.
function roundFromSetup(resolved, settings, dateYmd, rosterById) {
  const mk = (list) => list.map((p) => {
    const base = rosterById[p.id] ? rowToPlayer(rosterById[p.id]) : { id: p.id, name: p.name, tees: p.tee, stats: { rounds: 0, avgScore: 0, lowScore: null, highScore: null, moneyWon: 0 } };
    return { ...base, tees: p.tee || base.tees };
  });
  const team1 = mk(resolved.team1), team2 = mk(resolved.team2);
  const scores = {};
  [...team1, ...team2].forEach((p) => { scores[p.id] = Array(18).fill(null); });
  return {
    date: dateYmd, team1, team2, groups: resolved.groups,
    settings, scores, confirmed: false, notes: resolved.notes || [],
    strokeNotes: resolved.strokeNotes || [], assumptions: resolved.assumptions || [],
  };
}
function liveStateFromRound(r) {
  return {
    teams: {
      team1: r.team1, team2: r.team2,
      hasOddPlayers: r.team1.length !== r.team2.length,
      teamWithExtra: r.team1.length === r.team2.length ? null : (r.team1.length > r.team2.length ? "team1" : "team2"),
    },
    scores: r.scores, settings: trackerSettings(r.settings), groups: r.groups,
    selected: [...r.team1, ...r.team2].map((p) => p.id),
    currentHole: 1, roundDate: trackerDateStr(r.date),
  };
}
function draftEntryFromRound(r) {
  const assign = {}, tees = {};
  const groupOf = {};
  (r.groups || []).forEach((g) => (g.playerIds || []).forEach((id) => { groupOf[id] = g.id; }));
  r.team1.forEach((p) => { assign[p.id] = { team: 1, group: groupOf[p.id] || 0 }; tees[p.id] = p.tees; });
  r.team2.forEach((p) => { assign[p.id] = { team: 2, group: groupOf[p.id] || 0 }; tees[p.id] = p.tees; });
  return {
    date: r.date, assign, tees, scores: r.scores, pars: PARS.slice(),
    betAmount: r.settings.betAmount,
    bets: r.settings.bets.map((pl) => ({ a: pl[0] + 1, b: pl.length > 1 ? pl[1] + 1 : "" })),
    betsTouched: true, birdieBonus: r.settings.birdieBonus,
    parOrBetterBonus: r.settings.parOrBetterBonus, allBalls: r.settings.allBalls,
    allBallsFront: r.settings.allBallsFront, allBallsBack: r.settings.allBallsBack,
    newPlayers: [],
  };
}
function roundFromLiveState(state) {
  if (!state || !state.teams || !(state.teams.team1 || []).length) return null;
  return {
    date: ymdFromTrackerDate(state.roundDate),
    team1: state.teams.team1 || [], team2: state.teams.team2 || [],
    groups: state.groups || [], settings: settingsFromTracker(state.settings), confirmed: false,
    scores: state.scores || {}, notes: [], strokeNotes: [], assumptions: [],
  };
}
function engineFor(r, scoresOverride) {
  const teams = {
    team1: r.team1, team2: r.team2,
    hasOddPlayers: r.team1.length !== r.team2.length,
    teamWithExtra: r.team1.length === r.team2.length ? null : (r.team1.length > r.team2.length ? "team1" : "team2"),
  };
  return createEngine(PARS, teams, scoresOverride || r.scores, engineSettings(r.settings));
}
const allPlayers = (r) => [...r.team1, ...r.team2];
const teamOf = (r, id) => (r.team1.some((p) => p.id === id) ? 1 : r.team2.some((p) => p.id === id) ? 2 : 0);
const hasAnyScore = (r) => Object.values(r.scores || {}).some((a) => Array.isArray(a) && a.some((v) => v !== null && v !== undefined));
const completeCount = (r) => allPlayers(r).filter((p) => (r.scores[p.id] || []).every((v) => v !== null && v !== undefined)).length;
const isComplete = (r) => allPlayers(r).length > 0 && completeCount(r) === allPlayers(r).length;

// ---------- reply formatting (all numbers from the ENGINE) ----------
function betLabels(r) {
  return r.settings.bets.map((pl) => pl.map((n) => n + 1).join("/")).join(", ");
}
function settlementText(r, heading) {
  const res = engineFor(r).settle(18);
  const lines = [heading || `Settlement — Team 1 ${res.t1Bets} bets, Team 2 ${res.t2Bets} bets`];
  res.rows.forEach((row) => {
    const label = row.key === "ball" ? row.label.replace(/^Bet \d+: Best /, "").replace(/ balls?$/, "") + " balls" : row.label;
    lines.push(`${label}: T1 ${row.t1} – T2 ${row.t2}`);
  });
  lines.push(`Team 1 ${moneyFmt(res.team1Amt)}/player · Team 2 ${moneyFmt(res.team2Amt)}/player`);
  return { text: lines.join("\n"), res };
}
// ---------- captain confirmation gate ----------
// A consistent misread (holes AND written totals wrong the same way)
// passes every internal check, so when the round completes the bot
// posts every total for a human glance and labels the settlement
// PROVISIONAL until someone replies "confirm". Confirmation is bound
// to a fingerprint of date+teams+settings+scores: any score change
// (chat or app) invalidates it and the gate re-asks. Persisted by the
// Deno handler inside groupme_bot_state.pending_questions (no new
// migration; live_round/round_draft shapes untouched).
function roundFingerprint(r) {
  const key = JSON.stringify({
    d: r.date,
    t: [r.team1.map((p) => p.id), r.team2.map((p) => p.id)],
    s: r.settings,
    sc: allPlayers(r).map((p) => r.scores[p.id] || []),
  });
  let h = 5381;
  for (let i = 0; i < key.length; i++) h = ((h << 5) + h + key.charCodeAt(i)) >>> 0;
  return h.toString(36) + ":" + key.length;
}
const isConfirmed = (r) => !!(r && r.confirmed);
function applyConfirmation(r, confirmation) {
  if (!r) return r;
  r.confirmed = !!(confirmation && confirmation.date === r.date &&
    confirmation.fingerprint === roundFingerprint(r) && isComplete(r));
  return r;
}
async function resetConfirmation(r, deps) {
  if (!r || !r.confirmed) return false;
  r.confirmed = false;
  if (deps && deps.saveConfirmation) await deps.saveConfirmation(null);
  return true;
}
function shortNames(r) {
  const firsts = {};
  allPlayers(r).forEach((p) => { const f = p.name.split(" ")[0]; firsts[f] = (firsts[f] || 0) + 1; });
  return (p) => {
    const parts = p.name.split(" ");
    return firsts[parts[0]] > 1 && parts[1] ? `${parts[0]} ${parts[1][0]}` : parts[0];
  };
}
function totalsLines(r) {
  const short = shortNames(r);
  const byId = Object.fromEntries(allPlayers(r).map((p) => [p.id, p]));
  const fmt = (p) => {
    const a = r.scores[p.id] || [];
    return `${short(p)} ${sum(a)} (${sum(a.slice(0, 9))}/${sum(a.slice(9))})`;
  };
  const lines = [], seen = new Set();
  for (const g of r.groups || []) {
    const ps = (g.playerIds || []).map((id) => byId[id]).filter(Boolean);
    if (!ps.length) continue;
    ps.forEach((p) => seen.add(p.id));
    lines.push(`G${g.id}: ${ps.map(fmt).join(", ")}`);
  }
  const rest = allPlayers(r).filter((p) => !seen.has(p.id));
  if (rest.length && lines.length) lines.push(`Also: ${rest.map(fmt).join(", ")}`);
  if (!lines.length) {
    lines.push(`Team 1: ${r.team1.map(fmt).join(", ")}`);
    lines.push(`Team 2: ${r.team2.map(fmt).join(", ")}`);
  }
  return lines;
}
function gateText(r) {
  const res = engineFor(r).settle(18);
  const bird = res.rows.find((x) => x.key === "birdie");
  const lines = [
    "All cards in — captain check before this is final. Totals (front/back):",
    ...totalsLines(r),
    `Birdie points: Team 1 ${bird ? bird.t1 : 0} – Team 2 ${bird ? bird.t2 : 0}.`,
    settlementText(r, `PROVISIONAL settlement — Team 1 ${res.t1Bets} bets, Team 2 ${res.t2Bets} bets`).text,
    'Reply "confirm" if the totals look right, or send a correction ("Hunter Hargraves <18 digits>" or "Hunter hole 5 = 6").',
  ];
  return lines.join("\n");
}
function finalText(r) {
  const res = engineFor(r).settle(18);
  return settlementText(r, `FINAL settlement — Team 1 ${res.t1Bets} bets, Team 2 ${res.t2Bets} bets`).text +
    "\nConfirmed. All cards in — ready to save in the app (I don't save it myself).";
}
function missingText(r, pending) {
  const bits = [];
  if (!r || !allPlayers(r).length) return "Nothing to confirm — no game is set up yet. Post the setup first.";
  const incomplete = allPlayers(r)
    .map((p) => ({ p, n: (r.scores[p.id] || []).filter((v) => v !== null && v !== undefined).length }))
    .filter((x) => x.n < 18);
  if (incomplete.length) {
    bits.push("missing scores: " + incomplete.map((x) => `${x.p.name} (${x.n}/18 holes)`).join(", "));
  }
  const held = (pending || []).filter((p) => p.date === r.date &&
    !(pendingCandidate(p) && (r.scores[p.playerId] || []).length === 18 &&
      (r.scores[p.playerId] || []).every((v) => v !== null && v !== undefined)));
  if (held.length) bits.push("held rows: " + held.map((p) => p.name).join(", "));
  return bits.length ? `Not ready to confirm — ${bits.join("; ")}.` : "";
}
async function handleConfirm(deps) {
  const r = deps.liveRound;
  if (!r || !allPlayers(r).length) return { replies: [missingText(r, deps.pending)], handled: true };
  applyConfirmation(r, deps.confirmation);
  if (isConfirmed(r)) {
    return { replies: ["Already confirmed.\n" + finalText(r)], handled: true };
  }
  const missing = missingText(r, deps.pending);
  if (missing) return { replies: [missing], handled: true };
  r.confirmed = true;
  if (deps.saveConfirmation) {
    await deps.saveConfirmation({ date: r.date, fingerprint: roundFingerprint(r) });
  }
  return { replies: [finalText(r)], handled: true };
}
function standingText(r, pending) {
  const done = completeCount(r), total = allPlayers(r).length;
  if (isComplete(r)) {
    if (isConfirmed(r)) return finalText(r);
    const missing = missingText(r, pending);
    if (missing) {
      const res = engineFor(r).settle(18);
      return settlementText(r, `PROVISIONAL settlement — Team 1 ${res.t1Bets} bets, Team 2 ${res.t2Bets} bets`).text +
        "\n" + missing;
    }
    return gateText(r);
  }
  const res = engineFor(r).settle(18);
  return `Running standing (${done}/${total} cards complete): bets T1 ${res.t1Bets} – T2 ${res.t2Bets}, ` +
    `T1 ${moneyFmt(res.team1Amt)}/player · T2 ${moneyFmt(res.team2Amt)}/player so far.`;
}
function setupReplyText(r, dryRun) {
  const lines = [
    `${dryRun ? "TEST — would set up" : "Game set up"} for ${r.date}: Team 1 (${r.team1.length}) vs Team 2 (${r.team2.length})`,
    `Team 1: ${r.team1.map((p) => p.name).join(", ")}`,
    `Team 2: ${r.team2.map((p) => p.name).join(", ")}`,
    `Bets ${betLabels(r)} at ${moneyFmt(r.settings.betAmount)}` +
      `${r.settings.birdieBonus ? ", birdie bonus on" : ", no birdies"}` +
      `${r.settings.parOrBetterBonus ? ", Par or Better on" : ""}` +
      `${r.settings.allBalls ? `, All Balls on ${r.settings.allBallsFront} & ${r.settings.allBallsBack}` : ""}`,
  ];
  if (r.groups && r.groups.length) {
    const byId = Object.fromEntries(allPlayers(r).map((p) => [p.id, p.name]));
    lines.push(r.groups.map((g) => `Group ${g.id}: ${g.playerIds.map((id) => byId[id]).join(", ")}`).join("\n"));
  }
  if (r.assumptions && r.assumptions.length) lines.push(`Assumed: ${r.assumptions.join(", ")}`);
  if (r.strokeNotes && r.strokeNotes.length) lines.push(r.strokeNotes.join("\n"));
  if (r.notes && r.notes.length) lines.push(`Notes: ${r.notes.join("; ")}`);
  lines.push(dryRun ? "(Test chat: nothing written to the live app.)" : `App: ${APP_URL}`);
  return lines.join("\n");
}

// ---------- setup ----------
function setupTargetDate(text, todayYmd, savedDates) {
  let target = todayYmd, explicit = false;
  if (/\btomorrow\b/i.test(text)) { target = addDays(todayYmd, 1); explicit = true; }
  else if (/\btoday\b/i.test(text)) { explicit = true; }
  const iso = text.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
  if (iso) { target = iso[0]; explicit = true; }
  // A setup posted after today's round is in the books presets tomorrow
  // (the tracker's one-round-per-day rule), unless a date was explicit.
  if (!explicit && savedDates && savedDates.includes(target)) target = addDays(target, 1);
  return target;
}

// deps: { roster, liveRound, savedDates, todayYmd, dryRun, saveRound(r) }
// Returns { replies: [text], round } — round non-null when set up.
async function handleSetup(text, deps) {
  const parsed = parseSetup(text);
  const resolved = resolveSetup(parsed, deps.roster);
  resolved.notes = parsed.notes;
  if (resolved.problems.length) {
    return { replies: [`I didn't set that up — fix and repost:\n- ${resolved.problems.join("\n- ")}`], round: null };
  }
  const date = setupTargetDate(text, deps.todayYmd, deps.savedDates);
  if (deps.savedDates && deps.savedDates.includes(date)) {
    return { replies: [`${date} already has a saved round, so I didn't touch anything. Post it as tomorrow's game if that's the intent.`], round: null };
  }
  const live = deps.liveRound;
  if (live && live.date === date && hasAnyScore(live)) {
    return { replies: [`There's already a round in progress for ${date} with scores entered, so I didn't overwrite it. Cancel it in the app first if this setup should replace it.`], round: null };
  }
  const settings = buildBotSettings(parsed, [resolved.team1.length, resolved.team2.length]);
  const rosterById = Object.fromEntries(deps.roster.map((p) => [p.id, p]));
  const round = roundFromSetup(resolved, settings, date, rosterById);
  const replaced = live && live.date === date && (live.team1.length || live.team2.length);
  await deps.saveRound(round);
  if (deps.saveConfirmation) await deps.saveConfirmation(null);
  // New setup: any pending held-row questions belong to the old round.
  if (Array.isArray(deps.pending) && deps.pending.length) {
    deps.pending.length = 0;
    if (deps.savePending) await deps.savePending(deps.pending);
  }
  const reply = setupReplyText(round, deps.dryRun) +
    (replaced ? "\n(Replaced the previous scoreless setup for that date.)" : "");
  return { replies: [reply], round };
}

// ---------- scorecard photos ----------
// A scanned row is entered only when it is verified: uniquely matched to
// a player in today's setup, 18 plausible scores, and every written
// total on the card (OUT/IN/TOT) ties to the hole scores. Anything else
// is HELD and named in the reply — never silently entered.
function verifyScanRow(row, round, roster) {
  const scores = Array.isArray(row.scores) ? row.scores : [];
  let player = null, how = null;
  const inRound = allPlayers(round);
  if (row.playerId != null) {
    player = inRound.find((p) => p.id === Number(row.playerId)) || null;
    if (player) how = "id";
  }
  if (!player && row.name) {
    const m = matchName(row.name, inRound);
    if (m.player) { player = m.player; how = m.how; }
    else if (m.ambiguous && m.ambiguous.length) {
      return { ok: false, name: row.name, reason: `"${row.name}" could be ${m.ambiguous.join(" or ")}` };
    }
  }
  if (!player) return { ok: false, name: row.name || "?", reason: `"${row.name || "?"}" isn't in today's setup` };
  if (scores.length !== 18 || scores.some((v) => !Number.isInteger(v))) {
    return { ok: false, player, name: player.name, reason: `${player.name}: couldn't read all 18 holes` };
  }
  const overCap = scores.findIndex((v, i) => v < 1 || v > 2 * PARS[i]);
  if (overCap >= 0) {
    return { ok: false, player, name: player.name, reason: `${player.name}: hole ${overCap + 1} read as ${scores[overCap]} (over double par)` };
  }
  const front = sum(scores.slice(0, 9)), back = sum(scores.slice(9));
  if (Array.isArray(row.readerDisagreement) && row.readerDisagreement.length) {
    const holes = row.readerDisagreement.map((d) => `hole ${d.hole} (${d.gpt} vs ${d.Muse})`).join(", ");
    const ask = row.readerDisagreement.map((d, i) =>
      `${i ? "And" : "What did he have on"} hole ${d.hole}? (readers saw ${d.gpt} and ${d.Muse})`).join(" ");
    const example = row.readerDisagreement.map((d) => d.Muse).join(" and ");
    return {
      ok: false, player, name: player.name, scores,
      reason: `${player.name}: readers disagree on ${holes} — held, not entered. ${ask} ` +
        `Reply like "${example}", "hole ${row.readerDisagreement[0].hole} = ${row.readerDisagreement[0].Muse}", or the full 18 digits.`,
    };
  }
  const ties = [];
  if (row.out != null) ties.push(["OUT", front, row.out]);
  if (row.in != null) ties.push(["IN", back, row.in]);
  if (row.tot != null) ties.push(["TOT", front + back, row.tot]);
  const bad = ties.filter(([, got, written]) => got !== written);
  if (bad.length) {
    return {
      ok: false, player, name: player.name, scores,
      reason: `${player.name}: holes add to ${front}/${back} = ${front + back}, card says ${row.out ?? "?"}/${row.in ?? "?"}${row.tot != null ? " = " + row.tot : ""} — held, not entered. ` +
        `Reply "${player.name} front <9 digits>", "${player.name} back <9 digits>", or "${player.name} " followed by the full 18 digits.`,
    };
  }
  if (!ties.length && Array.isArray(row.unsure) && row.unsure.length) {
    const ask = row.unsure.map((h, i) => `${i ? "And" : "What did he have on"} hole ${h}? (hard to read)`).join(" ");
    return { ok: false, player, name: player.name, scores,
      reason: `${player.name}: unsure on hole(s) ${row.unsure.join(", ")} and no written totals to check against — held, not entered. ${ask} Reply with the score${row.unsure.length > 1 ? "s" : ""}, or the full 18 digits.` };
  }
  return { ok: true, player, scores, front, back, total: front + back, verifiedByTotals: ties.length > 0 };
}

// ---------- upgraded card reading: two region passes + verification ----------
// The vision model call itself is injected (io), so merge/verify/fallback
// logic is testable offline. io contract:
//   probe(imageUrl) -> {bytes, width, height} cheap header sniff, or
//     null/throws when unknown (optional)
//   readHalf(ref, "front"|"back", targets, timeoutMs) -> {rows}, 9 scores
//   readWhole(ref, targets, timeoutMs) -> {rows} with 18 scores
//   reread(ref, row, targets, discrepancyText, timeoutMs) -> {rows}
//   readSecond(ref, targets, timeoutMs) -> {rows} whole-card second
//     reader (Claude), optional; absent/failing = GPT-only behavior
//   now() -> ms clock (optional, for the deadline budget)
// NO local image processing: the Dec 19, 2026 two-pass crop version
// (imagescript decode/crop/encode in the isolate) blew the Edge Runtime
// CPU limit on a real GroupMe photo (546, "CPU Time exceeded") and the
// isolate was killed before any fallback could run. Instead both region
// passes send the whole GroupMe URL to the vision model with prompts to
// read only their half — all image work happens on OpenAI's side, so
// local CPU is just JSON handling. Guards: an oversized image (per the
// cheap probe) skips straight to the single whole-card pass, and a total
// deadline budget bounds halves -> fallback -> re-reads so the function
// always replies instead of being killed. Rows that would be held
// (totals don't tie / unsure holes) get ONE focused re-read (max 3
// rows), accepted only if it now verifies exactly.
const nineScores = (a) => Array.from({ length: 9 }, (_, i) => {
  const v = Array.isArray(a) ? a[i] : null;
  return typeof v === "number" ? v : null;
});
const normScanName = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
function levDist(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n; if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
    prev = cur;
  }
  return prev[n];
}
// Stitch front/back half-rows into one row per player. Pairing logic
// mirrors scan-scorecard's printout merge: score every front/back pairing
// (exact name, roster id, near-identical name, shared surname), assign
// greedily best-first, then pair leftovers in sheet order when both
// halves returned the same row count (one grid, rows line up).
function mergeHalfRows(frontRows, backRows) {
  const fRows = frontRows || [], bRows = backRows || [];
  const pairScore = (fr, br) => {
    let s = 0;
    const a = normScanName(fr.name), b = normScanName(br.name);
    if (a && b) {
      if (a === b) s = Math.max(s, 100);
      else {
        const d = levDist(a, b);
        if (d <= 1) s = Math.max(s, 82); else if (d <= 2) s = Math.max(s, 72);
        if ((a.includes(b) || b.includes(a)) && Math.min(a.length, b.length) >= 4) s = Math.max(s, 78);
        const at = a.split(" "), bt = b.split(" ");
        const lastA = at[at.length - 1], lastB = bt[bt.length - 1];
        if (lastA && lastA === lastB) s = Math.max(s, at[0] && bt[0] && at[0][0] === bt[0][0] ? 66 : 45);
      }
    }
    if (fr.playerId != null && br.playerId != null && Number(fr.playerId) === Number(br.playerId)) s = Math.max(s, 90);
    return s;
  };
  const cand = [];
  fRows.forEach((fr, fi) => bRows.forEach((br, bi) => { const sc = pairScore(fr, br); if (sc >= 55) cand.push([sc, fi, bi]); }));
  cand.sort((x, y) => y[0] - x[0]);
  const matchB = new Map(), usedB = new Set();
  cand.forEach(([, fi, bi]) => { if (!matchB.has(fi) && !usedB.has(bi)) { matchB.set(fi, bi); usedB.add(bi); } });
  if (fRows.length === bRows.length) {
    const freeF = fRows.map((_, fi) => fi).filter((fi) => !matchB.has(fi));
    const freeB = bRows.map((_, bi) => bi).filter((bi) => !usedB.has(bi));
    freeF.forEach((fi, k) => { if (k < freeB.length) { matchB.set(fi, freeB[k]); usedB.add(freeB[k]); } });
  }
  const rows = fRows.map((fr, fi) => {
    const br = matchB.has(fi) ? bRows[matchB.get(fi)] : undefined;
    return {
      playerId: fr.playerId ?? (br ? br.playerId : null),
      name: fr.name || (br ? br.name : ""),
      scores: [...nineScores(fr.scores), ...(br ? nineScores(br.scores) : Array(9).fill(null))],
      out: fr.out ?? null,
      in: br ? (br.in ?? null) : null,
      tot: (br && br.tot != null) ? br.tot : (fr.tot ?? null),
      unsure: [...(fr.unsure || []), ...((br && br.unsure) || [])],
    };
  });
  bRows.forEach((br, bi) => {
    if (!usedB.has(bi)) {
      rows.push({ playerId: br.playerId ?? null, name: br.name || "",
        scores: [...Array(9).fill(null), ...nineScores(br.scores)],
        out: null, in: br.in ?? null, tot: br.tot ?? null, unsure: br.unsure || [] });
    }
  });
  return rows;
}
// Once rows match players, narrow the candidate roster to the setup group
// those players belong to (the card is one group's card). Falls back to
// all round players when no group clearly owns the matched rows.
function narrowTargets(rows, round) {
  const all = allPlayers(round);
  if (!round.groups || !round.groups.length) return all;
  const matchedIds = new Set();
  for (const row of rows || []) {
    let p = null;
    if (row.playerId != null) p = all.find((x) => x.id === Number(row.playerId)) || null;
    if (!p && row.name) p = matchName(row.name, all).player;
    if (p) matchedIds.add(p.id);
  }
  let best = null, bestHits = 0;
  for (const g of round.groups) {
    const hits = g.playerIds.filter((id) => matchedIds.has(id)).length;
    if (hits > bestHits) { best = g; bestHits = hits; }
  }
  if (!best || bestHits < 2) return all;
  const byId = Object.fromEntries(all.map((p) => [p.id, p]));
  const targets = best.playerIds.map((id) => byId[id]).filter(Boolean);
  return targets.length ? targets : all;
}
// A row earns a verification re-read only when it is matched to a player
// and held for a totals mismatch or unsure holes — the cases a careful
// second look can actually fix. Ambiguous/unknown names stay held as-is.
function rereadWorthy(v) {
  return !v.ok && !!v.player && (/holes add to/.test(v.reason || "") || /unsure on hole/.test(v.reason || "") ||
    /readers disagree/.test(v.reason || ""));
}
async function verifyHeldRows(rows, round, roster, reread, guard) {
  const targets = narrowTargets(rows, round);
  const out = (rows || []).slice();
  let budget = 3;
  for (let i = 0; i < out.length && budget > 0; i++) {
    const v = verifyScanRow(out[i], round, roster);
    if (!rereadWorthy(v)) continue;
    if (guard && !guard()) break; // deadline: reply with held rows instead
    budget--;
    let again = null;
    try { again = await reread(out[i], targets, v.reason); } catch { again = null; }
    const candidates = (again && again.rows) || [];
    // Accept only a re-read of the same player that now verifies exactly.
    // When the two readers disagreed, the re-read must also match one
    // reader's full 18 scores — a third version that merely ties to its
    // own read of the totals does not resolve the disagreement.
    const disagree = out[i].readerDisagreement;
    const fixed = candidates.find((r) => {
      const rv = verifyScanRow(r, round, roster);
      if (!rv.ok || rv.player.id !== v.player.id) return false;
      if (!disagree || !disagree.length) return true;
      const sameAs = (arr) => Array.isArray(arr) && arr.length === 18 &&
        arr.every((x, k) => x === rv.scores[k]);
      return sameAs(out[i].scores) || sameAs(out[i].secondReaderScores);
    });
    if (fixed) out[i] = fixed;
  }
  return out;
}
// Oversized for two passes: OpenAI downscales anyway, so extra passes
// only add timeout risk. Single whole-card pass instead.
function isOversizedImage(probe) {
  if (!probe) return false;
  if (probe.bytes && probe.bytes > 12_000_000) return true;
  if (probe.width && probe.height &&
      (probe.width * probe.height > 50_000_000 || Math.max(probe.width, probe.height) > 9000)) return true;
  return false;
}
// ---------- second reader (Muse) cross-check ----------
// Dec 19, 2026: GPT-only reading entered Brad 73 (verified 74) and
// Hunter 84 (verified 86) because a misread digit tied to a misread
// written total. A second, independent reader (Claude whole-card read,
// io.readSecond) now cross-checks every row: any hole where the two
// readers differ holds the row, named in the reply, even if one version
// ties. Rows only one reader found, a failed/absent second reader, or
// no ANTHROPIC_API_KEY all degrade to the previous GPT-only behavior.
function resolveScanPlayer(row, round) {
  const inRound = allPlayers(round);
  if (row.playerId != null) {
    const p = inRound.find((x) => x.id === Number(row.playerId));
    if (p) return p;
  }
  if (row.name) return matchName(row.name, inRound).player;
  return null;
}
function crossCheckRows(rows, secondRows, round) {
  if (!secondRows || !secondRows.length) return rows;
  const secondByPlayer = new Map();
  for (const r of secondRows) {
    const p = resolveScanPlayer(r, round);
    if (p && !secondByPlayer.has(p.id)) secondByPlayer.set(p.id, r);
  }
  for (const row of rows || []) {
    const p = resolveScanPlayer(row, round);
    if (!p) continue;
    const other = secondByPlayer.get(p.id);
    if (!other || !Array.isArray(row.scores) || !Array.isArray(other.scores)) continue;
    const disagreement = [];
    for (let i = 0; i < 18; i++) {
      const a = row.scores[i], b = other.scores[i];
      if (Number.isInteger(a) && Number.isInteger(b) && a !== b) {
        disagreement.push({ hole: i + 1, gpt: a, Muse: b });
      }
    }
    if (disagreement.length) {
      row.readerDisagreement = disagreement;
      row.secondReaderScores = other.scores.slice();
    }
  }
  return rows;
}
async function scanCardFlow(imageUrl, round, roster, io) {
  const targets = allPlayers(round);
  const now = io.now || Date.now;
  const deadline = now() + (io.deadlineMs || 110_000);
  const remaining = () => deadline - now();
  let rows = null;
  let oversized = false;
  // Second reader runs in parallel with the GPT passes; skipped when
  // the budget is already short so it can never delay the reply.
  let secondPromise = null;
  if (io.readSecond && remaining() > 40_000) {
    secondPromise = Promise.resolve()
      .then(() => io.readSecond(imageUrl, targets,
        Math.min(75_000, Math.max(10_000, remaining() - 25_000))))
      .then((r) => (r && r.rows) || null)
      .catch(() => null); // second reader failure = GPT-only behavior
  }
  if (io.probe) {
    try { oversized = isOversizedImage(await io.probe(imageUrl)); }
    catch { oversized = false; } // unknown size is safe: no local decode
  }
  if (!oversized) {
    try {
      const [front, back] = await Promise.all([
        io.readHalf(imageUrl, "front", targets, Math.min(55_000, Math.max(10_000, remaining() - 45_000))),
        io.readHalf(imageUrl, "back", targets, Math.min(55_000, Math.max(10_000, remaining() - 45_000))),
      ]);
      const merged = mergeHalfRows(front && front.rows, back && back.rows);
      if (merged.length) rows = merged;
    } catch { rows = null; }
  }
  if (!rows) {
    // Fallback (or oversized): the original single whole-card pass.
    const whole = await io.readWhole(imageUrl, targets, Math.max(15_000, remaining() - 15_000));
    rows = (whole && whole.rows) || [];
  }
  if (secondPromise) {
    // Wait for the cross-check only while the budget comfortably allows;
    // a slow second reader is dropped, never allowed to delay the reply.
    const waitMs = remaining() - 20_000;
    if (waitMs > 0) {
      const secondRows = await Promise.race([
        secondPromise,
        new Promise((res) => setTimeout(() => res(null), waitMs)),
      ]);
      if (secondRows) rows = crossCheckRows(rows, secondRows, round);
    }
  }
  rows = await verifyHeldRows(rows, round, roster,
    (row, narrowed, why) => io.reread(imageUrl, row, narrowed, why,
      Math.min(45_000, Math.max(10_000, remaining() - 10_000))),
    () => remaining() > 20_000);
  return { rows };
}

// ---------- pending held-row questions (conversational Q&A) ----------
// Dec 19, 2026 (Jon): instead of demanding the full 18-digit string for
// a held row, ask what the player had on the disputed holes and confirm
// that way. Pending entries live in deps.pending (persisted by the Deno
// handler in groupme_bot_state.pending_questions, keyed by group, for
// BOTH dry-run and live chats; live_round/round_draft shapes untouched).
// Entry: { playerId, name, date, scores (candidate), secondScores,
//   questions: [{hole, options:[..]}], answered: {hole: val},
//   out, in, tot }
function pendingFromRow(row, v, round) {
  if (!v.player || !Array.isArray(row.scores) || row.scores.length !== 18 ||
      row.scores.some((x) => !Number.isInteger(x))) return null;
  const questions = [];
  for (const d of row.readerDisagreement || []) {
    questions.push({ hole: d.hole, options: [d.gpt, d.Muse] });
  }
  for (const h of row.unsure || []) {
    if (!questions.some((q) => q.hole === h)) questions.push({ hole: h, options: [] });
  }
  questions.sort((a, b) => a.hole - b.hole);
  return {
    playerId: v.player.id, name: v.player.name, date: round.date,
    scores: row.scores.slice(),
    secondScores: Array.isArray(row.secondReaderScores) ? row.secondReaderScores.slice() : null,
    questions, answered: {},
    out: row.out ?? null, in: row.in ?? null, tot: row.tot ?? null,
  };
}
const pendingRemaining = (p) => p.questions.filter((q) => p.answered[q.hole] === undefined);
// A pending entry is only completable from answers when it retained
// the candidate row (18 integer scores). Legacy entries without one
// must ask for the full row — never enter just the answered hole(s).
const pendingCandidate = (p) => (p && Array.isArray(p.scores) && p.scores.length === 18 &&
  p.scores.every((x) => Number.isInteger(x))) ? p.scores : null;
const pendingNeedsFullRow = (p) =>
  `I don't have ${p.name}'s held card scores saved, so I can't complete that row from one hole. ` +
  `Reply "${p.name} <18 digits>" with the full row, or repost the card photo.`;
function pendingQuestionText(p) {
  const left = pendingRemaining(p);
  if (!left.length) return "";
  const ask = left.map((q, i) =>
    `${i ? "And" : `What did ${p.name.split(" ")[0]} have on`} hole ${q.hole}?` +
    (q.options && q.options.length ? ` (readers saw ${q.options.join(" and ")})` : " (hard to read)")).join(" ");
  return ask + (left.length > 1 ? ` Reply like "${left.map((q) => q.options?.[1] ?? 5).join(" and ")}".` : "");
}
function pendingTies(p, scores) {
  const front = sum(scores.slice(0, 9)), back = sum(scores.slice(9));
  const bad = [];
  if (p.out != null && front !== p.out) bad.push(`OUT ${front} vs card ${p.out}`);
  if (p.in != null && back !== p.in) bad.push(`IN ${back} vs card ${p.in}`);
  if (p.tot != null && front + back !== p.tot) bad.push(`TOT ${front + back} vs card ${p.tot}`);
  return { front, back, total: front + back, bad };
}
// deps: { round, roster, scan(imageUrl) -> {rows}, saveRound(r), dryRun,
//         pending: [], savePending(list) }
async function handlePhoto(imageUrls, deps) {
  const round = deps.round;
  if (!round || !allPlayers(round).length) {
    return { replies: ["I see a scorecard photo, but no game is set up yet. Post the setup first, then the cards."], round: null };
  }
  const entered = [], held = [];
  const scoresBefore = JSON.stringify(round.scores);
  const wasConfirmed = isConfirmed(round);
  if (!Array.isArray(deps.pending)) deps.pending = [];
  let pendingChanged = false;
  for (const url of imageUrls) {
    let scan;
    try { scan = await deps.scan(url, round, deps.roster); }
    catch (e) { held.push(`Couldn't read that photo (${e.message || e}) — try again, closer and flatter.`); continue; }
    for (const row of scan.rows || []) {
      const v = verifyScanRow(row, round, deps.roster);
      if (v.ok) {
        round.scores[v.player.id] = v.scores.slice(); entered.push(v);
        const i = deps.pending.findIndex((p) => p.playerId === v.player.id);
        if (i >= 0) { deps.pending.splice(i, 1); pendingChanged = true; }
      } else {
        held.push(v.reason);
        const entry = pendingFromRow(row, v, round);
        if (entry) {
          const i = deps.pending.findIndex((p) => p.playerId === entry.playerId);
          if (i >= 0) deps.pending[i] = entry; else deps.pending.push(entry);
          pendingChanged = true;
        }
      }
    }
    if (!(scan.rows || []).length) held.push("Couldn't find any player rows on that photo.");
  }
  const scoresChanged = JSON.stringify(round.scores) !== scoresBefore;
  const confirmationReset = scoresChanged && wasConfirmed
    ? await resetConfirmation(round, deps) : false;
  if (entered.length) await deps.saveRound(round);
  if (pendingChanged && deps.savePending) await deps.savePending(deps.pending);
  const lines = [];
  if (entered.length) {
    lines.push("Card entered: " + entered.map((v) => `${v.player.name} ${v.front}/${v.back} = ${v.total}`).join(", ") + ".");
  }
  if (held.length) lines.push("Held (not entered):\n- " + held.join("\n- "));
  if (confirmationReset) lines.push("Scores changed after confirmation — back to provisional; please re-check and confirm again.");
  if (entered.length || held.length) lines.push(standingText(round, deps.pending));
  return { replies: [lines.join("\n")], round: entered.length ? round : null };
}

// ---------- corrections ----------
// "Keith 756464466765556636", "Keith hole 5 = 6", and natural
// variants: "Jay Childs score should be 765676566556546557. Do not
// hold", "Jay scores are <digits>", "<name> <digits> enter anyway",
// "Sean back nine should be <9 digits> force". A human typing a
// named full-18 string is authoritative (see handlePendingAnswer):
// card written totals may be gross where the typed string is net
// (stroke holes), so totals never veto it.
const FORCE_RE = /\b(?:do\s*n['’]?t\s+hold|do\s+not\s+hold|enter\s+(?:it\s+)?anyway|enter\s+it|force(?:\s+it)?|override)\b/i;
function parseCorrection(text, round) {
  let t = (text || "").trim();
  const force = FORCE_RE.test(t);
  if (force) {
    t = t.replace(new RegExp(FORCE_RE.source, "gi"), " ")
      .replace(/\s+/g, " ").replace(/[\s.!,:;]+$/, "").trim();
  }
  t = t.replace(/^(?:please\s+)?(?:enter|force|override)\s+/i, "")
    .replace(/[.!]+$/, "").trim();
  const nameError = (raw) => {
    const match = matchName(raw, allPlayers(round));
    return match.player ? match
      : { error: match.ambiguous?.length ? `"${raw}" could be ${match.ambiguous.join(" or ")}` : `"${raw}" isn't in today's setup` };
  };
  const fullScores = (rawName, digits) => {
    const match = nameError(rawName);
    if (!match.player) return match;
    const scores = digits.split("").map(Number);
    const bad = scores.findIndex((v, i) => v < 1 || v > 2 * PARS[i]);
    if (bad >= 0) return { error: `Hole ${bad + 1} = ${scores[bad]} is over double par — check the string.` };
    return { player: match.player, scores, force };
  };
  const nineScores = (rawName, which, digits) => {
    const match = nameError(rawName);
    if (!match.player) return match;
    const offset = /^back$/i.test(which) ? 9 : 0;
    const scores = digits.split("").map(Number);
    const bad = scores.findIndex((v, i) => v < 1 || v > 2 * PARS[offset + i]);
    if (bad >= 0) return { error: `Hole ${offset + bad + 1} = ${scores[bad]} is over double par — check the string.` };
    return { player: match.player, scores, offset, force };
  };
  let m;
  // Named full 18, plain or with filler: "Jay <digits>",
  // "Jay Childs score should be <digits>", "Jay's scores are <digits>".
  m = t.match(/^(.+?)(?:['’]s)?\s+(?:scores?\s+)?(?:should\s+be|is|are|was|were|:|=)?\s*(\d{18})$/i);
  if (m) return fullScores(m[1], m[2]);
  // Front/back nine, plain or filler: "Sean back 455435656",
  // "Sean back nine should be 455435656", "Sean's front scores are ...".
  m = t.match(/^(.+?)(?:['’]s)?\s+(?:scores?\s+)?(front|back)(?:\s+nine)?(?:\s+scores?)?\s*(?:should\s+be|is|are|was|were|:|=)?\s*(\d{9})$/i);
  if (m) return nineScores(m[1], m[2], m[3]);
  m = t.match(/^(.+?)\s+(\d{9})$/);
  if (m && matchName(m[1], allPlayers(round)).player) {
    return { error: `Is that ${m[1]}'s front or back nine? Reply "${m[1]} back ${m[2]}" or "${m[1]} front ${m[2]}".` };
  }
  m = t.match(/^(.+?)(?:['’]s)?\s+(?:scores?\s+)?(?:should\s+be|is|are|was|were|:|=)?\s*(\d{10,17}|\d{19,})$/i);
  if (m && matchName(m[1], allPlayers(round)).player) {
    return { error: `That string has ${m[2].length} digits — I need 18 (one per hole), or 9 with "front"/"back".` };
  }
  m = t.match(/^(.+?)\s+hole\s*(\d{1,2})\s*(?:=|is|was)?\s*(\d{1,2})$/i);
  if (m) {
    const match = matchName(m[1], allPlayers(round));
    if (!match.player) return match.ambiguous?.length ? { error: `"${m[1]}" could be ${match.ambiguous.join(" or ")}` } : null;
    const hole = Number(m[2]), val = Number(m[3]);
    if (hole < 1 || hole > 18) return { error: `Hole ${hole} doesn't exist.` };
    if (val < 1 || val > 2 * PARS[hole - 1]) return { error: `${val} on hole ${hole} is over double par.` };
    return { player: match.player, hole, val, force };
  }
  return null;
}
async function handleCorrection(text, deps) {
  const lines = (text || "").split(/\n+/).map((s) => s.trim()).filter(Boolean);
  const parsed = lines.map((l) => parseCorrection(l, deps.round));
  if (!parsed.some(Boolean)) return null;
  const round = deps.round;
  const out = [];
  let changed = false;
  const scoresBefore = JSON.stringify(round.scores);
  const wasConfirmed = isConfirmed(round);
  // Held-row card totals, captured before applying: a named full-18
  // string enters even when it differs from the card (gross vs net).
  const heldById = new Map((deps.pending || []).map((p) => [p.playerId, p]));
  for (const c of parsed) {
    if (!c) continue;
    if (c.error) { out.push(c.error); continue; }
    const beforeArr = round.scores[c.player.id] || [];
    const wasEmpty = !beforeArr.some((v) => v !== null && v !== undefined);
    if (c.scores && c.scores.length === 18) round.scores[c.player.id] = c.scores.slice();
    else if (c.scores) {
      if (!Array.isArray(round.scores[c.player.id])) round.scores[c.player.id] = Array(18).fill(null);
      c.scores.forEach((v, i) => { round.scores[c.player.id][c.offset + i] = v; });
    } else {
      if (!Array.isArray(round.scores[c.player.id])) round.scores[c.player.id] = Array(18).fill(null);
      round.scores[c.player.id][c.hole - 1] = c.val;
    }
    changed = true;
    const arr = round.scores[c.player.id];
    const complete = arr.every((v) => v !== null);
    const tot = complete ? ` ${sum(arr.slice(0, 9))}/${sum(arr.slice(9))} = ${sum(arr)}` : "";
    const held = heldById.get(c.player.id);
    const tie = held && complete ? pendingTies(held, arr) : null;
    if (tie && tie.bad.length) {
      out.push(`${c.player.name} entered${tot} — card totals differed (${tie.bad.join("; ")}); ` +
        `entered as typed anyway (card totals may be gross).`);
    } else if (!complete) {
      // Never let a partial row look entered: name exactly how much
      // is in. A single hole into an empty row is usually a held-card
      // answer whose pending entry was lost — say how to fix it.
      const inCount = arr.filter((v) => v !== null && v !== undefined).length;
      out.push(`${c.player.name} updated — but only ${inCount}/18 holes are entered for ${c.player.name.split(" ")[0]}; ` +
        `the rest of the card is NOT in.` +
        (wasEmpty
          ? ` If that was answering a held card, I don't have the held row saved — reply "${c.player.name} <18 digits>" with the full row, or repost the card photo.`
          : ""));
    } else out.push(`${c.player.name} updated${tot}.`);
  }
  const scoresChanged = JSON.stringify(round.scores) !== scoresBefore;
  const confirmationReset = scoresChanged && wasConfirmed
    ? await resetConfirmation(round, deps) : false;
  if (changed) await deps.saveRound(round);
  if (changed) {
    // A correction that completes a held player's row resolves it.
    if (Array.isArray(deps.pending) && deps.pending.length) {
      const before = deps.pending.length;
      for (let i = deps.pending.length - 1; i >= 0; i--) {
        const arr = round.scores[deps.pending[i].playerId] || [];
        if (arr.length === 18 && arr.every((v) => v !== null && v !== undefined)) deps.pending.splice(i, 1);
      }
      if (deps.pending.length !== before && deps.savePending) await deps.savePending(deps.pending);
    }
    if (confirmationReset) out.push("Scores changed after confirmation — back to provisional; please re-check and confirm again.");
    out.push(standingText(round, deps.pending));
  }
  return { replies: [out.join("\n")], round: changed ? round : null };
}

// "Card says 54 49", "Jay Childs card says 54 front 49 back",
// "card totals are 54/49", "card says front 54 back 49". Only
// meaningful while a row is held: updates the held card totals.
function parseCardTotals(text) {
  const t = (text || "").trim().replace(/[.!]+$/, "");
  let m = t.match(/^(?:(.+?)\s+)?(?:the\s+)?card(?:\s+totals?)?\s+(?:says|say|is|are|shows?|:|=)?\s*(?:front|out)\s*(\d{1,3})\s*(?:,|and|\s)\s*(?:back|in)\s*(\d{1,3})$/i);
  if (!m) m = t.match(/^(?:(.+?)\s+)?(?:the\s+)?card(?:\s+totals?)?\s+(?:says|say|is|are|shows?|:|=)?\s*(\d{1,3})\s*(?:front|out)?\s*(?:\/|,|and|\s)\s*(\d{1,3})\s*(?:back|in)?$/i);
  if (!m) return null;
  const out = Number(m[2]), inn = Number(m[3]);
  if (out < 25 || out > 80 || inn < 25 || inn > 80) return null;
  let name = (m[1] || "").trim().replace(/['’]s$/, "");
  if (/^the$/i.test(name)) name = "";
  return { name: name || null, out, in: inn };
}

// Answer to a pending held-row question. Runs BEFORE generic
// corrections/audit, only when a pending question exists for this
// group, so bare numbers in normal chat stay ignored. Accepts:
// "5", "5 and 6", "5, 6", "hole 5 = 5", "Brad hole 5 was 5",
// "Brad 5 6", full 18 digits, front/back nine strings.
async function handlePendingAnswer(text, deps) {
  const round = deps.round;
  if (!round || !Array.isArray(deps.pending) || !deps.pending.length) return null;
  // Expire questions from a previous round/date, and drop entries
  // whose candidate row is already entered verbatim (a resolved entry
  // resurrected by a concurrent invocation's stale snapshot merge).
  for (let i = deps.pending.length - 1; i >= 0; i--) {
    const p = deps.pending[i];
    const cand = pendingCandidate(p);
    const entered = round.scores[p.playerId] || [];
    if (p.date !== round.date ||
        (cand && entered.length === 18 &&
         entered.every((v) => v !== null && v !== undefined))) {
      deps.pending.splice(i, 1);
    }
  }
  if (!deps.pending.length) {
    if (deps.savePending) await deps.savePending(deps.pending);
    return null;
  }
  // Split multi-answer messages into one answer per segment: newlines,
  // semicolons, or sentences (Dec 26, 2026: "Paul Hicks 6 and 2. Brent
  // Whitmire 4. Jay Childs 5 and 5." in one line fell through to the LLM).
  const lines = (text || "").split(/\n+/)
    .flatMap((s) => s.split(/;\s*|\.\s+(?=[A-Z@])/))
    .map((s) => stripAddress(s).replace(/\.\s*$/, "")).filter(Boolean);
  const replies = [];
  const scoresBefore = JSON.stringify(round.scores);
  const wasConfirmed = isConfirmed(round);
  let handled = false, roundChanged = false, pendingChanged = false;

  const cardTotalsText = (p) =>
    `${p.out ?? "?"}/${p.in ?? "?"}${p.tot != null ? " = " + p.tot : ""}`;
  const enterPending = (p, scores, note) => {
    round.scores[p.playerId] = scores.slice(); roundChanged = true;
    const i = deps.pending.indexOf(p);
    if (i >= 0) deps.pending.splice(i, 1);
    pendingChanged = true;
    replies.push(note);
  };
  // A named full-18 string typed by a human is authoritative: it
  // enters even when the card's written totals differ (they may be
  // gross where the string is net, e.g. stroke holes). The reply
  // names the difference so it is never silent.
  const enterAuthoritative = (p, scores) => {
    const t = pendingTies(p, scores);
    if (!t.bad.length) {
      enterPending(p, scores, `${p.name} confirmed ${t.front}/${t.back} = ${t.total} — entered.`);
    } else {
      enterPending(p, scores,
        `${p.name} entered ${t.front}/${t.back} = ${t.total} — card totals said ${cardTotalsText(p)} ` +
        `(${t.bad.join("; ")}); entered as typed anyway (card totals may be gross).`);
    }
  };
  const finishEntry = async (p, scores) => {
    if (!Array.isArray(scores) || scores.length !== 18 ||
        scores.some((x) => !Number.isInteger(x))) {
      replies.push(pendingNeedsFullRow(p));
      return;
    }
    const t = pendingTies(p, scores);
    if (t.bad.length) {
      p.scores = scores.slice(); pendingChanged = true;
      replies.push(`That gives ${p.name} ${t.front}/${t.back} = ${t.total}, but it doesn't tie to the card (${t.bad.join("; ")}) — still held. ` +
        `Check the hole scores again, or reply "${p.name} ${scores.join("")}" to enter it anyway (card totals may be gross).`);
      return;
    }
    enterPending(p, scores, `${p.name} confirmed ${t.front}/${t.back} = ${t.total} — entered.`);
  };
  const applyAnswers = async (p, pairs) => {
    if (!pendingCandidate(p)) { replies.push(pendingNeedsFullRow(p)); return; }
    for (const [hole, val] of pairs) {
      if (val < 1 || val > 2 * PARS[hole - 1]) {
        replies.push(`${val} on hole ${hole} is over double par — check that one.`);
        return;
      }
    }
    for (const [hole, val] of pairs) { p.answered[hole] = val; p.scores[hole - 1] = val; }
    pendingChanged = true;
    const left = pendingRemaining(p);
    if (left.length) {
      const got = pairs.map(([h, v]) => `hole ${h} = ${v}`).join(", ");
      replies.push(`Got it — ${p.name.split(" ")[0]} ${got}. ${pendingQuestionText(p)}`);
      return;
    }
    await finishEntry(p, p.scores);
  };

  for (const line of lines) {
    // "Card says 54 49" / "Jay Childs card says 54 front 49 back":
    // update the held card totals and re-check the candidate. Never
    // falls through to the LLM while a row is held.
    const card = parseCardTotals(line);
    if (card) {
      let p = null;
      if (card.name) {
        const m = matchName(card.name, allPlayers(round));
        if (m.player) p = deps.pending.find((x) => x.playerId === m.player.id) || null;
        if (!p) {
          handled = true;
          replies.push(m.player
            ? `${m.player.name} isn't held right now, so there's no card total to update.`
            : m.ambiguous?.length
              ? `"${card.name}" could be ${m.ambiguous.join(" or ")}.`
              : `"${card.name}" isn't in today's setup.`);
          continue;
        }
      } else if (deps.pending.length === 1) p = deps.pending[0];
      else {
        handled = true;
        replies.push(`Which player's card — ${deps.pending.map((x) => x.name).join(" or ")}? ` +
          `Reply like "${deps.pending[0].name} card says ${card.out} ${card.in}".`);
        continue;
      }
      handled = true;
      if (!pendingCandidate(p)) { replies.push(pendingNeedsFullRow(p)); continue; }
      p.out = card.out; p.in = card.in; p.tot = card.out + card.in;
      pendingChanged = true;
      const t = pendingTies(p, p.scores);
      if (!t.bad.length) {
        enterPending(p, p.scores,
          `Card totals updated to ${card.out}/${card.in} = ${card.out + card.in} — ` +
          `${p.name} confirmed ${t.front}/${t.back} = ${t.total} — entered.`);
      } else {
        const diff = Math.abs(t.total - p.tot);
        replies.push(`Card totals for ${p.name} updated to ${card.out}/${card.in} = ${p.tot}, ` +
          `but the held scores add to ${t.front}/${t.back} = ${t.total} (${t.bad.join("; ")}) — still held.` +
          (diff > 0 && diff <= 2
            ? ` That's a ${diff}-stroke difference, like net scores against gross card totals (stroke hole).`
            : "") +
          ` Reply "${p.name} ${p.scores.join("")}" to enter those scores anyway (card totals may be gross), ` +
          `or send the corrected 18 digits.`);
      }
      continue;
    }
    // Full correction forms naming a pending player: a named full-18
    // string always enters (authoritative); front/back nine fills
    // the candidate row and tie-checks, unless forced.
    const corr = parseCorrection(line, round);
    if (corr && !corr.error && corr.player) {
      const p = deps.pending.find((x) => x.playerId === corr.player.id);
      if (p) {
        handled = true;
        if (corr.scores && corr.scores.length === 18) enterAuthoritative(p, corr.scores);
        else if (corr.scores) {
          if (!pendingCandidate(p)) { replies.push(pendingNeedsFullRow(p)); continue; }
          const scores = p.scores.slice();
          corr.scores.forEach((v, i) => { scores[corr.offset + i] = v; });
          p.questions.forEach((q) => {
            if (q.hole > corr.offset && q.hole <= corr.offset + 9) p.answered[q.hole] = scores[q.hole - 1];
          });
          pendingChanged = true;
          if (corr.force) enterAuthoritative(p, scores);
          else if (pendingRemaining(p).length) {
            p.scores = scores;
            replies.push(`Got it. ${pendingQuestionText(p)}`);
          } else await finishEntry(p, scores);
        } else await applyAnswers(p, [[corr.hole, corr.val]]);
        continue;
      }
      continue; // correction for a non-pending player: generic handler
    }
    // Name prefix? Longest leading words matching a pending player.
    let target = null, rest = line;
    const words = line.replace(/[:]/g, " ").split(/\s+/).filter(Boolean);
    for (let n = Math.min(3, words.length - 1); n >= 1 && !target; n--) {
      const m = matchName(words.slice(0, n).join(" "), deps.pending.map((p) => ({ id: p.playerId, name: p.name })));
      if (m.player) {
        target = deps.pending.find((p) => p.playerId === m.player.id);
        rest = words.slice(n).join(" ");
      }
    }
    // Hole-qualified pairs: "hole 5 = 5", "hole 5 was 5 and hole 8 = 6",
    // and value-first natural phrasing (Dec 26, 2026: "Paul had a 6 on 1
    // and a 2 on hole 4" fell through to the LLM, which wrongly demanded
    // the full 18): "had a 6 on 1", "a 2 on hole 4".
    const pairMatches = [...rest.matchAll(/hole\s*(\d{1,2})\s*(?:=|was|is|:)?\s*(\d{1,2})/gi)];
    const stripped = rest.replace(/hole\s*\d{1,2}\s*(?:=|was|is|:)?\s*\d{1,2}/gi, "")
      .replace(/\band\b/gi, "").replace(/[\s,.]/g, "");
    const valueOnHole = [...rest.matchAll(/(\d{1,2})\s+on\s+(?:hole\s*)?(\d{1,2})/gi)];
    const strippedValueOnHole = rest
      .replace(/\d{1,2}\s+on\s+(?:hole\s*)?\d{1,2}/gi, "")
      .replace(/\b(?:had|has|made|got|a|an|and)\b/gi, "").replace(/[\s,.]/g, "");
    let pairs = null, bareValues = null;
    if (pairMatches.length && !stripped) {
      pairs = pairMatches.map((m) => [Number(m[1]), Number(m[2])]);
    } else if (valueOnHole.length && !strippedValueOnHole) {
      pairs = valueOnHole.map((m) => [Number(m[2]), Number(m[1])]);
    } else if (target && /^(\d{1,2})\s*(?:=|:)\s*(\d{1,2})$/.test(rest)) {
      // "Ray Black 17 = 5" — hole number, then value.
      const m = rest.match(/^(\d{1,2})\s*(?:=|:)\s*(\d{1,2})$/);
      pairs = [[Number(m[1]), Number(m[2])]];
    } else if (/^\d{18}$/.test(rest.replace(/\s/g, ""))) {
      bareValues = null;
      if (!target && deps.pending.length === 1) target = deps.pending[0];
      if (target) {
        handled = true;
        await finishEntry(target, rest.replace(/\s/g, "").split("").map(Number));
        continue;
      }
      continue;
    } else if (/^\d{1,2}(?:\s*(?:,|and)\s*\d{1,2}|\s+\d{1,2})*$/i.test(rest)) {
      bareValues = rest.match(/\d{1,2}/g).map(Number);
    } else {
      continue; // not an answer shape: let other handlers see it
    }
    if (!target) {
      const withQuestions = deps.pending.filter((p) => p.questions.length);
      // Infer the player when the answer shape fits exactly one held
      // row: hole-qualified pairs naming only that row's disputed
      // holes, or a bare-value count matching only that row's
      // remaining questions ("6 and 6 and 6 and 6 and 6" = Keith,
      // not Ray, when both are held).
      const fits = withQuestions.filter((p) => {
        const rem = pendingRemaining(p).map((q) => q.hole);
        if (pairs) return pairs.every(([h]) => rem.includes(h));
        if (bareValues) return bareValues.length > 1 && bareValues.length === rem.length;
        return false;
      });
      if (fits.length === 1) target = fits[0];
      else if (withQuestions.length === 1) target = withQuestions[0];
      else if (withQuestions.length > 1) {
        handled = true;
        replies.push(`Which player — ${withQuestions.map((p) => p.name).join(" or ")}? Reply like "${withQuestions[0].name.split(" ")[0]} ${rest}".`);
        continue;
      } else continue;
    }
    handled = true;
    if (pairs) { await applyAnswers(target, pairs); continue; }
    // Bare values map to remaining question holes in order; when all
    // were answered but didn't tie, they re-map to all question holes.
    let holes = pendingRemaining(target).map((q) => q.hole);
    if (!holes.length) holes = target.questions.map((q) => q.hole);
    if (!holes.length) {
      replies.push(`${target.name} needs the full row — reply "${target.name} front <9 digits>", "${target.name} back <9 digits>", or the full 18 digits.`);
      continue;
    }
    if (bareValues.length === 2 && holes.length === 1 && bareValues[0] === holes[0]) {
      // "Ray 17 5" — hole number, then value.
      await applyAnswers(target, [[holes[0], bareValues[1]]]);
      continue;
    }
    if (bareValues.length > holes.length) {
      replies.push(`I only need ${holes.length} score${holes.length > 1 ? "s" : ""} for ${target.name} (hole${holes.length > 1 ? "s" : ""} ${holes.join(", ")}) — got ${bareValues.length}.`);
      continue;
    }
    await applyAnswers(target, bareValues.map((v, i) => [holes[i], v]));
  }
  if (!handled) return null;
  const confirmationReset = roundChanged &&
    JSON.stringify(round.scores) !== scoresBefore && wasConfirmed
    ? await resetConfirmation(round, deps) : false;
  if (roundChanged) await deps.saveRound(round);
  if (pendingChanged && deps.savePending) await deps.savePending(deps.pending);
  if (confirmationReset) replies.push("Scores changed after confirmation — back to provisional; please re-check and confirm again.");
  if (roundChanged) replies.push(standingText(round, deps.pending));
  const next = deps.pending.find((p) => pendingRemaining(p).length);
  if (next && roundChanged) replies.push(pendingQuestionText(next));
  return { replies: [replies.join("\n")], round: roundChanged ? round : null };
}

// ---------- audit questions ----------
// Deterministic patterns answer first (exact, free). Addressed
// free-form questions fall through to an LLM layer that may only
// select/phrase from a fact pack computed here from the ENGINE —
// it never invents numbers and never writes anything.
// Addressed = bot @mention (attachment or text), bot/scorekeeper/
// audit prefix, OR one of the specific question patterns below.
// Normal chat that matches none of these gets no reply.
const HELP_TEXT = [
  "I can answer from the audit trail. Try:",
  '- "why did we lose the 3/4 bet" (or win)',
  '- "show hole 14"',
  '- "birdies"',
  '- "what does Keith owe" / "what does Keith collect"',
  '- "standings" or "settlement"',
  '- "confirm" once all cards are in and the totals look right',
  '- "what if Brad hole 5 was 5"',
  '- or tag me (@AI) and ask anything about the round',
  'Corrections: "Keith 756464466765556636" (a named 18-digit string always enters, even if card totals differ), "Sean back 455435656", or "Keith hole 5 = 6".',
].join("\n");

function stripAddress(text) {
  return (text || "").trim()
    .replace(/@\s*(?:ai\s+)?scorekeeper\b[:,]?\s*/gi, "")
    .replace(/@\s*bot\b[:,]?\s*/gi, "")
    .replace(/@\s*ai\b[:,]?\s*/gi, "")
    .replace(/^(hey\s+)?(bot|scorekeeper|audit)\b[:,]?\s*/i, "")
    .trim();
}
// GroupMe mention attachments: [{type:"mentions", user_ids:[...],
// loci:[[start,length],...]}] into the message text. The bot's own
// user_id is unknown, so a mention counts only when the mentioned
// text resembles the bot's name — mentioning another member must
// never trigger the bot.
function mentionTexts(msg) {
  const text = (msg && msg.text) || "";
  const out = [];
  for (const a of (msg && msg.attachments) || []) {
    if (!a || a.type !== "mentions" || !Array.isArray(a.loci)) continue;
    for (const loc of a.loci) {
      if (Array.isArray(loc) && loc.length >= 2) out.push(text.substr(loc[0], loc[1]));
    }
  }
  return out;
}
function isBotMentionText(s) {
  const t = String(s || "").toLowerCase().replace(/^@\s*/, "").replace(/[^a-z ]/g, " ").replace(/\s+/g, " ").trim();
  return t === "bot" || t === "ai" || /(^| )(ai )?scorekeeper( |$)/.test(t);
}
function hasBotMention(msg) {
  if (mentionTexts(msg).some(isBotMentionText)) return true;
  return /@\s*(?:ai\s+)?scorekeeper\b/i.test((msg && msg.text) || "") ||
    /@\s*bot\b/i.test((msg && msg.text) || "") ||
    /@\s*ai\b/i.test((msg && msg.text) || "");
}
function isAddressed(text, msg) {
  const t = (text || "").trim();
  if (hasBotMention(msg || { text })) return true;
  // A mention attachment naming only other members: addressed to
  // them, not the bot, even if the words match a pattern.
  const mentions = mentionTexts(msg || {});
  if (mentions.length) return false;
  if (/^@/.test(t)) return false; // @someone-else
  if (/^(hey\s+)?(bot|scorekeeper|audit)\b/i.test(t)) return true;
  return /^(why did|show hole|what does .+ (owe|collect|get)|what if|birdies\??|standings\??|settlement\??|totals\??|help\??)$/i.test(t) ||
    /^(why did|show hole|what if)\b/i.test(t) ||
    /^what does .+ (owe|collect|get)\b/i.test(t) ||
    /^what did .+ (shoot|score|have)\b/i.test(t) ||
    /^how did .+ do\??$/i.test(t) ||
    /^who (won|owes|collects|pays)\b/i.test(t) ||
    /^.+['’]s scores?\??$/i.test(t);
}

function birdiePts(r, pid) {
  const arr = r.scores[pid] || [];
  let pts = 0; const holes = [];
  arr.forEach((v, i) => { if (v !== null && v !== undefined && PARS[i] - v >= 1) { pts += Math.min(PARS[i] - v, 3); holes.push(i + 1); } });
  return { pts, holes };
}

function auditBetText(r, betIdx) {
  const eng = engineFor(r);
  const trail = eng.auditTrail().bets[betIdx];
  if (!trail) return `There's no bet ${betIdx + 1} in this game. Bets are ${betLabels(r)}.`;
  const label = r.settings.bets[betIdx].map((n) => n + 1).join("/");
  const lines = [`${label} balls bet (${trail.description}): Team 1 won ${trail.total.t1}, Team 2 won ${trail.total.t2} (front + back, presses included).`];
  for (const nine of [0, 1]) {
    const holes = trail.holes.slice(nine * 9, nine * 9 + 9);
    const played = holes.filter((h) => h.winner !== "void");
    if (!played.length) { lines.push(`${nine ? "Back" : "Front"}: no holes fielded yet.`); continue; }
    const seg = played.map((h) => `H${h.hole} ${h.t1}-${h.t2}${h.winner === "tie" ? "=" : h.winner === "team1" ? " T1" : " T2"}`).join(", ");
    lines.push(`${nine ? "Back" : "Front"} (T1 sum-T2 sum): ${seg}`);
    // Presses: a press spawned on hole h starts running on h+1.
    const spawns = [];
    for (let i = 0; i < holes.length; i++) {
      const cur = holes[i].presses, next = i + 1 < holes.length ? holes[i + 1].presses : null;
      if (cur !== null && next !== null && next > cur) spawns.push(`press off H${holes[i].hole}`);
    }
    const last = played[played.length - 1];
    lines.push(`  ${spawns.length ? spawns.join(", ") + "; " : "no presses; "}nine tally T1 ${last.tally[0]} – T2 ${last.tally[1]}.`);
  }
  const row = eng.settle(18).rows[betIdx];
  if (row) lines.push(`Money on this bet: T1 ${moneyFmt(row.team1Amt)}/player · T2 ${moneyFmt(row.team2Amt)}/player.`);
  return lines.join("\n");
}

function auditHoleText(r, hole) {
  const i = hole - 1;
  const eng = engineFor(r);
  const lines = [`Hole ${hole} (par ${PARS[i]}):`];
  for (const [label, team] of [["Team 1", r.team1], ["Team 2", r.team2]]) {
    lines.push(`${label}: ` + team.map((p) => `${p.name.split(" ")[0]} ${r.scores[p.id]?.[i] ?? "–"}`).join(", "));
  }
  const winners = eng.getHoleWinner(hole) || [];
  r.settings.bets.forEach((pl, bi) => {
    const trail = eng.auditTrail().bets[bi].holes[i];
    const label = pl.map((n) => n + 1).join("/");
    if (!trail || trail.winner === "void") lines.push(`${label} balls: void (a team can't field it yet)`);
    else lines.push(`${label} balls: T1 ${trail.t1} vs T2 ${trail.t2} — ${trail.winner === "tie" ? "halved" : trail.winner === "team1" ? "Team 1" : "Team 2"}`);
  });
  const birds = allPlayers(r).filter((p) => { const v = r.scores[p.id]?.[i]; return v !== null && v !== undefined && v < PARS[i]; })
    .map((p) => `${p.name} (${r.scores[p.id][i]})`);
  if (birds.length) lines.push(`Under par: ${birds.join(", ")}`);
  return lines.join("\n");
}

// Deterministic audit answers; null = no pattern matched (the LLM
// layer may try if the message was addressed to the bot).
function deterministicAnswer(rawText, r, pending) {
  const text = stripAddress(rawText).replace(/\?+$/, "").trim();
  const t = text.toLowerCase().replace(/\?+$/, "").trim();
  if (!r || !allPlayers(r).length) return "No game is set up yet, so there's nothing to audit. Post the setup first.";
  if (/^(help|what can you do)$/.test(t)) return HELP_TEXT;
  let m;
  if ((m = t.match(/why did (?:we|team ?[12]|they) (?:lose|win) (?:the )?(\d+)\s*[/&-]\s*(\d+) bet/)) ||
      (m = t.match(/(?:explain|audit) (?:the )?(\d+)\s*[/&-]\s*(\d+) bet/))) {
    const idx = r.settings.bets.findIndex((pl) => pl.length === 2 && pl[0] + 1 === Number(m[1]) && pl[1] + 1 === Number(m[2]));
    if (idx < 0) return `There's no ${m[1]}/${m[2]} bet in this game. Bets are ${betLabels(r)}.`;
    return auditBetText(r, idx);
  }
  if ((m = t.match(/show hole (\d{1,2})/)) || (m = t.match(/^hole (\d{1,2})$/))) {
    const hole = Number(m[1]);
    if (hole < 1 || hole > 18) return `Hole ${hole} doesn't exist.`;
    return auditHoleText(r, hole);
  }
  if (/^birdies$/.test(t) || /how many birdies/.test(t)) {
    const res = engineFor(r).settle(18);
    const row = res.rows.find((x) => x.key === "birdie");
    const per = allPlayers(r).map((p) => ({ p, ...birdiePts(r, p.id) })).filter((x) => x.pts > 0)
      .sort((a, b) => b.pts - a.pts)
      .map((x) => `${x.p.name} ${x.pts} (hole${x.holes.length > 1 ? "s" : ""} ${x.holes.join(", ")})`);
    return `Birdie points: Team 1 ${row ? row.t1 : 0} – Team 2 ${row ? row.t2 : 0}.` +
      (per.length ? `\n${per.join("\n")}` : "\nNobody under par yet.");
  }
  if ((m = text.match(/^what does (.+?) (owe|collect|get)\b/i))) {
    const match = matchName(m[1], allPlayers(r));
    if (!match.player) return match.ambiguous?.length ? `"${m[1]}" could be ${match.ambiguous.join(" or ")}.` : `"${m[1]}" isn't in today's setup.`;
    const res = engineFor(r).settle(18);
    const amt = res.money[match.player.id] || 0;
    const team = teamOf(r, match.player.id);
    const verb = amt > 0 ? `collects ${moneyFmt(amt)}` : amt < 0 ? `owes ${moneyFmt(-amt)}` : "is square";
    const prov = isComplete(r) && !isConfirmed(r);
    return `${match.player.name} (Team ${team}) ${verb}${isComplete(r) ? "" : " so far"}` +
      `${prov ? " (provisional — awaiting captain confirmation)" : ""}.\n` +
      settlementText(r, prov ? `PROVISIONAL settlement — Team 1 ${res.t1Bets} bets, Team 2 ${res.t2Bets} bets` : undefined).text;
  }
  if ((m = text.match(/^what did (.+?) (?:shoot|score|have)(?: on hole (\d{1,2}))?$/i)) ||
      (m = text.match(/^how did (.+?) do$/i)) ||
      (m = text.match(/^(.+?)['’]s scores?$/i))) {
    const match = matchName(m[1], allPlayers(r));
    if (!match.player) return match.ambiguous?.length ? `"${m[1]}" could be ${match.ambiguous.join(" or ")}.` : `"${m[1]}" isn't in today's setup.`;
    const arr = r.scores[match.player.id] || [];
    if (m[2]) {
      const hole = Number(m[2]);
      if (hole < 1 || hole > 18) return `Hole ${hole} doesn't exist.`;
      const v = arr[hole - 1];
      return v === null || v === undefined
        ? `${match.player.name} has no score entered on hole ${hole} yet.`
        : `${match.player.name} had ${v} on hole ${hole} (par ${PARS[hole - 1]}).`;
    }
    const entered = arr.filter((v) => v !== null && v !== undefined).length;
    if (!entered) return `${match.player.name} has no scores entered yet.`;
    const shown = arr.map((v) => v ?? "–").join(" ");
    if (entered === 18) {
      return `${match.player.name} shot ${sum(arr.slice(0, 9))}/${sum(arr.slice(9))} = ${sum(arr)}.\n${shown}`;
    }
    return `${match.player.name} has ${entered}/18 holes entered so far.\n${shown}`;
  }
  if (/^who (won|owes|collects|pays)\b/.test(t) && /\b(money|owes|collects|pays|today|round|game)\b/.test(t) &&
      !/\b(front|back) nine\b/.test(t)) {
    const res = engineFor(r).settle(18);
    const prov = isComplete(r) && !isConfirmed(r);
    if (!res.totalNet) return `Nobody — it's square${isComplete(r) ? "" : " so far"}${prov ? " (provisional — awaiting captain confirmation)" : ""}. Bets T1 ${res.t1Bets} – T2 ${res.t2Bets}.`;
    const winTeam = res.totalNet > 0 ? 1 : 2, loseTeam = winTeam === 1 ? 2 : 1;
    const winAmt = winTeam === 1 ? res.team1Amt : res.team2Amt;
    const loseAmt = loseTeam === 1 ? res.team1Amt : res.team2Amt;
    return `Team ${winTeam} ${isComplete(r) ? "won" : "is winning"} the money: each Team ${winTeam} player collects ${moneyFmt(winAmt)}, ` +
      `each Team ${loseTeam} player owes ${moneyFmt(-loseAmt)}${isComplete(r) ? "" : " so far"} ` +
      `(bets T1 ${res.t1Bets} – T2 ${res.t2Bets})${prov ? " — provisional, awaiting captain confirmation" : ""}. Everyone on a team gets/pays the same.`;
  }
  if (/^(standings|settlement|totals|score|who'?s winning)$/.test(t)) return standingText(r, pending);
  if ((m = text.match(/^what if (.+?) hole (\d{1,2}) (?:was|is|=) (\d{1,2})$/i))) {
    const match = matchName(m[1], allPlayers(r));
    if (!match.player) return match.ambiguous?.length ? `"${m[1]}" could be ${match.ambiguous.join(" or ")}.` : `"${m[1]}" isn't in today's setup.`;
    const hole = Number(m[2]), val = Number(m[3]);
    if (hole < 1 || hole > 18) return `Hole ${hole} doesn't exist.`;
    const before = engineFor(r).settle(18);
    const scores = JSON.parse(JSON.stringify(r.scores));
    if (!Array.isArray(scores[match.player.id])) scores[match.player.id] = Array(18).fill(null);
    const was = scores[match.player.id][hole - 1];
    scores[match.player.id][hole - 1] = val;
    const after = engineFor(r, scores).settle(18);
    return `What if ${match.player.name} hole ${hole} was ${val} (now ${was ?? "blank"}): bets T1 ${before.t1Bets}–${before.t2Bets} → ${after.t1Bets}–${after.t2Bets}; ` +
      `T1 ${moneyFmt(before.team1Amt)} → ${moneyFmt(after.team1Amt)}/player, T2 ${moneyFmt(before.team2Amt)} → ${moneyFmt(after.team2Amt)}/player. (Nothing changed.)`;
  }
  return null;
}
function answerQuestion(rawText, r, pending) {
  return deterministicAnswer(rawText, r, pending) ?? HELP_TEXT;
}

// ---------- LLM question layer (addressed free-form only) ----------
// The model gets ONLY this fact pack, computed deterministically
// from the ENGINE/auditTrail, and may select/phrase from it. It
// cannot write anything; corrections/setup/photos route first.
function settleSummary(res) {
  return {
    team1Bets: res.t1Bets, team2Bets: res.t2Bets,
    team1PerPlayer: res.team1Amt, team2PerPlayer: res.team2Amt,
    rows: res.rows.map((row) => ({
      label: row.label, team1: row.t1, team2: row.t2, net: row.net,
      team1Amt: row.team1Amt, team2Amt: row.team2Amt,
    })),
  };
}
function buildFactPack(r) {
  const eng = engineFor(r);
  const res = eng.settle(18);
  const trail = eng.auditTrail();
  const groupOf = {};
  (r.groups || []).forEach((g) => (g.playerIds || []).forEach((id) => { groupOf[id] = g.id; }));
  // Back nine standalone: presses reset at hole 10 anyway, so an
  // engine over back-nine scores only settles that nine on its own.
  const backScores = {};
  allPlayers(r).forEach((p) => {
    const a = r.scores[p.id] || [];
    backScores[p.id] = Array.from({ length: 18 }, (_, i) => (i < 9 ? null : (a[i] ?? null)));
  });
  const players = allPlayers(r).map((p) => {
    const a = Array.from({ length: 18 }, (_, i) => r.scores[p.id]?.[i] ?? null);
    const entered = a.filter((v) => v !== null);
    const front = a.slice(0, 9), back = a.slice(9);
    const b = birdiePts(r, p.id);
    return {
      name: p.name, team: teamOf(r, p.id), group: groupOf[p.id] || null, tee: p.tees || null,
      scores: a, holesEntered: entered.length,
      front: front.every((v) => v !== null) ? sum(front) : null,
      back: back.every((v) => v !== null) ? sum(back) : null,
      total: entered.length === 18 ? sum(a) : null,
      birdiePoints: b.pts, birdieHoles: b.holes,
      money: res.money[p.id] ?? 0,
    };
  });
  const birdRow = res.rows.find((x) => x.key === "birdie");
  const holes = PARS.map((par, i) => ({
    hole: i + 1, par,
    underPar: players.filter((p) => p.scores[i] !== null && p.scores[i] < par)
      .map((p) => `${p.name} ${p.scores[i]}`),
    bets: trail.bets.map((bt, bi) => {
      const h = bt.holes[i];
      return {
        bet: r.settings.bets[bi].map((n) => n + 1).join("/"),
        team1BallSum: h.t1, team2BallSum: h.t2, winner: h.winner,
        pressesRunning: h.presses, nineTally: h.tally,
      };
    }),
  }));
  const betAudit = trail.bets.map((bt, bi) => {
    const spawns = [];
    for (let nine = 0; nine < 2; nine++) {
      const hs = bt.holes.slice(nine * 9, nine * 9 + 9);
      for (let i = 0; i + 1 < hs.length; i++) {
        if (hs[i].presses !== null && hs[i + 1].presses !== null && hs[i + 1].presses > hs[i].presses) {
          spawns.push(hs[i].hole);
        }
      }
    }
    return {
      bet: r.settings.bets[bi].map((n) => n + 1).join("/"),
      description: bt.description,
      total: bt.total, pressSpawnedAfterHoles: spawns,
    };
  });
  const facts = {
    date: r.date, complete: isComplete(r),
    confirmed: isConfirmed(r),
    provisional: isComplete(r) && !isConfirmed(r),
    cardsComplete: `${completeCount(r)}/${allPlayers(r).length}`,
    pars: PARS.slice(),
    settings: {
      betAmount: r.settings.betAmount, bets: betLabels(r),
      birdieBonus: !!r.settings.birdieBonus,
      parOrBetterBonus: !!r.settings.parOrBetterBonus,
      allBalls: !!r.settings.allBalls,
      ...(r.settings.allBalls
        ? { allBallsHoles: [r.settings.allBallsFront, r.settings.allBallsBack] } : {}),
      note: "Nassau ball bets per nine with automatic two-down presses; losing team pays betAmount per net bet each, winners split the pot. Birdie bonus: 1 point per stroke under par (max 3/hole), each point is a bet.",
    },
    teams: { team1: r.team1.map((p) => p.name), team2: r.team2.map((p) => p.name) },
    groups: (r.groups || []).map((g) => ({
      group: g.id,
      players: (g.playerIds || []).map((id) => allPlayers(r).find((p) => p.id === id)?.name).filter(Boolean),
    })),
    settlement: settleSummary(res),
    frontNine: settleSummary(eng.settle(9)),
    backNineStandalone: settleSummary(engineFor(r, backScores).settle(18)),
    birdies: {
      team1Points: birdRow ? birdRow.t1 : 0, team2Points: birdRow ? birdRow.t2 : 0,
      byPlayer: players.filter((p) => p.birdiePoints > 0)
        .map((p) => ({ name: p.name, team: p.team, points: p.birdiePoints, holes: p.birdieHoles })),
    },
    players, holes, betAudit,
  };
  // Cap size: drop per-hole bet detail first, then hole rows.
  if (JSON.stringify(facts).length > 24000) {
    facts.holes = facts.holes.map((h) => ({ hole: h.hole, par: h.par, underPar: h.underPar }));
  }
  if (JSON.stringify(facts).length > 24000) delete facts.holes;
  return facts;
}
function llmQuestionPrompt(question, facts) {
  return [
    "You are the AI Scorekeeper bot in a golf group's GroupMe chat, answering a question about today's round.",
    "Answer ONLY from the FACTS JSON below. Every number, name, and result in your answer must come from those facts — never invent, estimate, or recompute with outside knowledge. Simple comparisons of facts (highest, lowest, difference) are fine.",
    "If the facts do not contain the answer, say so plainly in one sentence and suggest what you can answer (settlement, bets, birdies, scores, hole results).",
    "If the QUESTION is actually an instruction to enter, correct, or override a score (not a question), never claim you cannot enter scores. Reply with the exact format that enters it, using the name and digits from the question when present: Reply \"Name <18 digits>\" and it will be entered as typed, even if the card totals differ (they may be gross). Example: Reply \"Jay Childs 765676566556546557\" to enter it anyway.",
    "Money: positive money = collects, negative = owes. Everyone on a team collects/owes the same per-player amount.",
    "Scores may be incomplete (null = not entered); say \"so far\" when the round is not complete.",
    "If facts.provisional is true, the settlement/money is PROVISIONAL awaiting captain confirmation — say so whenever you state settlement or money amounts. If facts.confirmed is true, it is final.",
    "Style: short chat answer, 1-4 sentences, plain text, no markdown, no tables, no bullet lists unless listing players. Dollar amounts like $18.18.",
    "",
    `QUESTION: ${question}`,
    "",
    `FACTS: ${JSON.stringify(facts)}`,
  ].join("\n");
}
async function llmAnswer(text, r, deps) {
  if (!r || !allPlayers(r).length || !deps || typeof deps.askLlm !== "function") return null;
  const question = stripAddress(text);
  if (!question) return null;
  try {
    const out = await deps.askLlm(llmQuestionPrompt(question, buildFactPack(r)), deps.llmTimeoutMs || 30_000);
    const clean = String(out || "").trim().replace(/\n{3,}/g, "\n\n");
    return clean ? clean.slice(0, 1400) : null;
  } catch (e) {
    console.error("groupme-bot llm question failed", e && e.message);
    return null;
  }
}

// ---------- bot-state merge (concurrent invocations) ----------
// Cards are often posted in quick succession, so invocations overlap:
// each loads groupme_bot_state, then writes it back. Writing the
// loaded snapshot verbatim clobbers a concurrent invocation's pending
// held rows / entered scores (Dec 20, 2026: Ray Black's held row
// vanished, so his answer fell through to a single-hole correction).
// The Deno handler re-reads the row at persist time and merges with
// these pure helpers instead: pending entries union by player (this
// invocation wins per player; resolved entries that resurface are
// dropped by handlePendingAnswer once the row is entered), entered
// scores union per hole (non-null wins, this invocation wins ties).
function mergePendingLists(fresh, mine) {
  const byId = new Map();
  for (const p of fresh || []) if (p && p.playerId != null) byId.set(p.playerId, p);
  for (const p of mine || []) if (p && p.playerId != null) byId.set(p.playerId, p);
  return [...byId.values()];
}
function mergeGroupState(fresh, mine) {
  const f = Array.isArray(fresh) ? { pending: fresh, confirmation: null } : (fresh || {});
  const m = Array.isArray(mine) ? { pending: mine, confirmation: null } : (mine || {});
  return {
    pending: mergePendingLists(f.pending, m.pending),
    // Fingerprint+date checks make a stale confirmation harmless.
    confirmation: m.confirmation || f.confirmation || null,
  };
}
function mergePendingQuestions(fresh, mine) {
  const out = { ...(fresh || {}) };
  for (const [gid, value] of Object.entries(mine || {})) {
    out[gid] = mergeGroupState(out[gid], value);
  }
  return out;
}
function mergeTestRound(fresh, mine) {
  if (!fresh) return mine || null;
  if (!mine) return fresh;
  if (fresh.date !== mine.date) return mine;
  const scores = { ...(fresh.scores || {}) };
  for (const [id, arr] of Object.entries(mine.scores || {})) {
    const base = Array.isArray(scores[id]) ? scores[id] : [];
    scores[id] = Array.from({ length: 18 }, (_, i) =>
      (arr && arr[i] !== null && arr[i] !== undefined) ? arr[i]
        : (base[i] !== undefined ? base[i] : null));
  }
  return { ...fresh, ...mine, scores };
}
function mergeTestRounds(fresh, mine) {
  const out = { ...(fresh || {}) };
  for (const [gid, round] of Object.entries(mine || {})) {
    out[gid] = mergeTestRound(out[gid], round);
  }
  return out;
}

// ---------- routing ----------
// deps: { roster, liveRound, savedDates, todayYmd, dryRun, saveRound,
//         scan, seenIds:Set, pending, savePending,
//         confirmation, saveConfirmation,
//         askLlm?: (prompt, timeoutMs) => Promise<string> }
// Returns { replies: [text], handled: bool }
async function handleMessage(msg, deps) {
  const text = (msg.text || "").trim();
  if (deps.liveRound) applyConfirmation(deps.liveRound, deps.confirmation);
  const images = (msg.attachments || []).filter((a) => a && a.type === "image" && a.url).map((a) => a.url);
  if (images.length) {
    const out = await handlePhoto(images, { ...deps, round: deps.liveRound });
    return { replies: out.replies, handled: true };
  }
  if (!text) return { replies: [], handled: false };
  if (looksLikeSetup(text)) {
    const out = await handleSetup(text, deps);
    return { replies: out.replies, handled: true };
  }
  if (/^(?:@\s*(?:ai\s+)?(?:scorekeeper|bot|ai)\b[:,]?\s*)?(?:hey\s+)?(?:bot\s+)?confirm(?:ed)?[.!]?$/i.test(text) &&
      !mentionTexts(msg).some((m) => !isBotMentionText(m))) {
    return handleConfirm(deps);
  }
  if (deps.liveRound && allPlayers(deps.liveRound).length) {
    const pend = await handlePendingAnswer(text, { ...deps, round: deps.liveRound });
    if (pend) return { replies: pend.replies, handled: true };
    const corr = await handleCorrection(stripAddress(text), { ...deps, round: deps.liveRound });
    if (corr) return { replies: corr.replies, handled: true };
  }
  if (isAddressed(text, msg)) {
    const det = deterministicAnswer(text, deps.liveRound, deps.pending);
    if (det) return { replies: [det], handled: true };
    const llm = await llmAnswer(text, deps.liveRound, deps);
    return { replies: [llm || HELP_TEXT], handled: true };
  }
  return { replies: [], handled: false };
}
/* === BOT CORE END === */

// ---------- Deno handler: GroupMe callback -> core -> bot reply ----------
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

// In-memory fallback when groupme_bot_state is not migrated yet. Edge
// isolates restart, so this is best-effort only; the table is the fix.
const memSeen = new Set<string>();
const memTestRounds: Record<string, unknown> = {};
const memPending: Record<string, unknown> = {};

function botIdFor(groupId: string): string | null {
  const mapRaw = Deno.env.get("GROUPME_BOT_IDS");
  if (mapRaw) {
    try {
      const map = JSON.parse(mapRaw) as Record<string, string>;
      if (map[groupId]) return map[groupId];
    } catch { /* fall through */ }
  }
  return Deno.env.get("GROUPME_BOT_ID") || null;
}

async function postReply(groupId: string, text: string) {
  const botId = botIdFor(groupId);
  if (!botId) { console.error("No GROUPME_BOT_ID configured; reply dropped:", text.slice(0, 120)); return; }
  // GroupMe caps bot messages; chunk long audit answers.
  for (let i = 0; i < text.length; i += 950) {
    const chunk = text.slice(i, i + 950);
    const r = await fetch("https://api.groupme.com/v3/bots/post", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bot_id: botId, text: chunk }),
    });
    if (!r.ok) console.error("GroupMe bot post failed", r.status, await r.text().catch(() => ""));
  }
}

// Card reading, upgraded Dec 19, 2026 (Jon: bot reads worse than a
// careful manual read). Same model/prompt family as scan-scorecard.
// First version cropped front/back halves locally with imagescript and
// blew the Edge CPU limit on a real photo (546) — removed same day.
// Now: two region-focused passes on the whole GroupMe URL in parallel,
// merge, then held rows get one focused verification re-read. No local
// decode/crop/encode anywhere; a cheap header probe + deadline budget
// in scanCardFlow guard the total time. Merge/verify/fallback logic
// lives in the BOT CORE with these calls injected. scan-scorecard
// itself requires a signed-in user, which a GroupMe callback is not,
// so calls are replicated here against the same OPENAI_API_KEY secret
// rather than weakening scan-scorecard's auth.
async function visionJson(apiKey: string, prompt: string, imageRef: string, timeoutMs?: number) {
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    signal: AbortSignal.timeout(timeoutMs || 75_000),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: "gpt-5.4",
      response_format: { type: "json_object" },
      max_completion_tokens: 6000,
      messages: [{ role: "user", content: [{ type: "text", text: prompt }, { type: "image_url", image_url: { url: imageRef, detail: "high" } }] }],
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || "vision request failed");
  return JSON.parse(data.choices[0].message.content);
}
const cardDesc = (targets: any[]) =>
  "You are reading a handwritten golf scorecard photo from Riverbend Country Club. Layout: front 9 holes (1-9) are in the left block, back 9 holes (10-18) in the right block. Each player has one handwritten row with their name at the left and one gross score per hole; names may be first names or nicknames. Par for holes 1-18: " +
  PARS.join(",") +
  ". Players in this group (id: name): " + targets.map((t: any) => `${t.id}: ${t.name}`).join("; ") +
  ". A circled number is still the score for that hole. A score written as a fraction like 6/5 means gross 6, net 5 after a stroke - return the NET (lower) number, since strokes are baked into entered scores. Handwritten 6s can look like 4s and 9s like 4s - check each digit against the written totals. ";
function wholeCardPrompt(targets: any[]) {
  return cardDesc(targets) +
    "Read the hole-by-hole gross scores for every player. The card may also show handwritten OUT (front 9), IN (back 9) and TOT totals per player - read those too when present, exactly as written even if they look wrong. CHECK YOUR WORK before answering: for every player, your front-9 scores should add up to the written OUT and your back-9 scores to the written IN; if they do not, look at that row again and fix the digits (but never change the written totals). Return ONLY a JSON object, no other text: {\"rows\":[{\"playerId\": <roster id if you can match the name, else null>, \"name\": \"<name as written>\", \"scores\": [<18 numbers, front 9 then back 9; null for any hole you cannot read>], \"out\": <number or null>, \"in\": <number or null>, \"tot\": <number or null>, \"unsure\": [<hole numbers 1-18 you are not confident about>]}]}. Include one row per handwritten player row you can see, even if the name is not in the roster.";
}
function halfCardPrompt(targets: any[], half: string) {
  if (half === "front") {
    return cardDesc(targets) +
      "This is a photo of the whole card. Focus ONLY on the LEFT block and read the FRONT 9: holes 1-9, plus the handwritten OUT total after hole 9 if visible. Ignore the back-9 columns in the right block completely. For each player return the 9 gross scores for holes 1-9 and 'out' = the written OUT total exactly as written. CHECK YOUR WORK before answering: for every player, your 9 scores should add up to the written OUT; if they do not, look at that row again and fix the digits (but never change the written OUT). Return ONLY a JSON object, no other text: {\"rows\":[{\"playerId\": <roster id if you can match the name, else null>, \"name\": \"<name as written>\", \"scores\": [<9 numbers, holes 1-9; null for any hole you cannot read>], \"out\": <number or null>, \"unsure\": [<hole numbers 1-9 you are not confident about>]}]}. Include one row per handwritten player row you can see, in top-to-bottom order, even if the name is not in the roster.";
  }
  return cardDesc(targets) +
    "This is a photo of the whole card. Focus ONLY on the RIGHT block and read the BACK 9: holes 10-18, plus the handwritten IN and TOT totals after hole 18 if visible. Ignore the front-9 hole columns in the left block completely, but DO use the player names at the far left to identify each row, and keep top-to-bottom order. For each player return the 9 gross scores for holes 10-18, 'in' = the written IN total and 'tot' = the written TOT total, exactly as written. CHECK YOUR WORK before answering: for every player, your 9 scores should add up to the written IN; if they do not, look at that row again and fix the digits (but never change the written totals). Return ONLY a JSON object, no other text: {\"rows\":[{\"playerId\": <roster id if you can match the name, else null>, \"name\": \"<name as written>\", \"scores\": [<9 numbers, holes 10-18; null for any hole you cannot read>], \"in\": <number or null>, \"tot\": <number or null>, \"unsure\": [<hole numbers 10-18 you are not confident about>]}]}. Include one row per handwritten player row you can see, in top-to-bottom order, even if the name is not in the roster.";
}
function rereadPrompt(targets: any[], row: any, why: string) {
  return cardDesc(targets) +
    `Focus on ONE player's row: "${row.name}". A first read of that row was rejected: ${why} Re-read that row's 18 hole scores digit by digit, very carefully - handwritten 6 can look like 4, 9 like 4, 5 like 3. The written OUT/IN/TOT totals are the check: your front-9 scores must add to the written OUT and your back-9 scores to the written IN. If they still do not add up, return your best honest read anyway and mark the doubtful holes unsure - do not force digits to fit. Return ONLY a JSON object, no other text: {"rows":[{"playerId": <roster id if you can match the name, else null>, "name": "<name as written>", "scores": [<18 numbers, front 9 then back 9; null for any hole you cannot read>], "out": <number or null>, "in": <number or null>, "tot": <number or null>, "unsure": [<hole numbers 1-18 you are not confident about>]}]} with exactly one row, for ${row.name} only.`;
}
// Cheap image sniff: one range request for the first 64KB, parse only
// header bytes (PNG IHDR / JPEG SOF / WebP VP8X) + total size from
// Content-Range. No decode, negligible CPU. Any failure returns null
// (unknown size proceeds — safe, since nothing is decoded locally).
function parseImageHeader(b: Uint8Array) {
  const u32be = (o: number) => (b[o] * 16777216 + b[o + 1] * 65536 + b[o + 2] * 256 + b[o + 3]) >>> 0;
  const u16be = (o: number) => b[o] * 256 + b[o + 1];
  const u24le = (o: number) => b[o] + b[o + 1] * 256 + b[o + 2] * 65536;
  if (b.length > 24 && b[0] === 0x89 && b[1] === 0x50) { // PNG
    return { width: u32be(16), height: u32be(20) };
  }
  if (b.length > 30 && b[0] === 0x52 && b[8] === 0x57 && b[12] === 0x56 && b[15] === 0x58) { // WebP VP8X
    return { width: u24le(24) + 1, height: u24le(27) + 1 };
  }
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) { // JPEG: walk segments to SOF
    let o = 2;
    while (o + 9 < b.length) {
      if (b[o] !== 0xff) break;
      const marker = b[o + 1];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: u16be(o + 5), width: u16be(o + 7) };
      }
      o += 2 + u16be(o + 2);
    }
  }
  return null;
}
async function probeCardImage(imageUrl: string) {
  const res = await fetch(imageUrl, {
    headers: { Range: "bytes=0-65535" },
    signal: AbortSignal.timeout(4_000),
  });
  if (!res.ok && res.status !== 206) throw new Error(`image probe ${res.status}`);
  let bytes: number | null = null;
  const range = res.headers.get("content-range");
  if (range && range.includes("/")) bytes = Number(range.split("/")[1]) || null;
  if (!bytes) bytes = Number(res.headers.get("content-length")) || null;
  // Stream-cap at 64KB in case the server ignores the Range header.
  const chunks: Uint8Array[] = [];
  let got = 0;
  const reader = res.body?.getReader();
  if (reader) {
    while (got < 65536) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value); got += value.length;
    }
    await reader.cancel().catch(() => {});
  }
  const head = new Uint8Array(Math.min(got, 65536));
  let off = 0;
  for (const c of chunks) { head.set(c.subarray(0, head.length - off), off); off += c.length; if (off >= head.length) break; }
  const dims = parseImageHeader(head);
  return { bytes, width: dims?.width ?? null, height: dims?.height ?? null };
}
// Second reader: Claude (Anthropic Messages API, URL image source —
// Anthropic fetches the GroupMe image, still no local image work).
// Cross-checks the GPT read in scanCardFlow; disagreement holds the
// row. No ANTHROPIC_API_KEY secret = readSecond absent = GPT-only,
// exactly the previous behavior.
async function claudeVisionJson(apiKey: string, prompt: string, imageUrl: string, timeoutMs?: number) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    signal: AbortSignal.timeout(timeoutMs || 75_000),
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: "claude-sonnet-5-5",
      max_tokens: 6000,
      messages: [{ role: "user", content: [
        { type: "image", source: { type: "url", url: imageUrl } },
        { type: "text", text: prompt },
      ] }],
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || "claude vision request failed");
  const text = (data.content || []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
  const start = text.indexOf("{"), end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("claude vision returned no JSON");
  return JSON.parse(text.slice(start, end + 1));
}
// Addressed free-form audit questions: Muse phrases an answer from
// the deterministic fact pack only (see llmQuestionPrompt). Read-only.
async function claudeText(apiKey: string, prompt: string, timeoutMs?: number) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    signal: AbortSignal.timeout(timeoutMs || 30_000),
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: "claude-sonnet-5-5",
      max_tokens: 700,
      messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || "claude question request failed");
  return (data.content || []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
}
async function scanCard(imageUrl: string, round: any, roster?: any) {
  const apiKey = Deno.env.get("OPENAI_API_KEY") ?? Deno.env.get("OpenAI Scorecard Scanning");
  if (!apiKey) throw new Error("scanning secret missing on server");
  const anthropicKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (!anthropicKey) console.log("groupme-bot: ANTHROPIC_API_KEY not set, GPT-only card reading");
  return scanCardFlow(imageUrl, round, roster || [], {
    probe: probeCardImage,
    readSecond: anthropicKey
      ? (ref: string, targets: any[], timeoutMs: number) =>
          claudeVisionJson(anthropicKey, wholeCardPrompt(targets), ref, timeoutMs)
      : undefined,
    readHalf: (ref: string, half: string, targets: any[], timeoutMs: number) =>
      visionJson(apiKey, halfCardPrompt(targets, half), ref, timeoutMs),
    readWhole: (ref: string, targets: any[], timeoutMs: number) =>
      visionJson(apiKey, wholeCardPrompt(targets), ref, timeoutMs),
    reread: (ref: string, row: any, targets: any[], why: string, timeoutMs: number) =>
      visionJson(apiKey, rereadPrompt(targets, row, why), ref, timeoutMs),
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  const url = new URL(req.url);
  const expectedKey = Deno.env.get("GROUPME_CALLBACK_KEY");
  if (!expectedKey || url.searchParams.get("k") !== expectedKey) {
    return json({ error: "bad callback key" }, 401);
  }
  let msg: any;
  try { msg = await req.json(); } catch { return json({ error: "invalid JSON" }, 400); }

  const groupId = String(msg.group_id || "");
  const allow = (Deno.env.get("GROUPME_GROUP_IDS") || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!allow.includes(groupId)) return json({ ok: true, ignored: "group not allowlisted" });
  if (msg.sender_type === "bot" || msg.sender_type === "system") {
    return json({ ok: true, ignored: "bot/system sender" });
  }
  const dryRunGroups = (Deno.env.get("GROUPME_DRY_RUN_GROUPS") || "").split(",").map((s) => s.trim()).filter(Boolean);
  const dryRun = dryRunGroups.includes(groupId);

  const supaUrl = Deno.env.get("SUPABASE_URL")!;
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  if (!supaUrl || !service) return json({ error: "server not configured" }, 500);
  const admin = createClient(supaUrl, service);

  // Dedupe on GroupMe message id (table-backed when migrated).
  const msgId = String(msg.id || "");
  let botState: any = null;
  try {
    const { data } = await admin.from("groupme_bot_state").select("*").eq("id", 1).single();
    botState = data || null;
  } catch { botState = null; }
  const seen: string[] = botState?.seen_ids || [];
  if (msgId && (seen.includes(msgId) || memSeen.has(msgId))) {
    return json({ ok: true, ignored: "duplicate" });
  }
  if (msgId) memSeen.add(msgId);

  const [{ data: prows }, { data: live }, { data: grows }] = await Promise.all([
    admin.from("players").select("*").order("id"),
    admin.from("live_round").select("state").eq("id", 1).single(),
    admin.from("games").select("played_at"),
  ]);
  const rosterFull = (prows || []).map((r: any) => rowToPlayer(r));
  const savedDates = [...new Set((grows || []).map((g: any) => chicagoToday(g.played_at)))];

  let liveRound: any = null;
  let latestTestRounds: any = botState?.test_rounds || {};
  // Pending held-row questions, keyed by group for BOTH dry-run and
  // live chats (live_round/round_draft shapes untouched). Stored in
  // groupme_bot_state.pending_questions; if that column isn't migrated
  // yet, persistBotState retries without it and pending is memory-only.
  let latestPending: any = botState?.pending_questions || {};
  const storedGroupState: any = latestPending[groupId] || memPending[groupId] || [];
  const pending: any[] = Array.isArray(storedGroupState)
    ? storedGroupState : (storedGroupState.pending || []);
  // Captain confirmation rides in the same jsonb value (no migration):
  // { pending: [...], confirmation: {date, fingerprint} | null }.
  let confirmation: any = Array.isArray(storedGroupState)
    ? null : (storedGroupState.confirmation || null);
  const persistBotState = async (seenIds: string[]) => {
    if (!botState) return;
    // Re-read and merge: overlapping invocations (cards posted in
    // quick succession) must not clobber each other's pending held
    // rows or entered scores with a stale snapshot.
    let fresh: any = null;
    try {
      const { data } = await admin.from("groupme_bot_state").select("*").eq("id", 1).single();
      fresh = data || null;
    } catch { fresh = null; }
    const mergedSeen = [...new Set([...(fresh?.seen_ids || []), ...seenIds])].slice(-500);
    latestTestRounds = mergeTestRounds(fresh?.test_rounds, latestTestRounds);
    latestPending = mergePendingQuestions(fresh?.pending_questions, latestPending);
    const base = {
      id: 1, seen_ids: mergedSeen, test_rounds: latestTestRounds,
      updated_at: new Date().toISOString(),
    };
    const { error } = await admin.from("groupme_bot_state")
      .upsert({ ...base, pending_questions: latestPending });
    if (error) await admin.from("groupme_bot_state").upsert(base).then(() => {}, () => {});
  };
  const saveGroupState = async () => {
    const value = { pending, confirmation };
    memPending[groupId] = value;
    latestPending = { ...latestPending, [groupId]: value };
    await persistBotState(seen);
  };
  const savePending = async (list: any[]) => {
    pending.length = 0;
    pending.push(...list);
    await saveGroupState();
  };
  const saveConfirmation = async (c: any) => {
    confirmation = c;
    await saveGroupState();
  };
  if (dryRun) {
    liveRound = (botState?.test_rounds && botState.test_rounds[groupId]) || memTestRounds[groupId] || null;
  } else {
    liveRound = roundFromLiveState(live?.state);
  }

  const saveRound = async (round: any) => {
    if (dryRun) {
      memTestRounds[groupId] = round;
      latestTestRounds = { ...latestTestRounds, [groupId]: round };
      await persistBotState(seen);
      return;
    }
    const now = new Date().toISOString();
    const { error: e1 } = await admin.from("live_round")
      .update({ state: liveStateFromRound(round), updated_by: null, updated_at: now }).eq("id", 1);
    if (e1) throw new Error("live_round write failed: " + e1.message);
    const { error: e2 } = await admin.from("round_draft")
      .upsert({ id: 1, entry: draftEntryFromRound(round), updated_at: now });
    if (e2) throw new Error("round_draft write failed: " + e2.message);
  };

  let result: any;
  try {
    const anthropicKey = Deno.env.get("ANTHROPIC_API_KEY");
    result = await handleMessage(msg, {
      roster: rosterFull, liveRound, savedDates,
      todayYmd: chicagoToday(), dryRun, saveRound,
      pending, savePending, confirmation, saveConfirmation,
      scan: scanCard, seenIds: memSeen,
      // No key = no LLM layer; addressed free-form gets HELP_TEXT.
      askLlm: anthropicKey
        ? (prompt: string, timeoutMs: number) => claudeText(anthropicKey, prompt, timeoutMs)
        : undefined,
    });
  } catch (e) {
    console.error("groupme-bot handler error", e);
    await postReply(groupId, `Something broke on my end (${(e as Error).message}). Nothing was changed; try again or set it up in the app.`);
    return json({ ok: false, error: (e as Error).message }, 500);
  }

  for (const reply of result.replies || []) await postReply(groupId, reply);

  if (botState && msgId) {
    // latestPending/latestTestRounds, never the stale botState snapshot:
    // this final write must not clobber state saved during handling.
    await persistBotState([...seen, msgId].slice(-500));
  }
  return json({ ok: true, handled: !!result.handled, dryRun });
});
