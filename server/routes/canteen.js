const express = require('express');
const jwt = require('jsonwebtoken');
const QRCode = require('qrcode');
const crypto = require('crypto');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');

const router = express.Router();

// ---- Code 128 (Set B) SVG generator ----
// Minimal, dependency-free renderer for trusted backend-generated tokens.
// Supports ASCII 32-126 (Code 128B) which covers our JWT/base64url tokens.
const CODE128B_START = 104;
const CODE128_STOP = 106;
const CODE128_PATTERNS = [
  '212222','222122','222221','121223','121322','131222','122213','122312','132212','221213',
  '221312','231212','112232','122132','122231','113222','123122','123221','223211','221132',
  '221231','213212','223112','312131','311222','321122','321221','312212','322112','322211',
  '212123','212321','232121','111323','131123','131321','112313','132113','132311','211313',
  '231113','231311','112133','112331','132131','113123','113321','133121','313121','211331',
  '231131','213113','213311','213131','311123','311321','331121','312113','312311','332111',
  '314111','221411','431111','111224','111422','121124','121421','141122','141221','112214',
  '112412','122114','122411','142112','142211','241211','221114','413111','241112','134111',
  '111242','121142','121241','114212','124112','124211','411212','421112','421211','212141',
  '214121','412121','111143','111341','131141','114113','114311','411113','411311','113141',
  '114131','311141','411131','211412','211214','211232','2331112'
];

function code128BValue(ch) {
  const code = ch.charCodeAt(0);
  if (code < 32 || code > 126) {
    throw new Error(`Barcode token contains unsupported character: ${JSON.stringify(ch)}`);
  }
  return code - 32;
}

function encodeCode128B(text) {
  if (!text || typeof text !== 'string') throw new Error('Barcode text is required');
  const codes = [CODE128B_START];
  for (const ch of text) codes.push(code128BValue(ch));
  let checksum = CODE128B_START;
  for (let i = 0; i < text.length; i++) checksum += code128BValue(text[i]) * (i + 1);
  codes.push(checksum % 103, CODE128_STOP);
  return codes.map(c => CODE128_PATTERNS[c]).join('');
}

function escapeXml(value) {
  return String(value).replace(/[&<>'"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&apos;', '"': '&quot;' }[c]));
}

function renderCode128Svg(text, options = {}) {
  const pattern = encodeCode128B(text);
  const barHeight = options.height || 90;
  const moduleWidth = options.moduleWidth || 2;
  const quiet = options.quiet || 20;
  const label = options.label || '';
  const labelHeight = label ? 22 : 0;
  let width = quiet * 2;
  for (const digit of pattern) width += Number(digit) * moduleWidth;
  const height = barHeight + quiet * 2 + labelHeight;
  let x = quiet;
  let bars = '';
  let isBar = true;
  for (const digit of pattern) {
    const w = Number(digit) * moduleWidth;
    if (isBar) bars += `<rect x="${x}" y="${quiet}" width="${w}" height="${barHeight}" fill="#111"/>`;
    x += w;
    isBar = !isBar;
  }
  const labelSvg = label
    ? `<text x="${width / 2}" y="${quiet + barHeight + 16}" text-anchor="middle" font-family="monospace" font-size="12" fill="#334">${escapeXml(label)}</text>`
    : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Order barcode"><rect width="100%" height="100%" fill="#fff"/>${bars}${labelSvg}</svg>`;
}

function svgToDataUrl(svg) {
  return `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`;
}

const PICKUP_WINDOW_MINUTES = 40;
const PAYMENT_WINDOW_MINUTES = 15;
const MAX_QTY_PER_ITEM = 50;

function inMinutes(minutes) {
  return new Date(Date.now() + minutes * 60 * 1000).toISOString();
}

function isPast(value) {
  return Boolean(value) && new Date(value).getTime() <= Date.now();
}

function getOrderItems(orderId) {
  return db
    .prepare(
      `SELECT mi.name, oi.qty, oi.price_each
       FROM order_items oi JOIN menu_items mi ON mi.id = oi.menu_item_id
       WHERE oi.order_id = ?`
    )
    .all(orderId);
}

function publicOrderSummary(order) {
  return {
    id: order.id,
    status: order.status,
    total: order.total,
    created_at: order.created_at,
    paid_at: order.paid_at,
    expires_at: order.expires_at,
    reservation_expires_at: order.reservation_expires_at,
    picked_up_at: order.picked_up_at,
    cancelled_at: order.cancelled_at
  };
}

function paymentStatusForOrder(order, refund) {
  // Payment truth comes from backend records only. A scanned code never means paid.
  if (refund && refund.status === 'approved') return 'refunded';
  if (order.status === 'pending') return 'pending';
  if (order.status === 'expired' && !order.paid_at) return 'pending';
  if (order.status === 'cancelled' && !order.paid_at) return 'pending';
  if (order.paid_at || order.status === 'paid' || order.status === 'picked_up' || (order.status === 'expired' && order.paid_at) || (order.status === 'cancelled' && order.paid_at)) {
    return 'paid';
  }
  return 'pending';
}

function pickupEligibility(order, refund) {
  if (order.status === 'picked_up') return { eligible: false, reason: 'already_collected', message: 'This order has already been collected.' };
  if (order.status === 'expired') return { eligible: false, reason: 'expired', message: 'This order has expired.' };
  if (order.status === 'cancelled') return { eligible: false, reason: 'cancelled', message: 'This order was cancelled.' };
  if (refund && ['requested', 'approved'].includes(refund.status)) {
    return { eligible: false, reason: 'refund', message: `A refund is ${refund.status} for this order.` };
  }
  if (order.status !== 'paid') return { eligible: false, reason: 'unpaid', message: `Order is ${order.status}, not ready for pickup.` };
  if (!order.paid_at) return { eligible: false, reason: 'unpaid', message: 'Payment has not been confirmed for this order.' };
  return { eligible: true, reason: 'ready', message: 'Order is paid and ready for pickup.' };
}

function ensurePickupToken(order) {
  // Never rotate a valid existing token on refresh; the stored token is the
  // single source of truth for validation and replay prevention.
  if (order.qr_token_value) return { token: order.qr_token_value, rotated: false };

  // Legacy paid orders (before qr_token_value existed): issue a token that
  // expires with the existing pickup deadline, never a fresh window.
  if (!order.qr_token || !order.expires_at) {
    const err = new Error('Pickup code is unavailable for this order');
    err.status = 400;
    throw err;
  }
  const secondsLeft = Math.ceil((new Date(order.expires_at).getTime() - Date.now()) / 1000);
  if (secondsLeft <= 0) {
    const err = new Error('Order has expired');
    err.status = 400;
    err.reason = 'expired';
    throw err;
  }
  const token = jwt.sign(
    { orderId: order.id, jti: order.qr_token, purpose: 'pickup' },
    process.env.QR_SECRET,
    { expiresIn: secondsLeft }
  );
  db.prepare('UPDATE orders SET qr_token_value = ? WHERE id = ?').run(token, order.id);
  return { token, rotated: true };
}

function verifyPickupToken(token) {
  if (!token || typeof token !== 'string' || token.length > 4096) {
    return { ok: false, status: 400, reason: 'invalid', error: 'A valid pickup code is required.' };
  }
  let payload;
  try {
    payload = jwt.verify(token, process.env.QR_SECRET);
  } catch (err) {
    const reason = err.name === 'TokenExpiredError' ? 'expired' : 'invalid';
    return {
      ok: false,
      status: 400,
      reason,
      error: reason === 'expired' ? 'This pickup code has expired.' : 'Invalid pickup code.'
    };
  }

  if (!payload || (payload.purpose && payload.purpose !== 'pickup') || !Number.isInteger(payload.orderId) || typeof payload.jti !== 'string') {
    return { ok: false, status: 400, reason: 'invalid', error: 'Invalid pickup code.' };
  }

  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(payload.orderId);
  if (!order) return { ok: false, status: 404, reason: 'not_found', error: 'Order not found.' };

  // Signed token must match the exact stored token for this order.
  const tokenMatches = order.qr_token_value
    ? token === order.qr_token_value && payload.jti === order.qr_token
    : payload.jti === order.qr_token;
  if (!tokenMatches) {
    return { ok: false, status: 400, reason: 'invalid', error: 'This pickup code is no longer valid.' };
  }

  const refund = getRefund(order.id);
  const paymentStatus = paymentStatusForOrder(order, refund);
  const eligibility = pickupEligibility(order, refund);
  return { ok: true, order, refund, paymentStatus, eligibility, payload };
}

function buildLookupResponse(order, student, actorRole) {
  const refund = getRefund(order.id);
  const items = getOrderItems(order.id);
  const paymentStatus = paymentStatusForOrder(order, refund);
  const eligibility = pickupEligibility(order, refund);
  const safeStudent = { name: student ? student.name : 'Student' };
  if (actorRole === 'admin') {
    safeStudent.email = student ? student.email : null;
  }
  return {
    orderId: order.id,
    orderNumber: `#${order.id}`,
    student: safeStudent,
    items,
    total: order.total,
    orderStatus: order.status,
    paymentStatus,
    pickupEligible: eligibility.eligible,
    reason: eligibility.reason,
    message: eligibility.message,
    paidAt: order.paid_at,
    expiresAt: order.expires_at,
    pickedUpAt: order.picked_up_at,
    cancelledAt: order.cancelled_at,
    refund: refundView(refund)
  };
}

// ---- Refund helpers ----
// One decision per order: students request it, staff approve/reject it, and
// the system records an automatic refund when a paid order never gets picked up.
function getRefund(orderId) {
  return db.prepare('SELECT * FROM refunds WHERE order_id = ?').get(orderId) || null;
}

function refundView(refund) {
  if (!refund) return null;
  return {
    id: refund.id,
    orderId: refund.order_id,
    amount: refund.amount,
    reason: refund.reason,
    note: refund.note,
    status: refund.status,
    createdAt: refund.created_at,
    resolvedAt: refund.resolved_at,
    resolvedBy: refund.resolved_by
  };
}

function autoRefund(order, reason) {
  db.prepare(
    `INSERT OR IGNORE INTO refunds (order_id, user_id, amount, reason, status, resolved_at, resolved_by)
     VALUES (?, ?, ?, ?, 'approved', datetime('now'), 'auto')`
  ).run(order.id, order.user_id, order.total, reason);
}

function restoreStock(orderId) {
  const items = db.prepare('SELECT menu_item_id, qty FROM order_items WHERE order_id = ?').all(orderId);
  const update = db.prepare(
    'UPDATE menu_items SET stock_quantity = stock_quantity + ?, available = 1 WHERE id = ? AND stock_quantity IS NOT NULL'
  );
  for (const item of items) update.run(item.qty, item.menu_item_id);
}

function expireOrder(order) {
  if (order.status === 'pending' && isPast(order.reservation_expires_at)) {
    db.transaction(() => {
      db.prepare("UPDATE orders SET status = 'expired' WHERE id = ? AND status = 'pending'").run(order.id);
      restoreStock(order.id);
    })();
    return true;
  }
  if (order.status === 'paid' && isPast(order.expires_at)) {
    db.transaction(() => {
      const update = db.prepare("UPDATE orders SET status = 'expired' WHERE id = ? AND status = 'paid'").run(order.id);
      if (update.changes > 0) autoRefund(order, 'Order expired before pickup');
    })();
    return true;
  }
  return false;
}

// Lazy expiry: no background job needed for this demo.
function expireStaleOrders() {
  const orders = db.prepare("SELECT * FROM orders WHERE status IN ('pending', 'paid')").all();
  for (const order of orders) expireOrder(order);
}

// ---- Menu ----
router.get('/menu', requireAuth, (req, res) => {
  expireStaleOrders();
  const items = db.prepare('SELECT * FROM menu_items WHERE available = 1 ORDER BY category, id').all();
  res.json({ items });
});

// ---- Staff: menu management ----
router.get('/staff/menu', requireAuth, requireRole('staff', 'admin'), (req, res) => {
  // Includes sold-out items so staff can restock and edit them.
  const items = db.prepare('SELECT * FROM menu_items ORDER BY category, id').all();
  res.json({ items });
});

function parseMenuBody(body) {
  const { name, price, category, stockQuantity } = body;
  const validCategories = ['Food & Meals', 'Snacks & Beverages'];
  const numericPrice = Number(price);
  const stock = stockQuantity === '' || stockQuantity === null || stockQuantity === undefined
    ? null : Number(stockQuantity);

  if (!String(name || '').trim() || !Number.isFinite(numericPrice) || numericPrice < 0 || !validCategories.includes(category)) {
    return { error: 'Name, valid price, and category are required' };
  }
  if (stock !== null && (!Number.isInteger(stock) || stock < 0)) {
    return { error: 'Stock quantity must be a whole number of 0 or more' };
  }
  return { name: String(name).trim(), price: numericPrice, category, stock };
}

router.post('/staff/menu', requireAuth, requireRole('staff', 'admin'), (req, res) => {
  const values = parseMenuBody(req.body);
  if (values.error) return res.status(400).json({ error: values.error });

  const result = db.prepare(
    'INSERT INTO menu_items (name, price, category, stock_quantity, available) VALUES (?, ?, ?, ?, ?)'
  ).run(values.name, values.price, values.category, values.stock, values.stock === 0 ? 0 : 1);
  res.status(201).json({ id: result.lastInsertRowid });
});

router.patch('/staff/menu/:id', requireAuth, requireRole('staff', 'admin'), (req, res) => {
  const values = parseMenuBody(req.body);
  if (values.error) return res.status(400).json({ error: values.error });

  const result = db.prepare(
    'UPDATE menu_items SET name = ?, price = ?, category = ?, stock_quantity = ?, available = ? WHERE id = ?'
  ).run(values.name, values.price, values.category, values.stock, values.stock === 0 ? 0 : 1, req.params.id);
  if (result.changes === 0) return res.status(404).json({ error: 'Menu item not found' });
  res.json({ ok: true });
});

// ---- Create order (status: pending, not paid yet) ----
router.post('/orders', requireAuth, (req, res) => {
  const { items } = req.body; // [{ menuItemId, qty }]
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'items array is required' });
  }

  // Combine repeated lines for the same item before checking stock.
  const quantities = new Map();
  for (const it of items) {
    const menuItemId = Number(it.menuItemId);
    const qty = Number(it.qty);
    if (!Number.isInteger(menuItemId) || menuItemId < 1) {
      return res.status(400).json({ error: 'Invalid menu item id' });
    }
    if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY_PER_ITEM) {
      return res.status(400).json({ error: `Quantity must be between 1 and ${MAX_QTY_PER_ITEM}` });
    }
    quantities.set(menuItemId, (quantities.get(menuItemId) || 0) + qty);
  }

  const paymentExpiresAt = inMinutes(PAYMENT_WINDOW_MINUTES);
  let orderId;
  let total;
  try {
    ({ orderId, total } = db.transaction(() => {
      let runningTotal = 0;
      const resolvedItems = [];

      for (const [menuItemId, qty] of quantities) {
        const menuItem = db
          .prepare('SELECT * FROM menu_items WHERE id = ? AND available = 1')
          .get(menuItemId);
        if (!menuItem) {
          const error = new Error(`Menu item ${menuItemId} not available`);
          error.status = 400;
          throw error;
        }
        if (menuItem.stock_quantity !== null && qty > menuItem.stock_quantity) {
          const error = new Error(`Only ${menuItem.stock_quantity} ${menuItem.name} remaining`);
          error.status = 400;
          throw error;
        }
        runningTotal += menuItem.price * qty;
        resolvedItems.push({ menuItemId, qty, priceEach: menuItem.price });
      }

      const result = db
        .prepare('INSERT INTO orders (user_id, total, status, reservation_expires_at) VALUES (?, ?, ?, ?)')
        .run(req.user.id, runningTotal, 'pending', paymentExpiresAt);
      const newOrderId = Number(result.lastInsertRowid);

      const insertItem = db.prepare(
        'INSERT INTO order_items (order_id, menu_item_id, qty, price_each) VALUES (?, ?, ?, ?)'
      );
      for (const ri of resolvedItems) {
        insertItem.run(newOrderId, ri.menuItemId, ri.qty, ri.priceEach);
        const stockRow = db.prepare('SELECT stock_quantity FROM menu_items WHERE id = ?').get(ri.menuItemId);
        if (stockRow.stock_quantity !== null) {
          const nextStock = stockRow.stock_quantity - ri.qty;
          db.prepare('UPDATE menu_items SET stock_quantity = ?, available = ? WHERE id = ?')
            .run(nextStock, nextStock > 0 ? 1 : 0, ri.menuItemId);
        }
      }
      return { orderId: newOrderId, total: runningTotal };
    })());
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    throw err;
  }

  res.json({ orderId, total, status: 'pending', paymentExpiresAt });
});

// ---- Mock payment ----
// In a real system this would verify a payment gateway webhook/signature.
// Here we simulate success and issue a signed, single-use, time-boxed QR token.
router.post('/orders/:id/pay', requireAuth, (req, res) => {
  expireStaleOrders();
  const order = db
    .prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.user.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (order.status !== 'pending') {
    return res.status(400).json({ error: `Order is ${order.status}, not available for payment` });
  }

  const expiresAt = new Date(Date.now() + PICKUP_WINDOW_MINUTES * 60 * 1000);
  const jti = crypto.randomUUID();
  const qrToken = jwt.sign(
    { orderId: order.id, jti, purpose: 'pickup' },
    process.env.QR_SECRET,
    { expiresIn: `${PICKUP_WINDOW_MINUTES}m` }
  );

  // Store the exact token so re-downloading the QR/barcode cannot extend expiry.
  db.prepare(
    `UPDATE orders
     SET status = 'paid', qr_token = ?, qr_token_value = ?, paid_at = datetime('now'),
         expires_at = ?, reservation_expires_at = NULL
     WHERE id = ?`
  ).run(jti, qrToken, expiresAt.toISOString(), order.id);

  res.json({
    orderId: order.id,
    status: 'paid',
    paymentStatus: 'paid',
    qrToken,
    expiresAt: expiresAt.toISOString()
  });
});

async function buildPickupCodeResponse(order) {
  const { token } = ensurePickupToken(order);
  const qrDataUrl = await QRCode.toDataURL(token, {
    errorCorrectionLevel: 'M',
    margin: 1,
    width: 280
  });
  const barcodeDataUrl = svgToDataUrl(renderCode128Svg(token, { height: 90, moduleWidth: 2, quiet: 20, label: `Order #${order.id}` }));
  return {
    orderId: order.id,
    status: order.status,
    paymentStatus: paymentStatusForOrder(order, getRefund(order.id)),
    token,
    qrDataUrl,
    barcodeDataUrl,
    expiresAt: order.expires_at,
    format: { qr: 'QR', barcode: 'CODE128' }
  };
}

// ---- Get pickup codes (QR + Code128 barcode) for a paid order, owned by the user ----
router.get('/orders/:id/pickup-code', requireAuth, async (req, res, next) => {
  expireStaleOrders();
  const order = db
    .prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.user.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (order.status !== 'paid') {
    return res.status(400).json({ error: `Pickup code is only available for paid orders (status: ${order.status})` });
  }

  try {
    const data = await buildPickupCodeResponse(order);
    res.json(data);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message, reason: err.reason });
    next(err);
  }
});

// Backward-compatible alias used by older checkout page.
router.get('/orders/:id/qr', requireAuth, async (req, res, next) => {
  expireStaleOrders();
  const order = db
    .prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.user.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (order.status !== 'paid') {
    return res.status(400).json({ error: `QR only available for paid orders (status: ${order.status})` });
  }
  try {
    const data = await buildPickupCodeResponse(order);
    res.json({ dataUrl: data.qrDataUrl, qrDataUrl: data.qrDataUrl, barcodeDataUrl: data.barcodeDataUrl, expiresAt: data.expiresAt, paymentStatus: data.paymentStatus });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message, reason: err.reason });
    next(err);
  }
});

// ---- Order status (for polling the checkout/QR page) ----
router.get('/orders/:id', requireAuth, (req, res) => {
  expireStaleOrders();
  const order = db
    .prepare('SELECT id, status, total, created_at, paid_at, expires_at, reservation_expires_at, picked_up_at, cancelled_at FROM orders WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.user.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  const refund = getRefund(order.id);
  const paymentStatus = paymentStatusForOrder(order, refund);
  const eligibility = pickupEligibility(order, refund);
  res.json({
    order: {
      ...order,
      paymentStatus,
      pickupEligible: eligibility.eligible,
      refund: refundView(refund)
    }
  });
});

// ---- Student: list all of their own orders, newest first ----
router.get('/my/orders', requireAuth, (req, res) => {
  expireStaleOrders();
  const orders = db.prepare(
    `SELECT id, status, total, created_at, paid_at, expires_at, reservation_expires_at,
            picked_up_at, cancelled_at
     FROM orders WHERE user_id = ? ORDER BY id DESC`
  ).all(req.user.id);

  const getItems = db.prepare(
    `SELECT mi.name, oi.qty, oi.price_each
     FROM order_items oi JOIN menu_items mi ON mi.id = oi.menu_item_id
     WHERE oi.order_id = ?`
  );

  res.json({
    orders: orders.map(order => {
      const refund = getRefund(order.id);
      const eligibility = pickupEligibility(order, refund);
      return {
        ...order,
        items: getItems.all(order.id),
        paymentStatus: paymentStatusForOrder(order, refund),
        pickupEligible: eligibility.eligible,
        refund: refundView(refund)
      };
    })
  });
});

// ---- Student: cancel an order before it has been picked up ----
router.post('/orders/:id/cancel', requireAuth, (req, res) => {
  expireStaleOrders();
  const order = db
    .prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.user.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (!['pending', 'paid'].includes(order.status)) {
    return res.status(400).json({ error: `Order is ${order.status} and cannot be cancelled` });
  }

  try {
    db.transaction(() => {
      const update = db.prepare(
        "UPDATE orders SET status = 'cancelled', cancelled_at = datetime('now'), qr_token_value = NULL WHERE id = ? AND status IN ('pending', 'paid')"
      ).run(order.id);
      if (update.changes === 0) throw new Error('Order can no longer be cancelled');
      // The stock was reserved when the order was created; give it back.
      restoreStock(order.id);
      // A paid order means money changed hands, so cancelling always refunds it.
      if (order.status === 'paid') autoRefund(order, 'Order cancelled before pickup');
    })();
  } catch (err) {
    return res.status(409).json({ error: err.message });
  }

  res.json({ ok: true, orderId: order.id, status: 'cancelled' });
});

// ---- Student: request a refund for a paid/picked-up order ----
router.post('/orders/:id/refund', requireAuth, (req, res) => {
  expireStaleOrders();
  const order = db
    .prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.user.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (!['paid', 'picked_up'].includes(order.status)) {
    return res.status(400).json({ error: `Refunds are only available for paid or picked-up orders (status: ${order.status})` });
  }

  const reason = String(req.body.reason || '').trim();
  const note = String(req.body.note || '').trim();
  if (!reason || reason.length > 120) {
    return res.status(400).json({ error: 'Please choose a refund reason' });
  }
  if (note.length > 500) {
    return res.status(400).json({ error: 'Note must be 500 characters or fewer' });
  }

  const existing = getRefund(order.id);
  if (existing && existing.status !== 'rejected') {
    return res.status(409).json({ error: `A refund is already ${existing.status} for this order` });
  }

  try {
    db.transaction(() => {
      // A rejected request can be re-submitted with a better explanation.
      if (existing) db.prepare('DELETE FROM refunds WHERE id = ?').run(existing.id);
      db.prepare(
        `INSERT INTO refunds (order_id, user_id, amount, reason, note, status)
         VALUES (?, ?, ?, ?, ?, 'requested')`
      ).run(order.id, order.user_id, order.total, reason, note || null);
    })();
  } catch (err) {
    return res.status(409).json({ error: 'Could not submit refund request' });
  }

  const refund = getRefund(order.id);
  res.status(201).json({ ok: true, refund: refundView(refund) });
});

// ---- Student: their refund history ----
router.get('/my/refunds', requireAuth, (req, res) => {
  const rows = db.prepare(
    `SELECT r.*, o.status AS order_status, o.created_at AS order_created_at
     FROM refunds r JOIN orders o ON o.id = r.order_id
     WHERE r.user_id = ? ORDER BY r.id DESC`
  ).all(req.user.id);

  res.json({
    refunds: rows.map(row => ({
      ...refundView(row),
      orderStatus: row.order_status,
      orderCreatedAt: row.order_created_at
    }))
  });
});

// ---- Staff: refund inbox and decisions ----
router.get('/staff/refunds', requireAuth, requireRole('staff', 'admin'), (req, res) => {
  const rows = db.prepare(
    `SELECT r.*, u.name AS student_name, u.email AS student_email, o.status AS order_status
     FROM refunds r
     JOIN users u ON u.id = r.user_id
     JOIN orders o ON o.id = r.order_id
     ORDER BY CASE r.status WHEN 'requested' THEN 0 ELSE 1 END, r.id DESC`
  ).all();

  res.json({
    refunds: rows.map(row => ({
      ...refundView(row),
      studentName: row.student_name,
      studentEmail: row.student_email,
      orderStatus: row.order_status
    }))
  });
});

router.post('/staff/refunds/:id', requireAuth, requireRole('staff', 'admin'), (req, res) => {
  const refund = db.prepare('SELECT * FROM refunds WHERE id = ?').get(req.params.id);
  if (!refund) return res.status(404).json({ error: 'Refund request not found' });
  if (refund.status !== 'requested') {
    return res.status(400).json({ error: `Refund is already ${refund.status}` });
  }

  const decision = String(req.body.decision || '').toLowerCase();
  if (!['approve', 'reject'].includes(decision)) {
    return res.status(400).json({ error: 'decision must be approve or reject' });
  }
  const note = String(req.body.note || '').trim() || refund.note || '';
  const status = decision === 'approve' ? 'approved' : 'rejected';

  const update = db.prepare(
    `UPDATE refunds SET status = ?, note = ?, resolved_at = datetime('now'), resolved_by = ?
     WHERE id = ? AND status = 'requested'`
  ).run(status, note, req.user.id, refund.id);
  if (update.changes === 0) return res.status(409).json({ error: 'Refund was already reviewed' });

  res.json({ ok: true, refund: refundView(getRefund(refund.id)) });
});

// ---- Staff: issue a refund directly (e.g. item unavailable / goodwill) ----
router.post('/staff/orders/:id/refund', requireAuth, requireRole('staff', 'admin'), (req, res) => {
  expireStaleOrders();
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (!['paid', 'picked_up'].includes(order.status)) {
    return res.status(400).json({ error: `Cannot refund a ${order.status} order` });
  }
  if (getRefund(order.id)) {
    return res.status(409).json({ error: 'A refund already exists for this order' });
  }

  const reason = String(req.body.reason || '').trim().slice(0, 120) || 'Refund issued by staff';
  db.prepare(
    `INSERT INTO refunds (order_id, user_id, amount, reason, status, resolved_at, resolved_by)
     VALUES (?, ?, ?, ?, 'approved', datetime('now'), ?)`
  ).run(order.id, order.user_id, order.total, reason, req.user.id);

  res.status(201).json({ ok: true, refund: refundView(getRefund(order.id)) });
});

// ---- Staff: view the canteen order queue ----
// Kept separate from the student order endpoint so students can never see
// other students' orders.
router.get('/staff/orders', requireAuth, requireRole('staff', 'admin'), (req, res) => {
  expireStaleOrders();
  const orders = db.prepare(
    `SELECT o.id, o.total, o.status, o.created_at, o.paid_at, o.expires_at, o.picked_up_at, o.cancelled_at,
            u.name AS student_name, u.email AS student_email
     FROM orders o
     JOIN users u ON u.id = o.user_id
     ORDER BY o.id DESC`
  ).all();

  const getItems = db.prepare(
    `SELECT mi.name, oi.qty, oi.price_each
     FROM order_items oi
     JOIN menu_items mi ON mi.id = oi.menu_item_id
     WHERE oi.order_id = ?`
  );

  res.json({
    orders: orders.map(order => {
      const refund = getRefund(order.id);
      const eligibility = pickupEligibility(order, refund);
      return {
        ...order,
        items: getItems.all(order.id),
        paymentStatus: paymentStatusForOrder(order, refund),
        pickupEligible: eligibility.eligible,
        refund: refundView(refund)
      };
    })
  });
});

// ---- Staff: lookup a scanned QR/barcode token (no redemption) ----
router.post('/pickup/lookup', requireAuth, requireRole('staff', 'admin'), (req, res) => {
  expireStaleOrders();
  const { token } = req.body || {};
  const result = verifyPickupToken(token);
  if (!result.ok) {
    // For expired/invalid signatures we may not know the order; return safe error.
    return res.status(result.status).json({ error: result.error, reason: result.reason });
  }

  const { order, paymentStatus, eligibility } = result;
  const student = db.prepare('SELECT name, email FROM users WHERE id = ?').get(order.user_id);
  const payload = buildLookupResponse(order, student, req.user.role);

  // If token was cryptographically valid but order is no longer eligible, return 409 with details
  // so the UI can show a clear reason without marking anything collected.
  if (!eligibility.eligible) {
    return res.status(409).json({
      ...payload,
      error: eligibility.message,
      reason: eligibility.reason
    });
  }

  return res.json(payload);
});

// ---- Staff: confirm pickup after scan (atomic redemption) ----
router.post('/pickup/confirm', requireAuth, requireRole('staff', 'admin'), (req, res) => {
  expireStaleOrders();
  const { token } = req.body || {};
  if (!token || typeof token !== 'string' || token.length > 4096) {
    return res.status(400).json({ error: 'A valid pickup code is required.', reason: 'invalid' });
  }

  let payload;
  try {
    payload = jwt.verify(token, process.env.QR_SECRET);
  } catch (err) {
    const reason = err.name === 'TokenExpiredError' ? 'expired' : 'invalid';
    return res.status(400).json({ error: reason === 'expired' ? 'This pickup code has expired.' : 'Invalid pickup code.', reason });
  }
  if (!payload || (payload.purpose && payload.purpose !== 'pickup') || !Number.isInteger(payload.orderId) || typeof payload.jti !== 'string') {
    return res.status(400).json({ error: 'Invalid pickup code.', reason: 'invalid' });
  }

  let result;
  try {
    result = db.transaction(() => {
      const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(payload.orderId);
      if (!order) return { status: 404, body: { error: 'Order not found.', reason: 'not_found' } };

      const tokenMatches = order.qr_token_value
        ? token === order.qr_token_value && payload.jti === order.qr_token
        : payload.jti === order.qr_token;
      if (!tokenMatches) {
        return { status: 400, body: { error: 'This pickup code is no longer valid.', reason: 'invalid' } };
      }

      // Re-evaluate inside the transaction to avoid race decisions.
      const nowMs = Date.now();
      if (order.status === 'pending' && order.reservation_expires_at && new Date(order.reservation_expires_at).getTime() <= nowMs) {
        db.prepare("UPDATE orders SET status = 'expired' WHERE id = ? AND status = 'pending'").run(order.id);
        restoreStock(order.id);
        return { status: 409, body: { error: 'This order has expired.', reason: 'expired', orderId: order.id, orderStatus: 'expired' } };
      }
      if (order.status === 'paid' && order.expires_at && new Date(order.expires_at).getTime() <= nowMs) {
        const upd = db.prepare("UPDATE orders SET status = 'expired' WHERE id = ? AND status = 'paid'").run(order.id);
        if (upd.changes > 0) autoRefund(order, 'Order expired before pickup');
        return { status: 409, body: { error: 'This order has expired.', reason: 'expired', orderId: order.id, orderStatus: 'expired' } };
      }

      const refund = db.prepare('SELECT * FROM refunds WHERE order_id = ?').get(order.id);
      const paymentStatus = paymentStatusForOrder(order, refund);
      const eligibility = pickupEligibility(order, refund);
      if (!eligibility.eligible) {
        const student = db.prepare('SELECT name, email FROM users WHERE id = ?').get(order.user_id);
        return {
          status: 409,
          body: {
            ...buildLookupResponse(order, student, req.user.role),
            error: eligibility.message,
            reason: eligibility.reason
          }
        };
      }

      // Authoritative backend payment check: only paid orders with paid_at can be collected.
      if (paymentStatus !== 'paid' || !order.paid_at) {
        return { status: 409, body: { error: 'Payment has not been confirmed for this order.', reason: 'unpaid', orderId: order.id, paymentStatus } };
      }

      const update = db.prepare(
        `UPDATE orders
         SET status = 'picked_up', picked_up_at = datetime('now'), picked_up_by = ?
         WHERE id = ? AND status = 'paid' AND paid_at IS NOT NULL AND picked_up_at IS NULL`
      ).run(req.user.id, order.id);

      if (update.changes === 0) {
        const fresh = db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
        const freshRefund = db.prepare('SELECT * FROM refunds WHERE order_id = ?').get(order.id);
        const freshEligibility = pickupEligibility(fresh, freshRefund);
        return {
          status: 409,
          body: {
            error: freshEligibility.message,
            reason: freshEligibility.reason,
            orderId: order.id,
            orderStatus: fresh ? fresh.status : order.status,
            paymentStatus: paymentStatusForOrder(fresh || order, freshRefund)
          }
        };
      }

      const picked = db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
      const student = db.prepare('SELECT name, email FROM users WHERE id = ?').get(order.user_id);
      const items = getOrderItems(order.id);
      return {
        status: 200,
        body: {
          status: 'collected',
          orderId: picked.id,
          orderNumber: `#${picked.id}`,
          student: { name: student ? student.name : 'Student', ...(req.user.role === 'admin' ? { email: student ? student.email : null } : {}) },
          items,
          total: picked.total,
          orderStatus: picked.status,
          paymentStatus: 'paid',
          pickedUpAt: picked.picked_up_at,
          collectedBy: { id: req.user.id, name: req.user.name || 'Staff' },
          message: 'Pickup confirmed.'
        }
      };
    })();
  } catch (err) {
    console.error('Pickup confirm failed:', err);
    return res.status(500).json({ error: 'Could not confirm pickup. Please try again.' });
  }

  return res.status(result.status).json(result.body);
});

// ---- Staff: verify & redeem a scanned QR token (legacy-compatible) ----
// Keeps old clients working, but now uses the same atomic confirmation path.
router.post('/verify', requireAuth, requireRole('staff', 'admin'), (req, res) => {
  req.url = '/pickup/confirm';
  // Delegate to confirm logic by reusing the same handler shape.
  expireStaleOrders();
  const { token } = req.body || {};
  if (!token || typeof token !== 'string') return res.status(400).json({ error: 'token is required', reason: 'invalid' });
  // Perform confirm inline (safe and atomic).
  let payload;
  try {
    payload = jwt.verify(token, process.env.QR_SECRET);
  } catch (err) {
    const reason = err.name === 'TokenExpiredError' ? 'expired' : 'invalid_signature';
    return res.status(400).json({ error: reason === 'expired' ? 'This pickup code has expired.' : 'Invalid or expired QR code', reason });
  }
  if (!payload || (payload.purpose && payload.purpose !== 'pickup') || !Number.isInteger(payload.orderId) || typeof payload.jti !== 'string') {
    return res.status(400).json({ error: 'Invalid pickup code.', reason: 'invalid_signature' });
  }
  let result;
  try {
    result = db.transaction(() => {
      const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(payload.orderId);
      if (!order) return { status: 404, body: { error: 'Order not found' } };
      const tokenMatches = order.qr_token_value ? token === order.qr_token_value && payload.jti === order.qr_token : payload.jti === order.qr_token;
      if (!tokenMatches) return { status: 400, body: { error: 'Token does not match this order', reason: 'jti_mismatch' } };
      const nowMs = Date.now();
      if (order.status === 'paid' && order.expires_at && new Date(order.expires_at).getTime() <= nowMs) {
        const upd = db.prepare("UPDATE orders SET status = 'expired' WHERE id = ? AND status = 'paid'").run(order.id);
        if (upd.changes > 0) autoRefund(order, 'Order expired before pickup');
        return { status: 400, body: { error: 'This order has expired', reason: 'expired' } };
      }
      const refund = getRefund(order.id);
      if (refund && ['requested', 'approved'].includes(refund.status)) {
        return { status: 409, body: { error: `A refund is ${refund.status} for this order`, reason: 'refund' } };
      }
      if (order.status === 'picked_up') return { status: 409, body: { error: 'This code was already redeemed', reason: 'replay' } };
      if (order.status === 'expired') return { status: 400, body: { error: 'This order has expired', reason: 'expired' } };
      if (order.status !== 'paid' || !order.paid_at) return { status: 400, body: { error: `Order is ${order.status}, not ready for pickup`, reason: 'unpaid' } };
      const update = db.prepare("UPDATE orders SET status = 'picked_up', picked_up_at = datetime('now'), picked_up_by = ? WHERE id = ? AND status = 'paid' AND paid_at IS NOT NULL AND picked_up_at IS NULL")
        .run(req.user.id, order.id);
      if (update.changes === 0) return { status: 409, body: { error: 'This code was already redeemed', reason: 'replay' } };
      const items = getOrderItems(order.id);
      const student = db.prepare('SELECT name, email FROM users WHERE id = ?').get(order.user_id);
      const picked = db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
      return { status: 200, body: { status: 'redeemed', orderId: order.id, student, items, total: order.total, paymentStatus: 'paid', pickedUpAt: picked.picked_up_at } };
    })();
  } catch (err) {
    console.error('Legacy verify failed:', err);
    return res.status(500).json({ error: 'Could not verify pickup code.' });
  }
  return res.status(result.status).json(result.body);
});

module.exports = router;
