// App controller: wires the data layer, store and presentation together.

import { createStore } from './store.js';
import { $, setHTML, esc } from './ui/dom.js';
import { icons } from './ui/icons.js';
import { prefs } from './ui/prefs.js';
import { speak, stopSpeaking, voiceSupported } from './ui/voice.js';
import { openDialog, toast } from './ui/dialogs.js';
import * as C from './ui/components.js';
import {
  parseNames,
  findDuplicates,
  announcementText,
  busyIds,
  courtCount,
  matchOnCourt,
  teamNames,
  scoreLeader,
  deriveRoster,
} from './logic/queue.js';
import { formatDuration, plural } from './logic/format.js';

const SAMPLE_PLAYERS = ['June', 'Mark', 'Larry', 'Emil', 'Priya', 'Diego', 'Sofia', 'Ken'];

export function startApp({ api }) {
  const store = createStore();
  const ui = {
    pending: new Set(),
    error: null,
    editingId: null,
    editValue: null,
    scoringChoice: {}, // match id → true/false, for previews on this device
    scoreDelta: {}, // match id → { A, B } optimistic taps not yet confirmed
    revealId: null,
    flash: {}, // court → message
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
  let currentView = 'loading';

  // ---------------------------------------------------------------- views --
  function show(view) {
    currentView = view;
    for (const v of ['loading', 'auth', 'sports', 'app', 'fatal']) {
      const el = document.getElementById(`view-${v}`);
      if (el) el.hidden = v !== view;
    }
  }

  // --------------------------------------------------------------- sports --
  /** Opening screen after sign-in. Never interrupts an organizer mid-session. */
  function showSports({ force = false } = {}) {
    if (!force && (currentView === 'app' || currentView === 'sports' || entering)) return;
    const who = organizerName(ui.user);
    setHTML($('#sports-organizer'), who ? `${icons.users(16)}<span>Organizer: <strong>${esc(who)}</strong></span>` : '');
    show('sports');
    requestAnimationFrame(() => $('#view-sports [data-sport="pickleball"]')?.focus({ preventScroll: true }));
  }

  function chooseSport(sport) {
    if (sport === 'pickleball') {
      if (sessionId && state()) {
        show('app');
        render();
      } else enterApp();
      return;
    }
    const name = sport.charAt(0).toUpperCase() + sport.slice(1);
    toast(`${name} is still being built. Pickleball is ready to play now.`);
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
        showSports({ force: true });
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
    ui.flash = {};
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
        ui.error = { title: opts.errorTitle || 'Couldn’t save', message: e.message, retry, court: opts.court || 1 };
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
  const onCourt = (court) => matchOnCourt(state()?.open_matches, court);
  const courtLabel = (court) => (courtCount(state()?.session) > 1 ? `Court ${court}: ` : '');

  async function pick(court) {
    await perform(`pick:${court}`, () => api.pick(sessionId, court), {
      inline: true,
      court,
      errorTitle: 'Couldn’t pick the next match',
      onSuccess: (res) => {
        ui.flash[court] = null;
        if (res.result?.match_id) ui.revealId = res.result.match_id;
        else if (res.result?.needed) toast(`${plural(res.result.needed, 'more player')} needed.`);
      },
    });
  }

  async function startMatch(court) {
    const m = onCourt(court);
    if (!m || m.status !== 'selected') return;
    stopSpeaking();
    const scoring = ui.scoringChoice[m.id] ?? !!state().session.scoring_default;
    await perform(`start:${court}`, () => api.start(m.id, scoring), {
      inline: true,
      court,
      errorTitle: 'The match hasn’t started yet',
      onSuccess: () => {
        ui.flash[court] = null;
        ui.revealId = null;
        delete ui.scoringChoice[m.id];
        ui.scoreDelta[m.id] = { A: 0, B: 0 };
      },
    });
  }

  /**
   * Asks who won. Resolves 'A', 'B', null (no result), or undefined when the
   * organizer chose to keep playing.
   */
  async function askWinner(m, { title, cancelLabel = 'Keep playing' } = {}) {
    const names = teamNames(m);
    const side = m.format === 'singles' ? ['Player A', 'Player B'] : ['Team A', 'Team B'];
    const lead = scoreLeader(m);
    const scored = m.scoring_enabled && m.score_a != null;
    const { confirmed, choice } = await openDialog({
      title: title || `Who won Match ${m.match_number}?`,
      body: `${scored ? `Score ${m.score_a}–${m.score_b}. ` : ''}The result goes into each player’s win–loss record.`,
      choices: [
        ...['A', 'B'].map((t, i) => ({
          value: t,
          label: names[t].join(' & '),
          hint: `${side[i]}${lead === t ? ' · ahead on score' : ''}`,
          primary: lead === t,
        })),
        { value: 'none', label: 'No result', hint: 'Not counted as a win or a loss' },
      ],
      cancelLabel,
    });
    if (!confirmed) return undefined;
    return choice === 'none' ? null : choice;
  }

  async function endMatch(court) {
    const m = onCourt(court);
    if (!m || m.status !== 'active' || ui.pending.has(`end:${court}`)) return;
    const winner = await askWinner(m);
    if (winner === undefined) return; // kept playing: nothing changes
    const ended = { id: m.id, number: m.match_number, court, winner, names: teamNames(m) };
    await perform(`end:${court}`, () => api.end(ended.id, winner), {
      inline: true,
      court,
      errorTitle: 'Match not saved yet — nothing has changed',
      onSuccess: (res) => afterEnd(res.result, ended),
    });
  }

  function afterEnd(result, ended) {
    const court = ended.court;
    delete ui.scoreDelta[ended.id];
    const won = ended.winner ? ` ${ended.names[ended.winner].join(' & ')} won.` : '';
    const saved =
      result.status === 'already_ended'
        ? `Match ${ended.number} was already saved.`
        : `Match ${ended.number} saved · ${formatDuration(result.duration_seconds)}.${won}`;
    const next = onCourt(court);
    if (result.next_match_id && next?.id === result.next_match_id) {
      ui.flash[court] = saved;
      ui.revealId = result.next_match_id;
      // Announce once per device per lineup — realtime updates never speak.
      if (prefs.markAnnounced(result.next_match_id) && prefs.get('voice')) {
        speak(`${courtLabel(court)}${announcementText(next)}`);
      }
    } else {
      const needed = Number(result.needed) || 0;
      ui.flash[court] = needed ? `${saved} Waiting for ${plural(needed, 'more player')}.` : saved;
    }
    render();
  }

  async function scoreTap(court, team, delta) {
    const m = onCourt(court);
    if (!m || m.status !== 'active' || !m.scoring_enabled) return;
    const key = team === 'A' ? 'score_a' : 'score_b';
    const d = (ui.scoreDelta[m.id] ||= { A: 0, B: 0 });
    if ((m[key] ?? 0) + d[team] + delta < 0) return;
    d[team] += delta; // optimistic; corrected by server state
    render();
    try {
      const res = await api.adjustScore(m.id, team, delta);
      d[team] -= delta;
      store.apply(res.state);
    } catch (e) {
      d[team] -= delta;
      toast(`Score not saved: ${e.message}`, {
        type: 'error',
        action: { label: 'Retry', onClick: () => scoreTap(court, team, delta) },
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

  /** IDs of waiting players in line order (what the drag list shows). */
  function waitingIds() {
    const s = state();
    return deriveRoster(s.players, s.open_matches)
      .filter((p) => p.display === 'waiting')
      .map((p) => p.id);
  }

  /**
   * Saves a new waiting-line order. While it saves, the list keeps showing the
   * order the organizer dropped (no jump back), then shows the server's answer.
   */
  async function saveOrder(order, focusId) {
    ui.holdQueue = true;
    try {
      await perform('reorder', () => api.reorderWaiting(sessionId, order));
    } finally {
      ui.holdQueue = false;
      render();
      if (focusId) requestAnimationFrame(() => document.querySelector(`[data-drag="${focusId}"]`)?.focus());
    }
  }

  /** Keyboard: move one place up (-1) or down (+1). */
  function movePlayer(id, dir) {
    if (ui.pending.has('reorder')) return;
    const order = waitingIds();
    const i = order.indexOf(id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= order.length) return;
    [order[i], order[j]] = [order[j], order[i]];
    const s = state();
    const name = s.players.find((p) => p.id === id)?.name;
    // Move the card right away so the change is visible before the save returns.
    const li = document.querySelector(`#queue li[data-id="${id}"]`);
    const other = document.querySelector(`#queue li[data-id="${order[i]}"]`);
    if (li && other) (dir < 0 ? other.before(li) : other.after(li));
    renumber();
    toastPolite(`${name} moved to number ${j + 1}.`);
    saveOrder(order, id);
  }

  // Screen-reader friendly status without a visible toast for every key press.
  function toastPolite(text) {
    const live = $('#queue-live');
    if (live) live.textContent = text;
  }

  /** Updates the visible numbers in the waiting list to match the DOM order. */
  function renumber() {
    document.querySelectorAll('#queue .players--sortable > li').forEach((li, i) => {
      const pos = li.querySelector('.pos');
      if (pos) pos.textContent = String(i + 1);
    });
  }

  // ------------------------------------------------------------- dragging --
  // Pointer events cover mouse, touch and pen. The card follows the pointer
  // and neighbours swap as it crosses their middle.
  function initDrag() {
    const queue = $('#queue');
    let drag = null;

    const listIds = (list) => [...list.children].map((li) => li.dataset.id);

    queue.addEventListener('pointerdown', (e) => {
      const handle = e.target.closest('[data-drag]');
      if (!handle || (e.pointerType === 'mouse' && e.button !== 0) || ui.pending.has('reorder')) return;
      const li = handle.closest('li');
      const list = li?.parentElement;
      if (!list?.classList.contains('players--sortable')) return;
      e.preventDefault();
      handle.setPointerCapture(e.pointerId);
      drag = {
        id: handle.dataset.drag,
        li,
        list,
        handle,
        pointerId: e.pointerId,
        anchorY: e.clientY,
        moved: false,
        before: listIds(list),
        gap: parseFloat(getComputedStyle(list).rowGap) || 0,
      };
      ui.dragging = true;
      li.classList.add('player--dragging');
      list.classList.add('players--active');
    });

    queue.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.pointerId) return;
      e.preventDefault();
      const { li, list, gap } = drag;
      if (Math.abs(e.clientY - drag.anchorY) > 3) drag.moved = true;
      // Swap past neighbours whose middle the pointer has crossed.
      for (;;) {
        const next = li.nextElementSibling;
        const prev = li.previousElementSibling;
        if (next) {
          const r = next.getBoundingClientRect();
          if (e.clientY > r.top + r.height / 2) {
            list.insertBefore(next, li);
            drag.anchorY += r.height + gap;
            continue;
          }
        }
        if (prev) {
          const r = prev.getBoundingClientRect();
          if (e.clientY < r.top + r.height / 2) {
            list.insertBefore(li, prev);
            drag.anchorY -= r.height + gap;
            continue;
          }
        }
        break;
      }
      li.style.transform = `translateY(${e.clientY - drag.anchorY}px)`;
      renumber();
      autoScroll(e.clientY);
    });

    const finish = (e) => {
      if (!drag || e.pointerId !== drag.pointerId) return;
      const { li, list, id, before } = drag;
      drag = null;
      ui.dragging = false;
      li.style.transform = '';
      li.classList.remove('player--dragging');
      list.classList.remove('players--active');
      const after = listIds(list);
      if (e.type === 'pointercancel' || after.join() === before.join()) {
        render();
        return;
      }
      const s = state();
      toastPolite(`${s.players.find((p) => p.id === id)?.name} moved to number ${after.indexOf(id) + 1}.`);
      saveOrder(after, null);
    };
    queue.addEventListener('pointerup', finish);
    queue.addEventListener('pointercancel', finish);

    // Keyboard on a focused handle.
    queue.addEventListener('keydown', (e) => {
      const handle = e.target.closest?.('[data-drag]');
      if (!handle) return;
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault();
        movePlayer(handle.dataset.drag, e.key === 'ArrowUp' ? -1 : 1);
      }
    });
  }

  // While dragging near the top/bottom edge, scroll the page or the players card.
  function autoScroll(y) {
    const card = $('#players-card');
    const scroller = card.scrollHeight > card.clientHeight + 4 ? card : document.scrollingElement;
    const rect = scroller === card ? card.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
    const edge = 60;
    if (y < rect.top + edge) scroller.scrollTop -= 12;
    else if (y > rect.bottom - edge) scroller.scrollTop += 12;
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
    const busy = busyIds(s.open_matches);
    const count = s.players.filter((p) => !busy.has(p.id)).length;
    if (!count) return;
    const { confirmed } = await openDialog({
      title: `Remove ${plural(count, 'player')}?`,
      body: busy.size
        ? 'Everyone waiting or paused leaves the line. Players in a current match stay until it ends. Match history is kept.'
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
      ui.flash = {};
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
    const [action, a, b, c] = btn.dataset.action.split(':');
    const s = state();
    switch (action) {
      case 'primary': {
        if (a === 'add') {
          $('#players-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
          setTimeout(() => (($('#bulk').hidden ? $('#name-input') : $('#bulk-input')).focus()), 250);
        } else if (a === 'pick') pick(Number(b) || 1);
        else if (a === 'start') startMatch(Number(b) || 1);
        else if (a === 'end') endMatch(Number(b) || 1);
        break;
      }
      case 'cancel': {
        const court = Number(a) || 1;
        const m = onCourt(court);
        if (m) {
          stopSpeaking();
          perform(`cancel:${court}`, () => api.cancel(m.id), {
            onSuccess: () => {
              ui.flash[court] = null;
              ui.revealId = null;
            },
          });
        }
        break;
      }
      case 'pass': {
        // a = passing player, b = court. Only before the match starts.
        const court = Number(b) || 1;
        const m = onCourt(court);
        if (!m || m.status !== 'selected') break;
        stopSpeaking();
        perform(`pass:${a}`, () => api.passPlayer(m.id, a), {
          onSuccess: (res) => {
            const r = res.result || {};
            ui.flash[court] = `${r.passed} passed and stays first in line. ${r.replacement} plays instead.`;
            ui.revealId = m.id;
          },
        });
        break;
      }
      case 'result': {
        const m = s.history.find((x) => x.id === a);
        if (!m) break;
        askWinner(m, { title: `Result of Match ${m.match_number}`, cancelLabel: 'Cancel' }).then((winner) => {
          if (winner === undefined || winner === (m.winner ?? null)) return;
          perform(`result:${m.id}`, () => api.setWinner(m.id, winner), {
            onSuccess: () => toast(`Match ${m.match_number} result updated.`),
          });
        });
        break;
      }
      case 'undo':
        perform('undo', () => api.undo(sessionId), {
          onSuccess: (res) => {
            stopSpeaking();
            const court = res.result?.court || 1;
            ui.flash[court] = null;
            const m = onCourt(court);
            toast(m ? `Match ${m.match_number} is back on ${courtCount(state().session) > 1 ? `Court ${court}` : 'court'}. Queue and stats restored.` : 'Undone.');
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
      case 'speak': {
        const court = Number(a) || 1;
        const m = onCourt(court);
        if (m) speak(`${courtLabel(court)}${announcementText(m)}`);
        if (!voiceSupported) toast('Voice announcements are not supported in this browser.');
        break;
      }
      case 'score':
        scoreTap(Number(c) || 1, a, Number(b));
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
      case 'sports':
        stopSpeaking();
        showSports({ force: true });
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
    } else if (t.name === 'courts' && t.dataset.action === 'courts') {
      const n = Number(t.value);
      perform('courts', () => api.setCourts(sessionId, n), {
        onSuccess: () => toast(n > 1 ? 'Two courts — both share one waiting line.' : 'One court.'),
      });
    } else if (t.dataset.action === 'scoring' && t.dataset.match) {
      ui.scoringChoice[t.dataset.match] = t.value === 'on';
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
    initDrag();
    $('#view-sports').addEventListener('click', (e) => {
      const card = e.target.closest('[data-sport]');
      if (card) chooseSport(card.dataset.sport);
      else if (e.target.closest('[data-action="signout"]')) signOut();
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

    if (ui.editingId && !s.players.some((p) => p.id === ui.editingId)) ui.editingId = null;

    // Preserve focus across re-renders.
    const active = document.activeElement;
    const focusKey = active?.dataset?.action || (active?.id && !active.id.startsWith('edit-') ? active.id : null);
    const editSel = active?.id?.startsWith('edit-') ? [active.id, active.selectionStart, active.selectionEnd] : null;

    renderHeader();
    setHTML($('#summary'), C.summary(s));
    const courts = s.players.length ? courtCount(s.session) : 1;
    $('#courts').className = `courts courts--${courts}`;
    $('#main').classList.toggle('layout--multi', courts > 1);
    setHTML($('#courts'), C.courtCards(s, ui));
    setHTML($('#court-count'), C.courtsSelector(s, ui));
    setHTML($('#format'), C.formatSelector(s, ui));
    // Never rebuild the list under a finger mid-drag, or while a drop is saving.
    if (!ui.dragging && !ui.holdQueue) setHTML($('#queue'), C.queueList(s, ui));
    setHTML($('#stats'), C.participation(s));
    setHTML($('#history'), C.history(s, ui));
    $('#history-count').textContent = s.history.length;

    // Phones: one court keeps its main button in a bottom dock. With two
    // courts each card keeps its own button, so the dock is not used.
    const action = C.courtAction(s, 1);
    setHTML(
      $('#dock'),
      courts > 1
        ? ''
        : `${action.needed ? `<p class="dock__note">${plural(action.needed, 'more player')} needed</p>` : ''}${C.primaryButton(s, ui, 1)}`,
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
    if (user) {
      if (currentView === 'auth' || currentView === 'loading') showSports({ force: true });
    } else if (sessionId || currentView === 'sports') {
      teardown();
      show('auth');
    }
  });
  api.auth
    .getUser()
    .then((user) => {
      ui.user = user;
      return user ? showSports({ force: currentView === 'loading' }) : show('auth');
    })
    .catch(() => show('auth'));
}

/** The organizer's display name: their username (or the part before @). */
function organizerName(user) {
  if (!user) return '';
  return user.user_metadata?.username || String(user.email || '').split('@')[0];
}
