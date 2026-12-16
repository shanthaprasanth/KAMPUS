const express = require('express');
const db = require('../db');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

function money(n) { return Math.round((Number(n) + Number.EPSILON) * 100) / 100; }

function computeFeeStatusForUser(userId) {
  const row = db.prepare(
    `SELECT
       COALESCE(SUM(a.total_amount), 0) AS total,
       COALESCE(SUM((SELECT COALESCE(SUM(p.amount), 0) FROM fee_payments p WHERE p.assignment_id = a.id AND p.status = 'paid')), 0) AS paid
     FROM fee_assignments a WHERE a.user_id = ?`
  ).get(userId);
  const total = Number(row && row.total) || 0;
  const paid = Number(row && row.paid) || 0;
  const balance = Math.max(0, money(total - paid));
  if (total <= 0) return 'No dues';
  if (balance <= 0) return 'Paid';
  if (paid > 0) return 'Partial';
  return 'Pending';
}

router.get('/status', requireAuth, (req, res) => {
  let status = db
    .prepare('SELECT * FROM student_status WHERE user_id = ?')
    .get(req.user.id);

  if (!status) {
    status = {
      user_id: req.user.id,
      attendance_pct: 0,
      fee_status: computeFeeStatusForUser(req.user.id),
      library_books_due: 0
    };
  } else {
    // Derive fee status from actual assignments/payments to avoid stale/incorrect values.
    status = { ...status, fee_status: computeFeeStatusForUser(req.user.id) };
  }

  // Keep legacy table in sync.
  db.prepare(
    'INSERT INTO student_status (user_id, attendance_pct, fee_status, library_books_due) VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET fee_status = excluded.fee_status'
  ).run(req.user.id, Number(status.attendance_pct) || 0, status.fee_status, Number(status.library_books_due) || 0);

  res.json({ status });
});

module.exports = router;
