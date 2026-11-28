// Fair-queue and match logic (pure functions, no DOM, no network).
//
// The database functions in supabase/migrations/*_functions.sql are the source
// of truth and apply these same rules atomically. This module mirrors them so
// the UI can show "Up Next" and "players needed", and so the rules are unit
// tested (tests/queue.test.js).

export const FORMATS = Object.freeze({
  singles: { key: 'singles', label: 'Singles', short: '1v1', size: 2 },
  doubles: { key: 'doubles', label: 'Doubles', short: '2v2', size: 4 },
});

export const STATUS = Object.freeze({
  waiting: 'Waiting',
  selected: 'Selected',
  playing: 'Playing',
  paused: 'Paused',
});

export const FAIRNESS_NOTE =
  'Players waiting first play next. After playing, they return to the back of the line.';

export function playersRequired(format) {
  return (FORMATS[format] || FORMATS.doubles).size;
}

/** Normalizes a name: trims and collapses inner whitespace. */
export function cleanName(raw) {
  return String(raw ?? '').replace(/\s+/g, ' ').trim();
}

/** Splits pasted text into clean names, one per line, ignoring blanks. */
export function parseNames(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map(cleanName)
    .filter(Boolean);
}

/**
 * Finds names that duplicate an existing roster name or an earlier name in
 * the same batch (case-insensitive). Returns the duplicate names in order.
 */
export function findDuplicates(newNames, existingNames = []) {
  const seen = new Set(existingNames.map((n) => cleanName(n).toLowerCase()));
  const dups = [];
  for (const name of newNames) {
    const key = cleanName(name).toLowerCase();
    if (seen.has(key)) dups.push(name);
    else seen.add(key);
  }
  return dups;
}

/** Normalizes "open matches": an array, a single match, or null → array. */
export function openList(open) {
  if (Array.isArray(open)) return open.filter(Boolean);
  return open ? [open] : [];
}

/** IDs of players in any open (selected or active) match, on any court. */
export function busyIds(open) {
  return new Set(openList(open).flatMap((m) => (m.players || []).map((p) => p.session_player_id)));
}

/** Number of courts in use for a session (1 or 2). */
export function courtCount(session) {
  return Math.min(2, Math.max(1, Number(session?.court_count) || 1));
}

/** The open match on a given court, or null. Matches without a court are on Court 1. */
export function matchOnCourt(open, court) {
  return openList(open).find((m) => (m.court || 1) === court) || null;
}

/**
 * Derives display status and waiting position for each roster player.
 * players: [{ id, status: 'active'|'paused', queue_position, ... }]
 * open: the open match(es) — an array across courts, a single match, or null.
 */
export function deriveRoster(players, open) {
  const where = new Map();
  for (const m of openList(open))
    for (const p of m.players || []) where.set(p.session_player_id, m);
  const sorted = [...players].sort((a, b) => a.queue_position - b.queue_position);
  let waitingIndex = 0;
  return sorted.map((p) => {
    const m = where.get(p.id);
    let display;
    if (m) display = m.status === 'active' ? 'playing' : 'selected';
    else if (p.status === 'paused') display = 'paused';
    else display = 'waiting';
    const position = display === 'waiting' ? ++waitingIndex : null;
    return { ...p, display, position, court: m ? m.court || 1 : null };
  });
}

/** Eligible players in queue order: active, not paused, not busy. */
export function eligiblePlayers(players, open) {
  const busy = busyIds(open);
  return [...players]
    .filter((p) => p.status === 'active' && !busy.has(p.id))
    .sort((a, b) => a.queue_position - b.queue_position);
}

/** The players entitled to the next match (first N eligible), or fewer. */
export function selectNextIds(players, open, format) {
  return eligiblePlayers(players, open)
    .slice(0, playersRequired(format))
    .map((p) => p.id);
}

/** How many more available players are needed for the format (0 if enough). */
export function playersNeeded(players, open, format) {
  return Math.max(0, playersRequired(format) - eligiblePlayers(players, open).length);
}

/**
 * Moves participants to the back of the queue, keeping their relative order,
 * and adds the match to their statistics. Returns a new players array.
 */
export function rotateToBack(players, participantIds, durationSeconds = 0) {
  const ids = new Set(participantIds);
  let next = Math.max(0, ...players.map((p) => p.queue_position)) + 1;
  const movers = players
    .filter((p) => ids.has(p.id))
    .sort((a, b) => a.queue_position - b.queue_position);
  const newPos = new Map(movers.map((p) => [p.id, next++]));
  return players.map((p) =>
    ids.has(p.id)
      ? {
          ...p,
          queue_position: newPos.get(p.id),
          matches_played: (p.matches_played || 0) + 1,
          court_seconds: (p.court_seconds || 0) + durationSeconds,
        }
      : p,
  );
}

const DOUBLES_PAIRINGS = [
  [[0, 1], [2, 3]],
  [[0, 2], [1, 3]],
  [[0, 3], [1, 2]],
];

/**
 * Assigns sides for the selected players. Never changes WHO plays.
 * Doubles: picks the pairing with the fewest repeated teammates (ties random),
 * then randomizes sides and order within teams.
 *
 * teammateCount(a, b) → number of earlier matches a and b were teammates.
 * rng() → number in [0, 1). Returns { A: [ids], B: [ids] }.
 */
export function assignTeams(ids, teammateCount = () => 0, rng = Math.random) {
  if (ids.length === 2) {
    return rng() < 0.5 ? { A: [ids[0]], B: [ids[1]] } : { A: [ids[1]], B: [ids[0]] };
  }
  if (ids.length !== 4) throw new Error('assignTeams needs 2 or 4 players');
  const scored = DOUBLES_PAIRINGS.map((pairing) => ({
    pairing,
    cost: pairing.reduce((sum, [i, j]) => sum + teammateCount(ids[i], ids[j]), 0),
    tie: rng(),
  })).sort((a, b) => a.cost - b.cost || a.tie - b.tie);
  let [t1, t2] = scored[0].pairing.map(([i, j]) => [ids[i], ids[j]]);
  if (rng() < 0.5) [t1, t2] = [t2, t1];
  if (rng() < 0.5) t1 = [t1[1], t1[0]];
  if (rng() < 0.5) t2 = [t2[1], t2[0]];
  return { A: t1, B: t2 };
}

/** Builds a teammateCount function from finished/active match records. */
export function teammateCounter(matches) {
  const counts = new Map();
  const key = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  for (const m of matches) {
    for (const team of ['A', 'B']) {
      const ids = m.players.filter((p) => p.team === team).map((p) => p.session_player_id);
      for (let i = 0; i < ids.length; i++)
        for (let j = i + 1; j < ids.length; j++)
          counts.set(key(ids[i], ids[j]), (counts.get(key(ids[i], ids[j])) || 0) + 1);
    }
  }
  return (a, b) => counts.get(key(a, b)) || 0;
}

/**
 * Wins and losses per player, counted from finished matches with a recorded
 * winner. Returns Map(session_player_id → { wins, losses }).
 */
export function winLossRecord(history) {
  const rec = new Map();
  for (const m of history || []) {
    if (m.status !== 'finished' || (m.winner !== 'A' && m.winner !== 'B')) continue;
    for (const p of m.players || []) {
      const r = rec.get(p.session_player_id) || { wins: 0, losses: 0 };
      if (p.team === m.winner) r.wins++;
      else r.losses++;
      rec.set(p.session_player_id, r);
    }
  }
  return rec;
}

/** The team ahead on score ('A' or 'B'), or null when tied or not scored. */
export function scoreLeader(match) {
  if (!match?.scoring_enabled) return null;
  const a = match.score_a ?? 0;
  const b = match.score_b ?? 0;
  return a > b ? 'A' : b > a ? 'B' : null;
}

/** Team name lists for a match: { A: ['June', 'Mark'], B: [...] }. */
export function teamNames(match) {
  const byTeam = { A: [], B: [] };
  [...(match?.players || [])]
    .sort((a, b) => a.team.localeCompare(b.team) || a.slot - b.slot)
    .forEach((p) => byTeam[p.team]?.push(p.name));
  return byTeam;
}

function joinTeam(names) {
  return names.join(' and ');
}

/** "June and Mark versus Larry and Emil" / "June versus Larry". */
export function lineupText(match) {
  const { A, B } = teamNames(match);
  if (!A.length || !B.length) return '';
  return `${joinTeam(A)} versus ${joinTeam(B)}`;
}

export function announcementText(match) {
  const lineup = lineupText(match);
  return lineup ? `Up next: ${lineup}.` : '';
}

/**
 * Primary action for one court. openMatch is that court's open match;
 * openMatches (default: openMatch) are all open matches, whose players are
 * not available for this court.
 */
export function primaryAction({ players, openMatch, openMatches = openMatch, format }) {
  if (openMatch?.status === 'active') return { key: 'end', label: 'End Match & Announce Next' };
  if (openMatch?.status === 'selected') return { key: 'start', label: 'Start Match' };
  if (!players.length) return { key: 'add', label: 'Add Players' };
  const needed = playersNeeded(players, openMatches, format);
  if (needed > 0) return { key: 'add', label: 'Add Players', needed };
  return { key: 'pick', label: 'Pick Next Match' };
}
