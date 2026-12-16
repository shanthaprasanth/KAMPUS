'use strict';

const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const attendance = require('../lib/attendance');

const router = express.Router();

// ---------- Admin: create a parent user (parents cannot self-register) ----------
router.post('/admin/users', requireAuth, requireRole('admin'), (req, res) => {
  const { name, email, password } = req.body || {};
  if (!name || !email || !password) return res.status(400).json({ error: 'name, email, password are required' });
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  const normEmail = String(email).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normEmail)) return res.status(400).json({ error: 'Invalid email' });
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(normEmail);
  if (existing) return res.status(409).json({ error: 'Email already registered' });
  const hash = bcrypt.hashSync(password, 8);
  const result = db.prepare("INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, 'parent')")
    .run(name, normEmail, hash);
  const user = { id: result.lastInsertRowid, name, email: normEmail, role: 'parent' };
  attendance.auditLog(req.user.id, 'user.create', 'user', user.id, { role: 'parent' });
  res.status(201).json({ ok: true, user });
});

// ---------- Admin: parent-student links ----------
router.get('/admin/parent-links', requireAuth, requireRole('admin', 'staff'), (req, res) => {
  const rows = db.prepare(
    `SELECT l.id, l.parent_user_id, p.name AS parent_name, p.email AS parent_email,
            l.student_user_id, s.name AS student_name, s.student_id,
            l.linked_by, l.linked_at, l.status
     FROM parent_student_links l
     JOIN users p ON p.id = l.parent_user_id
     JOIN users s ON s.id = l.student_user_id
     ORDER BY l.id DESC LIMIT 200`
  ).all();
  res.json({ links: rows });
});

router.post('/admin/parent-links', requireAuth, requireRole('admin'), (req, res) => {
  const parentUserId = Number(req.body.parentUserId);
  const studentUserId = Number(req.body.studentUserId);
  if (!Number.isInteger(parentUserId) || !Number.isInteger(studentUserId)) {
    return res.status(400).json({ error: 'parentUserId and studentUserId are required' });
  }
  const parent = db.prepare("SELECT id FROM users WHERE id = ? AND role = 'parent'").get(parentUserId);
  const student = db.prepare("SELECT id, name FROM users WHERE id = ? AND role = 'student'").get(studentUserId);
  if (!parent) return res.status(404).json({ error: 'Parent user not found' });
  if (!student) return res.status(404).json({ error: 'Student not found' });
  const existing = db.prepare('SELECT id, status FROM parent_student_links WHERE parent_user_id = ? AND student_user_id = ?').get(parentUserId, studentUserId);
  if (existing) {
    if (existing.status === 'active') return res.status(409).json({ error: 'Link already active' });
    db.prepare(
      "UPDATE parent_student_links SET status = 'active', linked_at = datetime('now'), linked_by = ? WHERE id = ?"
    ).run(req.user.id, existing.id);
    attendance.auditLog(req.user.id, 'parent_link.reactivate', 'parent_student_link', existing.id, { parentUserId, studentUserId });
    return res.json({ ok: true, linkId: existing.id, reactivated: true });
  }
  const info = db.prepare(
    `INSERT INTO parent_student_links (parent_user_id, student_user_id, linked_by, status) VALUES (?, ?, ?, 'active')`
  ).run(parentUserId, studentUserId, req.user.id);
  attendance.auditLog(req.user.id, 'parent_link.create', 'parent_student_link', info.lastInsertRowid, { parentUserId, studentUserId });
  res.status(201).json({ ok: true, linkId: info.lastInsertRowid });
});

router.delete('/admin/parent-links/:id', requireAuth, requireRole('admin'), (req, res) => {
  const r = db.prepare("UPDATE parent_student_links SET status = 'revoked' WHERE id = ? AND status = 'active'").run(req.params.id);
  if (!r.changes) return res.status(404).json({ error: 'Link not found or already revoked' });
  attendance.auditLog(req.user.id, 'parent_link.revoke', 'parent_student_link', req.params.id, {});
  res.json({ ok: true });
});

// ---------- Admin: attendance views ----------
router.get('/admin/attendance/latecomers', requireAuth, requireRole('admin', 'staff'), (req, res) => {
  const limit = Math.min(300, Math.max(1, Number(req.query.limit) || 100));
  const cutoff = attendance.getLateThreshold();
  const rows = db.prepare(
    `SELECT a.*, u.name AS student_name, u.student_id,
            (SELECT COUNT(*) FROM notifications n
             WHERE n.related_type = 'attendance' AND n.related_id = a.id AND n.kind = 'attendance_late') AS notifications_sent
     FROM attendance_logs a
     JOIN users u ON u.id = a.user_id
     WHERE a.kind = 'gate' AND a.direction = 'in'
       AND (a.status = 'late' OR CAST(strftime('%H:%M', a.recorded_at) AS TEXT) > ?)
     ORDER BY a.recorded_at DESC, a.id DESC LIMIT ?`
  ).all(cutoff, limit);
  res.json({ latecomers: rows, cutoff });
});

router.get('/admin/attendance/absent', requireAuth, requireRole('admin', 'staff'), (req, res) => {
  const limit = Math.min(300, Math.max(1, Number(req.query.limit) || 100));
  const rows = db.prepare(
    `SELECT a.*, u.name AS student_name, u.student_id,
            (SELECT COUNT(*) FROM notifications n
             WHERE n.related_type = 'attendance' AND n.related_id = a.id AND n.kind = 'attendance_absent') AS notifications_sent
     FROM attendance_logs a
     JOIN users u ON u.id = a.user_id
     WHERE a.status = 'absent'
     ORDER BY a.recorded_at DESC, a.id DESC LIMIT ?`
  ).all(limit);
  res.json({ absent: rows });
});

router.get('/admin/attendance/notification-history', requireAuth, requireRole('admin', 'staff'), (req, res) => {
  const limit = Math.min(300, Math.max(1, Number(req.query.limit) || 100));
  const rows = db.prepare(
    `SELECT d.id, d.notification_id, d.channel, d.status, d.delivered_at, d.provider_reference,
            d.error_message, d.created_at, n.title, n.body, n.kind, n.created_at AS notification_created,
            n.is_read, u.name AS parent_name, u.email AS parent_email,
            s.name AS student_name, s.student_id AS student_id
     FROM notification_delivery d
     JOIN notifications n ON n.id = d.notification_id
     JOIN users u ON u.id = n.user_id
     LEFT JOIN attendance_logs a ON a.id = n.related_id AND n.related_type = 'attendance'
     LEFT JOIN users s ON s.id = a.user_id
     WHERE n.kind IN ('attendance_late', 'attendance_absent', 'attendance')
     ORDER BY d.created_at DESC, d.id DESC LIMIT ?`
  ).all(limit);
  res.json({ history: rows });
});

// Authorized attendance correction (admin only).
router.patch('/admin/attendance/:id', requireAuth, requireRole('admin'), (req, res) => {
  const logId = Number(req.params.id);
  if (!Number.isInteger(logId)) return res.status(400).json({ error: 'Invalid attendance record id' });
  const { status, note } = req.body || {};
  try {
    const updated = attendance.correctAttendanceRecord(logId, { status, note }, req.user.id);
    res.json({ ok: true, log: updated });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// Manually run late + absence notification processing (admin/staff).
router.post('/admin/attendance/run-notifications', requireAuth, requireRole('admin', 'staff'), (req, res) => {
  const cutoff = attendance.getLateThreshold();
  const lateLogs = db.prepare(
    `SELECT * FROM attendance_logs
     WHERE kind = 'gate' AND direction = 'in'
       AND (status = 'late' OR CAST(strftime('%H:%M', recorded_at) AS TEXT) > ?)
     ORDER BY recorded_at DESC LIMIT 200`
  ).all(cutoff);
  let lateSent = 0;
  for (const log of lateLogs) lateSent += attendance.notifyLateAttendance(log).length;
  const absentSent = attendance.processAbsenceNotifications().length;
  attendance.auditLog(req.user.id, 'attendance.notifications.run', 'attendance', 'bulk', { lateSent, absentSent });
  res.json({ ok: true, lateSent, absentSent });
});

// ---------- Parent: linked students ----------
router.get('/parent/students', requireAuth, requireRole('parent'), (req, res) => {
  const rows = db.prepare(
    `SELECT s.id, s.name, s.email, s.student_id, l.linked_at, l.status AS link_status
     FROM parent_student_links l
     JOIN users s ON s.id = l.student_user_id
     WHERE l.parent_user_id = ? AND l.status = 'active' AND s.role = 'student'
     ORDER BY s.name`
  ).all(req.user.id);
  res.json({ students: rows });
});

router.get('/parent/students/:studentId/attendance', requireAuth, requireRole('parent'), (req, res) => {
  const studentId = Number(req.params.studentId);
  if (!Number.isInteger(studentId) || !attendance.isLinkedParent(req.user.id, studentId)) {
    return res.status(403).json({ error: 'Not linked to this student' });
  }
  const student = db.prepare('SELECT id, name, email, student_id FROM users WHERE id = ? AND role = ?').get(studentId, 'student');
  if (!student) return res.status(404).json({ error: 'Student not found' });
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const logs = db.prepare(
    `SELECT id, kind, direction, status, source, location, note, recorded_at
     FROM attendance_logs WHERE user_id = ? ORDER BY recorded_at DESC, id DESC LIMIT ?`
  ).all(studentId, limit);
  res.json({ student, logs });
});

router.get('/parent/students/:studentId/notifications', requireAuth, requireRole('parent'), (req, res) => {
  const studentId = Number(req.params.studentId);
  if (!Number.isInteger(studentId) || !attendance.isLinkedParent(req.user.id, studentId)) {
    return res.status(403).json({ error: 'Not linked to this student' });
  }
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
  const items = db.prepare(
    `SELECT id, title, body, kind, is_read, created_at, related_type, related_id
     FROM notifications WHERE user_id = ? ORDER BY is_read ASC, id DESC LIMIT ?`
  ).all(req.user.id, limit);
  const unread = db.prepare('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND is_read = 0').get(req.user.id).c;
  res.json({ items, unreadCount: unread, studentId });
});

router.get('/parent/notifications/unread-count', requireAuth, requireRole('parent'), (req, res) => {
  const unread = db.prepare('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND is_read = 0').get(req.user.id).c;
  res.json({ unreadCount: unread });
});

// Parent inbox: all notifications for this parent (one inbox for all linked children).
// Student name is resolved from the related attendance record when available.
router.get('/parent/notifications', requireAuth, requireRole('parent'), (req, res) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
  const items = db.prepare(
    `SELECT n.id, n.title, n.body, n.kind, n.is_read, n.created_at, n.related_type, n.related_id,
            s.name AS student_name, s.student_id AS student_id
     FROM notifications n
     LEFT JOIN attendance_logs a ON a.id = n.related_id AND n.related_type = 'attendance'
     LEFT JOIN users s ON s.id = a.user_id
     WHERE n.user_id = ?
     ORDER BY n.is_read ASC, n.id DESC LIMIT ?`
  ).all(req.user.id, limit);
  const unread = db.prepare('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND is_read = 0').get(req.user.id).c;
  res.json({ items, unreadCount: unread });
});

router.post('/parent/notifications/:id/read', requireAuth, requireRole('parent'), (req, res) => {
  const n = db.prepare('SELECT id, user_id FROM notifications WHERE id = ?').get(req.params.id);
  if (!n) return res.status(404).json({ error: 'Notification not found' });
  if (n.user_id !== req.user.id) return res.status(403).json({ error: 'Not your notification' });
  db.prepare('UPDATE notifications SET is_read = 1 WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

router.post('/parent/notifications/read-all', requireAuth, requireRole('parent'), (req, res) => {
  db.prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ? AND is_read = 0').run(req.user.id);
  res.json({ ok: true });
});

module.exports = router;
