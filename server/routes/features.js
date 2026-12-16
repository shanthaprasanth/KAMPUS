const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const QRCode = require('qrcode');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const attendance = require('../lib/attendance');

const router = express.Router();

function nowIso() { return new Date().toISOString(); }
function money(n) { return Math.round((Number(n) + Number.EPSILON) * 100) / 100; }
function toPaise(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n)) return NaN;
  return Math.round((n + Number.EPSILON) * 100);
}
function fromPaise(paise) { return money((Number(paise) || 0) / 100); }
function parseAmount(v) {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v).trim();
  if (!/^[0-9]+(\.[0-9]{1,2})?$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  const paise = toPaise(n);
  if (!Number.isInteger(paise) || paise < 0) return null;
  return fromPaise(paise);
}
function makeReceiptNo(paymentId) {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `KMP-${y}${m}${day}-${String(paymentId).padStart(6, '0')}`;
}
function normalizePaiseAmount(v) {
  const p = toPaise(v);
  return Number.isInteger(p) ? p : NaN;
}

function getAssignment(assignmentId) {
  return db.prepare('SELECT * FROM fee_assignments WHERE id = ?').get(assignmentId);
}
function getPayment(paymentId) {
  return db.prepare('SELECT * FROM fee_payments WHERE id = ?').get(paymentId);
}

function assignmentSummary(assignmentId, forUserId) {
  const a = db.prepare('SELECT * FROM fee_assignments WHERE id = ?').get(assignmentId);
  if (!a) return null;
  if (forUserId && a.user_id !== forUserId) return 'forbidden';
  const paidRow = db.prepare(
    "SELECT COALESCE(SUM(amount), 0) AS paid FROM fee_payments WHERE assignment_id = ? AND status = 'paid'"
  ).get(assignmentId);
  const totalPaise = toPaise(a.total_amount);
  const paidPaise = toPaise(paidRow.paid || 0);
  const balancePaise = Math.max(0, totalPaise - paidPaise);
  return {
    id: a.id,
    userId: a.user_id,
    title: a.title,
    totalAmount: fromPaise(totalPaise),
    amountPaid: fromPaise(paidPaise),
    balance: fromPaise(balancePaise),
    dueDate: a.due_date,
    createdAt: a.created_at,
    status: balancePaise <= 0 ? 'paid' : (paidPaise > 0 ? 'partial' : 'pending')
  };
}

function getPaidPaise(assignmentId, excludePaymentId = null) {
  if (excludePaymentId) {
    const row = db.prepare("SELECT COALESCE(SUM(amount),0) AS paid FROM fee_payments WHERE assignment_id = ? AND status = 'paid' AND id <> ?").get(assignmentId, excludePaymentId);
    return toPaise(row.paid || 0);
  }
  const row = db.prepare("SELECT COALESCE(SUM(amount),0) AS paid FROM fee_payments WHERE assignment_id = ? AND status = 'paid'").get(assignmentId);
  return toPaise(row.paid || 0);
}

function getAssignmentBalancePaise(assignmentId, excludePaymentId = null) {
  const a = getAssignment(assignmentId);
  if (!a) return null;
  const totalPaise = toPaise(a.total_amount);
  const paidPaise = getPaidPaise(assignmentId, excludePaymentId);
  return Math.max(0, totalPaise - paidPaise);
}

function isMockPaymentsEnabled() {
  // Mock/demo payments are for development only. Explicitly allow with ALLOW_MOCK_PAYMENTS=true.
  if (process.env.ALLOW_MOCK_PAYMENTS === 'true') return true;
  if (process.env.ALLOW_MOCK_PAYMENTS === 'false') return false;
  return (process.env.NODE_ENV || 'development') !== 'production';
}

function auditLog(actorUserId, action, entityType, entityId, details) {
  try {
    db.prepare(
      `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, details_json, created_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))`
    ).run(actorUserId || null, action, entityType, String(entityId || ''), JSON.stringify(details || {}));
  } catch (e) {
    // Never block the main flow because of audit logging, but surface in server logs.
    console.error('Audit log failed:', e.message);
  }
}

function getSetting(key, fallback = null) {
  try {
    const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key);
    if (!row) return fallback;
    return JSON.parse(row.value);
  } catch { return fallback; }
}

function setSetting(key, value, updatedBy) {
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`
  ).run(key, JSON.stringify(value), updatedBy || null);
}

function notify(userId, title, body, kind = 'info') {
  db.prepare('INSERT INTO notifications (user_id, title, body, kind) VALUES (?, ?, ?, ?)').run(userId, title, body, kind);
}

function getOrCreateIdentityToken(userId) {
  const existing = db.prepare(
    "SELECT * FROM student_identity_tokens WHERE user_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1"
  ).get(userId);
  if (existing) return existing;
  return issueIdentityToken(userId, null);
}

function issueIdentityToken(userId, rotatedBy) {
  const jti = crypto.randomUUID();
  const token = jwt.sign(
    { uid: userId, jti, purpose: 'student_identity' },
    process.env.QR_SECRET,
    { expiresIn: '365d' }
  );
  const result = db.transaction(() => {
    db.prepare(
      "UPDATE student_identity_tokens SET status = 'replaced', revoked_at = datetime('now') WHERE user_id = ? AND status = 'active'"
    ).run(userId);
    const info = db.prepare(
      'INSERT INTO student_identity_tokens (user_id, token_jti, token_value, status) VALUES (?, ?, ?, ?)' 
    ).run(userId, jti, token, 'active');
    return info.lastInsertRowid;
  })();
  if (rotatedBy) notify(userId, 'Digital ID updated', 'Your campus ID QR code was regenerated. Please use the latest code.', 'identity');
  return db.prepare('SELECT * FROM student_identity_tokens WHERE id = ?').get(result);
}

function revokeIdentityToken(userId) {
  db.prepare(
    "UPDATE student_identity_tokens SET status = 'revoked', revoked_at = datetime('now') WHERE user_id = ? AND status = 'active'"
  ).run(userId);
  notify(userId, 'Digital ID revoked', 'Your campus ID QR code was revoked by administration.', 'identity');
}

function safeUserPublic(u) {
  if (!u) return null;
  return { id: u.id, name: u.name, email: u.email, role: u.role, studentId: u.student_id || null };
}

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
  if (total <= 0) return { status: 'No dues', total, paid: money(paid), balance };
  if (balance <= 0) return { status: 'Paid', total: money(total), paid: money(paid), balance: 0 };
  if (paid > 0) return { status: 'Partial', total: money(total), paid: money(paid), balance };
  return { status: 'Pending', total: money(total), paid: 0, balance: money(total) };
}

// -------------------- STUDENT PROFILE / STATUS --------------------
router.get('/student/me', requireAuth, (req, res) => {
  const user = db.prepare('SELECT id, name, email, role, student_id, created_at FROM users WHERE id = ?').get(req.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  const status = db.prepare('SELECT * FROM student_status WHERE user_id = ?').get(req.user.id) || {
    user_id: req.user.id, attendance_pct: 0, fee_status: 'Unknown', library_books_due: 0
  };
  // Always derive fee status from actual fee assignments/payments (source of truth).
  const fee = computeFeeStatusForUser(req.user.id);
  status.fee_status = fee.status;
  // Keep legacy table in sync so other legacy readers stay consistent.
  db.prepare('INSERT INTO student_status (user_id, attendance_pct, fee_status, library_books_due) VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET fee_status = excluded.fee_status')
    .run(req.user.id, Number(status.attendance_pct) || 0, fee.status, Number(status.library_books_due) || 0);

  const parents = db.prepare(
    'SELECT id, name, relation, phone, email, is_primary, created_at FROM parent_contacts WHERE user_id = ? ORDER BY is_primary DESC, id DESC'
  ).all(req.user.id);
  const unread = db.prepare('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND is_read = 0').get(req.user.id).c;
  const latestGate = db.prepare(
    "SELECT * FROM attendance_logs WHERE user_id = ? AND kind = 'gate' ORDER BY recorded_at DESC, id DESC LIMIT 1"
  ).get(req.user.id);
  res.json({
    profile: {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      studentId: user.student_id || null,
      createdAt: user.created_at
    },
    status,
    feeSummary: { totalAssigned: fee.total, totalPaid: fee.paid, outstandingBalance: fee.balance, status: fee.status },
    parents,
    unreadNotifications: unread,
    latestGate
  });
});

// Update own basic profile (safe fields only)
router.patch('/student/me', requireAuth, (req, res) => {
  const name = String(req.body.name || '').trim();
  const studentId = String(req.body.studentId || '').trim();
  if (!name || name.length > 80) return res.status(400).json({ error: 'Valid name is required (max 80 chars)' });
  if (studentId.length > 40 || (studentId && !/^[A-Za-z0-9/-]+$/.test(studentId))) {
    return res.status(400).json({ error: 'Student ID may contain letters, numbers, / and - only' });
  }
  db.prepare('UPDATE users SET name = ?, student_id = ? WHERE id = ?').run(name, studentId || null, req.user.id);
  const user = db.prepare('SELECT id, name, email, role, student_id FROM users WHERE id = ?').get(req.user.id);
  // issue a fresh token payload for convenience
  const token = jwt.sign({ id: user.id, name: user.name, email: user.email, role: user.role, studentId: user.student_id || null }, process.env.JWT_SECRET, { expiresIn: '12h' });
  res.json({ ok: true, user: { id: user.id, name: user.name, email: user.email, role: user.role, studentId: user.student_id || null }, token });
});

// -------------------- PARENT CONTACTS --------------------
router.get('/student/parents', requireAuth, (req, res) => {
  const rows = db.prepare('SELECT id, name, relation, phone, email, is_primary, created_at FROM parent_contacts WHERE user_id = ? ORDER BY is_primary DESC, id DESC').all(req.user.id);
  res.json({ parents: rows });
});

router.post('/student/parents', requireAuth, (req, res) => {
  const name = String(req.body.name || '').trim();
  const relation = String(req.body.relation || '').trim();
  const phone = String(req.body.phone || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  const isPrimary = req.body.isPrimary ? 1 : 0;
  if (!name) return res.status(400).json({ error: 'Parent/guardian name is required' });
  if (phone && !/^[0-9+()\- ]{7,20}$/.test(phone)) return res.status(400).json({ error: 'Invalid phone number' });
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Invalid email' });
  const info = db.transaction(() => {
    if (isPrimary) db.prepare('UPDATE parent_contacts SET is_primary = 0 WHERE user_id = ?').run(req.user.id);
    return db.prepare('INSERT INTO parent_contacts (user_id, name, relation, phone, email, is_primary) VALUES (?, ?, ?, ?, ?, ?)')
      .run(req.user.id, name, relation || null, phone || null, email || null, isPrimary);
  })();
  res.status(201).json({ ok: true, id: info.lastInsertRowid });
});

router.delete('/student/parents/:id', requireAuth, (req, res) => {
  const r = db.prepare('DELETE FROM parent_contacts WHERE id = ? AND user_id = ?').run(req.params.id, req.user.id);
  if (!r.changes) return res.status(404).json({ error: 'Contact not found' });
  res.json({ ok: true });
});

// -------------------- NOTIFICATIONS --------------------
router.get('/student/notifications', requireAuth, (req, res) => {
  const items = db.prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY is_read ASC, id DESC LIMIT 100').all(req.user.id);
  res.json({ items });
});
router.post('/student/notifications/read-all', requireAuth, (req, res) => {
  db.prepare("UPDATE notifications SET is_read = 1 WHERE user_id = ? AND is_read = 0").run(req.user.id);
  res.json({ ok: true });
});

// -------------------- DIGITAL IDENTITY --------------------
router.get('/student/id-card', requireAuth, async (req, res, next) => {
  try {
    const user = db.prepare('SELECT id, name, email, role, student_id, created_at FROM users WHERE id = ?').get(req.user.id);
    if (!user) return res.status(404).json({ error: 'User not found' });
    const tok = getOrCreateIdentityToken(user.id);
    // Smaller on-card QR (still high error correction for reliable scanning).
    const qrDataUrl = await QRCode.toDataURL(tok.token_value, { errorCorrectionLevel: 'M', margin: 1, width: 168 });
    const card = {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      studentId: user.student_id || null,
      createdAt: user.created_at
    };
    // Stable, non-sensitive barcode value (prefers real student ID).
    const barcodeValue = card.studentId || `KMP-${String(user.id).padStart(6, '0')}`;
    res.json({
      card,
      qrDataUrl,
      barcode: { format: 'CODE128', value: barcodeValue },
      token: { jti: tok.token_jti, status: tok.status, issuedAt: tok.issued_at }
    });
  } catch (e) { next(e); }
});

router.post('/student/id-card/regenerate', requireAuth, (req, res) => {
  const tok = issueIdentityToken(req.user.id, req.user.id);
  res.json({ ok: true, token: { jti: tok.token_jti, status: tok.status, issuedAt: tok.issued_at } });
});

// Staff/admin verifies/scans an identity QR token (does not expose private data beyond what staff needs)
router.post('/identity/verify', requireAuth, requireRole('staff', 'admin'), (req, res) => {
  const token = String(req.body.token || '');
  if (!token) return res.status(400).json({ error: 'token is required' });
  let payload;
  try {
    payload = jwt.verify(token, process.env.QR_SECRET);
  } catch (err) {
    return res.status(400).json({ ok: false, error: err.name === 'TokenExpiredError' ? 'ID QR code expired' : 'Invalid ID QR code' });
  }
  if (!payload || payload.purpose !== 'student_identity' || !Number.isInteger(payload.uid) || typeof payload.jti !== 'string') {
    return res.status(400).json({ ok: false, error: 'Invalid ID QR code' });
  }
  const row = db.prepare('SELECT * FROM student_identity_tokens WHERE token_jti = ? AND user_id = ?').get(payload.jti, payload.uid);
  if (!row || row.status !== 'active' || row.token_value !== token) {
    return res.status(409).json({ ok: false, error: 'This ID QR code is not active. Ask the student to use their latest ID.' });
  }
  const user = db.prepare('SELECT id, name, email, role, student_id, created_at FROM users WHERE id = ?').get(payload.uid);
  if (!user) return res.status(404).json({ ok: false, error: 'Student not found' });
  res.json({ ok: true, student: safeUserPublic(user), token: { jti: row.token_jti, issuedAt: row.issued_at, status: row.status } });
});

// Admin identity management
router.get('/admin/students', requireAuth, requireRole('admin', 'staff'), (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  let rows;
  if (q) {
    rows = db.prepare(
      `SELECT id, name, email, role, student_id, created_at FROM users
       WHERE role = 'student' AND (lower(name) LIKE ? OR lower(email) LIKE ? OR lower(COALESCE(student_id,'')) LIKE ?)
       ORDER BY id DESC LIMIT 100`
    ).all(`%${q}%`, `%${q}%`, `%${q}%`);
  } else {
    rows = db.prepare("SELECT id, name, email, role, student_id, created_at FROM users WHERE role = 'student' ORDER BY id DESC LIMIT 100").all();
  }
  res.json({ students: rows.map(safeUserPublic) });
});

router.post('/admin/identity/:userId/revoke', requireAuth, requireRole('admin'), (req, res) => {
  const user = db.prepare("SELECT id FROM users WHERE id = ? AND role = 'student'").get(req.params.userId);
  if (!user) return res.status(404).json({ error: 'Student not found' });
  revokeIdentityToken(user.id);
  res.json({ ok: true });
});
router.post('/admin/identity/:userId/regenerate', requireAuth, requireRole('admin'), (req, res) => {
  const user = db.prepare("SELECT id FROM users WHERE id = ? AND role = 'student'").get(req.params.userId);
  if (!user) return res.status(404).json({ error: 'Student not found' });
  const tok = issueIdentityToken(user.id, req.user.id);
  res.json({ ok: true, token: { jti: tok.token_jti, status: tok.status, issuedAt: tok.issued_at } });
});

module.exports = router;

// -------------------- ATTENDANCE --------------------
router.get('/student/attendance', requireAuth, (req, res) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const logs = db.prepare(
    `SELECT id, kind, direction, status, source, location, note, recorded_at
     FROM attendance_logs WHERE user_id = ? ORDER BY recorded_at DESC, id DESC LIMIT ?`
  ).all(req.user.id, limit);
  const gate = logs.filter(l => l.kind === 'gate');
  const classroom = logs.filter(l => l.kind === 'classroom');
  const status = db.prepare('SELECT * FROM student_status WHERE user_id = ?').get(req.user.id) || { attendance_pct: 0, fee_status: 'Unknown', library_books_due: 0 };
  const presentCount = classroom.filter(l => l.status === 'present').length;
  const totalClass = classroom.length;
  res.json({
    overview: {
      attendancePct: Number(status.attendance_pct) || 0,
      classroomRecords: totalClass,
      classroomPresent: presentCount,
      gateRecords: gate.length
    },
    logs,
    gate,
    classroom
  });
});

router.post('/attendance/scan', requireAuth, requireRole('staff', 'admin'), (req, res) => {
  const token = String(req.body.token || '');
  const kind = String(req.body.kind || 'gate');
  const direction = req.body.direction ? String(req.body.direction) : null;
  const location = String(req.body.location || '').trim().slice(0, 80) || null;
  const note = String(req.body.note || '').trim().slice(0, 200) || null;
  if (!token) return res.status(400).json({ error: 'token is required' });
  if (!['gate', 'classroom'].includes(kind)) return res.status(400).json({ error: 'kind must be gate or classroom' });
  if (kind === 'gate' && !['in', 'out'].includes(direction)) return res.status(400).json({ error: 'direction must be in or out for gate' });

  let payload;
  try { payload = jwt.verify(token, process.env.QR_SECRET); }
  catch (err) { return res.status(400).json({ error: err.name === 'TokenExpiredError' ? 'ID QR code expired' : 'Invalid ID QR code' }); }
  if (!payload || payload.purpose !== 'student_identity' || !Number.isInteger(payload.uid) || typeof payload.jti !== 'string') {
    return res.status(400).json({ error: 'Invalid ID QR code' });
  }
  const row = db.prepare('SELECT * FROM student_identity_tokens WHERE token_jti = ? AND user_id = ?').get(payload.jti, payload.uid);
  if (!row || row.status !== 'active' || row.token_value !== token) {
    return res.status(409).json({ error: 'This ID QR code is not active' });
  }
  const user = db.prepare('SELECT id, name, email, role, student_id FROM users WHERE id = ?').get(payload.uid);
  if (!user || user.role !== 'student') return res.status(404).json({ error: 'Student not found' });

  const info = db.prepare(
    `INSERT INTO attendance_logs (user_id, kind, direction, status, source, location, note, marked_by)
     VALUES (?, ?, ?, 'present', 'qr', ?, ?, ?)`
  ).run(user.id, kind, kind === 'gate' ? direction : null, location, note, req.user.id);

  // Keep a simple attendance percentage in sync for classroom scans.
  if (kind === 'classroom') {
    const total = db.prepare("SELECT COUNT(*) AS c FROM attendance_logs WHERE user_id = ? AND kind = 'classroom'").get(user.id).c;
    const present = db.prepare("SELECT COUNT(*) AS c FROM attendance_logs WHERE user_id = ? AND kind = 'classroom' AND status = 'present'").get(user.id).c;
    const pct = total ? Math.round((present / total) * 1000) / 10 : 0;
    db.prepare('INSERT INTO student_status (user_id, attendance_pct, fee_status, library_books_due) VALUES (?, ?, ?, 0) ON CONFLICT(user_id) DO UPDATE SET attendance_pct = excluded.attendance_pct')
      .run(user.id, pct, 'Unknown');
  }

  notify(user.id, kind === 'gate' ? `Gate ${direction === 'in' ? 'entry' : 'exit'} recorded` : 'Classroom attendance recorded',
    kind === 'gate' ? `Your ${direction} was recorded${location ? ` at ${location}` : ''}.` : `Your classroom attendance was marked${location ? ` for ${location}` : ''}.`,
    'attendance');

  const log = db.prepare('SELECT * FROM attendance_logs WHERE id = ?').get(info.lastInsertRowid);
  attendance.notifyLateAttendance(log);
  attendance.processAbsenceNotifications();
  res.status(201).json({ ok: true, student: safeUserPublic(user), log });
});

router.get('/admin/attendance', requireAuth, requireRole('staff', 'admin'), (req, res) => {
  // Absence alerts are only generated once the attendance period is finalized;
  // staff reviewing the attendance list acts as that finalization point.
  attendance.processAbsenceNotifications();
  const limit = Math.min(300, Math.max(1, Number(req.query.limit) || 100));
  const kind = String(req.query.kind || '').trim();
  let rows;
  if (kind === 'gate' || kind === 'classroom') {
    rows = db.prepare(
      `SELECT a.*, u.name AS student_name, u.student_id, m.name AS marked_by_name
       FROM attendance_logs a
       JOIN users u ON u.id = a.user_id
       LEFT JOIN users m ON m.id = a.marked_by
       WHERE a.kind = ?
       ORDER BY a.recorded_at DESC, a.id DESC LIMIT ?`
    ).all(kind, limit);
  } else {
    rows = db.prepare(
      `SELECT a.*, u.name AS student_name, u.student_id, m.name AS marked_by_name
       FROM attendance_logs a
       JOIN users u ON u.id = a.user_id
       LEFT JOIN users m ON m.id = a.marked_by
       ORDER BY a.recorded_at DESC, a.id DESC LIMIT ?`
    ).all(limit);
  }
  res.json({ logs: rows });
});

// Manual classroom attendance mark by staff/admin
router.post('/admin/attendance/manual', requireAuth, requireRole('staff', 'admin'), (req, res) => {
  const userId = Number(req.body.userId);
  const kind = String(req.body.kind || 'classroom');
  const direction = req.body.direction ? String(req.body.direction) : null;
  const status = String(req.body.status || 'present');
  const location = String(req.body.location || '').trim().slice(0, 80) || null;
  const note = String(req.body.note || '').trim().slice(0, 200) || null;
  const student = db.prepare("SELECT id, name, email, role, student_id FROM users WHERE id = ? AND role = 'student'").get(userId);
  if (!student) return res.status(404).json({ error: 'Student not found' });
  if (!['gate', 'classroom'].includes(kind)) return res.status(400).json({ error: 'Invalid kind' });
  if (kind === 'gate' && !['in', 'out'].includes(direction)) return res.status(400).json({ error: 'direction required for gate' });
  if (!['present', 'absent', 'late'].includes(status)) return res.status(400).json({ error: 'Invalid status' });
  const info = db.prepare(
    `INSERT INTO attendance_logs (user_id, kind, direction, status, source, location, note, marked_by)
     VALUES (?, ?, ?, ?, 'manual', ?, ?, ?)`
  ).run(student.id, kind, kind === 'gate' ? direction : null, status, location, note, req.user.id);
  if (kind === 'classroom') {
    const total = db.prepare("SELECT COUNT(*) AS c FROM attendance_logs WHERE user_id = ? AND kind = 'classroom'").get(student.id).c;
    const present = db.prepare("SELECT COUNT(*) AS c FROM attendance_logs WHERE user_id = ? AND kind = 'classroom' AND status = 'present'").get(student.id).c;
    const pct = total ? Math.round((present / total) * 1000) / 10 : 0;
    db.prepare('INSERT INTO student_status (user_id, attendance_pct, fee_status, library_books_due) VALUES (?, ?, ?, 0) ON CONFLICT(user_id) DO UPDATE SET attendance_pct = excluded.attendance_pct')
      .run(student.id, pct, 'Unknown');
  }
  const log = db.prepare('SELECT * FROM attendance_logs WHERE id = ?').get(info.lastInsertRowid);
  attendance.notifyLateAttendance(log);
  attendance.processAbsenceNotifications();
  res.status(201).json({ ok: true, log, student: safeUserPublic(student) });
});

// -------------------- FEES (student) --------------------
function listAssignmentsForUser(userId) {
  const rows = db.prepare('SELECT * FROM fee_assignments WHERE user_id = ? ORDER BY id DESC').all(userId);
  return rows.map(r => assignmentSummary(r.id, userId)).filter(Boolean);
}

router.get('/student/fees', requireAuth, (req, res) => {
  const assignments = listAssignmentsForUser(req.user.id);
  const totals = assignments.reduce((acc, a) => {
    acc.total += a.totalAmount; acc.paid += a.amountPaid; acc.balance += a.balance; return acc;
  }, { total: 0, paid: 0, balance: 0 });
  // Keep legacy student_status.fee_status roughly in sync for existing UI.
  const statusText = totals.total <= 0 ? 'No dues' : (totals.balance <= 0 ? 'Paid' : (totals.paid > 0 ? 'Partial' : 'Pending'));
  db.prepare('INSERT INTO student_status (user_id, attendance_pct, fee_status, library_books_due) VALUES (?, 0, ?, 0) ON CONFLICT(user_id) DO UPDATE SET fee_status = excluded.fee_status')
    .run(req.user.id, statusText);

  const payments = db.prepare(
    `SELECT p.id, p.assignment_id, p.user_id, p.amount, p.currency, p.method, p.status, p.razorpay_order_id, p.razorpay_payment_id,
            p.receipt_no, p.notes, p.created_at, p.paid_at, p.verified_at, p.failure_reason, p.updated_at, a.title AS assignment_title
     FROM fee_payments p JOIN fee_assignments a ON a.id = p.assignment_id
     WHERE p.user_id = ? ORDER BY p.id DESC LIMIT 300`
  ).all(req.user.id);

  res.json({
    summary: { totalAssigned: money(totals.total), totalPaid: money(totals.paid), outstandingBalance: money(totals.balance), status: statusText },
    assignments,
    payments
  });
});

router.get('/student/fees/:assignmentId', requireAuth, (req, res) => {
  const summary = assignmentSummary(Number(req.params.assignmentId), req.user.id);
  if (!summary) return res.status(404).json({ error: 'Fee assignment not found' });
  if (summary === 'forbidden') return res.status(403).json({ error: 'Forbidden' });
  const payments = db.prepare('SELECT * FROM fee_payments WHERE assignment_id = ? AND user_id = ? ORDER BY id DESC').all(summary.id, req.user.id);
  res.json({ assignment: summary, payments });
});

router.post('/student/fees/:assignmentId/payments', requireAuth, async (req, res) => {
  const assignmentId = Number(req.params.assignmentId);
  const amount = parseAmount(req.body.amount);
  const method = String(req.body.method || 'mock').toLowerCase();
  const idempotencyKey = String(req.body.idempotencyKey || '').trim().slice(0, 100) || null;
  if (amount === null) return res.status(400).json({ error: 'A valid payment amount is required' });
  if (amount <= 0) return res.status(400).json({ error: 'Payment amount must be greater than zero' });
  if (amount > 500000) return res.status(400).json({ error: 'Payment amount is too large' });
  if (!['mock', 'razorpay'].includes(method)) return res.status(400).json({ error: 'Unsupported payment method' });

  if (idempotencyKey) {
    const existing = db.prepare('SELECT * FROM fee_payments WHERE idempotency_key = ? AND user_id = ?').get(idempotencyKey, req.user.id);
    if (existing) {
      return res.json({ ok: true, reused: true, payment: existing, assignment: assignmentSummary(assignmentId, req.user.id) });
    }
  }

  const result = db.transaction(() => {
    const assignment = getAssignment(assignmentId);
    if (!assignment || assignment.user_id !== req.user.id) return { error: { status: 404, message: 'Fee assignment not found' } };
    const balancePaise = getAssignmentBalancePaise(assignmentId);
    const amountPaise = toPaise(amount);
    if (balancePaise <= 0) return { error: { status: 400, message: 'This fee is already fully paid' } };
    if (amountPaise > balancePaise) return { error: { status: 400, message: `Amount exceeds outstanding balance (₹${fromPaise(balancePaise)})` } };
    if (idempotencyKey) {
      const existing = db.prepare('SELECT * FROM fee_payments WHERE idempotency_key = ? AND user_id = ?').get(idempotencyKey, req.user.id);
      if (existing) return { reused: true, payment: existing, assignment: assignmentSummary(assignmentId, req.user.id) };
    }
    const info = db.prepare(
      `INSERT INTO fee_payments (assignment_id, user_id, amount, amount_paise, currency, method, status, idempotency_key, notes, updated_at)
       VALUES (?, ?, ?, ?, 'INR', ?, 'pending', ?, ?, datetime('now'))`
    ).run(assignmentId, req.user.id, fromPaise(amountPaise), amountPaise, method, idempotencyKey, method === 'razorpay' ? 'Awaiting Razorpay verification' : 'Awaiting mock confirmation');
    return { payment: getPayment(info.lastInsertRowid), assignment: assignmentSummary(assignmentId, req.user.id) };
  })();

  if (result.error) return res.status(result.error.status).json({ error: result.error.message });
  if (result.reused) return res.json({ ok: true, reused: true, payment: result.payment, assignment: result.assignment });

  const payment = result.payment;
  if (method === 'razorpay') {
    const keyId = process.env.RAZORPAY_KEY_ID;
    const keySecret = process.env.RAZORPAY_KEY_SECRET;
    if (!keyId || !keySecret) {
      db.prepare("UPDATE fee_payments SET status = 'failed', notes = ?, failure_reason = 'not_configured', updated_at = datetime('now') WHERE id = ? AND status = 'pending'").run('Razorpay not configured on server', payment.id);
      return res.status(503).json({
        error: 'Razorpay is not configured on the server. Ask an admin to configure RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET, or use Demo mode in development.',
        payment: getPayment(payment.id),
        assignment: assignmentSummary(assignmentId, req.user.id)
      });
    }
    try {
      const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
      const resp = await fetch('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        headers: { 'Authorization': `Basic ${auth}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          amount: toPaise(amount),
          currency: 'INR',
          receipt: `fee_${payment.id}`,
          notes: { assignmentId: String(assignmentId), userId: String(req.user.id), paymentId: String(payment.id) }
        })
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        db.prepare("UPDATE fee_payments SET status = 'failed', notes = ?, failure_reason = 'order_create_failed', updated_at = datetime('now') WHERE id = ? AND status = 'pending'").run(`Razorpay order creation failed: ${data.error && data.error.description || resp.status}`, payment.id);
        return res.status(502).json({ error: 'Failed to create Razorpay order', details: data.error || null, payment: getPayment(payment.id) });
      }
      // Persist order id; unique index prevents duplicates.
      try {
        db.prepare("UPDATE fee_payments SET razorpay_order_id = ?, notes = ?, gateway_order_amount_paise = ?, gateway_currency = 'INR', updated_at = datetime('now') WHERE id = ?").run(data.id, 'Razorpay order created', toPaise(amount), payment.id);
      } catch (e) {
        db.prepare("UPDATE fee_payments SET status = 'failed', notes = ?, failure_reason = 'order_store_failed', updated_at = datetime('now') WHERE id = ? AND status = 'pending'").run('Failed to store Razorpay order id', payment.id);
        return res.status(500).json({ error: 'Could not store Razorpay order reference safely.' });
      }
      const updated = getPayment(payment.id);
      auditLog(req.user.id, 'fee.payment.razorpay_order_created', 'fee_payment', updated.id, { assignmentId, amount, razorpayOrderId: data.id });
      return res.status(201).json({
        ok: true,
        mode: 'razorpay',
        keyId,
        razorpayOrder: { id: data.id, amount: data.amount, currency: data.currency },
        payment: updated,
        assignment: assignmentSummary(assignmentId, req.user.id)
      });
    } catch (err) {
      db.prepare("UPDATE fee_payments SET status = 'failed', notes = ? WHERE id = ? AND status = 'pending'").run(`Razorpay error: ${err.message}`, payment.id);
      return res.status(502).json({ error: 'Failed to contact Razorpay', payment: getPayment(payment.id) });
    }
  }

  if (!isMockPaymentsEnabled()) {
    db.prepare("UPDATE fee_payments SET status = 'failed', notes = ?, failure_reason = 'mock_disabled', updated_at = datetime('now') WHERE id = ? AND status = 'pending'").run('Mock payments disabled in production', payment.id);
    return res.status(403).json({ error: 'Demo payments are disabled in production. Use Razorpay.', payment: getPayment(payment.id) });
  }

  return res.status(201).json({
    ok: true,
    mode: 'mock',
    message: 'Mock payment created. Confirm it to mark as paid (development/demo mode).',
    payment,
    assignment: assignmentSummary(assignmentId, req.user.id)
  });
});

// Confirm a mock payment (development-safe). Never auto-marks paid on creation.
router.post('/student/fees/payments/:paymentId/confirm-mock', requireAuth, (req, res) => {
  if (!isMockPaymentsEnabled()) return res.status(403).json({ error: 'Demo payments are disabled in production.' });
  const paymentId = Number(req.params.paymentId);
  const result = db.transaction(() => {
    const payment = getPayment(paymentId);
    if (!payment || payment.user_id !== req.user.id) return { error: { status: 404, message: 'Payment not found' } };
    if (payment.method !== 'mock') return { error: { status: 400, message: 'Only mock payments can be confirmed via this endpoint' } };
    if (payment.status === 'paid') return { ok: true, payment, assignment: assignmentSummary(payment.assignment_id, req.user.id) };
    if (payment.status !== 'pending') return { error: { status: 400, message: `Payment is ${payment.status} and cannot be confirmed` } };

    const assignment = getAssignment(payment.assignment_id);
    if (!assignment) return { error: { status: 404, message: 'Fee assignment not found' } };
    const balancePaise = getAssignmentBalancePaise(payment.assignment_id, payment.id);
    const amountPaise = toPaise(payment.amount);
    if (amountPaise > balancePaise) {
      db.prepare("UPDATE fee_payments SET status = 'failed', notes = ?, failure_reason = 'over_balance', updated_at = datetime('now') WHERE id = ? AND status = 'pending'")
        .run('Amount exceeds outstanding balance at confirmation time', payment.id);
      return { error: { status: 400, message: 'Amount exceeds outstanding balance. Payment marked failed.', assignment: assignmentSummary(payment.assignment_id, req.user.id) } };
    }

    const info = db.prepare(
      "UPDATE fee_payments SET status = 'paid', paid_at = datetime('now'), verified_at = datetime('now'), notes = ?, receipt_no = ?, amount_paise = ?, updated_at = datetime('now') WHERE id = ? AND status = 'pending'"
    ).run('Paid (mock/demo verification)', makeReceiptNo(payment.id), amountPaise, payment.id);
    if (!info.changes) {
      const latest = getPayment(payment.id);
      return { ok: true, payment: latest, assignment: assignmentSummary(payment.assignment_id, req.user.id) };
    }
    return { ok: true, payment: getPayment(payment.id), assignment: assignmentSummary(payment.assignment_id, req.user.id), changed: true };
  })();

  if (result.error) return res.status(result.error.status).json({ error: result.error.message, assignment: result.error.assignment || null });
  if (result.changed) {
    auditLog(req.user.id, 'fee.payment.confirmed_mock', 'fee_payment', result.payment.id, { assignmentId: result.payment.assignment_id, amount: result.payment.amount });
    notify(req.user.id, 'Fee payment received', `₹${result.payment.amount} received for ${result.assignment.title}. Outstanding balance: ₹${result.assignment.balance}.`, 'payment');
  }
  res.json({ ok: true, payment: result.payment, assignment: result.assignment });
});

// Verify Razorpay payment signature (client-side checkout completion)
router.post('/student/fees/payments/:paymentId/verify-razorpay', requireAuth, (req, res) => {
  const paymentId = Number(req.params.paymentId);
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    return res.status(400).json({ error: 'razorpay_order_id, razorpay_payment_id and razorpay_signature are required' });
  }
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keySecret) return res.status(503).json({ error: 'Razorpay is not configured on the server' });

  const result = db.transaction(() => {
    const payment = getPayment(paymentId);
    if (!payment || payment.user_id !== req.user.id) return { error: { status: 404, message: 'Payment not found' } };
    if (payment.method !== 'razorpay') return { error: { status: 400, message: 'Not a Razorpay payment' } };
    if (payment.status === 'paid') return { ok: true, payment, assignment: assignmentSummary(payment.assignment_id, req.user.id) };
    if (payment.status !== 'pending') return { error: { status: 400, message: `Payment is ${payment.status} and cannot be verified` } };
    if (payment.razorpay_order_id !== String(razorpay_order_id)) return { error: { status: 400, message: 'Order ID mismatch' } };

    const expected = crypto.createHmac('sha256', keySecret).update(`${razorpay_order_id}|${razorpay_payment_id}`).digest('hex');
    const provided = String(razorpay_signature);
    const sigOk = expected.length === provided.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(provided));
    if (!sigOk) {
      db.prepare("UPDATE fee_payments SET notes = ?, failure_reason = ?, updated_at = datetime('now') WHERE id = ? AND status = 'pending'")
        .run('Signature verification failed (client payload). Awaiting webhook/valid verification.', 'invalid_signature', payment.id);
      return { error: { status: 400, message: 'Invalid payment signature' } };
    }

    // Idempotency: if this Razorpay payment id is already paid for this same local payment, return ok.
    const existing = db.prepare("SELECT * FROM fee_payments WHERE razorpay_payment_id = ? AND status = 'paid'").get(String(razorpay_payment_id));
    if (existing) {
      if (existing.id === payment.id) return { ok: true, payment: existing, assignment: assignmentSummary(existing.assignment_id, req.user.id) };
      // Same gateway payment id used on a different record - do not double-credit.
      db.prepare("UPDATE fee_payments SET status = 'failed', notes = ?, failure_reason = ?, updated_at = datetime('now') WHERE id = ? AND status = 'pending'")
        .run('Razorpay payment id already used by another record', 'duplicate_gateway_payment', payment.id);
      return { error: { status: 409, message: 'This Razorpay payment was already recorded.' } };
    }

    const balancePaise = getAssignmentBalancePaise(payment.assignment_id, payment.id);
    const amountPaise = toPaise(payment.amount);
    if (amountPaise > balancePaise) {
      db.prepare("UPDATE fee_payments SET status = 'failed', notes = ?, failure_reason = ?, updated_at = datetime('now') WHERE id = ? AND status = 'pending'")
        .run('Amount exceeds outstanding balance at verification time', 'over_balance', payment.id);
      return { error: { status: 400, message: 'Amount exceeds outstanding balance. Payment was not credited.' } };
    }

    const info = db.prepare(
      `UPDATE fee_payments SET status = 'paid', paid_at = datetime('now'), verified_at = datetime('now'),
       razorpay_payment_id = ?, razorpay_signature = ?, receipt_no = ?, notes = ?, updated_at = datetime('now'),
       gateway_order_amount_paise = ?, gateway_currency = 'INR'
       WHERE id = ? AND status = 'pending'`
    ).run(String(razorpay_payment_id), String(razorpay_signature), makeReceiptNo(payment.id), 'Paid (Razorpay verified)', amountPaise, payment.id);
    if (!info.changes) {
      const latest = getPayment(payment.id);
      return { ok: true, payment: latest, assignment: assignmentSummary(payment.assignment_id, req.user.id) };
    }
    return { ok: true, changed: true, payment: getPayment(payment.id), assignment: assignmentSummary(payment.assignment_id, req.user.id) };
  })();

  if (result.error) return res.status(result.error.status).json({ error: result.error.message });
  if (result.changed) {
    auditLog(req.user.id, 'fee.payment.verified_razorpay', 'fee_payment', result.payment.id, { assignmentId: result.payment.assignment_id, amount: result.payment.amount, razorpayPaymentId: result.payment.razorpay_payment_id });
    notify(req.user.id, 'Fee payment received', `₹${result.payment.amount} received for ${result.assignment.title}. Outstanding balance: ₹${result.assignment.balance}.`, 'payment');
  }
  res.json({ ok: true, payment: result.payment, assignment: result.assignment });
});

// Razorpay webhook (server-side source of truth). Uses raw body for signature verification.
router.post('/fees/razorpay/webhook', (req, res) => {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret) return res.status(503).json({ error: 'Webhook not configured' });
  const signature = String(req.headers['x-razorpay-signature'] || '');
  const body = req.rawBody || JSON.stringify(req.body || {});
  const expected = crypto.createHmac('sha256', secret).update(body).digest('hex');
  const sigOk = signature.length === expected.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
  if (!sigOk) return res.status(400).json({ error: 'Invalid webhook signature' });

  const event = req.body && req.body.event;
  const entity = (((req.body || {}).payload || {}).payment || {}).entity || {};
  const orderId = entity.order_id ? String(entity.order_id) : null;
  const paymentId = entity.id ? String(entity.id) : null;
  const amountPaise = Number.isFinite(Number(entity.amount)) ? Number(entity.amount) : null;
  const currency = entity.currency ? String(entity.currency) : null;

  if (event === 'payment.captured' && orderId && paymentId) {
    const outcome = db.transaction(() => {
      const p = db.prepare('SELECT * FROM fee_payments WHERE razorpay_order_id = ?').get(orderId);
      if (!p) return { ignored: true };
      if (p.status === 'paid') {
        // Already paid (possibly by verify endpoint) - idempotent no-op.
        return { ok: true, already: true, payment: p };
      }
      if (p.status !== 'pending') return { ok: true, ignored: true, payment: p };

      // If another record already has this gateway payment id, do not credit.
      const existing = db.prepare("SELECT * FROM fee_payments WHERE razorpay_payment_id = ? AND status = 'paid'").get(paymentId);
      if (existing && existing.id !== p.id) {
        db.prepare("UPDATE fee_payments SET status='failed', notes=?, failure_reason=?, updated_at=datetime('now') WHERE id=? AND status='pending'")
          .run('Duplicate Razorpay payment id in webhook', 'duplicate_gateway_payment', p.id);
        return { ok: true, duplicate: true, payment: getPayment(p.id) };
      }

      // Amount/currency sanity check when present.
      const expectedPaise = toPaise(p.amount);
      if (amountPaise !== null && amountPaise !== expectedPaise) {
        db.prepare("UPDATE fee_payments SET status='failed', notes=?, failure_reason=?, updated_at=datetime('now') WHERE id=? AND status='pending'")
          .run(`Webhook amount mismatch (got ${amountPaise}, expected ${expectedPaise})`, 'amount_mismatch', p.id);
        return { ok: true, mismatch: true, payment: getPayment(p.id) };
      }
      if (currency && currency !== 'INR') {
        db.prepare("UPDATE fee_payments SET status='failed', notes=?, failure_reason=?, updated_at=datetime('now') WHERE id=? AND status='pending'")
          .run(`Unexpected currency ${currency}`, 'currency_mismatch', p.id);
        return { ok: true, mismatch: true, payment: getPayment(p.id) };
      }

      const balancePaise = getAssignmentBalancePaise(p.assignment_id, p.id);
      if (expectedPaise > balancePaise) {
        db.prepare("UPDATE fee_payments SET status='failed', notes=?, failure_reason=?, updated_at=datetime('now') WHERE id=? AND status='pending'")
          .run('Amount exceeds outstanding balance at webhook time', 'over_balance', p.id);
        return { ok: true, overBalance: true, payment: getPayment(p.id) };
      }

      const info = db.prepare(
        `UPDATE fee_payments SET status='paid', paid_at=datetime('now'), verified_at=datetime('now'),
         razorpay_payment_id=?, receipt_no=?, notes=?, updated_at=datetime('now'), gateway_order_amount_paise=?, gateway_currency=?
         WHERE id=? AND status='pending'`
      ).run(paymentId, makeReceiptNo(p.id), 'Paid (Razorpay webhook)', amountPaise ?? expectedPaise, currency || 'INR', p.id);
      if (!info.changes) return { ok: true, already: true, payment: getPayment(p.id) };
      const updated = getPayment(p.id);
      const summary = assignmentSummary(p.assignment_id, p.user_id);
      return { ok: true, changed: true, payment: updated, summary };
    })();

    if (outcome.changed) {
      auditLog(null, 'fee.payment.confirmed_webhook', 'fee_payment', outcome.payment.id, { razorpayOrderId: orderId, razorpayPaymentId: paymentId });
      notify(outcome.payment.user_id, 'Fee payment confirmed', `₹${outcome.payment.amount} confirmed for ${outcome.summary.title}. Outstanding balance: ₹${outcome.summary.balance}.`, 'payment');
    }
  }

  // For other events (failed, etc.) we acknowledge but do not mutate blindly.
  if (event === 'payment.failed' && orderId) {
    db.prepare("UPDATE fee_payments SET status='failed', notes=?, failure_reason=?, updated_at=datetime('now') WHERE razorpay_order_id=? AND status='pending'")
      .run('Razorpay reported payment failure', 'gateway_failed', orderId);
  }

  // Idempotent: always 200 for valid signatures.
  res.json({ ok: true });
});

// Receipt for a payment
router.get('/student/fees/payments/:paymentId/receipt', requireAuth, (req, res) => {
  const payment = getPayment(Number(req.params.paymentId));
  if (!payment || payment.user_id !== req.user.id) return res.status(404).json({ error: 'Payment not found' });
  const assignment = assignmentSummary(payment.assignment_id, req.user.id);
  const user = db.prepare('SELECT id, name, email, student_id FROM users WHERE id = ?').get(req.user.id);
  res.json({ receipt: { receiptNo: payment.receipt_no || makeReceiptNo(payment.id), generatedAt: nowIso() }, payment, assignment, student: { name: user.name, email: user.email, studentId: user.student_id || null } });
});

// -------------------- FEES (admin/staff) --------------------
router.post('/admin/fees/assignments', requireAuth, requireRole('admin', 'staff'), (req, res) => {
  const userId = Number(req.body.userId);
  const title = String(req.body.title || '').trim();
  const totalAmount = parseAmount(req.body.totalAmount);
  const dueDate = String(req.body.dueDate || '').trim() || null;
  const student = db.prepare("SELECT id, name FROM users WHERE id = ? AND role = 'student'").get(userId);
  if (!student) return res.status(404).json({ error: 'Student not found' });
  if (!title || title.length > 120) return res.status(400).json({ error: 'Title is required (max 120 chars)' });
  if (!Number.isFinite(totalAmount) || totalAmount <= 0) return res.status(400).json({ error: 'A valid total amount is required' });
  if (dueDate && !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) return res.status(400).json({ error: 'dueDate must be YYYY-MM-DD' });

  const info = db.prepare('INSERT INTO fee_assignments (user_id, title, total_amount, due_date, created_by) VALUES (?, ?, ?, ?, ?)')
    .run(userId, title, totalAmount, dueDate, req.user.id);
  const summary = assignmentSummary(info.lastInsertRowid, userId);
  notify(userId, 'New fee assigned', `${title} (₹${totalAmount}) has been assigned to your account.`, 'fee');
  res.status(201).json({ ok: true, assignment: summary });
});

router.get('/admin/fees/assignments', requireAuth, requireRole('admin', 'staff'), (req, res) => {
  const userId = req.query.userId ? Number(req.query.userId) : null;
  let rows;
  if (userId) {
    rows = db.prepare('SELECT * FROM fee_assignments WHERE user_id = ? ORDER BY id DESC').all(userId);
  } else {
    rows = db.prepare('SELECT * FROM fee_assignments ORDER BY id DESC LIMIT 300').all();
  }
  const assignments = rows.map(r => {
    const s = assignmentSummary(r.id);
    const u = db.prepare('SELECT id, name, email, student_id FROM users WHERE id = ?').get(r.user_id);
    return { ...s, student: u ? { id: u.id, name: u.name, email: u.email, studentId: u.student_id || null } : null };
  });
  res.json({ assignments });
});

router.post('/admin/fees/assignments/:id/record-offline', requireAuth, requireRole('admin', 'staff'), (req, res) => {
  const assignmentId = Number(req.params.id);
  const amount = parseAmount(req.body.amount);
  const note = String(req.body.note || '').trim().slice(0, 200) || 'Recorded by staff (offline/cash)';
  if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'A valid amount is required' });
  const assignment = getAssignment(assignmentId);
  if (!assignment) return res.status(404).json({ error: 'Fee assignment not found' });
  const summary = assignmentSummary(assignmentId);
  if (amount > summary.balance + 0.001) return res.status(400).json({ error: `Amount exceeds outstanding balance (₹${summary.balance})` });

  const info = db.prepare(
    `INSERT INTO fee_payments (assignment_id, user_id, amount, currency, method, status, notes, paid_at, verified_at, receipt_no)
     VALUES (?, ?, ?, 'INR', 'cash', 'paid', ?, datetime('now'), datetime('now'), NULL)`
  ).run(assignmentId, assignment.user_id, amount, note);
  db.prepare('UPDATE fee_payments SET receipt_no = ? WHERE id = ?').run(makeReceiptNo(info.lastInsertRowid), info.lastInsertRowid);
  const updated = assignmentSummary(assignmentId);
  notify(assignment.user_id, 'Offline fee payment recorded', `₹${amount} recorded for ${updated.title}. Outstanding balance: ₹${updated.balance}.`, 'payment');
  res.status(201).json({ ok: true, assignment: updated });
});


router.post('/admin/fees/payments/:id/reconcile', requireAuth, requireRole('admin'), (req, res) => {
  const paymentId = Number(req.params.id);
  const targetStatus = String(req.body.status || '').toLowerCase();
  const reason = String(req.body.reason || '').trim().slice(0, 200) || 'Reconciled by admin';
  const allowed = new Set(['failed','cancelled','refunded','pending']);
  if (!allowed.has(targetStatus)) return res.status(400).json({ error: 'Invalid reconciliation status' });

  const result = db.transaction(() => {
    const payment = getPayment(paymentId);
    if (!payment) return { error: { status: 404, message: 'Payment not found' } };
    if (payment.status === targetStatus) return { ok: true, payment, assignment: assignmentSummary(payment.assignment_id) };
    if (payment.status === 'paid' && targetStatus !== 'refunded') {
      return { error: { status: 400, message: 'Paid payments can only be reconciled to refunded' } };
    }
    if (payment.status === 'refunded' && targetStatus !== 'refunded') {
      return { error: { status: 400, message: 'Refunded payments cannot be changed' } };
    }

    if (targetStatus === 'refunded') {
      if (payment.status !== 'paid') return { error: { status: 400, message: 'Only paid payments can be refunded' } };
      db.prepare("UPDATE fee_payments SET status='refunded', notes=?, failure_reason=NULL, refunded_at=datetime('now'), updated_at=datetime('now') WHERE id=? AND status='paid'")
        .run(reason, paymentId);
    } else if (targetStatus === 'cancelled') {
      if (!['pending','failed'].includes(payment.status)) return { error: { status: 400, message: 'Only pending/failed payments can be cancelled' } };
      db.prepare("UPDATE fee_payments SET status='cancelled', notes=?, failure_reason=?, cancelled_at=datetime('now'), updated_at=datetime('now') WHERE id=? AND status IN ('pending','failed')")
        .run(reason, 'cancelled', paymentId);
    } else if (targetStatus === 'failed') {
      if (payment.status !== 'pending') return { error: { status: 400, message: 'Only pending payments can be marked failed' } };
      db.prepare("UPDATE fee_payments SET status='failed', notes=?, failure_reason=?, updated_at=datetime('now') WHERE id=? AND status='pending'")
        .run(reason, 'reconciled_failed', paymentId);
    } else if (targetStatus === 'pending') {
      if (!['failed','cancelled'].includes(payment.status)) return { error: { status: 400, message: 'Only failed/cancelled payments can be reset to pending' } };
      db.prepare("UPDATE fee_payments SET status='pending', notes=?, failure_reason=NULL, cancelled_at=NULL, updated_at=datetime('now') WHERE id=? AND status IN ('failed','cancelled')")
        .run(reason, paymentId);
    }

    const updated = getPayment(paymentId);
    return { ok: true, changed: true, payment: updated, assignment: assignmentSummary(updated.assignment_id) };
  })();

  if (result.error) return res.status(result.error.status).json({ error: result.error.message });
  if (result.changed) {
    auditLog(req.user.id, 'fee.payment.reconciled', 'fee_payment', paymentId, { to: targetStatus, reason });
    if (result.payment) {
      notify(result.payment.user_id, 'Payment record updated', `A payment record (₹${result.payment.amount}) was updated to ${targetStatus}.`, 'payment');
    }
  }
  res.json({ ok: true, payment: result.payment, assignment: result.assignment });
});

router.get('/admin/fees/report.csv', requireAuth, requireRole('admin', 'staff'), (req, res) => {
  const rows = db.prepare(
    `SELECT p.id, p.created_at, p.paid_at, p.status, p.method, p.amount, p.currency, p.razorpay_order_id, p.razorpay_payment_id, p.receipt_no,
            a.title AS assignment_title, a.total_amount, u.name AS student_name, u.email AS student_email, u.student_id
     FROM fee_payments p
     JOIN fee_assignments a ON a.id = p.assignment_id
     JOIN users u ON u.id = p.user_id
     ORDER BY p.id DESC LIMIT 1000`
  ).all();
  const header = ['payment_id','created_at','paid_at','status','method','amount','currency','razorpay_order_id','razorpay_payment_id','receipt_no','assignment_title','assignment_total','student_name','student_email','student_id'];
  const esc = (v) => {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g,'""') + '"' : s;
  };
  const csv = [header.join(',')].concat(rows.map(r => header.map(h => esc(r[h])).join(','))).join('\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="fee-payments-report.csv"');
  res.send(csv);
});
router.get('/admin/fees/payments', requireAuth, requireRole('admin', 'staff'), (req, res) => {
  const rows = db.prepare(
    `SELECT p.*, a.title AS assignment_title, u.name AS student_name, u.email AS student_email, u.student_id
     FROM fee_payments p
     JOIN fee_assignments a ON a.id = p.assignment_id
     JOIN users u ON u.id = p.user_id
     ORDER BY p.id DESC LIMIT 300`
  ).all();
  res.json({ payments: rows });
});
