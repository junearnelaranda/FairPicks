// Supabase data operations. The only module that talks to the network.
// Every mutating call goes through a database function (RPC) that is atomic
// and returns { state, result }.

// jsDelivr serves supabase-js as one pre-bundled ES module (fast, one request).
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/+esm';

export class ApiError extends Error {
  constructor(message, { cause, retryable = false } = {}) {
    super(message);
    this.name = 'ApiError';
    this.cause = cause;
    this.retryable = retryable;
  }
}

function toApiError(error) {
  if (!error) return new ApiError('Something went wrong.');
  const msg = error.message || String(error);
  const network =
    /fetch|network|timeout|Failed to fetch|NetworkError|Load failed/i.test(msg) ||
    error.code === '' || error.status === 0;
  if (network) {
    return new ApiError('Connection problem — nothing was changed on this device. Check your internet and retry.', {
      cause: error,
      retryable: true,
    });
  }
  if (error.code === '28000' || /JWT|not signed in/i.test(msg)) {
    return new ApiError('Your sign-in expired. Please sign in again.', { cause: error });
  }
  if (error.code === '23505') {
    return new ApiError('Another device changed the court at the same time. Showing the latest state.', {
      cause: error,
    });
  }
  return new ApiError(msg, { cause: error, retryable: true });
}

// Usernames map to an internal, never-mailed address (see the username-signup
// Edge Function). Keep in sync with supabase/functions/username-signup/index.ts.
const USERNAME_DOMAIN = 'users.fairpicks.invalid';
const usernameToEmail = (username) => `${String(username).trim().toLowerCase()}@${USERNAME_DOMAIN}`;

export function createSupabaseApi({ url, anonKey }) {
  const supabase = createClient(url, anonKey, {
    auth: { persistSession: true, autoRefreshToken: true },
    realtime: { params: { eventsPerSecond: 10 } },
  });

  async function rpc(fn, args) {
    let res;
    try {
      res = await supabase.rpc(fn, args);
    } catch (e) {
      throw toApiError(e);
    }
    if (res.error) throw toApiError(res.error);
    return res.data;
  }

  return {
    kind: 'supabase',

    auth: {
      async getUser() {
        const { data } = await supabase.auth.getSession();
        return data.session?.user ?? null;
      },
      onChange(cb) {
        // Defer the callback: supabase-js holds an auth lock while this runs, and
        // any Supabase call made inside it would wait on that lock forever.
        const { data } = supabase.auth.onAuthStateChange((_event, session) => {
          setTimeout(() => cb(session?.user ?? null), 0);
        });
        return () => data.subscription.unsubscribe();
      },
      async signIn(username, password) {
        const { data, error } = await supabase.auth.signInWithPassword({
          email: usernameToEmail(username),
          password,
        });
        if (error) {
          const msg = /invalid login credentials/i.test(error.message)
            ? 'Wrong username or password.'
            : error.message;
          throw new ApiError(msg, { cause: error });
        }
        return data.user;
      },
      async signUp(username, password) {
        // Account is created server-side (no email involved), then we sign in.
        let res;
        try {
          res = await fetch(`${url}/functions/v1/username-signup`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              apikey: anonKey,
              Authorization: `Bearer ${anonKey}`,
            },
            body: JSON.stringify({ username, password }),
          });
        } catch (e) {
          throw toApiError(e);
        }
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new ApiError(body.error || 'Could not create the account. Please try again.');
        const user = await this.signIn(username, password);
        return { user, needsConfirmation: false };
      },
      async signOut() {
        await supabase.auth.signOut();
      },
    },

    async listSessions() {
      const { data, error } = await supabase
        .from('club_sessions')
        .select('id, name, updated_at')
        .order('updated_at', { ascending: false })
        .limit(50);
      if (error) throw toApiError(error);
      return data;
    },

    getState: (sessionId) => rpc('get_session_state', { p_session: sessionId }),
    createSession: (name) => rpc('create_session', { p_name: name }),
    renameSession: (sessionId, name) => rpc('rename_session', { p_session: sessionId, p_name: name }),
    addPlayers: (sessionId, names) => rpc('add_players', { p_session: sessionId, p_names: names }),
    renamePlayer: (id, name) => rpc('rename_player', { p_session_player: id, p_name: name }),
    removePlayer: (id) => rpc('remove_player', { p_session_player: id }),
    removeAllPlayers: (sessionId) => rpc('remove_all_players', { p_session: sessionId }),
    setPaused: (id, paused) => rpc('set_player_paused', { p_session_player: id, p_paused: paused }),
    reorderWaiting: (sessionId, ids) => rpc('reorder_waiting', { p_session: sessionId, p_ordered: ids }),
    reorder: (sessionId, ids) => rpc('reorder_queue', { p_session: sessionId, p_ordered: ids }),
    setFormat: (sessionId, format) => rpc('set_upcoming_format', { p_session: sessionId, p_format: format }),
    setCourts: (sessionId, count) => rpc('set_court_count', { p_session: sessionId, p_count: count }),
    pick: (sessionId, court = 1) => rpc('pick_next_match', { p_session: sessionId, p_court: court }),
    passPlayer: (matchId, id) => rpc('pass_player', { p_match: matchId, p_session_player: id }),
    cancel: (matchId) => rpc('cancel_selection', { p_match: matchId }),
    start: (matchId, scoring) => rpc('start_match', { p_match: matchId, p_scoring: scoring }),
    adjustScore: (matchId, team, delta) =>
      rpc('adjust_score', { p_match: matchId, p_team: team, p_delta: delta }),
    end: (matchId, winner = null) => rpc('end_match', { p_match: matchId, p_winner: winner }),
    setWinner: (matchId, winner) => rpc('set_match_winner', { p_match: matchId, p_winner: winner }),
    undo: (sessionId) => rpc('undo_last_match', { p_session: sessionId }),
    reset: (sessionId, removePlayers) =>
      rpc('reset_session', { p_session: sessionId, p_remove_players: removePlayers }),

    /**
     * Realtime: every change bumps club_sessions.version. We listen for that
     * row and let the caller refetch. onStatus gets 'live' | 'reconnecting'.
     */
    subscribe(sessionId, { onChange, onStatus }) {
      const channel = supabase
        .channel(`session:${sessionId}`)
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'club_sessions', filter: `id=eq.${sessionId}` },
          (payload) => onChange(payload.new?.version ?? null),
        )
        .subscribe((status) => {
          if (status === 'SUBSCRIBED') onStatus('live');
          else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED')
            onStatus('reconnecting');
        });
      return () => supabase.removeChannel(channel);
    },
  };
}
