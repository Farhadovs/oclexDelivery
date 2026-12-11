import { currentSession, sameOrigin } from '../lib/dispatch-auth.js';
import { reply } from '../lib/tracking.js';
import { booksConfigured, BooksError, connectBooks } from '../lib/zoho-books.js';

const driverReference = '280963';
const courierSender = 'courier@oclex.co.uk';
const maxPhotoBytes = 4 * 1024 * 1024;
const isoDate = /^\d{4}-\d{2}-\d{2}$/;
const numericId = /^\d+$/;
const routeId = /^[A-Z0-9][A-Z0-9._/-]{0,49}$/;

function date(value) {
  if (!isoDate.test(value)) return false;
  const parsed = new Date(value + 'T00:00:00Z');
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function draftDetails(form) {
  const input = (key, max, uppercase = false) => {
    const raw = form.get(key);
    if (typeof raw !== 'string') return '';
    const value = uppercase ? raw.trim().toUpperCase() : raw.trim();
    return value.length <= max ? value : '';
  };
  const load = input('load', 50, true);
  const company = input('company', 100, true);
  const email = input('email', 254);
  const billing = input('billing', 100, true);
  const pickup = input('pickup', 250, true);
  const delivery = input('delivery', 250, true);
  const jobDate = input('jobDate', 10);
  const due = input('due', 10);
  const mileage = input('mileage', 9);
  const amount = input('amount', 10);
  if (!routeId.test(load) || !company || !billing || !pickup || !delivery ||
      !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email) || !date(jobDate) || !date(due) ||
      !/^\d{1,5}(?:\.\d{1,2})?$/.test(mileage) || !/^\d{1,6}(?:\.\d{1,2})?$/.test(amount) ||
      Number(amount) <= 0) return null;
  return { load, company, email, billing, pickup, delivery, jobDate, due, mileage, amount: Number(amount) };
}

function matchesTotal(invoice, amount) {
  return invoice?.currency_code === 'GBP' && Math.round(Number(invoice.total) * 100) === Math.round(amount * 100) &&
    invoice.tax_total != null && Number(invoice.tax_total) === 0;
}

async function saveDraft(db, books, env, details) {
  const { load, company, email, billing, pickup, delivery, jobDate, due, mileage, amount } = details;
  const issued = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  if (due < issued) return reply({ error: 'The due date must be on or after the invoice date.' }, 400);
  const claim = await db.prepare("INSERT INTO courier_invoices (load_id, company, email, amount, state) VALUES (?,?,?,?,'creating') ON CONFLICT(load_id) DO NOTHING")
    .bind(load, company, email, amount).run();
  if (!claim.meta.changes) return reply({ error: 'This load already has an invoice or an unfinished attempt. Check the invoice history.' }, 409);

  let invoice;
  let invoiceRequested = false;
  try {
    const { contacts } = await books('contacts', { query: { contact_name: company, contact_type: 'customer' } });
    if (!Array.isArray(contacts)) throw new BooksError('Zoho Books returned an unexpected customer list.');
    const matching = contacts.filter(contact => contact.contact_name?.toLowerCase() === company.toLowerCase());
    if (matching.length > 1) throw new BooksError('More than one Zoho customer has this name. Resolve the duplicate in Zoho Books first.');
    const customer = matching[0] || (await books('contacts', {
      method: 'POST', data: { contact_name: company, contact_type: 'customer',
        billing_address: { address: billing }, contact_persons: [{ email, is_primary_contact: true }] }
    })).contact;
    if (!numericId.test(customer?.contact_id || '')) throw new BooksError('Zoho Books did not return a customer ID.');

    invoiceRequested = true;
    invoice = (await books('invoices', { method: 'POST', data: {
      customer_id: String(customer.contact_id), template_id: env.ZOHO_BOOKS_TEMPLATE_ID,
      reference_number: load, date: issued, due_date: due, is_inclusive_tax: false,
      line_items: [{
        name: 'COURIER DELIVERY', quantity: 1, rate: amount,
        description: ['JOB DATE: ' + jobDate, 'CX LOAD ID: ' + load, 'CX REFERENCE: ' + driverReference,
          'COLLECTION: ' + pickup, 'DELIVERY: ' + delivery, 'MILEAGE: ' + mileage + ' MILES'].join('\n')
      }]
    } })).invoice;
    if (!numericId.test(invoice?.invoice_id || '')) throw new BooksError('Zoho Books did not return an invoice ID.');
    await db.prepare('UPDATE courier_invoices SET zoho_id = ?, number = ? WHERE load_id = ?')
      .bind(String(invoice.invoice_id), invoice.invoice_number || '', load).run();
    await books('invoices/' + invoice.invoice_id + '/address/billing', {
      method: 'PUT', data: { address: billing }
    });
    if (!matchesTotal(invoice, amount)) {
      throw new BooksError('The Zoho draft does not match the agreed GBP total with no VAT. Check it in Zoho Books.');
    }
    await db.prepare("UPDATE courier_invoices SET state = 'draft' WHERE load_id = ?").bind(load).run();
    return reply({ invoice: { load_id: load, number: invoice.invoice_number, email, state: 'draft' } });
  } catch (error) {
    if (!invoiceRequested || (!invoice && error.rejected)) {
      await db.prepare("DELETE FROM courier_invoices WHERE load_id = ? AND zoho_id IS NULL").bind(load).run();
    }
    throw error;
  }
}

async function emailInvoice(db, books, row, form) {
  if (row.state === 'sent') return reply({ sent: true, number: row.number });
  if (row.state !== 'draft') return reply({ error: 'Check the invoice and email status in Zoho Books before retrying.' }, 409);
  const { invoice } = await books('invoices/' + row.zoho_id);
  if (!matchesTotal(invoice, row.amount) || invoice.status !== 'draft') {
    return reply({ error: 'The Zoho draft has changed. Review it in Zoho Books before sending.' }, 409);
  }
  const photos = new FormData();
  let count = 0;
  for (const label of ['collectionPhoto', 'deliveryPhoto']) {
    const file = form.get(label);
    if (!(file instanceof File) || !file.size) continue;
    const extension = { 'image/jpeg': 'jpg', 'image/png': 'png' }[file.type];
    if (!extension || file.size > maxPhotoBytes) return reply({ error: 'Each photo must be a JPG or PNG no larger than 4 MB.' }, 400);
    photos.append('attachments', file, label.replace('Photo', '') + '.' + extension);
    count++;
  }
  const emailPath = 'invoices/' + row.zoho_id + '/email';
  const { data: emailOptions } = await books(emailPath);
  const senders = emailOptions?.from_emails;
  const sender = Array.isArray(senders) && senders.find(option =>
    option?.email?.trim().toLowerCase() === courierSender && numericId.test(option.organization_contact_id || '')
  );
  if (!sender) return reply({ error: 'Zoho Books must list courier@oclex.co.uk as a sender before this invoice can be emailed.' }, 409);
  const data = { send_from_org_email_id: false, from_address_id: String(sender.organization_contact_id),
    to_mail_ids: [row.email], subject: 'OCLEX Courier invoice ' + row.number,
    body: 'Hello,<br><br>Please find your OCLEX courier invoice attached.<br><br>Thank you for your business.<br>OCLEX Courier' };
  const claim = await db.prepare("UPDATE courier_invoices SET state = 'sending' WHERE load_id = ? AND state = 'draft'").bind(row.load_id).run();
  if (!claim.meta.changes) return reply({ error: 'This invoice is already being processed. Refresh the invoice history.' }, 409);
  try {
    if (count) {
      photos.set('JSONString', JSON.stringify(data));
      await books(emailPath, { method: 'POST', form: photos });
    } else {
      await books(emailPath, { method: 'POST', data });
    }
  } catch (error) {
    if (error.rejected) await db.prepare("UPDATE courier_invoices SET state = 'draft' WHERE load_id = ?").bind(row.load_id).run();
    throw error;
  }
  await db.prepare("UPDATE courier_invoices SET state = 'sent' WHERE load_id = ?").bind(row.load_id).run();
  return reply({ sent: true, number: row.number });
}

export async function onRequestPost({ request, env }) {
  if (!sameOrigin(request)) return reply({ error: 'Invalid origin.' }, 403);
  const db = env.TRACKING_DB;
  if (!db) return reply({ error: 'Courier invoicing is unavailable.' }, 503);
  try {
    if ((await currentSession(request, db))?.role !== 'owner') return reply({ error: 'Sign in to Dispatch as the owner.' }, 403);
    const action = new URL(request.url).searchParams.get('action');
    const configured = booksConfigured(env);
    if (!configured && action === 'list') return reply({ configured, invoices: [] });
    if (!configured) return reply({ error: 'Connect Zoho Books and set the Courier invoice template first.' }, 503);
    if (action === 'check-connection') {
      const books = await connectBooks(env, { diagnose: true });
      await books('invoices', { query: { per_page: '1' } });
      return reply({ connected: true });
    }
    await db.prepare("CREATE TABLE IF NOT EXISTS courier_invoices (load_id TEXT PRIMARY KEY, company TEXT NOT NULL, email TEXT NOT NULL, amount REAL NOT NULL, state TEXT NOT NULL, zoho_id TEXT, number TEXT, created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)").run();
    if (action === 'list') {
      const { results } = await db.prepare('SELECT load_id, company, email, amount, state, number, zoho_id IS NOT NULL AS has_pdf FROM courier_invoices ORDER BY created DESC LIMIT 50').all();
      return reply({ configured, invoices: results });
    }
    if (!['draft', 'pdf', 'send'].includes(action)) return reply({ error: 'Unknown invoice action.' }, 400);
    const contentType = request.headers.get('Content-Type') || '';
    const json = contentType.startsWith('application/json');
    const maxSize = json ? 16000 : maxPhotoBytes * 2 + 128000;
    if (Number(request.headers.get('Content-Length')) > maxSize) return reply({ error: 'Invoice details or attachments are too large.' }, 413);
    let form;
    if (json && action !== 'send') {
      const raw = await request.text();
      if (raw.length > maxSize) return reply({ error: 'Invoice details are too large.' }, 413);
      const details = JSON.parse(raw);
      if (details && typeof details === 'object' && !Array.isArray(details)) form = new Map(Object.entries(details));
    } else if (!json) {
      let size = 0;
      const bounded = request.body?.pipeThrough(new TransformStream({ transform(chunk, controller) {
        size += chunk.byteLength;
        if (size > maxSize) controller.error(new Error('Request is too large.'));
        else controller.enqueue(chunk);
      } }));
      form = await new Response(bounded, { headers: { 'Content-Type': contentType } }).formData().catch(() => null);
    }
    if (!form) return reply({ error: 'Could not read the invoice request. Check the details and try again.' }, 400);
    if (action === 'draft') {
      const details = draftDetails(form);
      if (!details) return reply({ error: 'Enter valid invoice details, mileage and total.' }, 400);
      return await saveDraft(db, await connectBooks(env), env, details);
    }
    const row = await db.prepare('SELECT * FROM courier_invoices WHERE load_id = ?').bind(String(form.get('load') || '')).first();
    if (!row?.zoho_id) return reply({ error: 'Invoice draft not found.' }, 404);
    const books = await connectBooks(env);
    if (action === 'send') return await emailInvoice(db, books, row, form);
    const pdf = await books('invoices/pdf', { query: { invoice_ids: row.zoho_id }, pdf: true });
    return new Response(pdf.body, { headers: { 'Content-Type': 'application/pdf', 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof SyntaxError) return reply({ error: 'Could not read the invoice request.' }, 400);
    return reply({ error: error instanceof BooksError ? error.message : 'Courier invoicing could not complete the request. Check the invoice history and Zoho Books before retrying.' }, 424);
  }
}
