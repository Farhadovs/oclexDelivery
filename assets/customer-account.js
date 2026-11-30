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

function signIn(signup = false, preferredEmail = "", showResend = false) {
  content.replaceChildren();
  const form = node('form', '', 'max-w-md space-y-4 rounded-2xl border border-zinc-200 bg-white p-5 sm:p-7');
  form.append(node('h2', signup ? 'Create your account' : 'Sign in', '!font-bold'));
  const email = field(form, 'Email address', 'email', { type: 'email', autocomplete: 'username', maxLength: 254, value: preferredEmail });
  const password = field(form, 'Password', 'password', { type: 'password', autocomplete: signup ? 'new-password' : 'current-password', minLength: 12, maxLength: 128 });
  if (signup) form.append(node('p', 'Use at least 12 characters and save your password in your password manager.', 'text-sm'));
  onSubmit(form, signup ? 'Create account' : 'Sign in', async () => {
    const result = await account({ action: signup ? 'signup' : 'login', email: email.value, password: password.value });
    if (result.verificationRequired) {
      const address = email.value;
      signIn(false, address, true);
      message.textContent = result.emailSent ? 'Check your email for the verification link.' :
        'Verify your email first. Use Resend verification if you need a new link.';
    } else await load();
  });
  const actions = node('div', '', 'account-actions');
  actions.append(control(signup ? 'I already have an account' : 'Create an account', () => signIn(!signup, email.value)));
  if (!signup) {
    actions.append(control('Forgot password?', () => forgotPassword(email.value)));
    if (showResend) actions.append(control('Resend verification', async () => {
      if (!form.reportValidity()) return;
      const result = await account({ action: 'resend', email: email.value, password: password.value });
      password.value = '';
      message.textContent = result.emailSent ? 'Check your email for a new verification link.' :
        'Your email is already verified. You can sign in.';
    }));
  }
  form.append(actions);
  content.append(form);
}

function forgotPassword(preferredEmail) {
  content.replaceChildren();
  const form = node('form', '', 'max-w-md space-y-4 rounded-2xl border bg-white p-5');
  form.append(node('h2', 'Reset your password', '!font-bold'));
  const email = field(form, 'Email address', 'email', { type: 'email', maxLength: 254, autocomplete: 'email', value: preferredEmail });
  const feedback = node('p', '', 'rounded-lg border border-blue-100 bg-blue-50 p-3 text-sm');
  feedback.hidden = true;
  feedback.setAttribute('role', 'status');
  onSubmit(form, 'Send reset link', async () => {
    feedback.hidden = false;
    feedback.textContent = 'Requesting a reset link…';
    try {
      await account({ action: 'forgot', email: email.value });
      feedback.textContent = 'Request received. If your account is verified, check your inbox and junk folder for the reset link.';
    } catch (error) {
      feedback.textContent = error.message;
    }
  });
  form.append(feedback, node('p', 'If you haven’t verified your email, sign in first to request a new verification link.', 'text-sm'));
  form.append(control('Back to sign in', () => signIn(false, email.value)));
  content.append(form);
}

function redeemEmailLink(action, code) {
  content.replaceChildren();
  const verify = action === 'verify';
  const form = node('form', '', 'max-w-md space-y-4 rounded-2xl border bg-white p-5');
  form.append(node('h2', verify ? 'Verify your email address' : 'Choose a new password', '!font-bold'));
  const password = field(form, verify ? 'Your account password' : 'New password', 'password', {
    type: 'password', minLength: 12, maxLength: 128, autocomplete: verify ? 'current-password' : 'new-password'
  });
  const confirmPassword = verify ? null : field(form, 'Repeat new password', 'confirm', {
    type: 'password', minLength: 12, maxLength: 128, autocomplete: 'new-password'
  });
  onSubmit(form, verify ? 'Verify email' : 'Save new password', async () => {
    if (confirmPassword && confirmPassword.value !== password.value) throw new Error('The passwords do not match.');
    await account({ action, code, password: password.value });
    history.replaceState(null, '', location.pathname + location.search);
    message.textContent = verify ? 'Email verified. You can now sign in.' : 'Password updated. Sign in with your new password.';
    signIn();
  });
  form.append(control('Back to sign in', () => {
    history.replaceState(null, '', location.pathname + location.search);
    signIn();
  }));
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
  else {
    signIn(false, state.email || '', state.verificationRequired);
    if (state.verificationRequired) message.textContent = 'Verify your email to use your saved addresses. Enter your password and choose Resend verification if needed.';
  }
}

const emailLink = new URLSearchParams(location.hash.slice(1));
const purpose = emailLink.has('verify') ? 'verify' : emailLink.has('reset') ? 'reset' : null;
if (purpose) redeemEmailLink(purpose, emailLink.get(purpose));
else load().catch(error => { message.textContent = error.message; });
