const keys = ['CLIENT_ID', 'CLIENT_SECRET', 'REFRESH_TOKEN', 'ORGANIZATION_ID', 'TEMPLATE_ID'];

export function booksConfigured(env) {
  return keys.every(key => env['ZOHO_BOOKS_' + key]?.trim()) &&
    /^\d+$/.test(env.ZOHO_BOOKS_ORGANIZATION_ID) && /^\d+$/.test(env.ZOHO_BOOKS_TEMPLATE_ID);
}

export class BooksError extends Error {
  constructor(message, rejected = false) {
    super(message);
    this.rejected = rejected;
  }
}

async function booksFetch(stage, url, options) {
  try {
    return await fetch(url, options);
  } catch {
    throw new BooksError('Could not reach Zoho Books during ' + stage + '. Check the invoice history before retrying.');
  }
}

export async function connectBooks(env, { diagnose = false } = {}) {
  const tokenUrl = 'https://accounts.zoho.eu/oauth/v2/token';
  const credentials = {
    grant_type: 'refresh_token', client_id: env.ZOHO_BOOKS_CLIENT_ID.trim(),
    client_secret: env.ZOHO_BOOKS_CLIENT_SECRET.trim(), refresh_token: env.ZOHO_BOOKS_REFRESH_TOKEN.trim()
  };
  let oauth = await booksFetch('authorization', tokenUrl, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(credentials).toString(),
    signal: AbortSignal.timeout(12000)
  });
  let token = await oauth.json().catch(() => null);
  if (oauth.status === 400 && !token?.error) {
    const form = new FormData();
    for (const [name, value] of Object.entries(credentials)) form.set(name, value);
    oauth = await booksFetch('authorization', tokenUrl, {
      method: 'POST', headers: { Accept: 'application/json' }, body: form, redirect: 'manual',
      signal: AbortSignal.timeout(12000)
    });
    token = await oauth.json().catch(() => null);
  }
  if (!oauth.ok || !token?.access_token) {
    const reasons = ['invalid_client', 'invalid_client_secret', 'invalid_code', 'invalid_grant', 'invalid_scope', 'access_denied'];
    const responseType = oauth.headers.get('content-type') || '';
    const format = token ? 'JSON' : responseType.includes('html') ? 'HTML' :
      responseType.includes('json') ? 'invalid JSON' : 'non-JSON';
    let diagnostic = '';
    if (diagnose && oauth.status === 400 && format === 'HTML') {
      const probe = await booksFetch('authorization probe', tokenUrl, {
        method: 'POST', redirect: 'manual',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({
          grant_type: 'refresh_token', client_id: 'diagnostic',
          client_secret: 'diagnostic', refresh_token: 'diagnostic'
        }).toString(),
        signal: AbortSignal.timeout(8000)
      });
      const result = await probe.json().catch(() => null);
      const probeType = probe.headers.get('content-type')?.includes('text/html') ? 'HTML' : 'non-HTML';
      diagnostic = result?.error === 'invalid_client' ?
        ' The comparison request reached Zoho and returned invalid_client.' :
        ' The comparison request returned HTTP ' + probe.status + ', ' + probeType + '.';
    }
    const reason = reasons.includes(token?.error) ? token.error :
      'HTTP ' + oauth.status + ', ' + format;
    throw new BooksError('Zoho Books authorization failed (' + reason + '). Check the Books connection.' + diagnostic);
  }

  return async function books(path, { method = 'GET', data, form, query = {}, pdf = false } = {}) {
    const url = new URL('https://www.zohoapis.eu/books/v3/' + path);
    url.search = new URLSearchParams({ organization_id: env.ZOHO_BOOKS_ORGANIZATION_ID, ...query });
    const headers = { Authorization: 'Zoho-oauthtoken ' + token.access_token };
    if (pdf) headers.Accept = 'application/pdf';
    if (data) headers['Content-Type'] = 'application/json';
    const stage = path.split('/').filter(part => !/^\d+$/.test(part)).join('/');
    const response = await booksFetch(stage, url, {
      method, headers, body: form || (data && JSON.stringify(data)), signal: AbortSignal.timeout(18000)
    });
    if (pdf && response.ok && response.headers.get('content-type')?.includes('application/pdf')) return response;
    const result = await response.json().catch(() => null);
    if (response.ok && !pdf && result?.code === 0) return result;
    const rejected = response.status < 500 && response.status !== 408 && result?.code != null && result.code !== 0;
    const detail = rejected && typeof result.message === 'string' ? ' ' + result.message.slice(0, 230) : '';
    throw new BooksError('Zoho Books failed during ' + stage + ' (HTTP ' + response.status + ').' + detail, rejected);
  };
}
