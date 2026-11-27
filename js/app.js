// App controller: wires the data layer, store and presentation together.

import { createStore } from './store.js';
import { $, setHTML, esc } from './ui/dom.js';
import { icons } from './ui/icons.js';
import { prefs } from './ui/prefs.js';
import { speak, stopSpeaking, voiceSupported } from './ui/voice.js';
import { openDialog, toast } from './ui/dialogs.js';
import * as C from './ui/components.js';
import { parseNames, findDuplicates, announcementText, primaryAction } from './logic/queue.js';
import { formatDuration, plural } from './logic/format.js';

const SAMPLE_PLAYERS = ['June', 'Mark', 'Larry', 'Emil', 'Priya', 'Diego', 'Sofia', 'Ken'];

export function startApp({ api }) {
  const store = createStore();
  const ui = {
    pending: new Set(),
    error: null,
    editingId: null,
    editValue: null,
    scoringChoice: false,
    scoringFor: null,
    scoreDelta: { A: 0, B: 0 },
    revealId: null,
    flash: null,
    conn: 'live',
    user: null,
    sessions: [],
    dupNames: null, // names awaiting a duplicate decision
    dupSource: null,
  };
  let sessionId = null;
  let unsubscribe = null;
  let entering = false;
  let refreshTimer = null;
  let pollTimer = null;

  // ---------------------------------------------------------------- views --
  function show(view) {
    for (const v of ['loading', 'auth', 'app', 'fatal']) {
      const el = document.getElementById(`view-${v}`);
      if (el) el.hidden = v !== view;
    }
  }

  function fatal(message) {
    setHTML($('#fatal-message'), esc(message));
    show('fatal');
  }

  // ----------------------------------------------------------------- auth --
  function initAuth() {
    const form = $('#auth-form');
    let mode = 'signin';
    const setMode = (m) => {
      mode = m;
      $('#auth-submit').textContent = m === 'signin' ? 'Sign in' : 'Create account';
      $('#auth-toggle').textContent = m === 'signin' ? 'You want fair? Create an account' : 'Have an account? Sign in';
      $('#auth-password').autocomplete = m === 'signin' ? 'current-password' : 'new-password';
      $('#auth-message').textContent = '';
    };
    $('#auth-toggle').addEventListener('click', () => setMode(mode === 'signin' ? 'signup' : 'signin'));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const username = form.username.value.trim().toLowerCase();
      const password = form.password.value;
      const btn = $('#auth-submit');
      const msg = $('#auth-message');
      // People often type an email out of habit: suggest the part before "@".
      const suggestion = username.includes('@')
        ? username.split('@')[0].replace(/[^a-z0-9._-]/g, '').replace(/^[._-]+/, '').slice(0, 24)
        : '';
      const problem = username.includes('@')
        ? `Use a username, not an email.${suggestion.length >= 3 ? ` Try “${suggestion}”.` : ''}`
        : !/^[a-z0-9][a-z0-9._-]{2,23}$/.test(username)
        ? 'Usernames are 3–24 characters: letters, numbers, dots, dashes or underscores.'
        : password.length < 8
          ? 'Passwords need at least 8 characters.'
          : null;
      if (problem) {
        msg.className = 'auth__message auth__message--error';
        msg.textContent = problem;
        if (suggestion.length >= 3) {
          form.username.value = suggestion; // one tap away from fixed
          form.username.select();
        }
        (problem.startsWith('Pass') ? form.password : form.username).focus();
        return;
      }
      btn.disabled = true;
      btn.setAttribute('aria-busy', 'true');
      msg.className = 'auth__message';
      msg.textContent = mode === 'signin' ? 'Signing in…' : 'Creating account…';
      try {
        const user =
          mode === 'signin'
            ? await api.auth.signIn(username, password)
            : (await api.auth.signUp(username, password)).user;
        ui.user = user;
        msg.textContent = '';
        form.password.value = '';
        enterApp();
      } catch (err) {
        msg.className = 'auth__message auth__message--error';
        msg.textContent = err.message;
      } finally {
        btn.disabled = false;
        btn.removeAttribute('aria-busy');
      }
    });
  }

  // ------------------------------------------------------------- sessions --
  async function enterApp() {
    if (entering || sessionId) return;
    entering = true;
    show('loading');
    try {
      ui.sessions = await api.listSessions();
      let target = ui.sessions.find((s) => s.id === prefs.get('lastSessionId')) || ui.sessions[0];
      if (!target) {
        const res = await api.createSession(defaultSessionName());
        ui.sessions = await api.listSessions();
        target = { id: res.result.session_id };
      }
      await openSession(target.id);
    } catch (e) {
      fatal(e.message || 'Could not load your sessions.');
    } finally {
      entering = false;
    }
  }

  function defaultSessionName() {
    const d = new Date();
    return `Open Play — ${d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })}`;
  }

  async function openSession(id) {
    unsubscribe?.();
    store.clear();
    sessionId = id;
    ui.error = null;
    ui.flash = null;
    ui.editingId = null;
    const snapshot = await api.getState(id);
    store.apply(snapshot);
    prefs.set('lastSessionId', id);
    unsubscribe = api.subscribe(id, {
      onChange: (version) => {
        const cur = store.get();
        if (version == null || !cur || Number(version) > Number(cur.session.version)) scheduleRefresh();
      },
      onStatus: (status) => {
        const was = ui.conn;
        ui.conn = navigator.onLine === false ? 'offline' : status;
        renderHeader();
        if (status === 'live' && was !== 'live') scheduleRefresh();
        managePolling();
      },
    });
    show('app');
    render();
  }

  function teardown() {
    unsubscribe?.();
    unsubscribe = null;
    sessionId = null;
    store.clear();
    clearInterval(pollTimer);
    pollTimer = null;
  }

  function scheduleRefresh(delay = 150) {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refresh, delay);
  }

  async function refresh() {
    if (!sessionId) return;
    try {
      store.apply(await api.getState(sessionId));
      if (ui.conn === 'offline' && navigator.onLine !== false) ui.conn = 'live';
    } catch (e) {
      if (e.retryable) {
        ui.conn = 'reconnecting';
        managePolling();
      }
    }
    renderHeader();
  }

  // Fallback polling only while realtime is not live.
  function managePolling() {
    if (ui.conn !== 'live' && !pollTimer) pollTimer = setInterval(refresh, 8000);
    if (ui.conn === 'live' && pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  // ------------------------------------------------------------- actions --
  /**
   * Runs a server action once at a time per key (repeated clicks are ignored),
   * applies the returned state, and reports failures without touching state.
   */
  async function perform(key, fn, opts = {}) {
    if (ui.pending.has(key)) return null;
    ui.pending.add(key);
    if (opts.inline) ui.pending.add('retry');
    render();
    try {
      const res = await fn();
      if (res?.state) store.apply(res.state);
      if (opts.inline) ui.error = null;
      opts.onSuccess?.(res);
      return res;
    } catch (e) {
      const retry = e.retryable !== false ? () => perform(key, fn, opts) : null;
      if (opts.inline) {
        ui.error = { title: opts.errorTitle || 'Couldn’t save', message: e.message, retry };
      } else {
        toast(e.message, { type: 'error', action: retry ? { label: 'Retry', onClick: retry } : undefined });
      }
      // The server rejected it because something changed elsewhere: resync.
      scheduleRefresh(0);
      return null;
    } finally {
      ui.pending.delete(key);
      if (opts.inline) ui.pending.delete('retry');
      render();
    }
  }

  const state = () => store.get();

  async function pick() {
    await perform('pick', () => api.pick(sessionId), {
      inline: true,
      errorTitle: 'Couldn’t pick the next match',
      onSuccess: (res) => {
        ui.flash = null;
        if (res.result?.match_id) ui.revealId = res.result.match_id;
        else if (res.result?.needed) toast(`${plural(res.result.needed, 'more player')} needed.`);
      },
    });
  }

  async function startMatch() {
    const m = state().open_match;
    if (!m || m.status !== 'selected') return;
    stopSpeaking();
    await perform('start', () => api.start(m.id, ui.scoringChoice), {
      inline: true,
      errorTitle: 'The match hasn’t started yet',
      onSuccess: () => {
        ui.flash = null;
        ui.revealId = null;
        ui.scoreDelta = { A: 0, B: 0 };
      },
    });
  }

  async function endMatch() {
    const m = state().open_match;
    if (!m || m.status !== 'active') return;
    const ended = { id: m.id, number: m.match_number };
    await perform('end', () => api.end(ended.id), {
      inline: true,
      errorTitle: 'Match not saved yet — nothing has changed',
      onSuccess: (res) => afterEnd(res.result, ended),
    });
  }

  function afterEnd(result, ended) {
    const s = state();
    const saved =
      result.status === 'already_ended'
        ? `Match ${ended.number} was already saved.`
        : `Match ${ended.number} saved · ${formatDuration(result.duration_seconds)}.`;
    if (result.next_match_id && s.open_match?.id === result.next_match_id) {
      ui.flash = saved;
      ui.revealId = result.next_match_id;
      // Announce once per device per lineup — realtime updates never speak.
      if (prefs.markAnnounced(result.next_match_id) && prefs.get('voice')) {
        speak(announcementText(s.open_match));
      }
    } else {
      const needed = Number(result.needed) || 0;
      ui.flash = needed ? `${saved} Waiting for ${plural(needed, 'more player')}.` : saved;
    }
    render();
  }

  async function scoreTap(team, delta) {
    const m = state().open_match;
    if (!m || m.status !== 'active' || !m.scoring_enabled) return;
    const key = team === 'A' ? 'score_a' : 'score_b';
    if ((m[key] ?? 0) + ui.scoreDelta[team] + delta < 0) return;
    ui.scoreDelta[team] += delta; // optimistic; corrected by server state
    render();
    try {
      const res = await api.adjustScore(m.id, team, delta);
      ui.scoreDelta[team] -= delta;
      store.apply(res.state);
    } catch (e) {
      ui.scoreDelta[team] -= delta;
      toast(`Score not saved: ${e.message}`, {
        type: 'error',
        action: { label: 'Retry', onClick: () => scoreTap(team, delta) },
      });
      render();
    }
  }

  async function addNames(names, { source, force = false } = {}) {
    if (!names.length) {
      toast('Enter at least one name.');
      return;
    }
    const tooLong = names.find((n) => n.length > 40);
    if (tooLong) {
      toast(`Names can be at most 40 characters ("${tooLong.slice(0, 20)}…").`, { type: 'error' });
      return;
    }
    const existing = state().players.map((p) => p.name);
    const dups = findDuplicates(names, existing);
    if (dups.length && !force) {
      ui.dupNames = names;
      ui.dupSource = source;
      renderDupWarning(dups);
      return;
    }
    const res = await perform('add-players', () => api.addPlayers(sessionId, names));
    if (res) {
      ui.dupNames = null;
      renderDupWarning([]);
      if (source === 'single') {
        $('#name-input').value = '';
        $('#name-input').focus();
      } else if (source === 'bulk') {
        $('#bulk-input').value = '';
        toggleBulk(false);
      }
      const n = res.result?.added ?? names.length;
      toast(n === 1 ? `${names[0]} joined the end of the line.` : `${n} players joined the line.`);
    }
  }

  function renderDupWarning(dups) {
    const el = $('#dup-warning');
    if (!dups.length) {
      setHTML(el, '');
      return;
    }
    setHTML(
      el,
      `<div class="alert alert--warn" role="alert">
        ${icons.alert(18)}
        <div class="alert__body">
          <strong>Possible duplicate${dups.length > 1 ? 's' : ''}</strong>
          <p>${dups.map((d) => `“${esc(d)}”`).join(', ')} ${dups.length > 1 ? 'are' : 'is'} already on the list. Use a last initial to tell players apart.</p>
          <div class="alert__actions">
            <button type="button" class="btn btn--secondary btn--sm" data-action="dup-add">Add anyway</button>
            ${ui.dupNames.length > dups.length ? '<button type="button" class="btn btn--secondary btn--sm" data-action="dup-skip">Skip duplicates</button>' : ''}
            <button type="button" class="btn btn--quiet btn--sm" data-action="dup-cancel">Cancel</button>
          </div>
        </div>
      </div>`,
    );
  }

  function toggleBulk(open) {
    const bulk = $('#bulk');
    bulk.hidden = !open;
    $('#toggle-bulk').setAttribute('aria-expanded', String(open));
    $('#toggle-bulk').textContent = open ? 'Add one at a time' : 'Paste a list instead';
    if (open) $('#bulk-input').focus();
  }

  async function movePlayer(id, dir) {
    const order = [...state().players].sort((a, b) => a.queue_position - b.queue_position).map((p) => p.id);
    const i = order.indexOf(id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= order.length) return;
    [order[i], order[j]] = [order[j], order[i]];
    await perform('reorder', () => api.reorder(sessionId, order));
    // Keep keyboard focus on the moved player's button.
    requestAnimationFrame(() => document.querySelector(`[data-action="move:${id}:${dir}"]`)?.focus());
  }

  async function removePlayer(id) {
    const p = state().players.find((x) => x.id === id);
    if (!p) return;
    const { confirmed } = await openDialog({
      title: `Remove ${p.name}?`,
      body: 'They leave the line. Their finished matches stay in the history.',
      confirmLabel: 'Remove player',
      danger: true,
    });
    if (confirmed) await perform(`player:${id}`, () => api.removePlayer(id));
  }

  async function removeAllPlayers() {
    const s = state();
    const busy = new Set((s.open_match?.players || []).map((p) => p.session_player_id));
    const count = s.players.filter((p) => !busy.has(p.id)).length;
    if (!count) return;
    const { confirmed } = await openDialog({
      title: `Remove ${plural(count, 'player')}?`,
      body: busy.size
        ? 'Everyone waiting or paused leaves the line. Players in the current match stay until it ends. Match history is kept.'
        : 'Everyone leaves the line. Match history is kept, and you can add players again any time.',
      confirmLabel: 'Remove all',
      danger: true,
    });
    if (!confirmed) return;
    await perform('remove-all', () => api.removeAllPlayers(sessionId), {
      onSuccess: (res) => toast(`Removed ${plural(res.result?.removed ?? count, 'player')}.`),
    });
  }

  async function renameSession() {
    const s = state().session;
    const { confirmed, value } = await openDialog({
      title: 'Rename session',
      input: { label: 'Session name', value: s.name, maxlength: 60 },
      confirmLabel: 'Save',
    });
    if (confirmed && value && value !== s.name) {
      await perform('rename-session', () => api.renameSession(sessionId, value));
      ui.sessions = await api.listSessions().catch(() => ui.sessions);
      renderHeader();
    }
  }

  async function newSession() {
    const { confirmed, value } = await openDialog({
      title: 'Start a new session',
      body: 'Your current session stays saved and can be reopened any time.',
      input: { label: 'Session name', value: defaultSessionName(), maxlength: 60 },
      confirmLabel: 'Create session',
    });
    if (!confirmed) return renderHeader();
    const res = await perform('new-session', () => api.createSession(value));
    if (res) {
      ui.sessions = await api.listSessions();
      await openSession(res.result.session_id);
    }
  }

  async function resetSession() {
    const { confirmed, checked } = await openDialog({
      title: 'Reset this session?',
      body: 'This deletes all match history and sets everyone’s matches and court time to zero. Players keep their current place in line. This cannot be undone.',
      checkbox: { label: 'Also remove all players' },
      confirmLabel: 'Reset session',
      danger: true,
    });
    if (!confirmed) return;
    stopSpeaking();
    const res = await perform('reset', () => api.reset(sessionId, checked));
    if (res) {
      ui.flash = null;
      ui.error = null;
      toast('Session reset.');
    }
  }

  async function signOut() {
    stopSpeaking();
    await api.auth.signOut();
    teardown();
    show('auth');
  }

  // --------------------------------------------------------------- events --
  function onClick(e) {
    const btn = e.target.closest('[data-action]');
    if (!btn || btn.disabled || btn.type === 'radio') return;
    const [action, a, b] = btn.dataset.action.split(':');
    const s = state();
    switch (action) {
      case 'primary': {
        if (a === 'add') {
          $('#players-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
          setTimeout(() => (($('#bulk').hidden ? $('#name-input') : $('#bulk-input')).focus()), 250);
        } else if (a === 'pick') pick();
        else if (a === 'start') startMatch();
        else if (a === 'end') endMatch();
        break;
      }
      case 'cancel':
        if (s.open_match) {
          stopSpeaking();
          perform('cancel', () => api.cancel(s.open_match.id), {
            onSuccess: () => {
              ui.flash = null;
              ui.revealId = null;
            },
          });
        }
        break;
      case 'undo':
        perform('undo', () => api.undo(sessionId), {
          onSuccess: (res) => {
            stopSpeaking();
            ui.flash = null;
            const m = state().open_match;
            toast(m ? `Match ${m.match_number} is back on court. Queue and stats restored.` : 'Undone.');
            if (res.result?.reopened_match_id) ui.revealId = null;
          },
        });
        break;
      case 'retry':
        ui.error?.retry?.();
        break;
      case 'dismiss-error':
        ui.error = null;
        render();
        break;
      case 'speak':
        if (s.open_match) speak(announcementText(s.open_match));
        if (!voiceSupported) toast('Voice announcements are not supported in this browser.');
        break;
      case 'score':
        scoreTap(a, Number(b));
        break;
      case 'sample': {
        const have = new Set(s.players.map((p) => p.name.toLowerCase()));
        const names = SAMPLE_PLAYERS.filter((n) => !have.has(n.toLowerCase()));
        perform('sample', () => api.addPlayers(sessionId, names), {
          onSuccess: () => toast(`${names.length} sample players added in order. Pick the first match!`),
        });
        break;
      }
      case 'edit': {
        ui.editingId = a;
        ui.editValue = s.players.find((p) => p.id === a)?.name ?? '';
        render();
        const input = document.getElementById(`edit-${a}`);
        input?.focus();
        input?.select();
        break;
      }
      case 'edit-cancel': {
        const id = ui.editingId;
        ui.editingId = null;
        ui.editValue = null;
        render();
        document.querySelector(`[data-action="edit:${id}"]`)?.focus();
        break;
      }
      case 'pause':
        perform(`player:${a}`, () => api.setPaused(a, true));
        break;
      case 'resume':
        perform(`player:${a}`, () => api.setPaused(a, false), {
          onSuccess: () => toast('Resumed — they join the end of the line.'),
        });
        break;
      case 'remove':
        removePlayer(a);
        break;
      case 'remove-all':
        removeAllPlayers();
        break;
      case 'move':
        movePlayer(a, Number(b));
        break;
      case 'dup-add':
        addNames(ui.dupNames, { source: ui.dupSource, force: true });
        break;
      case 'dup-skip': {
        const existing = s.players.map((p) => p.name);
        const dups = new Set(findDuplicates(ui.dupNames, existing));
        const keep = ui.dupNames.filter((n) => !dups.has(n));
        addNames(keep, { source: ui.dupSource, force: true });
        break;
      }
      case 'dup-cancel':
        ui.dupNames = null;
        renderDupWarning([]);
        break;
      case 'rename-session':
        renameSession();
        break;
      case 'reset':
        resetSession();
        break;
      case 'voice': {
        const on = !prefs.get('voice');
        prefs.set('voice', on);
        if (!on) stopSpeaking();
        renderHeader();
        toast(on ? 'Voice announcements on.' : 'Voice announcements off.');
        break;
      }
      case 'signout':
        signOut();
        break;
    }
  }

  function onChange(e) {
    const t = e.target;
    if (t.name === 'format' && t.dataset.action === 'format') {
      perform('format', () => api.setFormat(sessionId, t.value), {
        onSuccess: (res) => {
          if (res.result?.match_id) ui.revealId = res.result.match_id;
        },
      });
    } else if (t.name === 'scoring') {
      ui.scoringChoice = t.value === 'on';
      render();
    } else if (t.id === 'session-select') {
      if (t.value === '__new') newSession();
      else if (t.value !== sessionId) {
        show('loading');
        openSession(t.value).catch((err) => fatal(err.message));
      }
    }
  }

  function onSubmit(e) {
    const form = e.target;
    if (form.id === 'add-form') {
      e.preventDefault();
      addNames(parseNames($('#name-input').value), { source: 'single' });
    } else if (form.dataset.form === 'rename') {
      e.preventDefault();
      const id = form.dataset.id;
      const value = form.elements.name.value;
      const others = state().players.filter((p) => p.id !== id).map((p) => p.name);
      const clean = parseNames(value)[0] || '';
      if (findDuplicates([clean], others).length) toast(`Heads up: another player is also named “${clean}”.`);
      perform('rename', () => api.renamePlayer(id, value), {
        onSuccess: () => {
          ui.editingId = null;
          ui.editValue = null;
          requestAnimationFrame(() => document.querySelector(`[data-action="edit:${id}"]`)?.focus());
        },
      });
    }
  }

  function bindEvents() {
    const app = $('#view-app');
    app.addEventListener('click', onClick);
    app.addEventListener('change', onChange);
    app.addEventListener('submit', onSubmit);
    app.addEventListener('input', (e) => {
      if (e.target.closest('[data-form="rename"]')) ui.editValue = e.target.value;
    });
    app.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && ui.editingId) {
        e.preventDefault();
        onClick({ target: { closest: () => ({ dataset: { action: 'edit-cancel' } }) } });
      }
    });
    $('#toggle-bulk').addEventListener('click', () => toggleBulk($('#bulk').hidden));
    $('#bulk-add').addEventListener('click', () => addNames(parseNames($('#bulk-input').value), { source: 'bulk' }));
    // Pasting several lines into the single field switches to the list box.
    $('#name-input').addEventListener('paste', (e) => {
      const text = e.clipboardData?.getData('text') || '';
      if (/\r?\n/.test(text.trim())) {
        e.preventDefault();
        toggleBulk(true);
        $('#bulk-input').value = text;
      }
    });

    window.addEventListener('online', () => {
      ui.conn = 'reconnecting';
      renderHeader();
      scheduleRefresh(0);
    });
    window.addEventListener('offline', () => {
      ui.conn = 'offline';
      renderHeader();
      managePolling();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') scheduleRefresh(0);
    });

    // Timer: computed from the saved start timestamp + server clock offset.
    setInterval(() => {
      const s = state();
      if (!s) return;
      document.querySelectorAll('[data-timer-start]').forEach((el) => {
        const secs = (Date.now() + s.clockOffset - Date.parse(el.dataset.timerStart)) / 1000;
        el.textContent = formatDuration(secs);
      });
    }, 1000);
  }

  // --------------------------------------------------------------- render --
  function renderHeader() {
    const s = state();
    if (!s) return;
    $('#session-select').title = s.session.name;
    const sessions = ui.sessions.some((x) => x.id === s.session.id)
      ? ui.sessions
      : [{ id: s.session.id, name: s.session.name }, ...ui.sessions];
    setHTML(
      $('#session-select'),
      sessions
        .map((x) => `<option value="${x.id}" ${x.id === s.session.id ? 'selected' : ''}>${esc(x.id === s.session.id ? s.session.name : x.name)}</option>`)
        .join('') + '<option value="__new">+ New session…</option>',
    );
    $('#session-select').value = s.session.id;

    const who = organizerName(ui.user);
    setHTML($('#organizer'), who ? `${icons.users(16)}<span>Organizer: <strong>${esc(who)}</strong></span>` : '');

    const voiceOn = !!prefs.get('voice');
    const vb = $('#voice-toggle');
    vb.setAttribute('aria-pressed', String(voiceOn));
    setHTML(vb, `${voiceOn ? icons.volume(18) : icons.mute(18)}<span>Voice ${voiceOn ? 'on' : 'off'}</span>`);

    const conn = $('#conn');
    const label = { live: 'Live', reconnecting: 'Reconnecting…', offline: 'Offline' }[ui.conn] || 'Live';
    conn.className = `conn conn--${ui.conn}`;
    conn.innerHTML = `<span class="conn__dot" aria-hidden="true"></span>${label}`;
    const banner = $('#conn-banner');
    banner.hidden = ui.conn === 'live';
    banner.textContent =
      ui.conn === 'offline'
        ? 'You’re offline. The court and timer stay as they are; changes will need a connection.'
        : 'Reconnecting to sync with other devices…';
  }

  function render() {
    const s = state();
    if (!s) return;

    // New preview → default scoring choice from the session.
    const m = s.open_match;
    if (m?.status === 'selected' && ui.scoringFor !== m.id) {
      ui.scoringFor = m.id;
      ui.scoringChoice = !!s.session.scoring_default;
    }
    if (ui.editingId && !s.players.some((p) => p.id === ui.editingId)) ui.editingId = null;

    // Preserve focus across re-renders.
    const active = document.activeElement;
    const focusKey = active?.dataset?.action || (active?.id && !active.id.startsWith('edit-') ? active.id : null);
    const editSel = active?.id?.startsWith('edit-') ? [active.id, active.selectionStart, active.selectionEnd] : null;

    renderHeader();
    setHTML($('#summary'), C.summary(s));
    setHTML($('#court'), C.courtCard(s, ui));
    setHTML($('#format'), C.formatSelector(s, ui));
    setHTML($('#queue'), C.queueList(s, ui));
    setHTML($('#stats'), C.participation(s));
    setHTML($('#history'), C.history(s, ui));
    $('#history-count').textContent = s.history.length;

    const action = primaryAction({ players: s.players, openMatch: m, format: s.session.upcoming_format });
    setHTML(
      $('#dock'),
      `${action.needed ? `<p class="dock__note">${plural(action.needed, 'more player')} needed</p>` : ''}${C.primaryButton(s, ui)}`,
    );

    if (ui.revealId && !ui.revealTimer) {
      // Play the reveal animation once per lineup, then drop the class.
      ui.revealTimer = setTimeout(() => {
        ui.revealId = null;
        ui.revealTimer = null;
        render();
      }, 1000);
    }

    if (editSel) {
      const el = document.getElementById(editSel[0]);
      if (el) {
        el.focus();
        el.setSelectionRange(editSel[1], editSel[2]);
      }
    } else if (focusKey && document.activeElement === document.body) {
      const el =
        document.querySelector(`#view-app [data-action="${CSS.escape(focusKey)}"]`) ||
        document.getElementById(focusKey);
      el?.focus({ preventScroll: true });
    }
  }

  store.subscribe(render);

  // ---------------------------------------------------------------- boot --
  initAuth();
  bindEvents();
  api.auth.onChange((user) => {
    ui.user = user;
    if (user) enterApp();
    else if (sessionId) {
      teardown();
      show('auth');
    }
  });
  api.auth
    .getUser()
    .then((user) => {
      ui.user = user;
      return user ? enterApp() : show('auth');
    })
    .catch(() => show('auth'));
}

/** The organizer's display name: their username (or the part before @). */
function organizerName(user) {
  if (!user) return '';
  return user.user_metadata?.username || String(user.email || '').split('@')[0];
}
