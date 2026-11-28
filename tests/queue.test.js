// Tests for fair rotation and match flow. Run by opening tests/index.html
// through a local web server (see README → "Running the tests").

import {
  parseNames,
  findDuplicates,
  selectNextIds,
  rotateToBack,
  assignTeams,
  teammateCounter,
  playersNeeded,
  deriveRoster,
  lineupText,
  announcementText,
  primaryAction,
  winLossRecord,
  scoreLeader,
} from '../js/logic/queue.js';
import { createFakeApi } from './fake-api.js';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}
function eq(a, b, msg) {
  const A = JSON.stringify(a), B = JSON.stringify(b);
  if (A !== B) throw new Error(`${msg || 'not equal'}\n  expected ${B}\n  actual   ${A}`);
}
function seeded(seed = 42) {
  let s = seed;
  return () => ((s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296);
}

const P = (id, pos, extra = {}) => ({ id, queue_position: pos, status: 'active', matches_played: 0, court_seconds: 0, ...extra });
const names = (state) => state.players.map((p) => p.name);
const queueNames = (state) =>
  deriveRoster(state.players, state.open_matches).filter((p) => p.display === 'waiting').map((p) => p.name);
const onCourt = (state) => (state.open_match?.players || []).map((p) => p.name).sort();

async function newSession(api, players, format = 'doubles') {
  const { result } = await api.createSession('Test');
  const id = result.session_id;
  await api.addPlayers(id, players);
  if (format !== 'doubles') await api.setFormat(id, format);
  return id;
}

// --- Pure logic -----------------------------------------------------------

test('parseNames trims, collapses spaces, ignores blanks', () => {
  eq(parseNames('  June \n\n Mark   Lee\r\n   \nLarry'), ['June', 'Mark Lee', 'Larry']);
});

test('findDuplicates is case-insensitive across roster and batch', () => {
  eq(findDuplicates(['june', 'Ken', 'KEN', 'Ana'], ['June', 'Mark']), ['june', 'KEN']);
});

test('selectNextIds picks first N in queue order, skipping paused and busy', () => {
  const players = [P('a', 1), P('b', 2, { status: 'paused' }), P('c', 3), P('d', 4), P('e', 5), P('f', 6)];
  eq(selectNextIds(players, null, 'singles'), ['a', 'c']);
  eq(selectNextIds(players, null, 'doubles'), ['a', 'c', 'd', 'e']);
  const open = { status: 'active', players: [{ session_player_id: 'a' }, { session_player_id: 'c' }] };
  eq(selectNextIds(players, open, 'singles'), ['d', 'e']);
});

test('rotateToBack keeps relative order and adds stats', () => {
  const players = [P('a', 1), P('b', 2), P('c', 3), P('d', 4)];
  const out = rotateToBack(players, ['c', 'a'], 300);
  const order = [...out].sort((x, y) => x.queue_position - y.queue_position).map((p) => p.id);
  eq(order, ['b', 'd', 'a', 'c']);
  eq(out.find((p) => p.id === 'a').matches_played, 1);
  eq(out.find((p) => p.id === 'c').court_seconds, 300);
  eq(out.find((p) => p.id === 'b').matches_played, 0);
});

test('assignTeams never changes who plays', () => {
  const rng = seeded(7);
  for (let i = 0; i < 50; i++) {
    const t = assignTeams(['a', 'b', 'c', 'd'], () => 0, rng);
    eq([...t.A, ...t.B].sort(), ['a', 'b', 'c', 'd']);
    eq([t.A.length, t.B.length], [2, 2]);
    const s = assignTeams(['a', 'b'], () => 0, rng);
    eq([...s.A, ...s.B].sort(), ['a', 'b']);
  }
});

test('assignTeams avoids repeated teammates when possible', () => {
  const history = [{ players: [
    { session_player_id: 'a', team: 'A' }, { session_player_id: 'b', team: 'A' },
    { session_player_id: 'c', team: 'B' }, { session_player_id: 'd', team: 'B' },
  ] }];
  const rng = seeded(3);
  for (let i = 0; i < 30; i++) {
    const t = assignTeams(['a', 'b', 'c', 'd'], teammateCounter(history), rng);
    const pairs = [t.A.slice().sort().join(''), t.B.slice().sort().join('')];
    assert(!pairs.includes('ab') && !pairs.includes('cd'), `repeated pairing ${pairs}`);
  }
});

test('lineup and announcement text', () => {
  const m = { players: [
    { team: 'B', slot: 1, name: 'Larry' }, { team: 'A', slot: 2, name: 'Mark' },
    { team: 'A', slot: 1, name: 'June' }, { team: 'B', slot: 2, name: 'Emil' },
  ] };
  eq(announcementText(m), 'Up next: June and Mark versus Larry and Emil.');
  eq(lineupText({ players: [{ team: 'A', slot: 1, name: 'June' }, { team: 'B', slot: 1, name: 'Larry' }] }),
     'June versus Larry');
});

test('playersNeeded and primaryAction', () => {
  const players = [P('a', 1), P('b', 2), P('c', 3, { status: 'paused' })];
  eq(playersNeeded(players, null, 'doubles'), 2);
  eq(playersNeeded(players, null, 'singles'), 0);
  eq(primaryAction({ players: [], openMatch: null, format: 'doubles' }).key, 'add');
  eq(primaryAction({ players, openMatch: null, format: 'doubles' }).needed, 2);
  eq(primaryAction({ players, openMatch: null, format: 'singles' }).key, 'pick');
  eq(primaryAction({ players, openMatch: { status: 'selected' }, format: 'singles' }).key, 'start');
  eq(primaryAction({ players, openMatch: { status: 'active' }, format: 'singles' }).key, 'end');
});

// --- Full flow against the in-memory backend --------------------------------

test('first match uses entry order; preview does not change queue or stats', async () => {
  const api = createFakeApi({ rng: seeded(1) });
  const id = await newSession(api, ['June', 'Mark', 'Larry', 'Emil', 'Priya', 'Ken']);
  const before = await api.getState(id);
  const { state } = await api.pick(id);
  eq(onCourt(state), ['Emil', 'June', 'Larry', 'Mark']);
  eq(state.open_match.status, 'selected');
  eq(state.players.map((p) => [p.name, p.queue_position, p.matches_played]),
     before.players.map((p) => [p.name, p.queue_position, p.matches_played]), 'preview changed queue');
  const after = (await api.cancel(state.open_match.id)).state;
  eq(after.open_match, null);
  eq(queueNames(after), ['June', 'Mark', 'Larry', 'Emil', 'Priya', 'Ken']);
});

test('consecutive doubles then singles rotate fairly', async () => {
  const api = createFakeApi({ rng: seeded(2) });
  const id = await newSession(api, ['June', 'Mark', 'Larry', 'Emil', 'Priya', 'Ken']);
  let { state } = await api.pick(id);
  state = (await api.start(state.open_match.id, false)).state;
  ({ state } = await api.end(state.open_match.id));
  // Next: Priya, Ken (waited), then June, Mark (front of the returned group).
  eq(onCourt(state), ['June', 'Ken', 'Mark', 'Priya'].sort());
  eq(queueNames(state), ['Larry', 'Emil']);

  // Switch upcoming format while a preview exists → re-selected as singles.
  ({ state } = await api.setFormat(id, 'singles'));
  eq(state.open_match.format, 'singles');
  eq(onCourt(state), ['Ken', 'Priya']);
  state = (await api.start(state.open_match.id, true)).state;
  ({ state } = await api.end(state.open_match.id));
  eq(onCourt(state), ['June', 'Mark']);
  state = (await api.start(state.open_match.id, false)).state;
  ({ state } = await api.end(state.open_match.id));
  eq(onCourt(state), ['Emil', 'Larry']);
  const counts = Object.fromEntries(
    state.players.map((p) => [p.name, p.matches_played]).sort(([a], [b]) => a.localeCompare(b)),
  );
  eq(counts, { Emil: 1, June: 2, Ken: 1, Larry: 1, Mark: 2, Priya: 1 });
});

test('participation stays within one match over a long mixed session', async () => {
  const api = createFakeApi({ rng: seeded(9) });
  const id = await newSession(api, ['A', 'B', 'C', 'D', 'E', 'F', 'G']);
  let { state } = await api.pick(id);
  for (let i = 0; i < 28; i++) {
    const fmt = i % 3 === 0 ? 'singles' : 'doubles';
    ({ state } = await api.setFormat(id, fmt));
    if (!state.open_match) ({ state } = await api.pick(id));
    state = (await api.start(state.open_match.id, false)).state;
    ({ state } = await api.end(state.open_match.id));
    const played = state.players.map((p) => p.matches_played);
    assert(Math.max(...played) - Math.min(...played) <= 1, `unfair after ${i + 1}: ${played}`);
  }
});

test('ending twice is idempotent (no double stats, no double rotation)', async () => {
  const api = createFakeApi({ rng: seeded(4) });
  const id = await newSession(api, ['June', 'Larry', 'Mark'], 'singles');
  let { state } = await api.pick(id);
  const matchId = state.open_match.id;
  await api.start(matchId, true);
  const [r1, r2] = await Promise.all([api.end(matchId), api.end(matchId)]);
  eq([r1.result.status, r2.result.status].sort(), ['already_ended', 'ended']);
  state = (await api.getState(id));
  eq(state.history.length, 1);
  eq(state.players.reduce((n, p) => n + p.matches_played, 0), 2);
});

test('paused players are skipped; resumed players join the end', async () => {
  const api = createFakeApi({ rng: seeded(5) });
  const id = await newSession(api, ['June', 'Mark', 'Larry', 'Emil'], 'singles');
  let state = await api.getState(id);
  const june = state.players.find((p) => p.name === 'June');
  await api.setPaused(june.id, true);
  ({ state } = await api.pick(id));
  eq(onCourt(state), ['Larry', 'Mark']);
  await api.cancel(state.open_match.id);
  ({ state } = await api.setPaused(june.id, false));
  eq(queueNames(state), ['Mark', 'Larry', 'Emil', 'June']);
});

test('busy players cannot be paused or removed', async () => {
  const api = createFakeApi({ rng: seeded(6) });
  const id = await newSession(api, ['June', 'Mark'], 'singles');
  const { state } = await api.pick(id);
  const june = state.players.find((p) => p.name === 'June');
  let threw = false;
  try { await api.removePlayer(june.id); } catch { threw = true; }
  assert(threw, 'removing a selected player should fail');
});

test('undo restores queue, stats and court time, and reopens the match', async () => {
  let t = Date.parse('2026-11-28T10:00:00Z');
  const api = createFakeApi({ rng: seeded(8), now: () => t });
  const id = await newSession(api, ['June', 'Mark', 'Larry'], 'singles');
  let { state } = await api.pick(id);
  state = (await api.start(state.open_match.id, false)).state;
  const before = state.players.map((p) => [p.id, p.queue_position, p.matches_played, p.court_seconds]);
  t += 600_000;
  ({ state } = await api.end(state.open_match.id));
  eq(state.players.find((p) => p.name === 'June').court_seconds, 600);
  assert(state.undoable_match_id, 'should be undoable');
  ({ state } = await api.undo(id));
  eq(state.open_match.status, 'active');
  eq(state.history.length, 0);
  eq(state.players.map((p) => [p.id, p.queue_position, p.matches_played, p.court_seconds]), before);
});

test('remove all keeps players on court, history and stats', async () => {
  const api = createFakeApi({ rng: seeded(12) });
  const id = await newSession(api, ['June', 'Mark', 'Larry', 'Emil', 'Priya'], 'singles');
  let { state } = await api.pick(id);
  state = (await api.start(state.open_match.id, false)).state;
  ({ state } = await api.end(state.open_match.id));
  state = (await api.start(state.open_match.id, false)).state;
  const onCourtBefore = onCourt(state);
  const { result, state: after } = await api.removeAllPlayers(id);
  eq(result.removed, 3);
  eq(names(after).sort(), onCourtBefore);
  eq(after.open_match.status, 'active');
  eq(after.history.length, 1);
  eq((await api.removeAllPlayers(id)).result.removed, 0);
});

test('too few players reports exactly how many are needed', async () => {
  const api = createFakeApi();
  const id = await newSession(api, ['June', 'Mark', 'Larry']);
  const { result, state } = await api.pick(id);
  eq(result.needed, 1);
  eq(state.open_match, null);
});

test('doubles with 4 players cycles through all teammate pairings', async () => {
  const api = createFakeApi({ rng: seeded(11) });
  const id = await newSession(api, ['A', 'B', 'C', 'D']);
  let { state } = await api.pick(id);
  const seen = new Set();
  for (let i = 0; i < 3; i++) {
    const teams = ['A', 'B'].map((t) => state.open_match.players.filter((p) => p.team === t).map((p) => p.name).sort().join(''));
    seen.add(teams.sort().join('|'));
    state = (await api.start(state.open_match.id, false)).state;
    ({ state } = await api.end(state.open_match.id));
  }
  eq(seen.size, 3, `pairings repeated: ${[...seen]}`);
});

test('reorder works only before the first match starts', async () => {
  const api = createFakeApi();
  const id = await newSession(api, ['A', 'B', 'C'], 'singles');
  let state = await api.getState(id);
  const ids = state.players.map((p) => p.id).reverse();
  ({ state } = await api.reorder(id, ids));
  eq(names(state), ['C', 'B', 'A']);
  ({ state } = await api.pick(id));
  state = (await api.start(state.open_match.id, false)).state;
  let threw = false;
  try { await api.reorder(id, ids); } catch { threw = true; }
  assert(threw, 'reorder after start should fail');
});

// --- Two courts ------------------------------------------------------------

const courtOf = (state, court) => state.open_matches.find((m) => m.court === court);
const courtNames = (state, court) => (courtOf(state, court)?.players || []).map((p) => p.name).sort();

test('two courts share one line: Court 2 takes the next players after Court 1', async () => {
  const api = createFakeApi({ rng: seeded(3) });
  const id = await newSession(api, ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I']);
  await api.setCourts(id, 2);
  let { state } = await api.pick(id, 1);
  ({ state } = await api.pick(id, 2));
  eq(courtNames(state, 1), ['A', 'B', 'C', 'D']);
  eq(courtNames(state, 2), ['E', 'F', 'G', 'H']);
  eq(queueNames(state), ['I']);
  // Picking an occupied court again changes nothing.
  const again = await api.pick(id, 2);
  eq(again.result.already_open, true);
});

test('ending a match re-fills only that court, from the front of the shared line', async () => {
  const api = createFakeApi({ rng: seeded(4) });
  const id = await newSession(api, ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L']);
  await api.setCourts(id, 2);
  await api.pick(id, 1);
  let { state } = await api.pick(id, 2);
  state = (await api.start(courtOf(state, 1).id, false)).state;
  state = (await api.start(courtOf(state, 2).id, false)).state;
  const res = await api.end(courtOf(state, 2).id);
  state = res.state;
  eq(res.result.court, 2);
  eq(courtOf(state, 1).status, 'active', 'Court 1 untouched');
  eq(courtNames(state, 2), ['I', 'J', 'K', 'L'], 'Court 2 takes the longest-waiting players');
  eq(courtOf(state, 2).status, 'selected');
  eq(queueNames(state), ['E', 'F', 'G', 'H'], 'Court 2 players went to the back');
});

test('undo reopens the match on its own court and keeps the other court', async () => {
  const api = createFakeApi({ rng: seeded(5) });
  const id = await newSession(api, ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L']);
  await api.setCourts(id, 2);
  await api.pick(id, 1);
  let { state } = await api.pick(id, 2);
  state = (await api.start(courtOf(state, 1).id, false)).state;
  state = (await api.start(courtOf(state, 2).id, false)).state;
  const ended = courtOf(state, 1).id;
  ({ state } = await api.end(ended));
  eq(state.undoable_match_id, ended);
  const res = await api.undo(id);
  state = res.state;
  eq(res.result.court, 1);
  eq(courtOf(state, 1).id, ended);
  eq(courtOf(state, 1).status, 'active');
  eq(courtOf(state, 2).status, 'active');
  eq(queueNames(state), ['I', 'J', 'K', 'L']);
  eq(state.players.filter((p) => p.matches_played).length, 0, 'stats restored');
});

test('undo is blocked once a player from that match is picked on the other court', async () => {
  const api = createFakeApi({ rng: seeded(6) });
  const id = await newSession(api, ['A', 'B'], 'singles');
  await api.setCourts(id, 2);
  let { state } = await api.pick(id, 1);
  state = (await api.start(courtOf(state, 1).id, false)).state;
  const ended = courtOf(state, 1).id;
  ({ state } = await api.end(ended)); // Court 1 re-picks A and B
  eq(state.undoable_match_id, ended);
  ({ state } = await api.cancel(courtOf(state, 1).id));
  ({ state } = await api.pick(id, 2)); // A and B now previewed on Court 2
  eq(courtNames(state, 2), ['A', 'B']);
  eq(state.undoable_match_id, null, 'undo would put A and B on two courts');
  let threw = false;
  try { await api.undo(id); } catch { threw = true; }
  assert(threw, 'undo should be refused');
  ({ state } = await api.cancel(courtOf(state, 2).id));
  eq(state.undoable_match_id, ended, 'undo available again once Court 2 is cleared');
});

test('switching to 1 court drops a Court 2 preview but refuses while Court 2 is playing', async () => {
  const api = createFakeApi({ rng: seeded(7) });
  const id = await newSession(api, ['A', 'B', 'C', 'D'], 'singles');
  await api.setCourts(id, 2);
  await api.pick(id, 1);
  let { state } = await api.pick(id, 2);
  ({ state } = await api.setCourts(id, 1));
  eq(state.open_matches.length, 1);
  eq(queueNames(state), ['C', 'D']);
  ({ state } = await api.setCourts(id, 2));
  ({ state } = await api.pick(id, 2));
  await api.start(courtOf(state, 2).id, false);
  let threw = false;
  try { await api.setCourts(id, 1); } catch { threw = true; }
  assert(threw, 'should refuse while Court 2 is playing');
  threw = false;
  try { await api.pick(id, 3); } catch { threw = true; }
  assert(threw, 'court 3 does not exist');
});

test('format switch re-picks both previews, Court 1 first', async () => {
  const api = createFakeApi({ rng: seeded(8) });
  const id = await newSession(api, ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']);
  await api.setCourts(id, 2);
  await api.pick(id, 1);
  await api.pick(id, 2);
  const { state } = await api.setFormat(id, 'singles');
  eq(courtNames(state, 1), ['A', 'B']);
  eq(courtNames(state, 2), ['C', 'D']);
});

test('roster and primary action are court-aware', () => {
  const players = [P('a', 1), P('b', 2), P('c', 3), P('d', 4), P('e', 5)];
  const c1 = { status: 'active', court: 1, players: [{ session_player_id: 'a' }, { session_player_id: 'b' }] };
  const c2 = { status: 'selected', court: 2, players: [{ session_player_id: 'c' }, { session_player_id: 'd' }] };
  const roster = deriveRoster(players, [c1, c2]);
  eq(roster.map((p) => [p.display, p.court]), [['playing', 1], ['playing', 1], ['selected', 2], ['selected', 2], ['waiting', null]]);
  eq(selectNextIds(players, [c1, c2], 'singles'), ['e']);
  eq(primaryAction({ players, openMatch: c2, openMatches: [c1, c2], format: 'singles' }).key, 'start');
  eq(primaryAction({ players, openMatch: null, openMatches: [c1, c2], format: 'singles' }).needed, 1);
});

// --- Pass ------------------------------------------------------------------

test('pass: next in line takes the spot, passer stays first for the next match', async () => {
  const api = createFakeApi({ rng: seeded(9) });
  const id = await newSession(api, ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8']);
  let { state } = await api.pick(id);
  const p3 = state.players.find((p) => p.name === 'P3');
  const slot = state.open_match.players.find((p) => p.name === 'P3');
  const res = await api.passPlayer(state.open_match.id, p3.id);
  state = res.state;
  eq(res.result.replacement, 'P5');
  eq(onCourt(state), ['P1', 'P2', 'P4', 'P5']);
  const sub = state.open_match.players.find((p) => p.name === 'P5');
  eq([sub.team, sub.slot], [slot.team, slot.slot], 'substitute takes the exact spot');
  eq(queueNames(state), ['P3', 'P6', 'P7', 'P8'], 'P3 is first in line');
  eq(state.players.find((p) => p.name === 'P3').matches_played, 0);
  state = (await api.start(state.open_match.id, false)).state;
  ({ state } = await api.end(state.open_match.id));
  assert(onCourt(state).includes('P3'), 'P3 plays the next match');
});

test('pass: refused after start and when no one is waiting', async () => {
  const api = createFakeApi({ rng: seeded(10) });
  const id = await newSession(api, ['A', 'B', 'C', 'D']);
  let { state } = await api.pick(id);
  let threw = false;
  try { await api.passPlayer(state.open_match.id, state.players[0].id); } catch { threw = true; }
  assert(threw, 'nobody waiting');
  await api.addPlayers(id, ['E']);
  state = (await api.start(state.open_match.id, false)).state;
  threw = false;
  try { await api.passPlayer(state.open_match.id, state.players[0].id); } catch { threw = true; }
  assert(threw, 'match already started');
});

test('pass on Court 2 never takes a player from Court 1', async () => {
  const api = createFakeApi({ rng: seeded(11) });
  const id = await newSession(api, ['A', 'B', 'C', 'D', 'E'], 'singles');
  await api.setCourts(id, 2);
  await api.pick(id, 1);
  let { state } = await api.pick(id, 2);
  const c = state.players.find((p) => p.name === 'C');
  ({ state } = await api.passPlayer(courtOf(state, 2).id, c.id));
  eq(courtNames(state, 1), ['A', 'B']);
  eq(courtNames(state, 2), ['D', 'E']);
  eq(queueNames(state), ['C']);
});

// --- Winner and win–loss record -------------------------------------------

test('winner is saved; wins and losses count per player; no result counts neither', async () => {
  const api = createFakeApi({ rng: seeded(12) });
  const id = await newSession(api, ['A', 'B', 'C', 'D'], 'singles');
  let { state } = await api.pick(id);
  const m1 = state.open_match;
  state = (await api.start(m1.id, false)).state;
  const res = await api.end(m1.id, 'A');
  state = res.state;
  eq(res.result.winner, 'A');
  eq(state.history[0].winner, 'A');
  const winnerName = m1.players.find((p) => p.team === 'A').name;
  const loserName = m1.players.find((p) => p.team === 'B').name;
  const rec = winLossRecord(state.history);
  const byName = (n) => rec.get(state.players.find((p) => p.name === n).id);
  eq(byName(winnerName), { wins: 1, losses: 0 });
  eq(byName(loserName), { wins: 0, losses: 1 });
  // Next match ends with no result: neither a win nor a loss.
  state = (await api.start(state.open_match.id, false)).state;
  const m2 = state.open_match;
  ({ state } = await api.end(m2.id, null));
  const rec2 = winLossRecord(state.history);
  eq(rec2.has(m2.players[0].session_player_id), false);
});

test('undo clears the winner; result can be changed after the match', async () => {
  const api = createFakeApi({ rng: seeded(13) });
  const id = await newSession(api, ['A', 'B', 'C', 'D'], 'singles');
  let { state } = await api.pick(id);
  const m = state.open_match;
  state = (await api.start(m.id, false)).state;
  await api.end(m.id, 'B');
  ({ state } = await api.undo(id));
  eq(state.open_match.winner, null, 'winner cleared when back on court');
  ({ state } = await api.end(m.id, 'A'));
  ({ state } = await api.setWinner(m.id, 'B'));
  eq(state.history[0].winner, 'B');
  ({ state } = await api.setWinner(m.id, null));
  eq(state.history[0].winner, null);
  let threw = false;
  try { await api.end(state.open_match.id, 'X'); } catch { threw = true; }
  assert(threw, 'invalid winner rejected');
});

test('scoreLeader follows the score and ignores ties', () => {
  eq(scoreLeader({ scoring_enabled: true, score_a: 11, score_b: 7 }), 'A');
  eq(scoreLeader({ scoring_enabled: true, score_a: 3, score_b: 9 }), 'B');
  eq(scoreLeader({ scoring_enabled: true, score_a: 5, score_b: 5 }), null);
  eq(scoreLeader({ scoring_enabled: false, score_a: null, score_b: null }), null);
});

// --- Reorder the waiting line (drag and drop) -------------------------------

test('reorderWaiting works mid-session and changes who is Up Next', async () => {
  const api = createFakeApi({ rng: seeded(14) });
  const id = await newSession(api, ['A', 'B', 'C', 'D', 'E', 'F'], 'singles');
  let { state } = await api.pick(id);
  state = (await api.start(state.open_match.id, false)).state; // A, B on court
  eq(queueNames(state), ['C', 'D', 'E', 'F']);
  const ids = (n) => n.map((x) => state.players.find((p) => p.name === x).id);
  ({ state } = await api.reorderWaiting(id, ids(['F', 'C', 'E', 'D'])));
  eq(queueNames(state), ['F', 'C', 'E', 'D']);
  eq(selectNextIds(state.players, state.open_matches, 'singles').map((x) => state.players.find((p) => p.id === x).name), ['F', 'C']);
  // On-court players keep their positions; after the match they go to the back.
  ({ state } = await api.end(state.open_match.id));
  eq(onCourt(state), ['C', 'F']);
  eq(queueNames(state), ['E', 'D', 'A', 'B']);
});

test('reorderWaiting rejects a stale or partial list and leaves busy players alone', async () => {
  const api = createFakeApi({ rng: seeded(15) });
  const id = await newSession(api, ['A', 'B', 'C', 'D', 'E'], 'singles');
  let { state } = await api.pick(id); // A, B previewed
  const before = state.players.map((p) => [p.name, p.queue_position]);
  const idOf = (n) => state.players.find((p) => p.name === n).id;
  let threw = false;
  try { await api.reorderWaiting(id, [idOf('E'), idOf('C')]); } catch { threw = true; }
  assert(threw, 'missing a waiting player');
  threw = false;
  try { await api.reorderWaiting(id, [idOf('A'), idOf('C'), idOf('D'), idOf('E')]); } catch { threw = true; }
  assert(threw, 'includes a previewed player');
  eq((await api.getState(id)).players.map((p) => [p.name, p.queue_position]), before, 'nothing changed');
  ({ state } = await api.reorderWaiting(id, [idOf('E'), idOf('D'), idOf('C')]));
  eq(queueNames(state), ['E', 'D', 'C']);
  eq(onCourt(state), ['A', 'B'], 'preview untouched');
});

// --- Runner ----------------------------------------------------------------
export async function run(log = console.log) {
  let passed = 0, failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      log(`✓ ${t.name}`, 'pass');
    } catch (e) {
      failed++;
      log(`✗ ${t.name}\n  ${e.message}`, 'fail');
    }
  }
  log(`\n${passed} passed, ${failed} failed`, failed ? 'fail' : 'pass');
  return { passed, failed };
}
