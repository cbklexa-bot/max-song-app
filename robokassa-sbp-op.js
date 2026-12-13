const express = require('express');
const crypto = require('crypto');
const axios = require('axios');

const LOGIN = String(process.env.ROBOKASSA_MERCHANT_LOGIN || '').trim();
const PASS1 = String(process.env.ROBOKASSA_PASSWORD1 || '').trim();
const PASS2 = String(process.env.ROBOKASSA_PASSWORD2 || '').trim();
const SUPA = String(process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SUPAKEY = String(process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY || '').trim();
const MAXTOKEN = String(process.env.MAX_BOT_TOKEN || '').trim();
const PAYMENT_URL = 'https://auth.robokassa.ru/Merchant/Index.aspx';

const PLANS = Object.freeze({
  200: { amount: 200, bonus: 0, credited: 200 },
  400: { amount: 400, bonus: 20, credited: 420 },
  800: { amount: 800, bonus: 80, credited: 880 }
});

const dbHeaders = {
  apikey: SUPAKEY,
  Authorization: 'Bearer ' + SUPAKEY,
  'Content-Type': 'application/json',
  Prefer: 'return=representation'
};

function md5(value) { return crypto.createHash('md5').update(value, 'utf8').digest('hex'); }
function decode(value) { try { return decodeURIComponent(String(value).replace(/\+/g, '%20')); } catch (_) { return String(value); } }

function validateMax(initData) {
  if (!MAXTOKEN) throw new Error('MAX_BOT_TOKEN is not configured');
  if (!initData) throw new Error('MAX initData is missing');
  const params = {};
  for (const part of String(initData).split('&')) {
    const i = part.indexOf('=');
    if (i >= 0) params[part.slice(0, i)] = part.slice(i + 1);
  }
  const received = params.hash;
  if (!received) throw new Error('MAX initData hash is missing');
  const values = {};
  for (const key of Object.keys(params)) if (key !== 'hash') values[key] = decode(params[key]);
  const check = Object.keys(values).sort().map((key) => key + '=' + values[key]).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(MAXTOKEN).digest();
  const calculated = crypto.createHmac('sha256', secret).update(check, 'utf8').digest('hex');
  const a = Buffer.from(decode(received), 'hex');
  const b = Buffer.from(calculated, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new Error('Invalid MAX initData signature');
  if (!values.user) throw new Error('MAX user data is missing');
  return JSON.parse(values.user);
}

async function dbGet(table, query) {
  return (await axios.get(SUPA + '/rest/v1/' + table, { headers: dbHeaders, params: query, timeout: 15000 })).data;
}
async function dbPost(table, body) {
  return (await axios.post(SUPA + '/rest/v1/' + table, body, { headers: dbHeaders, timeout: 15000 })).data;
}
async function dbPatch(table, query, body) {
  return (await axios.patch(
    SUPA + '/rest/v1/' + table,
    body,
    { headers: dbHeaders, params: query, timeout: 15000 }
  )).data;
}
async function dbRpc(functionName, body) {
  return (await axios.post(SUPA + '/rest/v1/rpc/' + functionName, body, { headers: dbHeaders, timeout: 15000 })).data;
}

async function getOperationState(invoiceId) {
  const signature = md5(LOGIN + ':' + invoiceId + ':' + PASS2);
  const response = await axios.get('https://auth.robokassa.ru/Merchant/WebService/Service.asmx/OpStateExt', {
    params: { MerchantLogin: LOGIN, InvoiceID: invoiceId, Signature: signature },
    timeout: 15000
  });
  const xml = String(response.data || '');
  const resultMatch = xml.match(/<Result>\s*<Code>(\d+)<\/Code>/i);
  const stateMatch = xml.match(/<State>\s*<Code>(\d+)<\/Code>/i);
  const sumMatch = xml.match(/<OutSum>([^<]+)<\/OutSum>/i);
  const methodMatch = xml.match(/<PaymentMethod>\s*<Description>([^<]*)<\/Description>/i);
  return {
    code: Number(resultMatch?.[1]),
    stateCode: Number(stateMatch?.[1]),
    outSum: Number(sumMatch?.[1]),
    paymentMethod: String(methodMatch?.[1] || '')
  };
}

function buildPaymentUrl(amount, invoiceId, email) {
  const outSum = Number(amount).toFixed(2);
  const signature = md5(LOGIN + ':' + outSum + ':' + invoiceId + ':' + PASS1);
  const params = new URLSearchParams();
  params.set('MerchantLogin', LOGIN);
  params.set('OutSum', outSum);
  params.set('InvId', String(invoiceId));
  params.set('Description', 'Пополнение баланса Песня на заказ');
  params.set('SignatureValue', signature);
  params.append('PaymentMethods', 'BankCard');
  params.append('PaymentMethods', 'SBP');
  params.set('Culture', 'ru');
  params.set('Encoding', 'UTF-8');
  params.set('Email', email);
  return PAYMENT_URL + '?' + params.toString();
}

function renderReturnPage({ ok, message }) {
  const safeMessage = String(message || '').replace(/[&<>\"']/g, (ch) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',"'":'&#39;' }[ch]));
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Результат оплаты</title><style>body{font-family:Arial,sans-serif;text-align:center;padding:40px 18px;background:#fff;color:#222}.box{max-width:420px;margin:0 auto}.ok{color:#0b8f64}.muted{color:#777;line-height:1.5}</style></head><body><div class="box"><h2 class="${ok ? 'ok' : ''}">${ok ? 'Оплата подтверждена' : 'Возврат из платёжной системы'}</h2><p class="muted">${safeMessage}</p><p class="muted">Вернитесь в MAX. Баланс обновится автоматически.</p></div></body></html>`;
}

async function processReturn(req) {
  const source = req.method === 'POST' ? req.body || {} : req.query || {};
  const outSum = String(source.OutSum || '').trim();
  const invoiceId = String(source.InvId || source.InvoiceID || '').trim();
  const signatureValue = String(source.SignatureValue || '').trim();
  if (!outSum || !invoiceId || !signatureValue) return { ok:false, message:'Параметры возврата платежа не получены.' };
  if (!/^\d{6,30}$/.test(invoiceId)) return { ok:false, message:'Некорректный номер платежа.' };
  const expected = md5(outSum + ':' + invoiceId + ':' + PASS1);
  const a = Buffer.from(signatureValue.toLowerCase(), 'utf8');
  const b = Buffer.from(expected.toLowerCase(), 'utf8');
  if (a.length !== b.length || !a.length || !crypto.timingSafeEqual(a, b)) return { ok:false, message:'Не удалось подтвердить параметры возврата.' };
  const rows = await dbGet('payments', { idempotence_key:'eq.robokassa:' + invoiceId, select:'*', limit:1 });
  if (!rows.length) return { ok:false, message:'Платёж не найден.' };
  const payment = rows[0];
  if (Number(payment.amount).toFixed(2) !== Number(outSum).toFixed(2)) return { ok:false, message:'Сумма платежа не совпадает с заказом.' };
  if (payment.status === 'succeeded') return { ok:true, message:'Платёж уже подтверждён.' };
  try {
    const state = await getOperationState(invoiceId);
    if (state.code === 0 && state.stateCode === 100 && state.outSum === Number(payment.amount)) {
      await dbRpc('process_robokassa_payment', { p_idempotence_key:'robokassa:' + invoiceId });
      return { ok:true, message:'Платёж подтверждён. Баланс пополнен.' };
    }
  } catch (error) {
    console.error('[ROBOKASSA RETURN STATE]', error.response?.data || error.message);
  }
  return { ok:true, message:'Платёж принят. Окончательное подтверждение и зачисление выполняются автоматически.' };
}

let reconciliationRunning = false;
let reconciliationCursor = '';

async function reconcilePayment(payment) {
  const invoiceId = String(payment?.idempotence_key || '')
    .replace(/^robokassa:/, '')
    .trim();

  if (!/^\d{6,30}$/.test(invoiceId)) {
    return { invoiceId, status:'invalid_invoice' };
  }

  try {
    const state = await getOperationState(invoiceId);

    if (state.code !== 0) {
      return { invoiceId, status:'provider_error', code:state.code };
    }

    const expectedAmount = Number(payment.amount);
    if (!Number.isFinite(state.outSum) || state.outSum !== expectedAmount) {
      console.warn('[ROBOKASSA RECONCILE] amount mismatch', {
        invoiceId,
        expectedAmount,
        providerAmount:state.outSum
      });
      return { invoiceId, status:'amount_mismatch', providerAmount:state.outSum };
    }

    if (state.stateCode === 100) {
      const processed = await dbRpc('process_robokassa_payment', {
        p_idempotence_key:'robokassa:' + invoiceId
      });

      console.log('[ROBOKASSA RECONCILE] credited', {
        invoiceId,
        paymentId:payment.id,
        creditedAmount:payment.credited_amount,
        result:processed
      });

      return { invoiceId, status:'succeeded', processed };
    }

    if (state.stateCode === 60) {
      await dbPatch(
        'payments',
        { id:'eq.' + String(payment.id) },
        { status:'canceled', updated_at:new Date().toISOString() }
      );
      return { invoiceId, status:'canceled' };
    }

    return {
      invoiceId,
      status:'pending',
      stateCode:state.stateCode
    };
  } catch (error) {
    console.error('[ROBOKASSA RECONCILE] failed', {
      paymentId:payment?.id,
      invoiceId,
      error:error.response?.data || error.message
    });
    return { invoiceId, status:'error' };
  }
}

async function reconcilePendingPayments(userId, limit = 20) {
  if (!LOGIN || !PASS2 || !SUPA || !SUPAKEY) return [];

  const payments = await dbGet('payments', {
    user_id:'eq.' + String(userId),
    purpose:'eq.balance_topup',
    status:'eq.pending',
    idempotence_key:'like.robokassa:*',
    select:'*',
    order:'created_at.desc',
    limit
  });

  const results = [];
  for (let i = 0; i < payments.length; i += 4) {
    const batch = payments.slice(i, i + 4);
    results.push(...await Promise.all(batch.map(reconcilePayment)));
  }
  return results;
}

async function reconcileAllPendingPayments(limit = 20) {
  if (reconciliationRunning || !LOGIN || !PASS2 || !SUPA || !SUPAKEY) return;
  reconciliationRunning = true;

  try {
    // Read the pending queue and walk it in rotating batches. This prevents
    // old unpaid invoices at the head of the queue from starving later ones.
    const payments = await dbGet('payments', {
      purpose:'eq.balance_topup',
      status:'eq.pending',
      idempotence_key:'like.robokassa:*',
      select:'*',
      order:'idempotence_key.desc',
      limit:500
    });

    if (!payments.length) {
      reconciliationCursor = '';
      return;
    }

    let startIndex = 0;
    if (reconciliationCursor) {
      const nextIndex = payments.findIndex(
        (item) => String(item.idempotence_key) < reconciliationCursor
      );
      startIndex = nextIndex >= 0 ? nextIndex : 0;
    }

    const batchSize = Math.min(limit, payments.length);
    const selected = payments.slice(startIndex, startIndex + batchSize);
    if (selected.length < batchSize) {
      const remaining = batchSize - selected.length;
      selected.push(...payments.slice(0, Math.min(startIndex, remaining)));
    }

    console.log('[ROBOKASSA RECONCILE ALL] checking batch', {
      count:selected.length,
      first:selected[0]?.idempotence_key || null,
      last:selected[selected.length - 1]?.idempotence_key || null
    });

    const results = [];
    for (let i = 0; i < selected.length; i += 4) {
      const batch = selected.slice(i, i + 4);
      results.push(...await Promise.all(batch.map(reconcilePayment)));
    }

    reconciliationCursor = String(selected[selected.length - 1]?.idempotence_key || '');
    console.log('[ROBOKASSA RECONCILE ALL] batch complete', {
      checked:results.length,
      succeeded:results.filter((item) => item.status === 'succeeded').length,
      providerErrors:results.filter((item) => item.status === 'provider_error' || item.status === 'error').length
    });
  } catch (error) {
    console.error('[ROBOKASSA RECONCILE ALL]', error.response?.data || error.message);
  } finally {
    reconciliationRunning = false;
  }
}

function install(app) {
  if (app.__robokassaPaymentInstalled) return;
  app.__robokassaPaymentInstalled = true;

  app.post('/api/robokassa/start-sbp', async (req, res) => {
    try {
      if (!LOGIN || !PASS1 || !PASS2 || !SUPA || !SUPAKEY || !MAXTOKEN) return res.status(503).json({ ok:false, error:'Платёжный сервис не настроен' });
      const user = validateMax(req.headers['x-max-init-data'] || '');
      const plan = PLANS[Number(req.body?.amount)];
      const email = String(req.body?.email || '').trim();
      if (!plan) return res.status(400).json({ ok:false, error:'Можно пополнить только на 200, 400 или 800 ₽' });
      if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ ok:false, error:'Укажите корректный e-mail' });
      const invoiceId = String(Date.now()) + String(Math.floor(Math.random() * 100));
      const paymentUrl = buildPaymentUrl(plan.amount, invoiceId, email);
      await dbPost('payments', {
        user_id:String(user.id), amount:plan.amount, bonus:plan.bonus, credited_amount:plan.credited,
        purpose:'balance_topup', status:'pending', idempotence_key:'robokassa:' + invoiceId,
        confirmation_url:paymentUrl,
        metadata:{ provider:'robokassa', payment_method:'BankCard/SBP', invoice_id:invoiceId, email, plan_amount:plan.amount }
      });
      console.log('[ROBOKASSA PAYMENT REDIRECT]', { invoiceId, amount:plan.amount, user:String(user.id) });
      return res.json({ ok:true, paymentUrl, invoiceId, amount:plan.amount, bonus:plan.bonus, creditedAmount:plan.credited });
    } catch (error) {
      console.error('[POST /api/robokassa/start-sbp]', error.response?.data || error.message);
      const status = error.response?.status === 401 || error.response?.status === 403 ? 503 : 400;
      return res.status(status).json({ ok:false, error:error.response?.data?.message || error.message || 'Не удалось начать оплату' });
    }
  });

  app.get('/api/robokassa/return', async (req, res) => {
    try { return res.type('html').send(renderReturnPage(await processReturn(req))); }
    catch (error) { console.error('[GET /api/robokassa/return]', error.response?.data || error.message); return res.type('html').send(renderReturnPage({ok:false,message:'Не удалось обработать возврат из платёжной системы.'})); }
  });

  app.post('/api/robokassa/return', express.urlencoded({ extended:false, limit:'50kb' }), async (req, res) => {
    try { return res.type('html').send(renderReturnPage(await processReturn(req))); }
    catch (error) { console.error('[POST /api/robokassa/return]', error.response?.data || error.message); return res.type('html').send(renderReturnPage({ok:false,message:'Не удалось обработать возврат из платёжной системы.'})); }
  });

  async function processResult(req, res) {
    const source = req.method === 'POST' ? (req.body || {}) : (req.query || {});
    const outSum = String(source.OutSum || source.out_sum || '').trim();
    const invoiceId = String(source.InvId || source.InvoiceID || source.invoiceId || '').trim();
    const signatureValue = String(source.SignatureValue || source.signatureValue || '').trim();

    console.log('[ROBOKASSA RESULT] incoming', {
      method:req.method,
      invoiceId,
      outSum,
      hasSignature:Boolean(signatureValue)
    });

    try {
      if (!LOGIN || !PASS2 || !SUPA || !SUPAKEY) return res.status(503).send('Service unavailable');
      if (!outSum || !invoiceId || !signatureValue) return res.status(400).send('Invalid notification');
      const expected = md5(outSum + ':' + invoiceId + ':' + PASS2);
      const a = Buffer.from(signatureValue.toLowerCase(), 'utf8');
      const b = Buffer.from(expected.toLowerCase(), 'utf8');
      if (a.length !== b.length || !a.length || !crypto.timingSafeEqual(a, b)) return res.status(400).send('Invalid signature');
      const rows = await dbGet('payments', { idempotence_key:'eq.robokassa:' + invoiceId, select:'*', limit:1 });
      if (!rows.length) return res.status(404).send('Payment not found');
      if (Number(rows[0].amount).toFixed(2) !== Number(outSum).toFixed(2)) return res.status(400).send('Amount mismatch');
      const processed = await dbRpc('process_robokassa_payment', { p_idempotence_key:'robokassa:' + invoiceId });
      console.log('[ROBOKASSA RESULT]', { invoiceId, result:processed });
      return res.send('OK' + invoiceId);
    } catch (error) {
      console.error('[ROBOKASSA RESULT]', error.response?.data || error.message);
      return res.status(500).send('Temporary error');
    }
  }

  app.post('/api/robokassa/result', express.urlencoded({ extended:false, limit:'50kb' }), processResult);
  app.get('/api/robokassa/result', processResult);
  app.post('/api/robokassa/result-sbp', express.urlencoded({ extended:false, limit:'50kb' }), processResult);
  app.get('/api/robokassa/result-sbp', processResult);

  app.get('/api/robokassa/status', async (req, res) => {
    try {
      if (!LOGIN || !PASS2 || !SUPA || !SUPAKEY || !MAXTOKEN) return res.status(503).json({ ok:false, error:'Payment service is not configured' });
      const user = validateMax(req.headers['x-max-init-data'] || '');
      const invoiceId = String(req.query?.invoiceId || '').trim();
      if (!/^\d{6,30}$/.test(invoiceId)) return res.status(400).json({ ok:false, error:'Invalid invoiceId' });
      const rows = await dbGet('payments', { idempotence_key:'eq.robokassa:' + invoiceId, user_id:'eq.' + String(user.id), select:'*', limit:1 });
      if (!rows.length) return res.status(404).json({ ok:false, error:'Payment not found' });
      const payment = rows[0];
      if (payment.status === 'succeeded') return res.json({ ok:true, status:'paid', invoiceId, creditedAmount:Number(payment.credited_amount || 0) });
      if (payment.status !== 'pending') return res.json({ ok:true, status:payment.status, invoiceId });
      const operation = await getOperationState(invoiceId);
      if (operation.code !== 0) return res.json({ ok:true, status:'pending', invoiceId, providerChecked:false });
      if (!Number.isFinite(operation.outSum) || operation.outSum !== Number(payment.amount)) return res.status(409).json({ ok:false, error:'Payment amount mismatch' });
      if (operation.stateCode === 100) {
        await dbRpc('process_robokassa_payment', { p_idempotence_key:'robokassa:' + invoiceId });
        return res.json({ ok:true, status:'paid', invoiceId, creditedAmount:Number(payment.credited_amount || 0), paymentMethod:operation.paymentMethod });
      }
      if (operation.stateCode === 60) return res.json({ ok:true, status:'canceled', invoiceId, paymentMethod:operation.paymentMethod });
      return res.json({ ok:true, status:'pending', invoiceId, stateCode:operation.stateCode, paymentMethod:operation.paymentMethod });
    } catch (error) {
      console.error('[GET /api/robokassa/status]', error.response?.data || error.message);
      return res.status(500).json({ ok:false, error:'Unable to verify payment status' });
    }
  });

  app.get('/api/robokassa/reconcile', async (req, res) => {
    try {
      if (!LOGIN || !PASS2 || !SUPA || !SUPAKEY || !MAXTOKEN) {
        return res.status(503).json({ ok:false, error:'Payment service is not configured' });
      }

      const user = validateMax(req.headers['x-max-init-data'] || '');
      const results = await reconcilePendingPayments(user.id, 20);
      const succeeded = results.filter((item) => item.status === 'succeeded').length;

      return res.json({
        ok:true,
        reconciled:results.length,
        succeeded
      });
    } catch (error) {
      console.error('[GET /api/robokassa/reconcile]', error.response?.data || error.message);
      return res.status(500).json({ ok:false, error:'Unable to reconcile payments' });
    }
  });

  // Recheck pending invoices shortly after startup, then rotate through them
  // in small batches so successful payments are credited even if ResultURL
  // delivery was missed. The RPC is idempotent and only credits pending rows.
  const firstReconcile = setTimeout(() => reconcileAllPendingPayments(20), 5000);
  if (typeof firstReconcile.unref === 'function') firstReconcile.unref();

  const recurringReconcile = setInterval(() => reconcileAllPendingPayments(20), 60000);
  if (typeof recurringReconcile.unref === 'function') recurringReconcile.unref();
}

module.exports = install;

console.log('[ROBOKASSA PAYMENT] module loaded: plans 200/400/800; routes are installed by server.js before the SPA fallback.');
