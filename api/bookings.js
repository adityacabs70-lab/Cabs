// Vercel Serverless Function: /api/bookings
// POST: persists a booking to Firestore (tied to the signed-in account or phone)
//       and optionally forwards to a webhook.
// GET:  returns the signed-in account's bookings.
const { getSession } = require('./_lib/session');
const { addDoc, getDoc, runQuery } = require('./_lib/firestore');
const { createHash, randomUUID } = require('crypto');

async function parseBody(req) {
  if (req.body) {
    if (typeof req.body === 'object') return req.body;
    try { return JSON.parse(req.body); } catch (e) { return {}; }
  }
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); }
      catch (e) { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

const cleanPhone = (p) => String(p || '').replace(/\D/g, '').slice(-10);

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();

  const session = getSession(req);

  // ---- list this account's bookings ----
  if (req.method === 'GET') {
    if (!session) return res.status(200).json({ success: true, bookings: [] });
    try {
      const bookings = await runQuery('bookings', 'userId', session.uid);
      bookings.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      return res.status(200).json({ success: true, bookings });
    } catch (err) {
      console.error('bookings GET error:', err);
      return res.status(500).json({ success: false, error: 'Could not load bookings.', bookings: [] });
    }
  }

  // ---- create a booking ----
  if (req.method === 'POST') {
    try {
      const data = await parseBody(req);
      if (!data || !data.from || !data.to || !data.phone) {
        return res.status(400).json({ success: false, error: 'Missing required booking fields (from, to, phone)' });
      }

      const phone10 = cleanPhone(data.phone);
      if (!session || cleanPhone(session.phone) !== phone10) {
        return res.status(401).json({ success: false, error: 'Please verify your mobile number again before booking.' });
      }
      if (!['cash', 'advance', 'full'].includes(data.paymentMode)) {
        return res.status(400).json({ success: false, error: 'Invalid payment mode.' });
      }
      if (data.paymentMode !== 'cash') {
        if (!data.cashfreeOrderId || !process.env.CASHFREE_APP_ID || !process.env.CASHFREE_SECRET_KEY) {
          return res.status(400).json({ success: false, error: 'A verified online payment is required.' });
        }
        const baseUrl = (process.env.CASHFREE_ENV || '').toLowerCase() === 'sandbox'
          ? 'https://sandbox.cashfree.com/pg' : 'https://api.cashfree.com/pg';
        const paymentRes = await fetch(`${baseUrl}/orders/${encodeURIComponent(data.cashfreeOrderId)}`, {
          headers: { 'x-client-id': process.env.CASHFREE_APP_ID, 'x-client-secret': process.env.CASHFREE_SECRET_KEY,
            'x-api-version': process.env.CASHFREE_API_VERSION || '2023-08-01' }
        });
        const order = await paymentRes.json();
        const amountDue = data.paymentMode === 'full' ? Number(data.totalFare) : Math.min(500, Number(data.totalFare));
        if (!paymentRes.ok || order.order_status !== 'PAID' || order.order_currency !== 'INR' ||
            cleanPhone(order.customer_details?.customer_phone) !== phone10 ||
            !Number.isFinite(amountDue) || amountDue <= 0 || Number(order.order_amount) < amountDue) {
          return res.status(409).json({ success: false, error: 'Payment is not confirmed for this passenger and fare.' });
        }
        data.paymentStatus = 'Paid online (Cashfree verified)';
      }
      const userId = (session && session.uid) ? session.uid : ('phone_' + phone10);
      // Retried requests and repeated submissions of one payment share a single booking.
      const requestKey = data.paymentMode === 'cash' ? (data.id || randomUUID()) : data.cashfreeOrderId;
      const bookingId = 'SR-' + createHash('sha256').update(userId + ':' + requestKey).digest('hex').slice(0, 24);

      const bookingRecord = {
        id: bookingId,
        createdAt: new Date().toISOString(),
        from: data.from,
        to: data.to,
        date: data.date || '',
        time: data.time || '',
        car: data.car || 'sedan',
        type: data.type || 'oneway',
        fromId: data.fromId || null,
        toId: data.toId || null,
        returnDate: data.returnDate || '',
        package: data.package || '',
        seats: (data.seats != null ? Number(data.seats) : null),
        totalFare: Number(data.totalFare || data.fare || 0),
        advance: Number(data.advance || 0),
        balance: Number(data.balance || 0),
        paymentMode: data.paymentMode || 'advance',
        paymentStatus: data.paymentStatus || '',
        cashfreePaymentId: data.cashfreePaymentId || data.razorpayPaymentId || null,
        cashfreeOrderId: data.cashfreeOrderId || data.razorpayOrderId || null,
        razorpayPaymentId: data.cashfreePaymentId || data.razorpayPaymentId || null,
        razorpayOrderId: data.cashfreeOrderId || data.razorpayOrderId || null,
        name: data.name || 'Valued Passenger',
        phone: phone10,
        pickupAddress: data.pickupAddress || '',
        dropAddress: data.dropAddress || '',
        gst: data.gst || '',
        urgent: !!data.urgent,
        status: 'confirmed',
        userId: userId,
        accountType: (session && session.uid) ? 'phone' : 'guest'
      };

      // Confirmation requires durable storage; failed writes must not count as conversions.
      try {
        await addDoc('bookings', bookingRecord, bookingId);
      } catch (dbErr) {
        if (dbErr.status === 409) {
          const existing = await getDoc('bookings/' + bookingId);
          if (existing && existing.userId === userId && existing.status === 'confirmed') {
            return res.status(200).json({ success: true, bookingId, booking: existing });
          }
        }
        console.error('bookings: firestore write failed:', dbErr.message);
        return res.status(503).json({ success: false, error: 'Could not save your booking. Please contact dispatch.' });
      }

      // Optional Google Sheets / Webhook sync
      const webhookUrl = process.env.BOOKING_WEBHOOK_URL;
      if (webhookUrl) {
        try {
          await fetch(webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(bookingRecord)
          });
        } catch (webhookErr) {
          console.error('Webhook sync error:', webhookErr);
        }
      }

      return res.status(200).json({
        success: true,
        bookingId: bookingId,
        message: 'Booking successfully confirmed and logged.',
        booking: bookingRecord
      });
    } catch (err) {
      console.error('Booking API Error:', err);
      return res.status(500).json({ success: false, error: err.message || 'Failed to process booking.' });
    }
  }

  return res.status(405).json({ error: 'Method not allowed' });
};
