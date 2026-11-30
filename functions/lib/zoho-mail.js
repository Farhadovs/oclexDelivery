const sender = 'courier@oclex.co.uk';
const accountsUrl = 'https://accounts.zoho.eu/oauth/v2/token';
const mailUrl = 'https://mail.zoho.eu/api/accounts';
let session;

export function zohoConfigured(env) {
  return Boolean(env.ZOHO_CLIENT_ID && env.ZOHO_CLIENT_SECRET && env.ZOHO_REFRESH_TOKEN);
}

async function authorize(env) {
  const refreshToken = env.ZOHO_REFRESH_TOKEN;
  if (session?.refreshToken === refreshToken && Date.now() < session.expires) return session;
  const response = await fetch(accountsUrl, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'refresh_token', client_id: env.ZOHO_CLIENT_ID,
      client_secret: env.ZOHO_CLIENT_SECRET, refresh_token: refreshToken
    }),
    signal: AbortSignal.timeout(8000)
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || typeof data?.access_token !== 'string') {
    const code = ['invalid_client', 'invalid_client_secret', 'invalid_grant', 'invalid_code', 'invalid_scope'].includes(data?.error) ? ' (' + data.error + ')' : '';
    throw new Error('Zoho rejected the mailbox authorization' + code + '.');
  }
  const authorization = 'Zoho-oauthtoken ' + data.access_token;
  const accounts = await fetch(mailUrl, {
    headers: { Authorization: authorization }, signal: AbortSignal.timeout(8000)
  });
  if (!accounts.ok) throw new Error('Zoho could not list the authorized mailbox.');
  const { data: entries } = await accounts.json();
  const entry = Array.isArray(entries) && entries.find(account => account.primaryEmailAddress?.toLowerCase() === sender ||
    account.sendMailDetails?.some(detail => detail.fromAddress?.toLowerCase() === sender && detail.validated !== false));
  if (!entry?.accountId) throw new Error('The authorized Zoho account cannot send as ' + sender + '.');
  const expires = Math.max(0, Number(data.expires_in || 3600) - 60);
  session = { refreshToken, authorization, accountId: String(entry.accountId), expires: Date.now() + expires * 1000 };
  return session;
}

export async function sendZohoMail(env, { to, subject, text }) {
  if (!zohoConfigured(env)) throw new Error('Zoho Mail credentials are not configured.');
  const access = await authorize(env);
  const response = await fetch(mailUrl + '/' + encodeURIComponent(access.accountId) + '/messages', {
    method: 'POST',
    headers: { Authorization: access.authorization, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fromAddress: sender, toAddress: to, subject, content: text, mailFormat: 'plaintext' }),
    signal: AbortSignal.timeout(8000)
  });
  const result = await response.json().catch(() => null);
  if (response.status === 401) session = undefined;
  if (!response.ok || Number(result?.status?.code) !== 200) throw new Error('Zoho did not accept the email (HTTP ' + response.status + ').');
  return response;
}
