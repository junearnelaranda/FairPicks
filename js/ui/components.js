// Presentation: pure functions that turn (state, ui) into HTML strings.
// Interactions are wired in app.js through data-action attributes.

import { esc } from './dom.js';
import { icons } from './icons.js';
import {
  FORMATS,
  STATUS,
  FAIRNESS_NOTE,
  deriveRoster,
  selectNextIds,
  playersNeeded,
  playersRequired,
  teamNames,
  announcementText,
  primaryAction,
  courtCount,
  matchOnCourt,
  winLossRecord,
} from '../logic/queue.js';
import { formatDuration, formatCourtTime, formatClock, plural } from '../logic/format.js';

const STATUS_ICON = { waiting: 'clock', selected: 'check', playing: 'play', paused: 'pause' };

function busyAttrs(ui, key, extraDisabled = false) {
  const busy = ui.pending.has(key);
  return `${busy || extraDisabled ? 'disabled' : ''} ${busy ? 'aria-busy="true"' : ''}`;
}

function spinner(ui, key) {
  return ui.pending.has(key) ? '<span class="spinner" aria-hidden="true"></span>' : '';
}

export function statusBadge(display) {
  return `<span class="badge badge--${display}">${icons[STATUS_ICON[display]](14)}<span>${STATUS[display]}</span></span>`;
}

// ---------------------------------------------------------------------------
// Primary action button (used in the court card and the mobile dock)
// ---------------------------------------------------------------------------
export function courtAction(state, court = 1) {
  return primaryAction({
    players: state.players,
    openMatch: matchOnCourt(state.open_matches, court),
    openMatches: state.open_matches,
    format: state.session.upcoming_format,
  });
}

export function primaryButton(state, ui, court = 1, { id = '' } = {}) {
  const action = courtAction(state, court);
  const key = `${action.key}:${court}`;
  const icon = { add: 'plus', pick: 'users', start: 'play', end: 'megaphone' }[action.key];
  const label = ui.pending.has(key)
    ? { add: 'Adding…', pick: 'Picking…', start: 'Starting…', end: 'Saving…' }[action.key]
    : action.label;
  return `<button ${id ? `id="${id}"` : ''} class="btn btn--primary btn--xl" data-action="primary:${key}" ${busyAttrs(ui, key)}>
      ${spinner(ui, key) || icons[icon](20)}<span>${esc(label)}</span>
    </button>`;
}

// ---------------------------------------------------------------------------
// Summary chips
// ---------------------------------------------------------------------------
export function summary(state) {
  const roster = deriveRoster(state.players, state.open_matches);
  const waiting = roster.filter((p) => p.display === 'waiting').length;
  const items = [
    ['users', 'Total players', state.players.length],
    ['clock', 'Waiting', waiting],
    ['trophy', 'Finished matches', state.history.length],
  ];
  return items
    .map(
      ([icon, label, value]) => `<div class="stat-chip">
        <span class="stat-chip__icon">${icons[icon](18)}</span>
        <span class="stat-chip__value">${value}</span>
        <span class="stat-chip__label">${label}</span>
      </div>`,
    )
    .join('');
}

// ---------------------------------------------------------------------------
// Format selector
// ---------------------------------------------------------------------------
export function formatSelector(state, ui) {
  const current = state.session.upcoming_format;
  const disabled = ui.pending.has('format') ? 'disabled' : '';
  return `<fieldset class="segmented" ${disabled}>
      <legend class="sr-only">Upcoming match format</legend>
      ${Object.values(FORMATS)
        .map(
          (f) => `<label class="segmented__option">
            <input type="radio" name="format" value="${f.key}" ${f.key === current ? 'checked' : ''} data-action="format" />
            <span><strong>${f.label}</strong> <span class="muted">— ${f.short}</span></span>
          </label>`,
        )
        .join('')}
    </fieldset>`;
}

// ---------------------------------------------------------------------------
// Courts selector (1 or 2 courts, sharing one waiting line)
// ---------------------------------------------------------------------------
export function courtsSelector(state, ui) {
  const current = courtCount(state.session);
  const disabled = ui.pending.has('courts') ? 'disabled' : '';
  return `<fieldset class="segmented" ${disabled}>
      <legend class="sr-only">Number of courts</legend>
      ${[1, 2]
        .map(
          (n) => `<label class="segmented__option">
            <input type="radio" name="courts" value="${n}" ${n === current ? 'checked' : ''} data-action="courts" />
            <span><strong>${n} court${n > 1 ? 's' : ''}</strong></span>
          </label>`,
        )
        .join('')}
    </fieldset>`;
}

// ---------------------------------------------------------------------------
// Team display
// ---------------------------------------------------------------------------
function teamBlock(match, team, { scoring, ui, court, pass = false }) {
  const names = teamNames(match)[team];
  const label = match.format === 'singles' ? `Player ${team}` : `Team ${team}`;
  let score = '';
  if (scoring) {
    const key = team === 'A' ? 'score_a' : 'score_b';
    const shown = Math.max(0, (match[key] ?? 0) + (ui.scoreDelta[match.id]?.[team] || 0));
    score = `<div class="score" aria-live="polite">
        <span class="score__value" aria-label="${label} score">${shown}</span>
        <div class="score__controls">
          <button class="btn btn--icon btn--score" data-action="score:${team}:1:${court}" aria-label="Add a point to ${esc(label)}">${icons.plus(22)}</button>
          <button class="btn btn--icon btn--quiet" data-action="score:${team}:-1:${court}" aria-label="Remove a point from ${esc(label)}" ${shown <= 0 ? 'disabled' : ''}>${icons.minus(18)}</button>
        </div>
      </div>`;
  }
  return `<div class="team team--${team.toLowerCase()}">
      <div class="team__label">${label}</div>
      <ul class="team__names">${
        pass
          ? (match.players || [])
              .filter((p) => p.team === team)
              .sort((a, b) => a.slot - b.slot)
              .map(
                (p) => `<li class="team__player" title="${esc(p.name)}">
                  <span class="team__name">${esc(p.name)}</span>
                  <button class="btn btn--quiet btn--sm pass-btn" data-action="pass:${p.session_player_id}:${court}"
                    aria-label="${esc(p.name)} passes: the next player in line takes this spot, ${esc(p.name)} stays first in line"
                    title="Sit out this match and stay first in line" ${busyAttrs(ui, `pass:${p.session_player_id}`)}>${spinner(ui, `pass:${p.session_player_id}`)}Pass</button>
                </li>`,
              )
              .join('')
          : names.map((n) => `<li title="${esc(n)}">${esc(n)}</li>`).join('')
      }</ul>
      ${score}
    </div>`;
}

function lineup(match, opts) {
  return `<div class="lineup">
      ${teamBlock(match, 'A', opts)}
      <div class="lineup__vs" aria-hidden="true">vs</div>
      ${teamBlock(match, 'B', opts)}
    </div>`;
}

function errorBox(ui, court = 1) {
  if (!ui.error || (ui.error.court || 1) !== court) return '';
  return `<div class="alert alert--error" role="alert">
      ${icons.alert(20)}
      <div class="alert__body">
        <strong>${esc(ui.error.title || 'Couldn’t save')}</strong>
        <p>${esc(ui.error.message)}</p>
      </div>
      ${ui.error.retry ? `<button class="btn btn--secondary btn--sm" data-action="retry" ${busyAttrs(ui, 'retry')}>${spinner(ui, 'retry')}Retry</button>` : ''}
      <button class="btn btn--icon btn--quiet btn--sm" data-action="dismiss-error" aria-label="Dismiss">×</button>
    </div>`;
}

// ---------------------------------------------------------------------------
// Court card — the heart of the dashboard
// ---------------------------------------------------------------------------
export function courtCard(state, ui, court = 1) {
  const match = matchOnCourt(state.open_matches, court);
  const multi = courtCount(state.session) > 1;
  const format = state.session.upcoming_format;
  const fmt = FORMATS[match?.format || format];
  const courtTag = multi ? `<span class="court-tag">Court ${court}</span>` : '';
  const flash = ui.flash?.[court] ? `<p class="flash" role="status">${esc(ui.flash[court])}</p>` : '';
  const undoMatch = state.history.find((m) => m.id === state.undoable_match_id);
  const undo =
    undoMatch && (undoMatch.court || 1) === court && !match?.started_at
      ? `<button class="btn btn--quiet btn--sm" data-action="undo" ${busyAttrs(ui, 'undo')}>${spinner(ui, 'undo') || icons.undo(16)}Undo last end</button>`
      : '';

  // Active match ------------------------------------------------------------
  if (match?.status === 'active') {
    return `<header class="card__header">
        <div>
          <p class="eyebrow">${courtTag}${statusBadge('playing')} Match ${match.match_number} · ${fmt.label}</p>
          <h2 class="card__title">On court now</h2>
        </div>
        <div class="timer" role="timer" aria-label="Elapsed match time">
          <span class="timer__value" data-timer-start="${esc(match.started_at)}">${formatDuration(
            (Date.now() + state.clockOffset - Date.parse(match.started_at)) / 1000,
          )}</span>
          <span class="timer__label">Started ${formatClock(match.started_at)}</span>
        </div>
      </header>
      ${lineup(match, { scoring: match.scoring_enabled, ui, court })}
      ${match.scoring_enabled ? '' : '<p class="note">No scoring used — end the match whenever you like.</p>'}
      ${errorBox(ui, court)}
      <div class="court__actions">${primaryButton(state, ui, court)}</div>`;
  }

  // Preview (manual pick or auto announcement) -------------------------------
  if (match?.status === 'selected') {
    const auto = match.source === 'auto';
    const text = announcementText(match);
    const reveal = ui.revealId === match.id ? 'reveal' : '';
    const scoringOn = ui.scoringChoice[match.id] ?? !!state.session.scoring_default;
    const group = `scoring-${court}`;
    return `<header class="card__header">
        <div>
          <p class="eyebrow">${courtTag}${statusBadge('selected')} Match ${match.match_number} · ${fmt.label} — ${fmt.short}</p>
          <h2 class="card__title">${auto ? 'Next Players on Court' : 'Match Preview'}</h2>
        </div>
        <button class="btn btn--quiet btn--sm" data-action="speak:${court}" aria-label="Read the Court ${court} lineup aloud">${icons.volume(16)}Read aloud</button>
      </header>
      ${flash}
      <div class="announcement ${reveal}" aria-live="polite">
        <p class="announcement__text">${esc(text)}</p>
        ${lineup(match, { scoring: false, ui, court, pass: true })}
      </div>
      <div class="scoring-choice">
        <span class="field-label" id="${group}-label">Scoring for this match</span>
        <div class="segmented segmented--sm" role="radiogroup" aria-labelledby="${group}-label">
          <label class="segmented__option"><input type="radio" name="${group}" value="on" ${scoringOn ? 'checked' : ''} data-action="scoring" data-match="${match.id}" /><span>With Scoring</span></label>
          <label class="segmented__option"><input type="radio" name="${group}" value="off" ${!scoringOn ? 'checked' : ''} data-action="scoring" data-match="${match.id}" /><span>Without Scoring</span></label>
        </div>
      </div>
      ${errorBox(ui, court)}
      <div class="court__actions">
        ${primaryButton(state, ui, court)}
        <div class="court__secondary">
          <button class="btn btn--secondary" data-action="cancel:${court}" ${busyAttrs(ui, `cancel:${court}`)}>${spinner(ui, `cancel:${court}`)}Cancel Selection</button>
          ${undo}
        </div>
      </div>`;
  }

  // Idle ----------------------------------------------------------------------
  const needed = playersNeeded(state.players, state.open_matches, format);
  if (!state.players.length) {
    return `<div class="empty">
        <div class="empty__art" aria-hidden="true"><span class="logo logo--lg"><span class="logo__bar"></span><span class="logo__bar"></span></span></div>
        <h2 class="card__title">Let’s fill the court${multi ? 's' : ''}</h2>
        <p class="muted">Add the players who are here today. The first names you enter play first.</p>
        ${errorBox(ui, court)}
        <div class="court__actions">
          ${primaryButton(state, ui, court)}
          <button class="btn btn--secondary" data-action="sample" ${busyAttrs(ui, 'sample')}>${spinner(ui, 'sample')}Try Sample Players</button>
        </div>
      </div>`;
  }

  const nextNames = selectNextIds(state.players, state.open_matches, format).map(
    (id) => state.players.find((p) => p.id === id)?.name,
  );
  return `<header class="card__header">
      <div>
        <p class="eyebrow">Court ${court} · ${fmt.label} — ${fmt.short}</p>
        <h2 class="card__title">${needed ? 'Waiting for players' : 'Court is open'}</h2>
      </div>
    </header>
    ${flash}
    ${
      needed
        ? `<div class="waiting-msg" role="status">
            <span class="waiting-msg__count">${needed}</span>
            <p><strong>${plural(needed, 'more player')} needed</strong> for ${fmt.label.toLowerCase()} (${playersRequired(format)} available players required). Add players, resume a paused player, or switch format.</p>
          </div>`
        : `<p class="muted">Up next: <strong>${nextNames.map(esc).join(', ')}</strong>. Sides are assigned when you pick.</p>`
    }
    ${errorBox(ui, court)}
    <div class="court__actions">
      ${primaryButton(state, ui, court)}
      <div class="court__secondary">${undo}</div>
    </div>`;
}

/** All court cards. With no players yet, one welcome card is enough. */
export function courtCards(state, ui) {
  const n = state.players.length ? courtCount(state.session) : 1;
  return Array.from({ length: n }, (_, i) => i + 1)
    .map((c) => `<section class="card court" aria-label="Court ${c}" aria-live="polite">${courtCard(state, ui, c)}</section>`)
    .join('');
}

// ---------------------------------------------------------------------------
// Queue list
// ---------------------------------------------------------------------------
function playerCard(p, { state, ui, upNext, canReorder, index, total, multi }) {
  const editing = ui.editingId === p.id;
  const isBusy = p.display === 'selected' || p.display === 'playing';
  const pos =
    p.display === 'waiting'
      ? `<span class="pos" aria-label="Queue position ${p.position}">${p.position}</span>`
      : `<span class="pos pos--none" aria-hidden="true">${icons[STATUS_ICON[p.display]](16)}</span>`;

  const name = editing
    ? `<form class="edit-form" data-form="rename" data-id="${p.id}">
         <label class="sr-only" for="edit-${p.id}">Player name</label>
         <input id="edit-${p.id}" class="input input--sm" name="name" maxlength="40" value="${esc(ui.editValue ?? p.name)}" autocomplete="off" />
         <button class="btn btn--primary btn--sm" ${busyAttrs(ui, 'rename')}>Save</button>
         <button type="button" class="btn btn--quiet btn--sm" data-action="edit-cancel">Cancel</button>
       </form>`
    : `<span class="player__name" title="${esc(p.name)}">${esc(p.name)}</span>`;

  const actions = editing
    ? ''
    : `<div class="player__actions">
        ${
          canReorder
            ? `<button class="btn btn--icon btn--quiet btn--sm" data-action="move:${p.id}:-1" aria-label="Move ${esc(p.name)} up" ${index === 0 ? 'disabled' : ''}>${icons.up(16)}</button>
               <button class="btn btn--icon btn--quiet btn--sm" data-action="move:${p.id}:1" aria-label="Move ${esc(p.name)} down" ${index === total - 1 ? 'disabled' : ''}>${icons.down(16)}</button>`
            : ''
        }
        <button class="btn btn--icon btn--quiet btn--sm" data-action="edit:${p.id}" aria-label="Edit ${esc(p.name)}">${icons.edit(16)}</button>
        ${
          isBusy
            ? ''
            : p.display === 'paused'
              ? `<button class="btn btn--icon btn--quiet btn--sm" data-action="resume:${p.id}" aria-label="Resume ${esc(p.name)} (joins the end of the line)" title="Resume">${icons.resume(16)}</button>`
              : `<button class="btn btn--icon btn--quiet btn--sm" data-action="pause:${p.id}" aria-label="Pause ${esc(p.name)}" title="Pause">${icons.pause(16)}</button>`
        }
        ${
          isBusy
            ? ''
            : `<button class="btn btn--icon btn--quiet btn--sm btn--danger-quiet" data-action="remove:${p.id}" aria-label="Remove ${esc(p.name)}" title="Remove">${icons.trash(16)}</button>`
        }
      </div>`;

  return `<li class="player player--${p.display} ${upNext ? 'player--next' : ''}" data-id="${p.id}">
      ${pos}
      <div class="player__main">
        <div class="player__top">
          ${name}
          ${upNext && !editing ? '<span class="badge badge--next">Up Next</span>' : ''}
        </div>
        ${editing ? '' : `<div class="player__meta">
          ${statusBadge(p.display)}${multi && p.court ? `<span class="court-tag">Court ${p.court}</span>` : ''}
          <span>${plural(p.matches_played, 'match', 'matches')}</span>
          <span aria-label="Court time">${icons.clock(13)} ${formatCourtTime(p.court_seconds)}</span>
        </div>`}
      </div>
      ${actions}
    </li>`;
}

export function queueList(state, ui) {
  const roster = deriveRoster(state.players, state.open_matches);
  const format = state.session.upcoming_format;
  const courts = courtCount(state.session);
  // "Up Next" marks who the next free court would take; none if every court is busy.
  const freeCourt = Array.from({ length: courts }, (_, i) => i + 1).some((c) => !matchOnCourt(state.open_matches, c));
  const nextIds = freeCourt ? new Set(selectNextIds(state.players, state.open_matches, format)) : new Set();
  const canReorder = !state.has_started && !state.open_matches.length && roster.length > 1;

  if (!roster.length) {
    return `<p class="muted empty-line">No one in line yet. Added players appear here in the order you enter them.</p>`;
  }

  const waiting = roster.filter((p) => p.display === 'waiting');
  const court = roster.filter((p) => p.display === 'selected' || p.display === 'playing');
  const paused = roster.filter((p) => p.display === 'paused');
  const ordered = canReorder ? roster : null;

  const section = (title, list, opts = {}) =>
    list.length
      ? `<h3 class="list-title">${title} <span class="count">${list.length}</span></h3>
         <ol class="players" ${opts.start ? '' : 'role="list"'}>
           ${list
             .map((p) =>
               playerCard(p, {
                 state,
                 ui,
                 upNext: nextIds.has(p.id),
                 canReorder,
                 index: ordered ? ordered.indexOf(p) : 0,
                 total: ordered ? ordered.length : 0,
                 multi: courts > 1,
               }),
             )
             .join('')}
         </ol>`
      : '';

  const removable = waiting.length + paused.length;
  const removeAll = removable
    ? `<div class="list-tools">
        <button class="btn btn--quiet btn--sm btn--danger-quiet" data-action="remove-all" ${busyAttrs(ui, 'remove-all')}>
          ${spinner(ui, 'remove-all') || icons.trash(16)}Remove all${court.length ? ' waiting' : ''} (${removable})
        </button>
      </div>`
    : '';

  return `${removeAll}
    ${section('On court', court)}
    ${section('Waiting line', waiting, { start: true }) || '<h3 class="list-title">Waiting line <span class="count">0</span></h3><p class="muted empty-line">Everyone is on court or paused.</p>'}
    ${section('Paused', paused)}
    ${canReorder ? '<p class="hint">You can reorder the line until the first match starts.</p>' : ''}`;
}

// ---------------------------------------------------------------------------
// Participation statistics
// ---------------------------------------------------------------------------
export function participation(state) {
  if (!state.players.length) return '<p class="muted">Statistics appear once players are added.</p>';
  const max = Math.max(1, ...state.players.map((p) => p.matches_played));
  const record = winLossRecord(state.history);
  const rows = [...state.players]
    .sort((a, b) => b.matches_played - a.matches_played || a.name.localeCompare(b.name))
    .map(
      (p) => `<tr>
        <th scope="row"><span class="truncate" title="${esc(p.name)}">${esc(p.name)}</span></th>
        <td>
          <div class="meter" aria-hidden="true"><span style="width:${(p.matches_played / max) * 100}%"></span></div>
        </td>
        <td class="num">${p.matches_played}</td>
        <td class="num wl" aria-label="${plural(record.get(p.id)?.wins || 0, 'win')}, ${plural(record.get(p.id)?.losses || 0, 'loss', 'losses')}">${
          record.get(p.id)?.wins || 0}–${record.get(p.id)?.losses || 0}</td>
        <td class="num">${formatCourtTime(p.court_seconds)}</td>
      </tr>`,
    )
    .join('');
  return `<table class="stats-table">
      <caption class="sr-only">Matches played, wins and losses, and court time per player</caption>
      <thead><tr><th scope="col">Player</th><th scope="col"><span class="sr-only">Share</span></th><th scope="col" class="num">Matches</th><th scope="col" class="num"><abbr title="Wins–losses">W–L</abbr></th><th scope="col" class="num">Court time</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <p class="hint">Fairness means regular turns. Match lengths vary, so court time is shown for transparency. W–L counts matches with a recorded winner.</p>`;
}

// ---------------------------------------------------------------------------
// Match history
// ---------------------------------------------------------------------------
export function history(state, ui) {
  if (!state.history.length) return '<p class="muted">Finished matches will be listed here.</p>';
  return `<ol class="history">
    ${state.history
      .map((m) => {
        const t = teamNames(m);
        const label = m.format === 'singles' ? ['Player A', 'Player B'] : ['Team A', 'Team B'];
        const score = m.scoring_enabled
          ? `<span class="history__score">${m.score_a} – ${m.score_b}</span>`
          : '<span class="history__score history__score--none">No scoring used</span>';
        const canUndo = state.undoable_match_id === m.id;
        const won = (team) => (m.winner === team ? ' history__team--won' : '');
        const trophy = (team) => (m.winner === team ? `${icons.trophy(14)}<span class="sr-only">Winner: </span>` : '');
        const result = m.winner
          ? `Won by ${label[m.winner === 'A' ? 0 : 1]}`
          : 'No result recorded';
        return `<li class="history__item">
          <div class="history__head">
            <strong>Match ${m.match_number}</strong>
            <span class="tag">${FORMATS[m.format].label}</span>
            ${courtCount(state.session) > 1 || (m.court || 1) > 1 ? `<span class="tag">Court ${m.court || 1}</span>` : ''}
            ${score}
          </div>
          <div class="history__teams">
            <span class="history__team${won('A')}">${trophy('A')}<span class="muted">${label[0]}:</span> ${t.A.map(esc).join(' & ')}</span>
            <span class="history__team${won('B')}">${trophy('B')}<span class="muted">${label[1]}:</span> ${t.B.map(esc).join(' & ')}</span>
          </div>
          <div class="history__meta muted">
            ${formatClock(m.started_at)} – ${formatClock(m.ended_at)} · ${formatDuration(m.duration_seconds)} · ${result}
            <button class="btn btn--quiet btn--sm" data-action="result:${m.id}" ${busyAttrs(ui, `result:${m.id}`)}>${spinner(ui, `result:${m.id}`)}${m.winner ? 'Change' : 'Set winner'}</button>
            ${canUndo ? `<button class="btn btn--quiet btn--sm" data-action="undo" ${busyAttrs(ui, 'undo')}>${icons.undo(14)}Undo</button>` : ''}
          </div>
        </li>`;
      })
      .join('')}
  </ol>`;
}

export { FAIRNESS_NOTE };
