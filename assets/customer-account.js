const content = document.getElementById('account-content');
const message = document.getElementById('account-message');
let state;

async function account(body) {
  const response = await fetch('/api/customer-account', {
    method: 'POST', referrerPolicy: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'The request could not be completed.');
  return data;
}

function node(tag, value = '', classes = '') {
  const item = document.createElement(tag);
  item.textContent = value;
  item.className = classes;
  return item;
}

function field(form, label, name, settings = {}) {
  const wrap = node('label', label, 'block text-sm font-semibold');
  const input = document.createElement(settings.multiline ? 'textarea' : 'input');
  Object.assign(input, { name, required: true,
    className: 'mt-1 block w-full rounded-lg border border-zinc-300 px-3 py-3 text-base', ...settings });
  wrap.append(input);
  form.append(wrap);
  return input;
}

function control(label, action, primary = false) {
  const button = node('button', label, primary ? 'button' : 'rounded-lg border border-zinc-300 px-3 py-2 text-sm font-semibold');
  button.type = 'button';
  button.addEventListener('click', () => run(button, action));
  return button;
}

async function run(button, action) {
  if (button.disabled) return;
  button.disabled = true;
  message.textContent = '';
  try { await action(); }
  catch (error) { message.textContent = error.message; }
  finally { button.disabled = false; }
}

function onSubmit(form, label, action) {
  const button = node('button', label, 'button');
  button.type = 'submit';
  form.append(button);
  form.addEventListener('submit', event => {
    event.preventDefault();
    run(button, action);
  });
}

function signIn(signup = false) {
  content.replaceChildren();
  const form = node('form', '', 'max-w-md space-y-4 rounded-2xl border border-zinc-200 bg-white p-5 sm:p-7');
  form.append(node('h2', signup ? 'Create your account' : 'Sign in', '!font-bold'));
  const email = field(form, 'Email address', 'email', { type: 'email', autocomplete: 'username', maxLength: 254 });
  const password = field(form, 'Password', 'password', { type: 'password', autocomplete: signup ? 'new-password' : 'current-password', minLength: 12, maxLength: 128 });
  if (signup) form.append(node('p', 'Use at least 12 characters and save your password in your password manager.', 'text-sm'));
  onSubmit(form, signup ? 'Create account' : 'Sign in', async () => {
    await account({ action: signup ? 'signup' : 'login', email: email.value, password: password.value });
    await load();
  });
  form.append(control(signup ? 'I already have an account' : 'Create an account', () => signIn(!signup)));
  content.append(form);
}

function addressBook(editing) {
  content.replaceChildren();
  const header = node('div', '', 'mb-5 flex flex-wrap items-center justify-between gap-3');
  header.append(node('span', 'Signed in as ' + state.customer.email, 'break-all text-sm text-zinc-600'),
    control('Sign out', async () => { await account({ action: 'logout' }); state = null; signIn(); }));
  content.append(header);
  const grid = node('div', '', 'grid items-start gap-6 lg:grid-cols-2');
  const form = node('form', '', 'space-y-4 rounded-2xl border border-zinc-200 bg-white p-5');
  form.append(node('h2', editing ? 'Edit address' : 'Add an address', '!font-bold'));
  const label = field(form, 'Name this address', 'label', { placeholder: 'Warehouse, Office or Home', maxLength: 80, value: editing?.label || '' });
  const address = field(form, 'Full address and postcode', 'address', { multiline: true, rows: 3, maxLength: 300, value: editing?.address || '' });
  onSubmit(form, 'Save address', async () => {
    await account({ action: 'save', id: editing?.id, label: label.value, address: address.value });
    await load();
    message.textContent = 'Address saved.';
  });
  if (editing) form.append(control('Cancel edit', () => addressBook()));
  const list = node('section', '', 'space-y-3');
  list.append(node('h2', 'Saved addresses', '!font-bold'));
  if (!state.addresses.length) list.append(node('p', 'Your saved addresses will appear here.'));
  for (const item of state.addresses) {
    const card = node('article', '', 'rounded-xl border border-zinc-200 bg-white p-4');
    const buttons = node('div', '', 'mt-3 flex gap-2');
    buttons.append(control('Edit', () => { addressBook(item); content.querySelector('input').focus(); }),
      control('Remove', async () => {
        if (!confirm('Remove ' + item.label + ' from your saved addresses?')) return;
        await account({ action: 'remove', id: item.id });
        await load();
        message.textContent = 'Address removed.';
      }));
    card.append(node('h3', item.label, 'break-words font-bold'), node('p', item.address, 'whitespace-pre-wrap break-words text-sm'), buttons);
    list.append(card);
  }
  grid.append(form, list);
  content.append(grid);
}

async function load() {
  state = await account({ action: 'state' });
  if (state.customer) addressBook();
  else signIn();
}

load().catch(error => { message.textContent = error.message; });
