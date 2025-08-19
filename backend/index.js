// index.js

const express = require('express');
const path = require('path');
const dotenvResult = require('dotenv').config({ path: path.join(__dirname, '.env'), override: true });
const fs = require('fs');
const envPath = path.join(__dirname, '.env');

console.log('[QuickQueue] .env present:', fs.existsSync(envPath));
console.log('[QuickQueue] dotenv parsed keys:', Object.keys((dotenvResult && dotenvResult.parsed) || {}));
console.log('[QuickQueue] MONGODB_URI length:', (process.env.MONGODB_URI || '').length);

if (!process.env.MONGODB_URI) {
  console.error('[QuickQueue] ERROR: MONGODB_URI is not set. Skipping DB connect.');
}

const mongoose = require('mongoose');
const cors = require('cors');
const PDFDocument = require('pdfkit');
const QRCode = require('qrcode'); // <-- QR for receipts
const app = express();

// ===== CORS: allow your Cloudflare frontend (or * for dev) =====
const FRONTEND_ORIGIN = process.env.FRONTEND_ORIGIN || '*';
if (FRONTEND_ORIGIN === '*') {
  app.use(cors()); // open in dev
  console.log('[QuickQueue] CORS: * (dev open)');
} else {
  app.use(cors({
    origin: FRONTEND_ORIGIN.split(',').map(s => s.trim()),
    credentials: false
  }));
  console.log('[QuickQueue] CORS allowed origins:', FRONTEND_ORIGIN);
}

const port = 3000;

console.log('[QuickQueue] Booting backend...');
app.use(express.json());

// ----- QueueEntry Schema (now includes orderId) -----
const QueueEntrySchema = new mongoose.Schema(
  {
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', index: true }, // link back to order
    name: { type: String, required: true, trim: true },
    service: { type: String, required: true, trim: true, default: 'Order' },
    status: { type: String, enum: ['waiting', 'called', 'done', 'cancelled'], default: 'waiting' }
  },
  { timestamps: true }
);
const QueueEntry = mongoose.model('QueueEntry', QueueEntrySchema);

// ----- IMPORT the real Order model from /models -----
const Order = require('./models/Order'); // has items [{name, qty}], trackingCode, status, paid

if (process.env.MONGODB_URI) {
  mongoose.connect(process.env.MONGODB_URI)
    .then(() => console.log('[QuickQueue] Connected to MongoDB Atlas'))
    .catch(err => console.error('[QuickQueue] MongoDB connection error:', err));
}

// ----- Basic Routes -----
app.get('/', (req, res) => res.send('Hello, QuickQueue is running!'));
app.get('/healthz', (_req, res) => res.json({ ok: true, ts: new Date().toISOString() })); // <— new simple health route
app.get('/api/test', (req, res) => res.json({ success: true, message: 'QuickQueue API is working!', timestamp: new Date().toISOString() }));

// ======================= Helpers for Orders <-> Queue sync =======================
const STATUS_MAP_ORDER_TO_QUEUE = {
  placed: 'waiting',
  in_kitchen: 'waiting',   // or 'called' if you want "called to counter"
  ready: 'called',
  served: 'done',
  cancelled: 'cancelled'
};
function orderToQueueStatus(orderStatus) {
  return STATUS_MAP_ORDER_TO_QUEUE[orderStatus] || 'waiting';
}
async function upsertQueueFromOrder(orderDoc) {
  if (!orderDoc) return;
  // only sync paid orders into the queue
  if (!orderDoc.paid) return;

  const qStatus = orderToQueueStatus(orderDoc.status);
  await QueueEntry.findOneAndUpdate(
    { orderId: orderDoc._id },
    {
      orderId: orderDoc._id,
      name: orderDoc.customerName,
      service: 'Order',
      status: qStatus
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
}
async function deleteQueueForOrder(orderId) {
  await QueueEntry.findOneAndDelete({ orderId });
}

// ======================= Queue Routes (unchanged behavior for now) =======================
app.post('/api/queue', async (req, res) => {
  try {
    const { name, service } = req.body;
    if (!name || !service) return res.status(400).json({ success: false, message: 'name and service are required' });
    const entry = await QueueEntry.create({ name, service });
    return res.status(201).json({ success: true, data: entry });
  } catch (err) {
    console.error('[QuickQueue] Failed to save queue entry:', err.message);
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

/* ===== UPDATED: populate linked order and include a lightweight `order` block ===== */
app.get('/api/queue', async (req, res) => {
  try {
    const items = await QueueEntry.find()
      .sort({ createdAt: -1 })
      .limit(100)
      .populate({
        path: 'orderId',
        select: 'orderType tableNumber trackingCode etaMinutes expectedReadyAt readyAt status paid'
      })
      .lean();

    const data = items.map(i => {
      const base = {
        _id: i._id,
        name: i.name,
        service: i.service,
        status: i.status,
        createdAt: i.createdAt,
        updatedAt: i.updatedAt,
      };

      if (i.orderId) {
        base.orderId = i.orderId._id; // keep original reference
        base.order = {
          id: i.orderId._id,
          orderType: i.orderId.orderType,
          tableNumber: i.orderId.tableNumber,
          trackingCode: i.orderId.trackingCode,
          etaMinutes: i.orderId.etaMinutes,
          expectedReadyAt: i.orderId.expectedReadyAt,
          readyAt: i.orderId.readyAt,
          paid: i.orderId.paid,
          status: i.orderId.status
        };
      }
      return base;
    });

    res.json({ success: true, count: data.length, data });
  } catch (err) {
    console.error('[QuickQueue] Failed to fetch queue entries:', err.message);
    res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

app.patch('/api/queue/:id/status', async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    const allowed = ['waiting', 'called', 'done', 'cancelled'];
    if (!allowed.includes(status)) return res.status(400).json({ success: false, message: `status must be one of: ${allowed.join(', ')}` });
    const updated = await QueueEntry.findByIdAndUpdate(id, { status }, { new: true, runValidators: true });
    if (!updated) return res.status(404).json({ success: false, message: 'Queue entry not found' });
    return res.json({ success: true, data: updated });
  } catch (err) {
    console.error('[QuickQueue] Failed to update status:', err.message);
    return res.status(400).json({ success: false, message: 'Invalid ID or request' });
  }
});

app.delete('/api/queue/:id', async (req, res) => {
  try {
    const deleted = await QueueEntry.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ success: false, message: 'Queue entry not found' });
    return res.json({ success: true, message: 'Queue entry deleted successfully' });
  } catch (err) {
    console.error('[QuickQueue] Failed to delete queue entry:', err.message);
    return res.status(400).json({ success: false, message: 'Invalid ID or request' });
  }
});

// ======================= Orders Routes (with payment gate + ETA support) =======================

// Normalize items from frontend:
function normalizeItems(items) {
  if (!Array.isArray(items)) return [];
  return items
    .map(it => {
      if (typeof it === 'string') {
        const name = it.trim();
        return name ? { name, qty: 1 } : null;
      }
      if (it && typeof it === 'object') {
        const name = (it.name || '').toString().trim();
        const qtyRaw = it.qty ?? it.quantity ?? 1;
        const qty = Math.max(1, parseInt(qtyRaw, 10) || 1);
        return name ? { name, qty } : null;
      }
      return null;
    })
    .filter(Boolean);
}

const ALLOWED_MODEL_STATUSES = ['placed', 'in_kitchen', 'ready', 'served', 'cancelled'];

/* ===== NEW: legal transition guard ===== */
const ALLOWED_TRANSITIONS = {
  placed:      new Set(['in_kitchen', 'ready', 'cancelled']),
  in_kitchen:  new Set(['ready', 'cancelled']),
  ready:       new Set(['served', 'cancelled']),
  served:      new Set([]),
  cancelled:   new Set([])
};
function canTransition(from, to) {
  if (!from || !to) return false;
  const set = ALLOWED_TRANSITIONS[from];
  return !!set && set.has(to);
}

app.post('/api/orders', async (req, res) => {
  try {
    const { customerName, tableNumber, orderType, items, notes } = req.body;
    if (!customerName) {
      return res.status(400).json({ success: false, message: 'customerName is required' });
    }
    const normItems = normalizeItems(items);
    if (normItems.length === 0) {
      return res.status(400).json({ success: false, message: 'At least one item is required' });
    }

    // create unpaid order; do NOT sync to queue yet
    const order = await Order.create({
      customerName,
      tableNumber,
      orderType: orderType === 'dine-in' ? 'dine-in' : 'takeout',
      items: normItems,
      paid: false,
      notes
    });

    const obj = order.toObject();
    return res.status(201).json({
      success: true,
      data: { id: order._id.toString(), trackingCode: obj.trackingCode, ...obj }
    });
  } catch (err) {
    console.error('[Orders] create error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create order' });
  }
});

app.get('/api/orders', async (_req, res) => {
  try {
    const orders = await Order.find().sort({ createdAt: -1 }).lean();
    return res.json({ success: true, count: orders.length, data: orders });
  } catch (err) {
    console.error('[Orders] list error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch orders' });
  }
});

// === Helper: build the public tracking payload (reused by REST + SSE)
function buildPublicTrack(order) {
  return {
    trackingCode: order.trackingCode,
    status: order.status,
    queueStatus: orderToQueueStatus(order.status),
    orderType: order.orderType,
    tableNumber: order.orderType === 'dine-in' ? order.tableNumber : undefined,
    etaMinutes: order.etaMinutes ?? null,
    expectedReadyAt: order.expectedReadyAt || null,
    readyAt: order.readyAt || null,
    paid: !!order.paid,
    receiptPdf: order.paid ? `/api/orders/${order._id}/receipt.pdf` : null,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    // ---- NEW FIELD exposed to customer track page ----
    customerName: order.customerName
  };
}

/* ==================== SSE: live updates for tracking ==================== */
// In-memory subscriber list per trackingCode
const sseClients = new Map(); // Map<trackingCode, Set<res>>

function sseSend(res, data) {
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function sseBroadcast(orderDoc) {
  const code = (orderDoc?.trackingCode || '').toUpperCase();
  if (!code) return;
  const subs = sseClients.get(code);
  if (!subs || subs.size === 0) return;
  const payload = { success: true, data: buildPublicTrack(orderDoc) };
  subs.forEach(res => sseSend(res, payload));
}

// SSE endpoint the customer page will connect to
app.get('/api/track/:code/stream', async (req, res) => {
  try {
    const code = (req.params.code || '').trim().toUpperCase();
    if (!code) return res.status(400).end();

    // Standard SSE headers
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no' // for proxies
    });
    res.flushHeaders();

    // Register subscriber
    if (!sseClients.has(code)) sseClients.set(code, new Set());
    const bucket = sseClients.get(code);
    bucket.add(res);

    // Heartbeat (keeps the connection open through proxies)
    const ping = setInterval(() => res.write(':\n\n'), 30000);

    // Send current snapshot immediately (if any)
    const order = await Order.findOne({ trackingCode: code }).lean();
    if (order) sseSend(res, { success: true, data: buildPublicTrack(order) });
    else sseSend(res, { success: false, message: 'Not found' });

    // Cleanup
    req.on('close', () => {
      clearInterval(ping);
      bucket.delete(res);
      if (bucket.size === 0) sseClients.delete(code);
      try { res.end(); } catch {}
    });
  } catch (e) {
    console.error('[SSE] stream error:', e);
    try { res.end(); } catch {}
  }
});
/* ================== End SSE ================== */

// mark paid and push to queue
app.post('/api/orders/:id/pay', async (req, res) => {
  try {
    const { id } = req.params;

    const order = await Order.findByIdAndUpdate(
      id,
      { paid: true, status: 'placed' }, // ensure status correct on payment
      { new: true }
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    await upsertQueueFromOrder(order); // now it will be visible in queue

    // === SSE: notify listeners
    sseBroadcast(order);

    return res.json({ success: true, data: order });
  } catch (err) {
    console.error('[Orders] pay error:', err);
    return res.status(400).json({ success: false, message: 'Invalid ID or request' });
  }
});

// UPDATED: support readyInMinutes (ETA), stamp readyAt when 'ready', and ENFORCE transitions
app.patch('/api/orders/:id/status', async (req, res) => {
  try {
    const { status, readyInMinutes } = req.body;

    if (status && !ALLOWED_MODEL_STATUSES.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `status must be one of: ${ALLOWED_MODEL_STATUSES.join(', ')}`
      });
    }

    const id = req.params.id;

    // fetch current to validate transitions
    const current = await Order.findById(id).lean();
    if (!current) return res.status(404).json({ success: false, message: 'Order not found' });

    const $set = {};
    const $unset = {};

    // If kitchen provides an ETA, set expectedReadyAt and move to in_kitchen by default
    if (Number.isFinite(readyInMinutes) && readyInMinutes > 0) {
      const mins = Math.floor(readyInMinutes);
      $set.etaMinutes = mins;
      $set.expectedReadyAt = new Date(Date.now() + mins * 60 * 1000);
      if (!status) $set.status = 'in_kitchen'; // implied move
    }

    // Explicit status change with guard
    if (status) {
      if (!canTransition(current.status, status)) {
        return res.status(400).json({
          success: false,
          message: `Illegal transition: ${current.status} → ${status}`
        });
      }
      $set.status = status;

      // when becoming ready: stamp readyAt and clear ETA
      if (status === 'ready') {
        $set.readyAt = new Date();
        $unset.etaMinutes = '';
        $unset.expectedReadyAt = '';
      }
    }

    const updateDoc = {};
    if (Object.keys($set).length)   updateDoc.$set = $set;
    if (Object.keys($unset).length) updateDoc.$unset = $unset;

    const updated = await Order.findByIdAndUpdate(id, updateDoc, {
      new: true,
      runValidators: true
    });
    if (!updated) return res.status(404).json({ success: false, message: 'Order not found' });

    // Keep Queue in sync (no-op if unpaid)
    await upsertQueueFromOrder(updated);

    // === SSE: notify listeners
    sseBroadcast(updated);

    return res.json({ success: true, data: updated });
  } catch (err) {
    console.error('[Orders] update status error:', err);
    return res.status(400).json({ success: false, message: 'Invalid ID or request' });
  }
});

app.delete('/api/orders/:id', async (req, res) => {
  try {
    const deleted = await Order.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ success: false, message: 'Order not found' });

    await deleteQueueForOrder(req.params.id); // remove from queue if it was there

    // === SSE: broadcast a terminal state (cancelled) if needed
    try {
      deleted.status = 'cancelled';
      sseBroadcast(deleted);
    } catch {}

    return res.json({ success: true, message: 'Order deleted successfully' });
  } catch (err) {
    console.error('[Orders] delete error:', err);
    return res.status(400).json({ success: false, message: 'Invalid ID or request' });
  }
});

/* ======================= Receipt Preview API (NEW) ======================= */
/* Configurable price map and tax rate for quick receipts. */
const DEFAULT_MENU_PRICE_MAP = {
  burger: 7.5,
  pizza: 12,
  fries: 3.5,
  cola: 2.5,
  soda: 2.5,
  dosa: 6.0,
  sprite: 2.5
};
let MENU_PRICE_MAP = DEFAULT_MENU_PRICE_MAP;
try {
  if (process.env.MENU_PRICES_JSON) {
    MENU_PRICE_MAP = JSON.parse(process.env.MENU_PRICES_JSON);
    console.log('[Receipt] Loaded MENU_PRICES_JSON from env');
  }
} catch (e) {
  console.warn('[Receipt] Failed to parse MENU_PRICES_JSON, using defaults:', e.message);
}
const TAX_RATE = Number.isFinite(+process.env.TAX_RATE) ? +process.env.TAX_RATE : 0.09; // 9% default

function computeReceipt(orderDoc) {
  const currency = 'USD';
  const lines = [];
  let subtotal = 0;

  for (const it of orderDoc.items || []) {
    const key = (it.name || '').toString().trim().toLowerCase();
    const unit = Number(MENU_PRICE_MAP[key] || 0);
    const qty = Math.max(1, parseInt(it.qty, 10) || 1);
    const lineTotal = +(unit * qty).toFixed(2);
    subtotal = +(subtotal + lineTotal).toFixed(2);
    lines.push({
      name: it.name,
      qty,
      unitPrice: unit,
      lineTotal
    });
  }

  const tax = +(subtotal * TAX_RATE).toFixed(2);
  const total = +(subtotal + tax).toFixed(2);

  return {
    orderId: orderDoc._id,
    customerName: orderDoc.customerName,
    orderType: orderDoc.orderType,
    tableNumber: orderDoc.tableNumber,
    paid: !!orderDoc.paid,
    status: orderDoc.status,
    trackingCode: orderDoc.trackingCode,
    currency,
    taxRate: TAX_RATE,
    lines,
    subtotal,
    tax,
    total,
    createdAt: orderDoc.createdAt,
    updatedAt: orderDoc.updatedAt
  };
}

app.get('/api/orders/:id/receipt', async (req, res) => {
  try {
    const order = await Order.findById(req.params.id).lean();
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    const receipt = computeReceipt(order);
    return res.json({ success: true, data: receipt });
  } catch (err) {
    console.error('[Receipt] preview error:', err);
    return res.status(400).json({ success: false, message: 'Invalid ID or request' });
  }
});
/* ===================== End Receipt Preview API (NEW) ===================== */

/* ======================= Checkout API (NEW) ======================= */
/* Finalize & save receipt snapshot; mark order paid; queue it (if not cancelled). */
app.post('/api/orders/:id/checkout', async (req, res) => {
  try {
    const id = req.params.id;
    const order = await Order.findById(id);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    if (order.status === 'cancelled') {
      return res.status(400).json({ success: false, message: 'Cannot checkout a cancelled order' });
    }

    // Idempotent: if already paid with a saved receipt, return it
    if (order.paid && order.receipt) {
      // === SSE: notify listeners (in case page was open)
      sseBroadcast(order);
      return res.json({ success: true, data: { orderId: order._id, receipt: order.receipt } });
    }

    // Compute snapshot from current items & price map
    const snapshot = computeReceipt(order);
    snapshot.finalizedAt = new Date();

    // Save on order (do not force a status jump here; keep whatever stage it's in)
    order.receipt = snapshot;
    order.paid = true;
    await order.save();

    // Ensure it appears in the queue now that it's paid
    await upsertQueueFromOrder(order);

    // === SSE: notify listeners
    sseBroadcast(order);

    return res.json({
      success: true,
      data: {
        orderId: order._id,
        receipt: order.receipt
      }
    });
  } catch (err) {
    console.error('[Checkout] error:', err);
    return res.status(400).json({ success: false, message: 'Failed to checkout order' });
  }
});
/* ===================== End Checkout API (NEW) ===================== */

/* ======================= Receipt PDF API — Polished Layout ======================= */
function fmtMoney(n, currency = 'USD') {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(n || 0);
}
function dataURLtoBuffer(dataUrl) {
  const base64 = (dataUrl || '').split(',')[1] || '';
  return Buffer.from(base64, 'base64');
}

app.get('/api/orders/:id/receipt.pdf', async (req, res) => {
  try {
    const order = await Order.findById(req.params.id).lean();
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const snapshot = order.receipt || computeReceipt(order);
    const filename = `receipt-${order.trackingCode || order._id}.pdf`;

    const baseUrl = (process.env.TRACK_BASE_URL || 'http://localhost:4200').replace(/\/$/, '');
    const trackUrl = order.trackingCode ? `${baseUrl}/track/${order.trackingCode}` : null;
    let qrBuf = null;
    if (trackUrl) {
      const dataUrl = await QRCode.toDataURL(trackUrl, { margin: 1, width: 220 });
      qrBuf = dataURLtoBuffer(dataUrl);
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);

    const doc = new PDFDocument({ size: 'A4', margin: 50 });
    const left = doc.page.margins.left;
    const right = doc.page.width - doc.page.margins.right;
    const contentWidth = right - left;
    const gutter = 16;

    // Stable column widths
    const colItem  = Math.round(contentWidth * 0.52);
    const colQty   = 50;
    const colPrice = 90;
    const colTotal = 90;

    doc.pipe(res);

    // Title
    doc.fontSize(18).font('Helvetica-Bold')
      .text('QuickQueue Receipt', left, 40, { width: contentWidth, align: 'center' })
      .moveDown(0.5);

    // Header: left meta + right QR
    const headerTop = 70;
    const qrBoxW = 150, qrBoxH = 150;
    const qrBoxX = right - qrBoxW;
    const qrBoxY = headerTop;

    // Left meta
    doc.font('Helvetica').fontSize(10);
    const metaX = left;
    const metaW = contentWidth - qrBoxW - gutter;
    let cursorY = headerTop;

    const metaLines = [
      `Order ID: ${order._id}`,
      `Tracking: ${order.trackingCode || '-'}`,
      `Date: ${new Date(snapshot.finalizedAt || order.createdAt).toLocaleString()}`,
      `Customer: ${order.customerName}`,
      `Type: ${order.orderType}${order.tableNumber ? ` • Table: ${order.tableNumber}` : ''}`,
      `Status: ${order.status} • Paid: ${order.paid ? 'Yes' : 'No'}`
    ];
    metaLines.forEach(line => {
      doc.text(line, metaX, cursorY, { width: metaW, align: 'left' });
      cursorY += 16;
    });

    // Right QR box
    if (qrBuf) {
      doc.save()
        .roundedRect(qrBoxX, qrBoxY, qrBoxW, qrBoxH, 8)
        .lineWidth(0.5).stroke('#cccccc').restore();

      const qrImgSize = 120;
      const qrImgX = qrBoxX + (qrBoxW - qrImgSize) / 2;
      const qrImgY = qrBoxY + 10;
      doc.image(qrBuf, qrImgX, qrImgY, { width: qrImgSize, height: qrImgSize });

      doc.fontSize(8).fillColor('#333')
        .text(trackUrl, qrBoxX + 8, qrImgY + qrImgSize + 8, { width: qrBoxW - 16, align: 'center' })
        .fillColor('black');
    }

    const headerBottom = Math.max(cursorY, qrBoxY + qrBoxH);
    let y = headerBottom + 18;

    // Table header band
    doc.font('Helvetica-Bold').fontSize(10);
    const thH = 20;
    doc.save().rect(left, y, contentWidth, thH).fill('#f3f4f6').restore();
    doc.text('Item',  left + 8, y + 5, { width: colItem - 8 });
    doc.text('Qty',   left + colItem, y + 5, { width: colQty, align: 'right' });
    doc.text('Price', left + colItem + colQty, y + 5, { width: colPrice, align: 'right' });
    doc.text('Total', left + colItem + colQty + colPrice, y + 5, { width: colTotal, align: 'right' });
    y += thH;

    // Divider
    doc.moveTo(left, y).lineTo(right, y).strokeColor('#e5e7eb').lineWidth(0.8).stroke();

    // Body (zebra rows)
    doc.font('Helvetica').fontSize(10);
    const rowH = 20;
    let zebra = false;
    (snapshot.lines || []).forEach((ln) => {
      zebra = !zebra;
      if (zebra) {
        doc.save().rect(left, y, contentWidth, rowH).fill('#fcfcfd').restore();
      }

      // Truncate overly long item names nicely
      const itemName = (ln.name || '').toString();
      doc.text(itemName, left + 8, y + 5, { width: colItem - 8, height: rowH - 8, ellipsis: true });
      doc.text(String(ln.qty), left + colItem, y + 5, { width: colQty, align: 'right' });
      doc.text(fmtMoney(ln.unitPrice, snapshot.currency), left + colItem + colQty, y + 5, { width: colPrice, align: 'right' });
      doc.text(fmtMoney(ln.lineTotal, snapshot.currency), left + colItem + colQty + colPrice, y + 5, { width: colTotal, align: 'right' });

      y += rowH;
    });

    // Bottom rule
    doc.moveTo(left, y).lineTo(right, y).strokeColor('#e5e7eb').lineWidth(0.8).stroke();
    y += 8;

    // Totals box (right aligned)
    const totalsW = colPrice + colTotal + 10;
    const totalsX = right - totalsW;
    const lineGap = 18;
    const boxH = lineGap * 3 + 16;

    doc.save().roundedRect(totalsX - 8, y - 6, totalsW + 16, boxH, 8).fill('#fafafa').restore();
    doc.font('Helvetica').fontSize(10);

    doc.text('Subtotal:', totalsX, y, { width: colPrice, align: 'right' });
    doc.text(fmtMoney(snapshot.subtotal, snapshot.currency), totalsX + colPrice, y, { width: colTotal, align: 'right' });
    y += lineGap;

    doc.text(`Tax (${Math.round((snapshot.taxRate || 0) * 100)}%):`, totalsX, y, { width: colPrice, align: 'right' });
    doc.text(fmtMoney(snapshot.tax, snapshot.currency), totalsX + colPrice, y, { width: colTotal, align: 'right' });
    y += lineGap;

    doc.font('Helvetica-Bold');
    doc.text('Total:', totalsX, y, { width: colPrice, align: 'right' });
    doc.text(fmtMoney(snapshot.total, snapshot.currency), totalsX + colPrice, y, { width: colTotal, align: 'right' });
    doc.font('Helvetica');
    y += 24;

    // Footer
    y += 10;
    doc.fontSize(10).fillColor('#6b7280')
      .text('Thank you! Scan the QR or visit the URL to track your order.', left, y, { width: contentWidth, align: 'center' })
      .fillColor('black');

    doc.end();
  } catch (err) {
    console.error('[Receipt PDF] error:', err);
    try {
      return res.status(400).json({ success: false, message: 'Failed to generate receipt PDF' });
    } catch (_) {
      res.end();
    }
  }
});
/* ===================== End Receipt PDF API — Polished Layout ===================== */

/* ======================= Public Tracking API (NEW) ======================= */
/* Lookup by trackingCode for QR/customer polling (no PII, safe subset). */
app.get('/api/track/:code', async (req, res) => {
  try {
    const code = (req.params.code || '').trim().toUpperCase();
    if (!code) return res.status(400).json({ success: false, message: 'tracking code required' });

    const order = await Order.findOne({ trackingCode: code }).lean();
    if (!order) return res.status(404).json({ success: false, message: 'Not found' });

    const data = buildPublicTrack(order);
    return res.json({ success: true, data });
  } catch (err) {
    console.error('[Track] error:', err);
    return res.status(400).json({ success: false, message: 'Invalid request' });
  }
});
/* ===================== End Public Tracking API (NEW) ===================== */

// ----- Start Server -----
const server = app.listen(port, () => {
  console.log(`[QuickQueue] Server is running on http://localhost:${port}`);
});
server.on('error', (err) => console.error('[QuickQueue] Failed to start server:', err.code || err.message, err));