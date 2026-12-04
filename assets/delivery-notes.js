import { renderDeliveryPages, saveDeliveryPdf } from './delivery-note-pdf.js';
import { goodsTypes, maxGoodsRows, maxGoodsDescription, maxGoodsQuantity, formatGoods } from './pod-goods.js';

const screen = document.getElementById('screen');
const title = document.getElementById('title');
const message = document.getElementById('message');

async function api(path, body) {
  const response = await fetch('/api/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401 && path === 'delivery-notes') signIn();
    throw new Error(data.error || 'Request failed.');
  }
  return data;
}
const notes = body => api('delivery-notes', body);
const auth = body => api('dispatch-auth', body);
const ref = id => 'POD-' + String(id).padStart(4, '0');

function element(tag, text = '', className = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
}

function noteMetadata(date, driverReference, prefix = '', status = '') {
  const row = element('p', '', 'note-meta');
  if (prefix) row.append(element('span', prefix, 'muted'));
  row.append(element('strong', date));
  if (driverReference) {
    const driver = element('span', 'Driver ref ');
    driver.append(element('strong', driverReference, 'driver-ref'));
    row.append(driver);
  }
  if (status) row.append(element('span', status, 'muted'));
  return row;
}

function show(name) {
  title.textContent = name;
  message.textContent = '';
  screen.replaceChildren();
  window.scrollTo(0, 0);
}

function button(label, run, className = '') {
  const control = element('button', label, className);
  control.type = 'button';
  control.addEventListener('click', async () => {
    control.disabled = true;
    message.textContent = '';
    try { await run(); }
    catch (error) { message.textContent = error.message; }
    finally { control.disabled = false; }
  });
  return control;
}

function field(form, label, options = {}) {
  const wrapper = element('label', label);
  const input = document.createElement(options.multiline ? 'textarea' : 'input');
  if (!options.multiline) input.type = options.type || 'text';
  input.value = options.value || '';
  input.maxLength = options.max || 120;
  if (options.autocomplete) input.autocomplete = options.autocomplete;
  input.required = true;
  if (options.uppercase) {
    input.classList.add('uppercase');
    input.autocapitalize = 'characters';
    input.spellcheck = false;
    const uppercase = () => {
      const value = input.value;
      const next = value.toUpperCase();
      if (next === value) return;
      const start = input.selectionStart;
      const end = input.selectionEnd;
      input.value = next;
      if (start !== null && end !== null) input.setSelectionRange(value.slice(0, start).toUpperCase().length, value.slice(0, end).toUpperCase().length);
    };
    input.addEventListener('input', event => { if (!event.isComposing) uppercase(); });
    input.addEventListener('compositionend', uppercase);
    uppercase();
  }
  wrapper.append(input);
  form.append(wrapper);
  return input;
}

function submit(form, label, action) {
  const save = element('button', label, 'primary full');
  save.type = 'submit';
  form.append(save);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (save.disabled) return;
    save.disabled = true;
    message.textContent = '';
    try { await action(); }
    catch (error) { message.textContent = error.message; }
    finally { save.disabled = false; }
  });
}

function signIn() {
  show('Driver sign-in');
  const form = element('form', '', 'card');
  const username = field(form, 'Username', { autocomplete: 'username', max: 32 });
  const password = field(form, 'Password', { type: 'password', autocomplete: 'current-password', max: 128 });
  submit(form, 'Sign in', async () => {
    await auth({ action: 'login', username: username.value, password: password.value });
    await home();
  });
  screen.append(form);
}

async function home(before) {
  const data = await notes({ action: 'list', before });
  show('Delivery notes');
  const panel = element('section', '', 'card');
  panel.append(element('h2', data.user), noteMetadata(data.date, data.reference));
  if (data.reference) panel.append(button('New collection', () => signing('create', { driver_ref: data.reference, job_date: data.date }), 'primary full'));
  else panel.append(element('p', 'A driver reference needs to be assigned before you can start a note.', 'muted'));
  if (data.owner) {
    const link = element('a', 'Open Dispatch');
    link.href = '/tracking-admin';
    panel.append(element('p'));
    panel.lastChild.append(link);
  }
  panel.append(button('Sign out', async () => { await auth({ action: 'logout' }); signIn(); }));
  screen.append(panel);
  const history = element('section', '', 'card');
  history.append(element('h2', 'Saved notes'));
  if (!data.notes.length) history.append(element('p', 'No notes yet.', 'muted'));
  for (const note of data.notes) {
    history.append(button(ref(note.id) + ' · ' + note.sender.toUpperCase() + ' · ' + note.job_date +
      (note.finished ? ' · Complete' : ' · In progress'), () => open(note.id), 'full'));
  }
  if (before) history.append(button('Newest notes', () => home(), 'full'));
  if (data.next) history.append(button('Older notes', () => home(data.next), 'full'));
  screen.append(history);
}

function signaturePad(form, allowed) {
  const canvas = element('canvas');
  canvas.width = 600;
  canvas.height = 220;
  canvas.setAttribute('aria-label', 'Draw signature here');
  const ctx = canvas.getContext('2d');
  ctx.lineWidth = 3;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = '#14223a';
  let signed = false;
  let pointer = null;
  function point(event) {
    const rect = canvas.getBoundingClientRect();
    return [(event.clientX - rect.left) * canvas.width / rect.width, (event.clientY - rect.top) * canvas.height / rect.height];
  }
  canvas.addEventListener('pointerdown', event => {
    if (!allowed() || pointer !== null) return;
    pointer = event.pointerId;
    canvas.setPointerCapture(pointer);
    ctx.beginPath();
    ctx.moveTo(...point(event));
  });
  canvas.addEventListener('pointermove', event => {
    if (pointer !== event.pointerId || !allowed()) return;
    ctx.lineTo(...point(event));
    ctx.stroke();
    signed = true;
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    canvas.addEventListener(type, event => { if (pointer === event.pointerId) pointer = null; });
  }
  function clear() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    signed = false;
    pointer = null;
  }
  function update() {
    canvas.setAttribute('aria-disabled', String(!allowed()));
    if (!allowed()) clear();
  }
  form.append(element('p', 'Signature', 'signature-heading'), canvas, button('Clear signature', clear));
  update();
  return { update, read: () => signed ? canvas.toDataURL('image/png') : '' };
}

function stopTitle(index, total, finished) {
  if (total === 1) return 'Delivery';
  return 'Delivery ' + (index + 1) + (finished && index === total - 1 ? ' (Final)' : '');
}

function goodsFields(form, savedGoods) {
  const group = element('fieldset', '', 'goods-fields');
  group.append(element('legend', 'Goods collected'));
  const modeLabel = element('label', 'Item type');
  const mode = document.createElement('select');
  function fillTypes(select, choices) {
    for (const choice of choices) {
      const option = element('option', choice || 'Select item type (optional)');
      option.value = choice;
      select.append(option);
    }
  }
  fillTypes(mode, ['', ...goodsTypes, 'Mixed load']);
  modeLabel.append(mode);
  group.append(modeLabel);
  const list = element('div');
  group.append(list);
  const rows = [];
  const add = element('button', 'Add item');
  add.type = 'button';
  add.addEventListener('click', () => {
    appendRow({ type: goodsTypes[0], quantity: 1, description: '' });
    rows.at(-1).type.focus();
  });
  group.append(add);
  form.append(group);

  function updateControls() {
    add.hidden = mode.value !== 'Mixed load';
    add.disabled = rows.length >= maxGoodsRows;
    for (const row of rows) row.remove.disabled = rows.length <= 1;
  }

  function appendRow(item) {
    const container = element('div', '', 'goods-row');
    const typeLabel = element('label', 'Item type');
    const type = document.createElement('select');
    fillTypes(type, goodsTypes);
    type.value = item.type;
    typeLabel.append(type);
    typeLabel.hidden = mode.value !== 'Mixed load';
    container.append(typeLabel);

    const quantityLabel = element('label', 'Quantity');
    const stepper = element('div', '', 'goods-stepper');
    const quantity = document.createElement('input');
    quantity.type = 'number';
    quantity.inputMode = 'numeric';
    quantity.min = '1';
    quantity.max = String(maxGoodsQuantity);
    quantity.required = true;
    quantity.value = String(item.quantity);
    const adjust = amount => {
      quantity.value = String(Math.min(maxGoodsQuantity, Math.max(1, (quantity.valueAsNumber || 1) + amount)));
    };
    const minus = button('−', () => adjust(-1));
    minus.setAttribute('aria-label', 'Decrease quantity');
    const plus = button('+', () => adjust(1));
    plus.setAttribute('aria-label', 'Increase quantity');
    quantityLabel.append(quantity);
    stepper.append(minus, quantityLabel, plus);
    container.append(stepper);

    const description = field(container, 'Description (optional)', { max: maxGoodsDescription, value: item.description });
    description.required = false;
    const remove = element('button', 'Remove item');
    remove.type = 'button';
    remove.addEventListener('click', () => {
      rows.splice(rows.indexOf(row), 1);
      container.remove();
      updateControls();
      (add.disabled ? rows.at(-1).type : add).focus();
    });
    remove.hidden = mode.value !== 'Mixed load';
    const row = { type, quantity, description, remove };
    rows.push(row);
    container.append(remove);
    list.append(container);
    updateControls();
  }

  mode.value = savedGoods.length > 1 ? 'Mixed load' : savedGoods[0]?.type || '';
  function read() {
    return rows.map(row => ({
      type: mode.value === 'Mixed load' ? row.type.value : mode.value,
      quantity: row.quantity.valueAsNumber,
      description: row.description.value.trim()
    }));
  }
  let previousMode = mode.value;
  mode.addEventListener('change', () => {
    const existing = rows.map(row => ({
      type: previousMode === 'Mixed load' ? row.type.value : previousMode,
      quantity: row.quantity.valueAsNumber || 1,
      description: row.description.value
    }));
    previousMode = mode.value;
    rows.length = 0;
    list.replaceChildren();
    if (mode.value === 'Mixed load' && existing.length) existing.forEach(appendRow);
    else if (mode.value) appendRow({ type: mode.value === 'Mixed load' ? goodsTypes[0] : mode.value, quantity: existing[0]?.quantity || 1, description: existing[0]?.description || '' });
    updateControls();
  });
  savedGoods.forEach(appendRow);
  updateControls();
  return read;
}

function goodsList(items) {
  const list = element('ul', '', 'goods-list');
  for (const item of items) list.append(element('li', formatGoods(item)));
  return list;
}

function signing(action, note, count = 0) {
  const drop = action === 'drop';
  show(drop ? stopTitle(count, count + 1, false) : action === 'edit' ? 'Edit collection' : 'Collection');
  const form = element('form', '', 'card');
  form.append(noteMetadata(note.job_date, note.driver_ref, note.id ? ref(note.id) : ''));
  const name = field(form, drop ? 'Receiver name' : 'Sender name', { uppercase: true, value: action === 'edit' ? note.sender : '' });
  const address = field(form, drop ? 'Delivery address' : 'Collection address', { multiline: true, uppercase: true, max: 400, value: action === 'edit' ? note.address : '' });
  const readGoods = !drop && count === 0 ? goodsFields(form, note.goods || []) : null;
  if (!drop && count > 0 && note.goods?.length) {
    form.append(element('p', 'Goods collected'), goodsList(note.goods));
  }
  const good = document.createElement('input');
  good.type = 'checkbox';
  if (drop) {
    const label = element('label');
    label.append(good, document.createTextNode(' Goods received in good condition'));
    form.append(label, element('p', 'Tick this box to unlock the signature.', 'muted'));
  }
  const pad = signaturePad(form, () => !drop || good.checked);
  good.addEventListener('change', pad.update);
  const requestId = crypto.randomUUID();
  submit(form, drop ? 'Save delivery' : 'Save collection', async () => {
    if (drop && !good.checked) throw new Error('Confirm the goods condition before signing.');
    const signature = pad.read();
    if (!signature) throw new Error('Capture a signature before saving.');
    const response = await notes({ action, id: note.id, name: name.value, address: address.value, signature, good: good.checked, requestId, goods: readGoods?.() });
    const id = response.id || note.id;
    try { await open(id); }
    catch (error) {
      show(ref(id) + ' saved');
      message.textContent = error.message;
      screen.append(button('Reopen note', () => open(id), 'primary'), button('My delivery notes', () => home()));
    }
  });
  screen.append(form, button('Back', () => note.id ? open(note.id) : home()));
}

function proofSection(label, name, address, signature, status, goods) {
  const section = element('section', '', 'proof');
  section.append(element('h2', label), element('strong', name.toUpperCase()), element('address', address.toUpperCase()));
  if (status) section.append(element('p', status));
  if (goods?.length) section.append(element('p', 'Goods collected'), goodsList(goods));
  const img = document.createElement('img');
  img.alt = label + ' signature';
  img.src = signature;
  section.append(img);
  return section;
}

async function open(id) {
  const { note, drops } = await notes({ action: 'open', id });
  show(ref(note.id));
  const card = element('section', '', 'card');
  card.append(noteMetadata(note.job_date, note.driver_ref, '', note.finished ? 'Complete' : 'In progress'));
  const collection = proofSection('Collection', note.sender, note.address, note.signature, '', note.goods);
  card.append(collection);
  const deliverySections = drops.map((drop, i) => proofSection(stopTitle(i, drops.length, note.finished), drop.receiver, drop.address, drop.signature, 'Goods received in good condition'));
  card.append(...deliverySections);
  const actions = element('div', '', 'actions');
  if (!note.finished) {
    actions.append(button(drops.length ? 'Add delivery' : 'Record delivery', () => signing('drop', note, drops.length), 'primary'));
    actions.append(button('Edit collection', () => signing('edit', note, drops.length)));
    if (drops.length) actions.append(button('Complete note', async () => {
      if (!confirm('Complete this note with the saved delivery signatures?')) return;
      await notes({ action: 'finish', id }); await open(id);
    }));
  } else {
    const reference = ref(id);
    function imageDownloads(files) {
      if (actions.querySelector('[data-image-download]')) return;
      for (const file of files) {
        const link = element('a', 'Download ' + file.name);
        link.dataset.imageDownload = '';
        link.href = URL.createObjectURL(file);
        link.download = file.name;
        setTimeout(() => URL.revokeObjectURL(link.href), 600000);
        actions.append(link);
      }
      message.textContent = 'Download the images from the links below.';
    }

    let pages;
    let files;
    const pdfButton = button('Save PDF', () => saveDeliveryPdf(reference, pages), 'primary');
    const photosButton = button('Preparing images…', async () => {
      const share = { files };
      if (!navigator.canShare?.(share) || !navigator.share) {
        imageDownloads(files);
        return;
      }
      try {
        await navigator.share(share);
      } catch (error) {
        if (error.name !== 'AbortError') imageDownloads(files);
      }
    });
    pdfButton.disabled = photosButton.disabled = true;
    actions.append(pdfButton, photosButton);
    renderDeliveryPages(reference, note, drops, stopTitle).then(rendered => {
      pages = rendered;
      files = pages.map((bytes, index) => new File([bytes],
        reference + (pages.length > 1 ? '-page-' + (index + 1) : '') + '.jpg', { type: 'image/jpeg' }));
      photosButton.textContent = 'Save to Photos';
      pdfButton.disabled = photosButton.disabled = false;
    }).catch(() => {
      if (!actions.isConnected) return;
      message.textContent = 'Could not prepare the delivery note. Reopen it to try again.';
      photosButton.textContent = 'Save to Photos';
    });
  }
  actions.append(button('My delivery notes', () => home()));
  card.append(actions);
  screen.append(card);
}

auth({ action: 'state' }).then(({ user }) => user ? home() : signIn()).catch(error => { message.textContent = error.message; });
