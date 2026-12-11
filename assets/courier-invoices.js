const invoiceForm = document.querySelector('#invoice');
const historyPanel = document.querySelector('#history');
const review = document.querySelector('#review');
const sendForm = document.querySelector('#send');
const message = document.querySelector('#message');
const draftMessage = document.querySelector('#draft-message');
const connection = document.querySelector('#connection');
const checkConnection = document.querySelector('#check-connection');
const amount = new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' });
const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
let draft;

for (const name of ['jobDate', 'due']) invoiceForm.elements[name].value = today;
invoiceForm.elements.due.min = today;

async function request(action, body) {
  const headers = new Headers({ Accept: action === 'pdf' ? 'application/pdf, application/json' : 'application/json' });
  if (body && action !== 'send') {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(body);
  }
  let response;
  try {
    response = await fetch('/api/courier-invoices?action=' + action, { method: 'POST', headers, body, cache: 'no-store' });
  } catch {
    throw new Error('Could not reach courier invoicing. Check Recent courier invoices before trying again.');
  }
  const type = response.headers.get('Content-Type') || '';
  if (response.ok && action === 'pdf' && type.includes('application/pdf')) return response.blob();
  const result = type.includes('application/json') ? await response.json().catch(() => null) : null;
  if (!response.ok || !result || action === 'pdf') {
    throw new Error(result?.error || 'Courier invoicing returned an unexpected response (HTTP ' +
      response.status + '). Check Recent courier invoices before trying again.');
  }
  return result;
}

async function run(control, output, pending, action) {
  if (control.disabled) return;
  control.disabled = true;
  output.textContent = pending;
  try {
    await action();
    if (output.textContent === pending) output.textContent = '';
  } catch (error) {
    output.textContent = error.message || 'Please try again.';
  } finally {
    control.disabled = false;
  }
}

checkConnection.addEventListener('click', () => run(checkConnection, connection, 'Checking Zoho Books…', async () => {
  const { connected } = await request('check-connection');
  if (!connected) throw new Error('Could not verify the Zoho Books connection.');
  connection.textContent = 'Connected to Zoho Books.';
}));

async function refresh() {
  const { configured, invoices } = await request('list');
  connection.textContent = configured ? '' : 'Zoho Books is waiting for its connection and Courier invoice template.';
  invoiceForm.hidden = historyPanel.hidden = checkConnection.hidden = !configured;
  const list = document.querySelector('#invoice-list');
  list.replaceChildren();
  for (const item of invoices) {
    const row = document.createElement('li');
    const states = { creating: 'Check in Zoho Books', draft: 'Draft', sending: 'Check email status in Zoho Books', sent: 'Sent' };
    row.textContent = [item.number || item.load_id, item.company, amount.format(item.amount), states[item.state]].join(' · ');
    if (item.has_pdf) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'secondary';
      button.textContent = 'View ' + (item.number || item.load_id);
      button.addEventListener('click', () => showDraft(item));
      row.append(button);
    }
    list.append(row);
  }
  if (!invoices.length) {
    const empty = document.createElement('li');
    empty.textContent = 'No courier invoices yet.';
    list.append(empty);
  }
}

function showDraft(item) {
  draft = item;
  sendForm.reset();
  invoiceForm.hidden = historyPanel.hidden = true;
  review.hidden = false;
  sendForm.hidden = true;
  document.querySelector('#draft-title').textContent = item.number || item.load_id;
  document.querySelector('#recipient').textContent = 'Invoice email: ' + item.email;
  draftMessage.textContent = item.state === 'draft' ? 'Open the PDF to review it before sending.' : item.state === 'sent' ? 'Invoice sent.' : 'Check the invoice status in Zoho Books.';
  document.querySelector('#preview').focus();
}

invoiceForm.addEventListener('submit', event => {
  event.preventDefault();
  run(event.submitter, message, 'Creating the Zoho draft…', async () => {
    const names = ['company', 'email', 'billing', 'load', 'pickup', 'delivery', 'jobDate', 'mileage', 'amount', 'due'];
    const fields = Object.fromEntries(names.map(name => [name, invoiceForm.elements.namedItem(name).value]));
    const { invoice } = await request('draft', fields);
    if (!invoice?.load_id) throw new Error('Zoho did not return a draft. Check Recent courier invoices before retrying.');
    showDraft(invoice);
  });
});

document.querySelector('#preview').addEventListener('click', event => {
  if (event.currentTarget.disabled) return;
  const tab = window.open('about:blank', '_blank');
  if (!tab) {
    draftMessage.textContent = 'Allow pop-ups for this page to open the invoice PDF.';
    return;
  }
  tab.opener = null;
  const data = { load: draft.load_id };
  run(event.currentTarget, draftMessage, 'Loading the invoice PDF…', async () => {
    try {
      const pdf = await request('pdf', data);
      const url = URL.createObjectURL(pdf);
      tab.location.replace(url);
      setTimeout(() => URL.revokeObjectURL(url), 600000);
      sendForm.hidden = draft.state !== 'draft';
    } catch (error) {
      tab.close();
      throw error;
    }
  });
});

async function preparePhoto(file) {
  if (!file?.size) return null;
  if (file.size <= 4 * 1024 * 1024 && ['image/png', 'image/jpeg'].includes(file.type)) return file;
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const scale = Math.min(1, 1800 / Math.max(image.width, image.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    canvas.getContext('2d', { alpha: false }).drawImage(image, 0, 0, canvas.width, canvas.height);
    const photo = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', .84));
    if (!photo) throw new Error();
    return photo;
  } catch {
    throw new Error('This photo could not be converted. Choose a JPG or PNG instead.');
  } finally {
    URL.revokeObjectURL(url);
  }
}

sendForm.addEventListener('submit', event => {
  event.preventDefault();
  if (!confirm('Email this invoice to ' + draft.email + '?')) return;
  run(event.submitter, draftMessage, 'Sending through Zoho Books…', async () => {
    const form = new FormData();
    form.set('load', draft.load_id);
    for (const name of ['collectionPhoto', 'deliveryPhoto']) {
      const file = await preparePhoto(sendForm.elements[name].files[0]);
      if (file) form.set(name, file, file.type === 'image/png' ? 'photo.png' : 'photo.jpg');
    }
    await request('send', form);
    draft.state = 'sent';
    draftMessage.textContent = 'Invoice sent to ' + draft.email + '.';
    sendForm.hidden = true;
  });
});

document.querySelector('#back').addEventListener('click', () => {
  review.hidden = true;
  invoiceForm.reset();
  for (const name of ['jobDate', 'due']) invoiceForm.elements[name].value = today;
  refresh().catch(error => { connection.textContent = error.message; });
});

for (const name of ['pickup', 'delivery']) {
  const input = invoiceForm.elements[name];
  const list = document.getElementById(name + '-options');
  let timer;
  let version = 0;
  input.addEventListener('input', () => {
    clearTimeout(timer);
    list.replaceChildren();
    const value = input.value.trim();
    const latest = ++version;
    if (value.length < 3 || !window.google?.maps?.importLibrary) return;
    timer = setTimeout(async () => {
      try {
        const { AutocompleteSuggestion } = await google.maps.importLibrary('places');
        const { suggestions } = await AutocompleteSuggestion.fetchAutocompleteSuggestions({ input: value, includedRegionCodes: ['gb'] });
        if (latest !== version) return;
        list.replaceChildren(...suggestions.flatMap(item => {
          const text = item.placePrediction?.text?.toString();
          return text ? [new Option(text, text)] : [];
        }));
      } catch {
        // The fields also accept manually entered addresses.
      }
    }, 250);
  });
}
refresh().catch(error => { connection.textContent = error.message; });
