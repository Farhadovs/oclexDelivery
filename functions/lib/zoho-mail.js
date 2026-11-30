const sender = 'courier@oclex.co.uk';
const accountsUrl = 'https://accounts.zoho.eu/oauth/v2/token';
const mailUrl = 'https://mail.zoho.eu/api/accounts';
let session;

async function zohoFetch(stage, url, options) {
  try { return await fetch(url, { ...options, signal: AbortSignal.timeout(8000) }); }
  catch { throw new Error('Zoho connection failed during ' + stage + '. Try again.'); }
}

export function zohoConfigured(env) {
  return Boolean(env.ZOHO_CLIENT_ID && env.ZOHO_CLIENT_SECRET && env.ZOHO_REFRESH_TOKEN);
}

async function authorize(env) {
  const refreshToken = env.ZOHO_REFRESH_TOKEN.trim();
  if (session?.refreshToken === refreshToken && Date.now() < session.expires) return session;
  const response = await zohoFetch('authorization', accountsUrl, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'refresh_token', client_id: env.ZOHO_CLIENT_ID.trim(),
      client_secret: env.ZOHO_CLIENT_SECRET.trim(), refresh_token: refreshToken
    })
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || typeof data?.access_token !== 'string') {
    const code = ['invalid_client', 'invalid_client_secret', 'invalid_grant', 'invalid_code', 'invalid_scope'].includes(data?.error) ? ' (' + data.error + ')' : '';
    throw new Error('Zoho rejected the mailbox authorization' + code + '.');
  }
  const authorization = 'Zoho-oauthtoken ' + data.access_token;
  const accounts = await zohoFetch('mailbox lookup', mailUrl, {
    headers: { Authorization: authorization }
  });
  if (!accounts.ok) throw new Error('Zoho could not list the authorized mailbox (HTTP ' + accounts.status + ').');
  const accountData = await accounts.json().catch(() => null);
  if (!Array.isArray(accountData?.data)) throw new Error('Zoho returned an unexpected mailbox lookup response.');
  const entries = accountData.data;
  const isSender = value => typeof value === 'string' && value.trim().toLowerCase() === sender;
  const entry = entries.find(account =>
    isSender(account.primaryEmailAddress) || isSender(account.mailboxAddress) ||
    (Array.isArray(account.emailAddress) && account.emailAddress.some(detail =>
      isSender(detail?.mailId) && detail.isConfirmed !== false)) ||
    (Array.isArray(account.sendMailDetails) && account.sendMailDetails.some(detail =>
      isSender(detail?.fromAddress) && detail.validated !== false)));
  if (!entry?.accountId) throw new Error('The authorized Zoho account cannot send as ' + sender + '.');
  const expires = Math.max(0, Number(data.expires_in || 3600) - 60);
  session = { refreshToken, authorization, accountId: String(entry.accountId), expires: Date.now() + expires * 1000 };
  return session;
}

export async function sendZohoMail(env, { to, subject, text }) {
  if (!zohoConfigured(env)) throw new Error('Zoho Mail credentials are not configured.');
  const access = await authorize(env);
  const response = await zohoFetch('sending', mailUrl + '/' + encodeURIComponent(access.accountId) + '/messages', {
    method: 'POST',
    headers: { Authorization: access.authorization, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fromAddress: sender, toAddress: to, subject, content: text, mailFormat: 'plaintext' })
  });
  const result = await response.json().catch(() => null);
  if (response.status === 401) session = undefined;
  if (!response.ok || Number(result?.status?.code) !== 200) throw new Error('Zoho did not accept the email (HTTP ' + response.status + ').');
  return response;
}
