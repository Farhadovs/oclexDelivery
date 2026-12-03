const byId = id => document.getElementById(id);
const shiftForm = byId('shift-form');
const loadForm = byId('load-form');
const money = new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' });
const time = new Intl.DateTimeFormat('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
const lengths = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 1 });
const outcomes = ['Drafted', 'Sent', 'Won', 'Lost', 'Skipped'];
let active = false;
let dirty = false;
let pending = false;

function showNotice(message = '', isError = false) {
  byId('notice').textContent = message;
  byId('notice').dataset.error = String(isError);
}

async function request(action, data = {}) {
  const response = await fetch('/api/cx-dispatch', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...data })
  });
  const result = await response.json().catch(() => ({}));
  if (response.status === 401) {
    byId('workspace').hidden = true;
    byId('connection').hidden = true;
    byId('sign-in').hidden = false;
  }
  if (!response.ok) throw new Error(result.error || 'Could not reach CX Dispatch.');
  return result;
}

function textNode(tag, value, className = '') {
  const node = document.createElement(tag);
  node.textContent = value;
  node.className = className;
  return node;
}

function refreshControls() {
  byId('shift-status').textContent = active ? 'Shift active' : 'Paused';
  byId('shift-status').dataset.active = String(active);
  byId('save-shift').textContent = active ? 'Save shift' : 'Start shift';
  byId('save-shift').disabled = pending;
  byId('pause').hidden = !active;
  byId('pause').disabled = pending;
  byId('check-load').disabled = pending || !active || dirty;
  byId('history').querySelectorAll('select').forEach(select => { select.disabled = pending; });
}

async function run(work, message) {
  if (pending) return;
  pending = true;
  refreshControls();
  showNotice(message);
  try { await work(); }
  catch (error) { showNotice(error.message, true); }
  finally { pending = false; refreshControls(); }
}

function drawHistory(quotes) {
  const history = byId('history');
  byId('empty-log').hidden = quotes.length > 0;
  history.replaceChildren();
  for (const quote of quotes) {
    const row = document.createElement('li');
    const info = document.createElement('div');
    const details = quote.amount === null ? 'Outside shift limits' : money.format(quote.amount) + ' · Pickup ' + time.format(quote.eta);
    info.append(textNode('strong', quote.pickup + ' → ' + quote.delivery), textNode('p', details, 'hint'));
    row.append(info);
    if (quote.amount !== null) {
      const select = document.createElement('select');
      select.setAttribute('aria-label', 'Outcome for ' + quote.pickup + ' to ' + quote.delivery);
      select.replaceChildren(...outcomes.map(status => new Option(status, status)));
      select.value = quote.status;
      select.addEventListener('change', () => run(async () => {
        try {
          const state = await request('outcome', { id: quote.id, status: select.value });
          drawHistory(state.quotes);
          showNotice('Quote outcome saved.');
        } catch (error) {
          select.value = quote.status;
          throw error;
        }
      }, 'Saving outcome…'));
      row.append(select);
    }
    history.append(row);
  }
}

function toLocalInput(timestamp) {
  const date = new Date(timestamp);
  return new Date(timestamp - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

function showState(state) {
  active = state.active;
  drawHistory(state.quotes);
  refreshControls();
}

function showResult(result) {
  const card = byId('result');
  card.hidden = false;
  card.dataset.skip = String(result.quote === null);
  byId('decision').textContent = result.quote === null ? 'Skip this load' : money.format(result.quote) + ' suggested quote';
  byId('summary').textContent = 'Collection ' + time.format(result.collectionAt) + ' · ' +
    lengths.format(result.emptyMiles) + ' mi empty (' + result.driveMinutes + ' min) · ' +
    lengths.format(result.loadedMiles) + ' mi loaded (' + result.loadedMinutes + ' min)';
  const notes = [];
  if (Number.isFinite(result.homeMiles)) {
    notes.push('Delivery to base: ' + lengths.format(result.homeMiles) + ' mi (' + result.homeMinutes + ' min).');
  }
  if (result.lateMinutes) notes.push(result.lateMinutes + ' min after the pickup window closes.');
  if (result.approximate) notes.push('Area estimate. Check full postcodes before quoting.');
  if (result.quote !== null && result.minimumApplied) notes.push('Your minimum quote was applied.');
  if (result.quote !== null) notes.push('Suggested CX note: Can collect around ' + time.format(result.collectionAt) + '.');
  byId('qualification').textContent = notes.join(' ');
  byId('issues').hidden = !result.issues.length;
  byId('issues').replaceChildren(...result.issues.map(issue => textNode('li', issue)));
}

byId('eta-now').addEventListener('click', () => {
  shiftForm.elements.readyAt.value = toLocalInput(Date.now());
  shiftForm.dispatchEvent(new Event('input'));
});

shiftForm.addEventListener('input', () => {
  byId('result').hidden = true;
  dirty = true;
  refreshControls();
  showNotice(active ? 'Save your changes before checking another load.' : '');
});

shiftForm.addEventListener('invalid', event => {
  if (event.target.closest('details')) byId('rules').open = true;
}, true);

shiftForm.addEventListener('submit', event => {
  event.preventDefault();
  const settings = Object.fromEntries(new FormData(shiftForm));
  settings.readyAt = new Date(settings.readyAt).getTime();
  for (const key of ['unload', 'range', 'emptyLimit', 'late', 'minimum', 'rate']) settings[key] = Number(settings[key]);
  return run(async () => {
    const state = await request(active ? 'save' : 'start', { settings });
    dirty = false;
    showState(state);
    showNotice('Shift saved. You can now check a load.');
  }, 'Saving your shift…');
});

byId('pause').addEventListener('click', () => run(async () => {
  showState(await request('pause'));
  byId('result').hidden = true;
  showNotice('Shift paused.');
}, 'Pausing shift…'));

loadForm.addEventListener('input', () => { byId('result').hidden = true; });
loadForm.addEventListener('submit', event => {
  event.preventDefault();
  if (!active || dirty) return;
  const fields = Object.fromEntries(new FormData(loadForm));
  return run(async () => {
    byId('result').hidden = true;
    const state = await request('check', {
      pickup: fields.pickup, delivery: fields.delivery, strict: fields.strict === 'on',
      opensAt: fields.opensAt ? new Date(fields.opensAt).getTime() : null,
      closesAt: fields.closesAt ? new Date(fields.closesAt).getTime() : null
    });
    showState(state);
    showNotice();
    showResult(state.result);
  }, 'Checking the driving route and your price limits…');
});

run(async () => {
  const state = await request('state');
  shiftForm.elements.readyAt.value = toLocalInput(Date.now());
  if (state.settings) {
    for (const [key, value] of Object.entries(state.settings)) {
      const field = shiftForm.elements.namedItem(key);
      if (field) field.value = key === 'readyAt' ? toLocalInput(value) : value;
    }
  }
  byId('workspace').hidden = false;
  byId('connection').hidden = false;
  showState(state);
  showNotice();
}, 'Checking your Dispatch sign-in…');
