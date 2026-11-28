// Accessible confirm/prompt dialog and toasts.

import { esc } from './dom.js';

/**
 * Opens the shared <dialog>. Resolves { confirmed, value, checked, choice }.
 * options: { title, body, confirmLabel, danger, input: {label, value, maxlength}, checkbox: {label},
 *            choices: [{ value, label, hint, primary }], cancelLabel }
 * With `choices`, each choice is a large button; `choice` is the picked value
 * (null if cancelled) and there is no separate confirm button.
 */
export function openDialog(options) {
  const dialog = document.getElementById('app-dialog');
  const {
    title, body = '', confirmLabel = 'Confirm', danger = false, input, checkbox, choices, cancelLabel = 'Cancel',
  } = options;
  dialog.innerHTML = `<form method="dialog" class="dialog__form">
      <h2 class="dialog__title" id="dialog-title">${esc(title)}</h2>
      ${body ? `<p class="dialog__body">${esc(body)}</p>` : ''}
      ${
        input
          ? `<label class="field-label" for="dialog-input">${esc(input.label)}</label>
             <input id="dialog-input" class="input" name="value" value="${esc(input.value || '')}" maxlength="${input.maxlength || 60}" autocomplete="off" required />`
          : ''
      }
      ${
        checkbox
          ? `<label class="checkbox"><input type="checkbox" name="checked" /><span>${esc(checkbox.label)}</span></label>`
          : ''
      }
      ${
        choices
          ? `<div class="dialog__choices">${choices
              .map(
                (c) => `<button value="choice:${esc(c.value)}" class="btn choice ${c.primary ? 'btn--primary' : 'btn--secondary'}">
                  <span class="choice__label">${esc(c.label)}</span>
                  ${c.hint ? `<span class="choice__hint">${esc(c.hint)}</span>` : ''}
                </button>`,
              )
              .join('')}</div>`
          : ''
      }
      <div class="dialog__actions">
        <button value="cancel" class="btn btn--quiet" formnovalidate>${esc(cancelLabel)}</button>
        ${choices ? '' : `<button value="ok" class="btn ${danger ? 'btn--danger' : 'btn--primary'}">${esc(confirmLabel)}</button>`}
      </div>
    </form>`;
  dialog.setAttribute('aria-labelledby', 'dialog-title');

  return new Promise((resolve) => {
    const form = dialog.querySelector('form');
    dialog.addEventListener(
      'close',
      () => {
        const rv = dialog.returnValue || '';
        const choice = rv.startsWith('choice:') ? rv.slice(7) : null;
        const confirmed = rv === 'ok' || choice !== null;
        resolve({
          confirmed,
          choice,
          value: form.elements.value?.value?.trim() ?? '',
          checked: !!form.elements.checked?.checked,
        });
      },
      { once: true },
    );
    dialog.returnValue = '';
    dialog.showModal();
    (
      dialog.querySelector('#dialog-input') ||
      dialog.querySelector('.choice.btn--primary') ||
      dialog.querySelector('button[value="cancel"]')
    ).focus();
  });
}

let toastSeq = 0;
/** Shows a short message. action: { label, onClick } */
export function toast(message, { type = 'info', action, timeout = 5000 } = {}) {
  const host = document.getElementById('toasts');
  const id = `toast-${++toastSeq}`;
  const el = document.createElement('div');
  el.className = `toast toast--${type}`;
  el.id = id;
  el.setAttribute('role', type === 'error' ? 'alert' : 'status');
  el.innerHTML = `<span>${esc(message)}</span>${
    action ? `<button class="btn btn--sm btn--secondary">${esc(action.label)}</button>` : ''
  }<button class="toast__close" aria-label="Dismiss">×</button>`;
  host.append(el);
  const remove = () => el.remove();
  el.querySelector('.toast__close').onclick = remove;
  if (action) el.querySelector('.btn').onclick = () => { remove(); action.onClick(); };
  if (timeout) setTimeout(remove, action ? timeout * 2 : timeout);
}
