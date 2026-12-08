const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

function flowHarness(sync) {
  const elements = new Map();
  const element = key => {
    if (!elements.has(key)) elements.set(key, { hidden: true, style: {}, setAttribute() {}, scrollIntoView() {} });
    return elements.get(key);
  };
  const ST = {
    loadFlow: () => ({ type: 'oneway', from: 'pune', to: 'mumbai', plan: 'saver', phone: '9999999999' }),
    computeFare: () => ({ total: 2000, carLabel: 'Sedan', title: 'Pune to Mumbai' }),
    planFare: () => 2000, cityName: x => x, newBookingId: () => 'temporary',
    syncBookingToServer: sync, saveBooking() {}, ADS_TRACKING: { bookingConversion: '' },
    inr: String, dateTimeDisplay: () => '', formatDate: () => '', formatTime: () => '', waUrl: () => 'https://wa.me/918605953737'
  };
  const context = { console, window: { STBooking: ST, scrollTo() {}, open() {} },
    document: { body: { getAttribute: () => null }, addEventListener() {},
      querySelector: element, querySelectorAll: () => [] } };
  vm.createContext(context);
  const code = fs.readFileSync('booking-flow.js', 'utf8').replace(/\}\)\(\);\s*$/, 'window.finalizeTest = finalizeBooking; })();');
  vm.runInContext(code, context);
  return context.window;
}

test('conversion waits for server persistence and uses server booking number only once', async () => {
  let resolve, calls = 0;
  const window = flowHarness(() => { calls++; return new Promise(r => resolve = r); });
  const pending = window.finalizeTest('cash', null, false);
  assert.equal(window.dataLayer, undefined);
  await window.finalizeTest('cash', null, false);
  assert.equal(calls, 1);
  resolve({ id: 'SR-server-unique', status: 'confirmed' });
  await pending;
  assert.equal(window.dataLayer.length, 1);
  assert.equal(window.dataLayer[0].transaction_id, 'SR-server-unique');
  await window.finalizeTest('cash', null, false);
  assert.equal(window.dataLayer.length, 1);
});

test('failed persistence never emits a conversion and permits retry', async () => {
  let calls = 0;
  const window = flowHarness(async () => { calls++; throw new Error('Database unavailable'); });
  await window.finalizeTest('cash', null, false);
  await window.finalizeTest('cash', null, false);
  assert.equal(calls, 2);
  assert.equal(window.dataLayer, undefined);
});

test('unverified online payment never creates a booking or emits a conversion', async () => {
  let calls = 0;
  const window = flowHarness(async () => { calls++; });
  await window.finalizeTest('advance', {}, false);
  assert.equal(calls, 0);
  assert.equal(window.dataLayer, undefined);
});

test('booking API rejects unverified customers, failed writes, and unpaid orders', async () => {
  let session = null, failWrite = false, saved = 0;
  const records = new Map();
  const firestorePath = require.resolve('./api/_lib/firestore');
  const sessionPath = require.resolve('./api/_lib/session');
  require.cache[firestorePath] = { id: firestorePath, filename: firestorePath, loaded: true,
    exports: { addDoc: async (collection, data, id) => {
      if (failWrite) throw new Error('offline');
      if (records.has(id)) throw Object.assign(new Error('exists'), { status: 409 });
      records.set(id, data); saved++;
    }, getDoc: async path => records.get(path.split('/').pop()), runQuery: async () => [] } };
  require.cache[sessionPath] = { id: sessionPath, filename: sessionPath, loaded: true,
    exports: { getSession: () => session } };
  const handler = require('./api/bookings');
  const body = { id: 'client-controlled', from: 'Pune', to: 'Mumbai', phone: '9999999999', paymentMode: 'cash', totalFare: 2000 };
  async function request(data) {
    const res = { code: 200, setHeader() {}, status(code) { this.code = code; return this; }, json(data) { this.data = data; return this; } };
    await handler({ method: 'POST', body: data, headers: {} }, res);
    return res;
  }
  assert.equal((await request(body)).code, 401);
  session = { uid: '919999999999', phone: '919999999999' };
  failWrite = true;
  const failed = await request(body);
  assert.equal(failed.code, 503);
  assert.equal(failed.data.success, false);
  failWrite = false;
  const first = await request(body), second = await request(body);
  assert.equal(first.code, 200);
  assert.notEqual(first.data.bookingId, body.id);
  assert.equal(first.data.bookingId, second.data.bookingId);
  const fresh = await request({ ...body, id: 'different-request' });
  assert.notEqual(first.data.bookingId, fresh.data.bookingId);
  process.env.CASHFREE_APP_ID = 'test'; process.env.CASHFREE_SECRET_KEY = 'test';
  global.fetch = async () => ({ ok: true, json: async () => ({ order_status: 'ACTIVE' }) });
  assert.equal((await request({ ...body, paymentMode: 'advance', cashfreeOrderId: 'unpaid' })).code, 409);
  assert.equal(saved, 2);
});
