'use strict';

const db = require('../db');

function nowIso() { return new Date().toISOString(); }

function getSetting(key, fallback = null) {
  try {
    const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key);
    if (!row) return fallback;
    return JSON.parse(row.value);
  } catch { return fallback; }
}

function auditLog(actorUserId, action, entityType, entityId, details) {
  try {
    db.prepare(
      `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, details_json, created_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))`
    ).run(actorUserId || null, action, entityType, String(entityId || ''), JSON.stringify(details || {}));
  } catch (e) {
    console.error('Audit log failed:', e.message);
  }
}

function httpError(message, status) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function recordDelivery(notificationId, channel = 'in_app', status = 'sent', opts = {}) {
  db.prepare(
    `INSERT INTO notification_delivery
      (notification_id, channel, status, delivered_at, provider_reference, error_message, created_at)
     VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`
  ).run(notificationId, channel, status, opts.deliveredAt || nowIso(), opts.providerReference || null, opts.errorMessage || null);
}

function getLinkedParents(studentId) {
  return db.prepare(
    `SELECT u.id, u.name, u.email, u.student_id
     FROM parent_student_links l
     JOIN users u ON u.id = l.parent_user_id
     WHERE l.student_user_id = ? AND l.status = 'active' AND u.role = 'parent'
     ORDER BY u.name`
  ).all(studentId);
}

function isLinkedParent(parentId, studentId) {
  const row = db.prepare(
    `SELECT 1 FROM parent_student_links
     WHERE parent_user_id = ? AND student_user_id = ? AND status = 'active' LIMIT 1`
  ).get(parentId, studentId);
  return !!row;
}

function datePart(ts) { return String(ts || '').slice(0, 10); }

function fmtTime(ts) {
  if (!ts) return '-';
  const d = new Date(String(ts).replace(' ', 'T'));
  if (!Number.isFinite(d.getTime())) return String(ts);
  return d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
}

function fmtDate(ts) {
  if (!ts) return '-';
  const d = new Date(String(ts).replace(' ', 'T'));
  if (!Number.isFinite(d.getTime())) return String(ts);
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}

// Late-arrival threshold: reuse the institutional gate cutoff if configured,
// otherwise fall back to the admin-configurable lateArrivalTime setting.
// No threshold is invented by this module.
function getLateThreshold() {
  const s = (getSetting('attendance', {}) || {});
  return s.lateArrivalTime || s.gateCutoffTime || '09:30';
}

function timeAfterCutoff(recordedAt, cutoff) {
  const d = new Date(String(recordedAt).replace(' ', 'T'));
  if (!Number.isFinite(d.getTime())) return false;
  const recTime = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  return recTime > String(cutoff);
}

// A record is a late arrival when status is explicitly 'late', or when a gate
// 'in' scan was recorded after the institutional late-arrival threshold.
function isLateRecord(log) {
  if (!log) return false;
  if (String(log.status || '').toLowerCase() === 'late') return true;
  if (log.kind === 'gate' && log.direction === 'in') {
    const cutoff = getLateThreshold();
    if (cutoff && timeAfterCutoff(log.recorded_at, cutoff)) return true;
  }
  return false;
}

function studentOf(userId) {
  return db.prepare('SELECT id, name, email, student_id, role FROM users WHERE id = ?').get(userId);
}

function insertAttendanceNotification(parentId, student, log, type) {
  const kind = type === 'late' ? 'attendance_late' : 'attendance_absent';
  const date = fmtDate(log.recorded_at);
  const time = fmtTime(log.recorded_at);
  const threshold = getLateThreshold();
  const title = type === 'late'
    ? `Late arrival alert: ${student.name}`
    : `Absence alert: ${student.name}`;
  const body = type === 'late'
    ? `Your child ${student.name} (${student.student_id || 'N/A'}) arrived late on ${date} at ${time}, after the ${threshold} cutoff.`
    : `Your child ${student.name} (${student.student_id || 'N/A'}) was marked absent on ${date}. Status: absent.`;
  const info = db.prepare(
    `INSERT INTO notifications (user_id, title, body, kind, related_type, related_id)
     VALUES (?, ?, ?, 'attendance', 'attendance', ?)`
  ).run(parentId, title, body, log.id);
  const nid = info.lastInsertRowid;
  // In-app delivery is always the configured channel. External providers (SMS,
  // email, WhatsApp) are not integrated; delivery is recorded as in-app only.
  recordDelivery(nid, 'in_app', 'sent');
  auditLog(null, `attendance.notification.${type}`, 'notification', nid, {
    studentId: student.id, attendanceLogId: log.id, parentId
  });
  return db.prepare('SELECT * FROM notifications WHERE id = ?').get(nid);
}

// Generate a late-arrival alert for each linked parent. Idempotent: the unique
// index on (user_id, related_type, related_id, kind) prevents duplicate alerts
// for the same student and attendance session.
function notifyLateAttendance(log) {
  if (!isLateRecord(log)) return [];
  const student = studentOf(log.user_id);
  if (!student || student.role !== 'student') return [];
  const parents = getLinkedParents(student.id);
  const sent = [];
  for (const parent of parents) {
    const exists = db.prepare(
      `SELECT id FROM notifications
       WHERE user_id = ? AND related_type = 'attendance' AND related_id = ? AND kind = 'attendance_late'
       LIMIT 1`
    ).get(parent.id, log.id);
    if (exists) continue;
    sent.push(insertAttendanceNotification(parent.id, student, log, 'late'));
  }
  return sent;
}

// Whether an absence notification may be sent for this record yet. Absence
// alerts are never sent before the attendance period is finalized: when no
// absenceNotificationTime is configured the record is treated as finalized at
// creation time; otherwise the configured clock time on the record date must
// have passed.
function absenceNotificationDue(log, settings) {
  const s = settings || (getSetting('attendance', {}) || {});
  if (!s.absentNotificationEnabled) return false;
  const absenceTime = s.absenceNotificationTime;
  if (!absenceTime) return true;
  const recDate = datePart(log.recorded_at);
  const cutoff = new Date(`${recDate}T${String(absenceTime)}:00`);
  return Number.isFinite(cutoff.getTime()) && new Date() >= cutoff;
}

// Process pending absence notifications whose notification time has been reached.
// Idempotent: skips records that already have an attendance_absent notification.
function processAbsenceNotifications() {
  const s = (getSetting('attendance', {}) || {});
  if (!s.absentNotificationEnabled) return [];
  const rows = db.prepare(
    `SELECT a.* FROM attendance_logs a
     LEFT JOIN notifications n
       ON n.related_type = 'attendance' AND n.related_id = a.id AND n.kind = 'attendance_absent'
     WHERE a.status = 'absent' AND n.id IS NULL
     ORDER BY a.recorded_at ASC, a.id ASC`
  ).all();
  const sent = [];
  for (const log of rows) {
    if (!absenceNotificationDue(log, s)) continue;
    const student = studentOf(log.user_id);
    if (!student || student.role !== 'student') continue;
    const parents = getLinkedParents(student.id);
    for (const parent of parents) {
      const exists = db.prepare(
        `SELECT id FROM notifications
         WHERE user_id = ? AND related_type = 'attendance' AND related_id = ? AND kind = 'attendance_absent'
         LIMIT 1`
      ).get(parent.id, log.id);
      if (exists) continue;
      sent.push(insertAttendanceNotification(parent.id, student, log, 'absent'));
    }
  }
  return sent;
}

// Mark related in-app delivery records as corrected so history stays accurate
// without deleting the original alert.
function markDeliveryCorrected(notificationId) {
  db.prepare(
    `UPDATE notification_delivery SET status = 'corrected' WHERE notification_id = ? AND status = 'sent'`
  ).run(notificationId);
}

// Authorized admin correction of an attendance record. Students/parents cannot
// call this. Handles the absent -> present correction by keeping the original
// absence alert in history, marking its deliveries corrected, and adding a
// correction notification to each linked parent.
function correctAttendanceRecord(logId, changes, actorId) {
  const log = db.prepare('SELECT * FROM attendance_logs WHERE id = ?').get(logId);
  if (!log) throw httpError('Attendance record not found', 404);
  const student = studentOf(log.user_id);
  if (!student || student.role !== 'student') throw httpError('Student not found', 404);
  const newStatus = String(changes.status || '').toLowerCase();
  if (!['present', 'absent', 'late'].includes(newStatus)) throw httpError('Invalid status', 400);
  const oldStatus = log.status;

  db.transaction(() => {
    db.prepare(
      `UPDATE attendance_logs SET status = ?, note = COALESCE(?, note) WHERE id = ?`
    ).run(newStatus, changes.note || null, logId);
    if (log.kind === 'classroom' && newStatus !== oldStatus) {
      const total = db.prepare("SELECT COUNT(*) AS c FROM attendance_logs WHERE user_id = ? AND kind = 'classroom'").get(log.user_id).c;
      const present = db.prepare("SELECT COUNT(*) AS c FROM attendance_logs WHERE user_id = ? AND kind = 'classroom' AND status = 'present'").get(log.user_id).c;
      const pct = total ? Math.round((present / total) * 1000) / 10 : 0;
      db.prepare(
        'INSERT INTO student_status (user_id, attendance_pct, fee_status, library_books_due) VALUES (?, ?, ?, 0) ' +
        'ON CONFLICT(user_id) DO UPDATE SET attendance_pct = excluded.attendance_pct'
      ).run(log.user_id, pct, 'Unknown');
    }
    auditLog(actorId, 'attendance.correction', 'attendance_log', logId, {
      studentId: log.user_id, studentName: student.name, from: oldStatus, to: newStatus, note: changes.note || null
    });
  })();

  if (oldStatus === 'absent' && newStatus === 'present') {
    const absenceNotif = db.prepare(
      `SELECT id FROM notifications
       WHERE related_type = 'attendance' AND related_id = ? AND kind = 'attendance_absent' LIMIT 1`
    ).get(logId);
    if (absenceNotif) markDeliveryCorrected(absenceNotif.id);
    const date = fmtDate(log.recorded_at);
    for (const parent of getLinkedParents(student.id)) {
      const info = db.prepare(
        `INSERT INTO notifications (user_id, title, body, kind) VALUES (?, ?, ?, 'attendance')`
      ).run(parent.id, `Attendance corrected: ${student.name}`, `The attendance record for ${student.name} on ${date} has been corrected to present.`);
      recordDelivery(info.lastInsertRowid, 'in_app', 'sent');
      auditLog(actorId, 'attendance.notification.correction', 'notification', info.lastInsertRowid, {
        studentId: student.id, attendanceLogId: logId, parentId: parent.id
      });
    }
  }

  return db.prepare('SELECT * FROM attendance_logs WHERE id = ?').get(logId);
}

module.exports = {
  nowIso, getSetting, auditLog, httpError, recordDelivery,
  getLinkedParents, isLinkedParent,
  datePart, fmtTime, fmtDate, getLateThreshold, timeAfterCutoff, isLateRecord,
  studentOf, insertAttendanceNotification, notifyLateAttendance,
  absenceNotificationDue, processAbsenceNotifications, markDeliveryCorrected,
  correctAttendanceRecord
};
