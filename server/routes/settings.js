const express = require('express');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');

const router = express.Router();

function getSetting(key, fallback = null) {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key);
  if (!row) return fallback;
  try { return JSON.parse(row.value); } catch { return fallback; }
}
function setSetting(key, value, userId) {
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`
  ).run(key, JSON.stringify(value), userId || null);
}
function audit(actorUserId, action, entityType, entityId, details) {
  try {
    db.prepare(`INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, details_json) VALUES (?, ?, ?, ?, ?)`)
      .run(actorUserId || null, action, entityType, String(entityId || ''), JSON.stringify(details || {}));
  } catch (e) { console.error('audit failed', e.message); }
}

const DEFAULTS = {
  institution: { name: 'KAMPUS', code: '', address: '', contactEmail: '', contactPhone: '', academicYear: '', timezone: 'Asia/Kolkata' },
  attendance: { gateCutoffTime: '09:30', firstPeriodCutoffTime: '09:45', lateArrivalTime: '', absenceNotificationTime: '', absentNotificationEnabled: true },
  fees: { currency: 'INR', allowPartialPayments: true, minimumPaymentAmount: 1, receiptPrefix: 'KMP', dueReminderEnabled: true },
  payments: { razorpayEnabled: false, mockPaymentsEnabled: process.env.NODE_ENV !== 'production', webhookConfigured: false },
  notifications: { inAppEnabled: true, emailEnabled: false, smsEnabled: false, feeReminders: true, attendanceAlerts: true, announcementAlerts: true, messageAlerts: true },
  messaging: { studentToStudent: false, studentToStaff: true, studentToAdmin: true, parentToStaff: true, parentToAdmin: true, staffToAdmin: true, allowAttachments: false, editWindowMinutes: 10 },
  security: { sessionTimeoutHours: 12, requireStrongPassword: true, loginAlerts: false },
};

function mergedSettings() {
  const out = {};
  for (const [k, v] of Object.entries(DEFAULTS)) {
    const stored = getSetting(k, null);
    out[k] = { ...v, ...(stored && typeof stored === 'object' ? stored : {}) };
  }
  // Never expose secrets; expose config status only.
  out.payments = {
    ...out.payments,
    razorpayKeyConfigured: Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET),
    razorpayWebhookConfigured: Boolean(process.env.RAZORPAY_WEBHOOK_SECRET),
    mockPaymentsEnabled: process.env.ALLOW_MOCK_PAYMENTS === 'false' ? false : (process.env.ALLOW_MOCK_PAYMENTS === 'true' ? true : process.env.NODE_ENV !== 'production')
  };
  return out;
}

router.get('/settings', requireAuth, (req, res) => {
  const role = req.user.role;
  const settings = mergedSettings();
  // Filter by role
  const visible = {
    profile: true,
    notifications: true,
    messaging: true,
    security: true,
    appearance: true,
  };
  if (role === 'admin') {
    visible.institution = true; visible.attendance = true; visible.fees = true; visible.payments = true; visible.audit = true; visible.users = true;
  } else if (role === 'staff') {
    visible.attendance = true;
  } else if (role === 'parent') {
    visible.linkedStudents = true;
  }
  const profile = db.prepare('SELECT id, name, email, role, student_id, phone, department, year, created_at FROM users WHERE id = ?').get(req.user.id);
  res.json({ role, visible, settings, profile });
});

router.patch('/settings/profile', requireAuth, (req, res) => {
  const name = String(req.body.name || '').trim();
  const phone = String(req.body.phone || '').trim().slice(0, 30);
  const department = String(req.body.department || '').trim().slice(0, 80);
  const year = String(req.body.year || '').trim().slice(0, 30);
  const studentId = String(req.body.studentId || '').trim().slice(0, 40);
  if (!name || name.length > 80) return res.status(400).json({ error: 'Valid name is required' });
  if (phone && !/^[0-9+()\- ]{7,20}$/.test(phone)) return res.status(400).json({ error: 'Invalid phone number' });
  if (studentId && !/^[A-Za-z0-9/-]+$/.test(studentId)) return res.status(400).json({ error: 'Invalid student ID format' });
  // role-based field updates
  if (req.user.role === 'student') {
    db.prepare('UPDATE users SET name = ?, phone = ?, year = ?, student_id = ? WHERE id = ?').run(name, phone || null, year || null, studentId || null, req.user.id);
  } else if (req.user.role === 'staff' || req.user.role === 'admin') {
    db.prepare('UPDATE users SET name = ?, phone = ?, department = ? WHERE id = ?').run(name, phone || null, department || null, req.user.id);
  } else {
    db.prepare('UPDATE users SET name = ?, phone = ? WHERE id = ?').run(name, phone || null, req.user.id);
  }
  audit(req.user.id, 'settings.profile.update', 'user', req.user.id, { role: req.user.role });
  const profile = db.prepare('SELECT id, name, email, role, student_id, phone, department, year, created_at FROM users WHERE id = ?').get(req.user.id);
  res.json({ ok: true, profile });
});

router.post('/settings/password', requireAuth, (req, res) => {
  const bcrypt = require('bcryptjs');
  const currentPassword = String(req.body.currentPassword || '');
  const newPassword = String(req.body.newPassword || '');
  if (!currentPassword || !newPassword) return res.status(400).json({ error: 'Current and new password are required' });
  if (newPassword.length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters' });
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!row || !bcrypt.compareSync(currentPassword, row.password_hash)) return res.status(400).json({ error: 'Current password is incorrect' });
  const hash = bcrypt.hashSync(newPassword, 10);
  db.prepare("UPDATE users SET password_hash = ?, password_changed_at = datetime('now'), token_version = COALESCE(token_version,0) + 1 WHERE id = ?").run(hash, req.user.id);
  audit(req.user.id, 'settings.password.change', 'user', req.user.id, {});
  res.json({ ok: true, message: 'Password updated. Please sign in again on other devices.' });
});

router.put('/settings/admin/:section', requireAuth, requireRole('admin'), (req, res) => {
  const section = String(req.params.section || '');
  const allowed = ['institution','attendance','fees','payments','notifications','messaging','security'];
  if (!allowed.includes(section)) return res.status(400).json({ error: 'Unknown settings section' });
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const current = { ...(DEFAULTS[section] || {}), ...(getSetting(section, {}) || {}) };
  const next = { ...current };
  // Whitelist per section
  const set = (k, type, extra) => {
    if (!(k in body)) return;
    const v = body[k];
    if (type === 'string') next[k] = String(v ?? '').trim().slice(0, extra || 200);
    else if (type === 'boolean') next[k] = Boolean(v);
    else if (type === 'number') { const n = Number(v); if (Number.isFinite(n)) next[k] = n; }
  };
  if (section === 'institution') { ['name','code','address','contactEmail','contactPhone','academicYear','timezone'].forEach(k=>set(k,'string',200)); }
  if (section === 'attendance') { set('gateCutoffTime','string',10); set('firstPeriodCutoffTime','string',10); set('lateArrivalTime','string',10); set('absenceNotificationTime','string',10); set('absentNotificationEnabled','boolean'); }
  if (section === 'fees') { set('currency','string',10); set('allowPartialPayments','boolean'); set('minimumPaymentAmount','number'); set('receiptPrefix','string',20); set('dueReminderEnabled','boolean'); if (next.minimumPaymentAmount < 1) next.minimumPaymentAmount = 1; }
  if (section === 'payments') { set('razorpayEnabled','boolean'); set('mockPaymentsEnabled','boolean'); }
  if (section === 'notifications') { ['inAppEnabled','emailEnabled','smsEnabled','feeReminders','attendanceAlerts','announcementAlerts','messageAlerts'].forEach(k=>set(k,'boolean')); }
  if (section === 'messaging') { ['studentToStudent','studentToStaff','studentToAdmin','parentToStaff','parentToAdmin','staffToAdmin','allowAttachments'].forEach(k=>set(k,'boolean')); set('editWindowMinutes','number'); if (next.editWindowMinutes < 0) next.editWindowMinutes = 0; if (next.editWindowMinutes > 120) next.editWindowMinutes = 120; }
  if (section === 'security') { set('sessionTimeoutHours','number'); set('requireStrongPassword','boolean'); set('loginAlerts','boolean'); if (next.sessionTimeoutHours < 1) next.sessionTimeoutHours = 1; if (next.sessionTimeoutHours > 720) next.sessionTimeoutHours = 720; }

  // Never store secrets in settings table.
  if (section === 'payments') {
    delete next.razorpayKeyId; delete next.razorpayKeySecret; delete next.razorpayWebhookSecret;
    next.razorpayKeyConfigured = Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);
    next.razorpayWebhookConfigured = Boolean(process.env.RAZORPAY_WEBHOOK_SECRET);
  }

  setSetting(section, next, req.user.id);
  audit(req.user.id, `settings.${section}.update`, 'app_settings', section, { keys: Object.keys(body || {}) });
  res.json({ ok: true, section, settings: mergedSettings()[section] });
});

router.get('/admin/audit-logs', requireAuth, requireRole('admin'), (req, res) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
  const logs = db.prepare(
    `SELECT a.*, u.name AS actor_name, u.email AS actor_email
     FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_user_id
     ORDER BY a.id DESC LIMIT ?`
  ).all(limit).map(r => ({ ...r, details: (()=>{ try{return JSON.parse(r.details_json||'{}');}catch{return {};}})() }));
  res.json({ logs });
});

module.exports = router;
