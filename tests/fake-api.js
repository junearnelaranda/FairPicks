// In-memory stand-in for the Supabase API, used ONLY by tests and the local UI
// harness (tests/harness.html). It follows the same rules as the SQL functions
// so the full flow can be exercised without a database.

import {
  selectNextIds,
  rotateToBack,
  assignTeams,
  teammateCounter,
  playersRequired,
  cleanName,
} from '../js/logic/queue.js';

let seq = 0;
const uid = (p) => `${p}-${++seq}`;
const clone = (x) => JSON.parse(JSON.stringify(x));

export function createFakeApi({ rng = Math.random, now = () => Date.now(), latency = 0 } = {}) {
  const db = { sessions: [], players: [], matches: [] };
  const listeners = new Set();
  const failures = new Map(); // fn name → count of calls to fail
  let user = { id: 'user-1', user_metadata: { username: 'organizer' } };

  const wait = () => new Promise((r) => setTimeout(r, latency));
  const iso = (t = now()) => new Date(t).toISOString();

  function sess(id) {
    const s = db.sessions.find((x) => x.id === id);
    if (!s) throw new Error('Session not found.');
    return s;
  }
  const sessionPlayers = (id) => db.players.filter((p) => p.session_id === id);
  const sessionMatches = (id) => db.matches.filter((m) => m.session_id === id);
  const openMatches = (id) =>
    sessionMatches(id)
      .filter((m) => m.status === 'selected' || m.status === 'active')
      .sort((a, b) => a.court - b.court);
  const openOnCourt = (id, court) => openMatches(id).find((m) => m.court === court);
  const nextPos = (id) => Math.max(0, ...sessionPlayers(id).map((p) => p.queue_position)) + 1;
  const isBusy = (sp) => {
    return openMatches(sp.session_id).some((m) => m.players.some((x) => x.session_player_id === sp.id));
  };

  function touch(id) {
    const s = sess(id);
    s.version += 1;
    s.updated_at = iso();
    listeners.forEach((l) => l.sessionId === id && setTimeout(() => l.onChange(s.version), 5));
  }

  function matchJson(m) {
    const { undo_snapshot, ...rest } = m;
    return {
      ...clone(rest),
      players: m.players
        .map((mp) => ({
          ...mp,
          name: db.players.find((p) => p.id === mp.session_player_id)?.name ?? mp.player_name,
        }))
        .sort((a, b) => a.team.localeCompare(b.team) || a.slot - b.slot),
    };
  }

  // Mirrors fp_undoable_match: the most recently ended match, if its court is
  // in use and free of an active match, and none of its players are now in a
  // match on another court.
  function undoable(id) {
    const s = sess(id);
    const last = sessionMatches(id)
      .filter((m) => m.status === 'finished')
      .sort((a, b) => b.ended_at.localeCompare(a.ended_at) || b.match_number - a.match_number)[0];
    if (!last || last.court > s.court_count) return null;
    const open = openMatches(id);
    if (open.some((m) => m.court === last.court && m.status === 'active')) return null;
    const ids = new Set(last.players.map((p) => p.session_player_id));
    if (open.some((m) => m.court !== last.court && m.players.some((p) => ids.has(p.session_player_id)))) return null;
    return last;
  }

  function state(id) {
    const s = sess(id);
    const ms = sessionMatches(id);
    const open = openMatches(id);
    const finished = ms.filter((m) => m.status === 'finished').sort((a, b) => b.match_number - a.match_number);
    return clone({
      server_now: iso(),
      session: s,
      players: sessionPlayers(id)
        .filter((p) => p.status !== 'removed')
        .sort((a, b) => a.queue_position - b.queue_position),
      open_matches: open.map(matchJson),
      open_match: open[0] ? matchJson(open[0]) : null,
      history: finished.map(matchJson),
      has_started: ms.some((m) => m.status !== 'selected'),
      undoable_match_id: undoable(id)?.id ?? null,
    });
  }

  const reply = (id, result = {}) => ({ state: state(id), result });

  function selectNext(id, source, court = 1) {
    const s = sess(id);
    const need = playersRequired(s.upcoming_format);
    const ids = selectNextIds(sessionPlayers(id), openMatches(id), s.upcoming_format);
    if (ids.length < need) return { match_id: null, needed: need - ids.length, format: s.upcoming_format, court };
    const history = sessionMatches(id).filter((m) => m.status !== 'selected');
    const teams = assignTeams(ids, teammateCounter(history), rng);
    const m = {
      id: uid('match'),
      session_id: id,
      match_number: Math.max(0, ...sessionMatches(id).map((x) => x.match_number)) + 1,
      court,
      format: s.upcoming_format,
      status: 'selected',
      source,
      scoring_enabled: s.scoring_default,
      winner: null,
      score_a: null,
      score_b: null,
      created_at: iso(),
      started_at: null,
      ended_at: null,
      duration_seconds: null,
      undo_snapshot: null,
      players: [],
    };
    for (const team of ['A', 'B'])
      teams[team].forEach((spId, i) =>
        m.players.push({
          session_player_id: spId,
          team,
          slot: i + 1,
          player_name: db.players.find((p) => p.id === spId).name,
        }),
      );
    db.matches.push(m);
    return { match_id: m.id, needed: 0, format: s.upcoming_format, court };
  }

  function getMatch(id) {
    const m = db.matches.find((x) => x.id === id);
    if (!m) throw new Error('That match no longer exists. Refreshing…');
    return m;
  }

  // Wrap each op: latency, optional injected failure, deep-cloned output.
  function op(name, fn) {
    return async (...args) => {
      await wait();
      const n = failures.get(name) || 0;
      if (n > 0) {
        failures.set(name, n - 1);
        const e = new Error('Connection problem — nothing was changed on this device. Check your internet and retry.');
        e.retryable = true;
        throw e;
      }
      return fn(...args);
    };
  }

  const api = {
    kind: 'fake',
    db,
    failNext(name, times = 1) {
      failures.set(name, times);
    },
    auth: {
      async getUser() {
        return user;
      },
      onChange() {
        return () => {};
      },
      async signIn(username) {
        user = { id: 'user-1', user_metadata: { username } };
        return user;
      },
      async signUp(username) {
        user = { id: 'user-1', user_metadata: { username } };
        return { user, needsConfirmation: false };
      },
      async signOut() {
        user = null;
      },
    },

    listSessions: op('listSessions', () =>
      clone([...db.sessions].sort((a, b) => b.updated_at.localeCompare(a.updated_at))),
    ),
    getState: op('getState', (id) => state(id)),

    createSession: op('createSession', (name) => {
      const s = {
        id: uid('session'),
        name: cleanName(name) || 'Open Play',
        upcoming_format: 'doubles',
        court_count: 1,
        scoring_default: false,
        version: 0,
        created_at: iso(),
        updated_at: iso(),
      };
      db.sessions.push(s);
      return reply(s.id, { session_id: s.id });
    }),

    renameSession: op('renameSession', (id, name) => {
      if (!cleanName(name)) throw new Error('Session name cannot be empty.');
      sess(id).name = cleanName(name).slice(0, 60);
      touch(id);
      return reply(id);
    }),

    addPlayers: op('addPlayers', (id, names) => {
      sess(id);
      let pos = nextPos(id);
      let added = 0;
      for (const raw of names) {
        const name = cleanName(raw);
        if (!name) continue;
        if (name.length > 40) throw new Error(`Names can be at most 40 characters: "${name.slice(0, 40)}…".`);
        db.players.push({
          id: uid('sp'),
          player_id: uid('player'),
          session_id: id,
          name,
          queue_position: pos++,
          status: 'active',
          matches_played: 0,
          court_seconds: 0,
        });
        added++;
      }
      if (added) touch(id);
      return reply(id, { added });
    }),

    renamePlayer: op('renamePlayer', (spId, name) => {
      const sp = db.players.find((p) => p.id === spId);
      const clean = cleanName(name);
      if (!clean) throw new Error('Name cannot be empty.');
      if (clean.length > 40) throw new Error('Names can be at most 40 characters.');
      sp.name = clean;
      touch(sp.session_id);
      return reply(sp.session_id);
    }),

    removePlayer: op('removePlayer', (spId) => {
      const sp = db.players.find((p) => p.id === spId);
      if (isBusy(sp)) throw new Error('This player is selected or on court. Cancel the selection or end the match first.');
      sp.status = 'removed';
      touch(sp.session_id);
      return reply(sp.session_id);
    }),

    removeAllPlayers: op('removeAllPlayers', (id) => {
      let removed = 0;
      sessionPlayers(id).forEach((sp) => {
        if (sp.status !== 'removed' && !isBusy(sp)) {
          sp.status = 'removed';
          removed++;
        }
      });
      const kept = sessionPlayers(id).filter((p) => p.status !== 'removed').length;
      if (removed) touch(id);
      return reply(id, { removed, kept_on_court: kept });
    }),

    setPaused: op('setPaused', (spId, paused) => {
      const sp = db.players.find((p) => p.id === spId);
      if (paused) {
        if (isBusy(sp)) throw new Error('This player is selected or on court. Cancel the selection or end the match first.');
        sp.status = 'paused';
      } else if (sp.status === 'paused') {
        sp.status = 'active';
        sp.queue_position = nextPos(sp.session_id);
      }
      touch(sp.session_id);
      return reply(sp.session_id);
    }),

    reorder: op('reorder', (id, ids) => {
      const ms = sessionMatches(id);
      if (ms.some((m) => m.status !== 'selected'))
        throw new Error('The queue can only be reordered before the first match starts.');
      if (ms.some((m) => m.status === 'selected')) throw new Error('Cancel the current selection before reordering.');
      const base = nextPos(id);
      ids.forEach((spId, i) => {
        db.players.find((p) => p.id === spId).queue_position = base + i + 1;
      });
      touch(id);
      return reply(id);
    }),

    // Mirrors reorder_waiting: waiting players swap among their own positions.
    reorderWaiting: op('reorderWaiting', (id, ids) => {
      const waiting = sessionPlayers(id)
        .filter((p) => p.status === 'active' && !isBusy(p))
        .sort((a, b) => a.queue_position - b.queue_position);
      const same =
        ids.length === waiting.length &&
        new Set(ids).size === ids.length &&
        ids.every((x) => waiting.some((p) => p.id === x));
      if (!same) throw new Error('The line changed on another device. Showing the latest order — please try again.');
      if (ids.every((x, i) => waiting[i].id === x)) return reply(id);
      const positions = waiting.map((p) => p.queue_position);
      ids.forEach((spId, i) => {
        db.players.find((p) => p.id === spId).queue_position = positions[i];
      });
      touch(id);
      return reply(id);
    }),

    setCourts: op('setCourts', (id, count) => {
      const s = sess(id);
      if (![1, 2].includes(count)) throw new Error('Choose 1 or 2 courts.');
      if (s.court_count === count) return reply(id);
      if (count < s.court_count) {
        const high = sessionMatches(id).filter((m) => m.court > count && m.status !== 'finished');
        if (high.some((m) => m.status === 'active'))
          throw new Error('A match is being played on Court 2. End it before switching to 1 court.');
        db.matches = db.matches.filter((m) => !high.includes(m));
      }
      s.court_count = count;
      touch(id);
      return reply(id);
    }),

    setFormat: op('setFormat', (id, format) => {
      const s = sess(id);
      let result = {};
      if (s.upcoming_format !== format) {
        s.upcoming_format = format;
        // Re-pick every preview in the new format, Court 1 first.
        const previews = openMatches(id).filter((m) => m.status === 'selected');
        db.matches = db.matches.filter((m) => !previews.includes(m));
        for (const p of previews) {
          const r = selectNext(id, p.source, p.court);
          if (!result.court) result = r;
        }
        touch(id);
      }
      return reply(id, result);
    }),

    pick: op('pick', (id, court = 1) => {
      if (court < 1 || court > sess(id).court_count)
        throw new Error(`This session has only ${sess(id).court_count} court(s).`);
      const open = openOnCourt(id, court);
      if (open) return reply(id, { match_id: open.id, needed: 0, already_open: true, court });
      const result = selectNext(id, 'manual', court);
      if (result.match_id) touch(id);
      return reply(id, result);
    }),

    cancel: op('cancel', (matchId) => {
      const m = getMatch(matchId);
      if (m.status !== 'selected') throw new Error('This match has already started and cannot be cancelled.');
      db.matches.splice(db.matches.indexOf(m), 1);
      touch(m.session_id);
      return reply(m.session_id);
    }),

    passPlayer: op('passPlayer', (matchId, spId) => {
      const m = getMatch(matchId);
      if (m.status !== 'selected') throw new Error('The match has started. Players can only pass before Start Match.');
      const slot = m.players.find((p) => p.session_player_id === spId);
      if (!slot) throw new Error('That player is not in this match any more. Refreshing…');
      const subId = selectNextIds(sessionPlayers(m.session_id), openMatches(m.session_id), 'singles')[0];
      if (!subId)
        throw new Error('No one else is waiting to take their place. Add a player or cancel the selection.');
      const sub = db.players.find((p) => p.id === subId);
      const passer = db.players.find((p) => p.id === spId);
      // Passer keeps their queue position; the substitute takes the exact spot.
      Object.assign(slot, { session_player_id: sub.id, player_name: sub.name });
      touch(m.session_id);
      return reply(m.session_id, { passed: passer.name, replacement: sub.name, court: m.court });
    }),

    start: op('start', (matchId, scoring) => {
      const m = getMatch(matchId);
      if (m.status === 'active') return reply(m.session_id, { already_started: true });
      if (m.status !== 'selected') throw new Error('This match has already finished.');
      m.status = 'active';
      m.started_at = iso();
      m.scoring_enabled = !!scoring;
      m.score_a = scoring ? 0 : null;
      m.score_b = scoring ? 0 : null;
      sess(m.session_id).scoring_default = !!scoring;
      touch(m.session_id);
      return reply(m.session_id);
    }),

    adjustScore: op('adjustScore', (matchId, team, delta) => {
      const m = getMatch(matchId);
      if (m.status !== 'active' || !m.scoring_enabled) throw new Error('Scoring is not active for this match.');
      const k = team === 'A' ? 'score_a' : 'score_b';
      m[k] = Math.min(999, Math.max(0, m[k] + delta));
      touch(m.session_id);
      return reply(m.session_id);
    }),

    end: op('end', (matchId, winner = null) => {
      if (winner !== null && winner !== 'A' && winner !== 'B') throw new Error('Unknown winner.');
      const m = getMatch(matchId);
      if (m.status === 'finished') {
        const open = openOnCourt(m.session_id, m.court);
        return reply(m.session_id, {
          status: 'already_ended',
          ended_match_id: m.id,
          court: m.court,
          winner: m.winner,
          next_match_id: open?.id ?? null,
          needed: 0,
        });
      }
      if (m.status !== 'active') throw new Error('This match has not started yet.');
      const t = now();
      const duration = Math.max(0, Math.floor((t - Date.parse(m.started_at)) / 1000));
      const ids = m.players.map((p) => p.session_player_id);
      const sps = sessionPlayers(m.session_id);
      m.undo_snapshot = sps
        .filter((p) => ids.includes(p.id))
        .map(({ id, queue_position, matches_played, court_seconds, status }) => ({
          id, queue_position, matches_played, court_seconds, status,
        }));
      m.status = 'finished';
      m.ended_at = iso(t);
      m.duration_seconds = duration;
      m.winner = winner;
      const rotated = rotateToBack(sps, ids, duration);
      rotated.forEach((r) => Object.assign(db.players.find((p) => p.id === r.id), r));
      const next =
        m.court <= sess(m.session_id).court_count
          ? selectNext(m.session_id, 'auto', m.court)
          : { match_id: null, needed: 0 };
      touch(m.session_id);
      return reply(m.session_id, {
        status: 'ended',
        ended_match_id: m.id,
        court: m.court,
        winner,
        duration_seconds: duration,
        next_match_id: next.match_id,
        needed: next.needed,
      });
    }),

    undo: op('undo', (id) => {
      const last = undoable(id);
      if (!last) {
        if (sessionMatches(id).some((m) => m.status === 'finished'))
          throw new Error('Undo is only available before the next match starts on that court.');
        throw new Error('There is no finished match to undo.');
      }
      if (!last.undo_snapshot) throw new Error('There is no finished match to undo.');
      db.matches = db.matches.filter(
        (m) => !(m.session_id === id && m.court === last.court && m.status === 'selected'),
      );
      last.undo_snapshot.forEach((snap) => Object.assign(db.players.find((p) => p.id === snap.id), snap));
      Object.assign(last, { status: 'active', ended_at: null, duration_seconds: null, undo_snapshot: null, winner: null });
      touch(id);
      return reply(id, { reopened_match_id: last.id, court: last.court });
    }),

    setWinner: op('setWinner', (matchId, winner) => {
      if (winner !== null && winner !== 'A' && winner !== 'B') throw new Error('Unknown winner.');
      const m = getMatch(matchId);
      if (m.status !== 'finished') throw new Error('The winner can only be set after the match ends.');
      m.winner = winner;
      touch(m.session_id);
      return reply(m.session_id);
    }),

    reset: op('reset', (id, removePlayers) => {
      db.matches = db.matches.filter((m) => m.session_id !== id);
      if (removePlayers) db.players = db.players.filter((p) => p.session_id !== id);
      else {
        db.players = db.players.filter((p) => !(p.session_id === id && p.status === 'removed'));
        sessionPlayers(id).forEach((p) => Object.assign(p, { matches_played: 0, court_seconds: 0 }));
      }
      touch(id);
      return reply(id);
    }),

    subscribe(sessionId, { onChange, onStatus }) {
      const l = { sessionId, onChange };
      listeners.add(l);
      setTimeout(() => onStatus('live'), 0);
      return () => listeners.delete(l);
    },
  };
  return api;
}
