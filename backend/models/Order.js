// backend/models/Order.js
const mongoose = require('mongoose');

function generateTrackingCode(len = 7) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
  let out = '';
  for (let i = 0; i < len; i++) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return out;
}

const OrderItemSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    qty:  { type: Number, required: true, min: 1, default: 1 }
  },
  { _id: false }
);

/* === NEW: Receipt snapshot schemas (saved at checkout) === */
const ReceiptLineSchema = new mongoose.Schema(
  {
    name:       { type: String, required: true, trim: true },
    qty:        { type: Number, required: true, min: 1 },
    unitPrice:  { type: Number, required: true, min: 0 },
    lineTotal:  { type: Number, required: true, min: 0 }
  },
  { _id: false }
);

const ReceiptSchema = new mongoose.Schema(
  {
    currency:   { type: String, default: 'USD' },
    taxRate:    { type: Number, default: 0 },           // e.g., 0.09 for 9%
    lines:      { type: [ReceiptLineSchema], default: [] },
    subtotal:   { type: Number, min: 0 },
    tax:        { type: Number, min: 0 },
    total:      { type: Number, min: 0 },
    finalizedAt:{ type: Date }                           // when snapshot was created
  },
  { _id: false }
);

const OrderSchema = new mongoose.Schema(
  {
    customerName: { type: String, required: true, trim: true },
    tableNumber:  { type: String, trim: true }, // optional
    orderType:    { type: String, enum: ['dine-in', 'takeout'], default: 'takeout' },
    items:        { type: [OrderItemSchema], required: true, default: [] },

    status: {
      type: String,
      enum: ['placed', 'in_kitchen', 'ready', 'served', 'cancelled'],
      default: 'placed'
    },

    paid: { type: Boolean, default: false },

    trackingCode: { type: String, unique: true, index: true }, // used for QR tracking
    notes:        { type: String, trim: true },

    // Kitchen ETA + timestamps
    etaMinutes:       { type: Number, min: 1, default: undefined }, // “ready in N minutes”
    expectedReadyAt:  { type: Date, default: undefined },           // Date.now() + eta
    readyAt:          { type: Date, default: undefined },           // when actually marked ready

    /* === NEW: persisted receipt snapshot (filled by checkout) === */
    receipt:          { type: ReceiptSchema, default: undefined }
  },
  { timestamps: true }
);

// Ensure trackingCode exists on create
OrderSchema.pre('validate', function (next) {
  if (!this.trackingCode) {
    this.trackingCode = generateTrackingCode();
  }
  next();
});

module.exports = mongoose.model('Order', OrderSchema);