const express = require('express');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');

const router = express.Router();

function getSetting(key, fallback = null) {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key);
  if (!row) return fallback;
  try { return JSON.parse(row.value); } catch { return fallback; }
}
function messagingSettings() {
  const defaults = { studentToStudent:false, studentToStaff:true, studentToAdmin:true, parentToStaff:true, parentToAdmin:true, staffToAdmin:true, allowAttachments:false, editWindowMinutes:10 };
  return { ...defaults, ...(getSetting('messaging', {}) || {}) };
}
function cleanText(s, max=2000) { return String(s ?? '').trim().slice(0, max); }
function now() { return new Date().toISOString(); }

function canDirectMessage(senderRole, recipientRole) {
  const s = messagingSettings();
  const pair = [senderRole, recipientRole].sort().join('->');
  // define allowed pairs explicitly
  const allowed = new Set();
  if (s.studentToStaff) { allowed.add('staff->student'); }
  if (s.studentToAdmin) { allowed.add('admin->student'); }
  if (s.parentToStaff) { allowed.add('parent->staff'); }
  if (s.parentToAdmin) { allowed.add('admin->parent'); }
  if (s.staffToAdmin) { allowed.add('admin->staff'); }
  if (s.studentToStudent) { allowed.add('student->student'); }
  // also allow admin to message anyone, staff to message students/parents/admin per settings
  if (senderRole === 'admin') return ['student','staff','parent','admin'].includes(recipientRole);
  return allowed.has(pair);
}

function isMember(conversationId, userId) {
  return db.prepare("SELECT * FROM conversation_members WHERE conversation_id = ? AND user_id = ? AND removed_at IS NULL").get(conversationId, userId);
}

function getConversationForUser(conversationId, userId) {
  const row = db.prepare(
    `SELECT c.*, m.last_read_message_id, m.muted, m.archived, m.role AS member_role
     FROM conversations c
     JOIN conversation_members m ON m.conversation_id = c.id
     WHERE c.id = ? AND m.user_id = ? AND m.removed_at IS NULL`
  ).get(conversationId, userId);
  return row || null;
}

function unreadCountFor(conversationId, userId, lastReadId) {
  const r = db.prepare(
    `SELECT COUNT(*) AS c FROM messages
     WHERE conversation_id = ? AND id > ? AND sender_user_id <> ? AND deleted_at IS NULL`
  ).get(conversationId, Number(lastReadId || 0), userId);
  return r ? r.c : 0;
}

function otherParticipant(conversationId, userId) {
  return db.prepare(
    `SELECT u.id, u.name, u.role, u.student_id, u.email
     FROM conversation_members m JOIN users u ON u.id = m.user_id
     WHERE m.conversation_id = ? AND m.user_id <> ? AND m.removed_at IS NULL
     ORDER BY m.user_id LIMIT 1`
  ).get(conversationId, userId);
}

function listConversations(userId) {
  const rows = db.prepare(
    `SELECT c.*, m.last_read_message_id, m.muted, m.archived, m.role AS member_role
     FROM conversations c
     JOIN conversation_members m ON m.conversation_id = c.id
     WHERE m.user_id = ? AND m.removed_at IS NULL
     ORDER BY COALESCE(c.last_message_at, c.updated_at, c.created_at) DESC, c.id DESC
     LIMIT 200`
  ).all(userId);
  return rows.map(c => {
    const other = c.type === 'direct' ? otherParticipant(c.id, userId) : null;
    const title = c.type === 'direct' ? (other ? other.name : 'Conversation') : (c.title || 'Group');
    const unread = unreadCountFor(c.id, userId, c.last_read_message_id);
    return {
      id: c.id,
      type: c.type,
      title,
      isAnnouncement: !!c.is_announcement,
      lastMessageAt: c.last_message_at,
      lastMessagePreview: c.last_message_preview,
      updatedAt: c.updated_at,
      unreadCount: unread,
      muted: !!c.muted,
      archived: !!c.archived,
      memberRole: c.member_role,
      otherUser: other ? { id: other.id, name: other.name, role: other.role, studentId: other.student_id || null } : null
    };
  });
}

function canSendToConversation(conversation, user) {
  if (!conversation) return false;
  if (conversation.is_announcement && conversation.member_role !== 'admin' && user.role !== 'admin') return false;
  return true;
}

// List conversations
router.get('/messages/conversations', requireAuth, (req, res) => {
  const items = listConversations(req.user.id);
  const unreadTotal = items.reduce((a,c)=>a + (c.unreadCount||0), 0);
  res.json({ conversations: items, unreadTotal });
});

// Users eligible for direct messaging
router.get('/messages/recipients', requireAuth, (req, res) => {
  const role = req.user.role;
  const q = cleanText(req.query.q || '', 60).toLowerCase();
  let rows = [];
  if (role === 'admin') {
    rows = db.prepare("SELECT id, name, email, role, student_id FROM users WHERE id <> ? ORDER BY role, name LIMIT 200").all(req.user.id);
  } else if (role === 'staff') {
    // staff can message students/admin and (if enabled) parents
    const s = messagingSettings();
    const roles = ['admin','student'];
    if (s.parentToStaff) roles.push('parent');
    rows = db.prepare(`SELECT id, name, email, role, student_id FROM users WHERE id <> ? AND role IN (${roles.map(()=>'?').join(',')}) ORDER BY role, name LIMIT 200`).all(req.user.id, ...roles);
  } else if (role === 'student') {
    const s = messagingSettings();
    const roles = [];
    if (s.studentToAdmin) roles.push('admin');
    if (s.studentToStaff) roles.push('staff');
    if (s.studentToStudent) roles.push('student');
    if (roles.length === 0) rows = [];
    else rows = db.prepare(`SELECT id, name, email, role, student_id FROM users WHERE id <> ? AND role IN (${roles.map(()=>'?').join(',')}) ORDER BY role, name LIMIT 200`).all(req.user.id, ...roles);
  } else if (role === 'parent') {
    const s = messagingSettings();
    const roles = [];
    if (s.parentToAdmin) roles.push('admin');
    if (s.parentToStaff) roles.push('staff');
    if (roles.length === 0) rows = [];
    else rows = db.prepare(`SELECT id, name, email, role, student_id FROM users WHERE id <> ? AND role IN (${roles.map(()=>'?').join(',')}) ORDER BY role, name LIMIT 200`).all(req.user.id, ...roles);
  }
  if (q) {
    rows = rows.filter(u => (`${u.name} ${u.email} ${u.student_id || ''} ${u.role}`).toLowerCase().includes(q));
  }
  res.json({ recipients: rows.map(u => ({ id: u.id, name: u.name, email: u.email, role: u.role, studentId: u.student_id || null })) });
});

// Create or get direct conversation
router.post('/messages/conversations/direct', requireAuth, (req, res) => {
  const recipientId = Number(req.body.recipientId);
  if (!recipientId || recipientId === req.user.id) return res.status(400).json({ error: 'Valid recipient is required' });
  const recipient = db.prepare('SELECT id, name, role, student_id FROM users WHERE id = ?').get(recipientId);
  if (!recipient) return res.status(404).json({ error: 'Recipient not found' });
  if (!canDirectMessage(req.user.role, recipient.role) && !(req.user.role !== 'admin' && recipient.role === 'admin' && canDirectMessage(recipient.role, req.user.role))) {
    // allow if either direction policy allows the contact (admin can always initiate; for others check policy)
    const allowed = req.user.role === 'admin' || canDirectMessage(req.user.role, recipient.role) || canDirectMessage(recipient.role, req.user.role);
    if (!allowed) return res.status(403).json({ error: 'Messaging this user is not allowed by policy' });
  }
  // more precise permission
  if (req.user.role !== 'admin') {
    const ok = canDirectMessage(req.user.role, recipient.role) || (recipient.role === 'admin' && (messagingSettings().studentToAdmin && req.user.role==='student' || messagingSettings().parentToAdmin && req.user.role==='parent' || messagingSettings().staffToAdmin && req.user.role==='staff'));
    if (!ok) return res.status(403).json({ error: 'Messaging this user is not allowed by policy' });
  }

  // find existing direct conversation
  const existing = db.prepare(
    `SELECT c.id FROM conversations c
     JOIN conversation_members m1 ON m1.conversation_id = c.id AND m1.user_id = ? AND m1.removed_at IS NULL
     JOIN conversation_members m2 ON m2.conversation_id = c.id AND m2.user_id = ? AND m2.removed_at IS NULL
     WHERE c.type = 'direct' LIMIT 1`
  ).get(req.user.id, recipientId);
  if (existing) return res.json({ ok: true, conversation: getConversationForUser(existing.id, req.user.id) });

  const info = db.transaction(() => {
    const c = db.prepare("INSERT INTO conversations (type, created_by, updated_at) VALUES ('direct', ?, datetime('now'))").run(req.user.id);
    const cid = c.lastInsertRowid;
    db.prepare("INSERT OR IGNORE INTO conversation_members (conversation_id, user_id, role) VALUES (?, ?, 'member')").run(cid, req.user.id);
    db.prepare("INSERT OR IGNORE INTO conversation_members (conversation_id, user_id, role) VALUES (?, ?, 'member')").run(cid, recipientId);
    return cid;
  })();
  res.status(201).json({ ok: true, conversationId: info, conversation: getConversationForUser(info, req.user.id) });
});

// Create group (admin)
router.post('/messages/conversations/group', requireAuth, requireRole('admin'), (req, res) => {
  const title = cleanText(req.body.title, 120);
  const memberIds = Array.isArray(req.body.memberIds) ? [...new Set(req.body.memberIds.map(Number).filter(n => Number.isInteger(n) && n > 0))] : [];
  const isAnnouncement = !!req.body.isAnnouncement;
  if (!title) return res.status(400).json({ error: 'Group title is required' });
  if (memberIds.length < 1) return res.status(400).json({ error: 'Select at least one member' });
  const users = db.prepare(`SELECT id FROM users WHERE id IN (${memberIds.map(()=>'?').join(',')})`).all(...memberIds);
  const validIds = users.map(u => u.id);
  if (!validIds.includes(req.user.id)) validIds.push(req.user.id);
  const cid = db.transaction(() => {
    const c = db.prepare("INSERT INTO conversations (type, title, created_by, updated_at, is_announcement) VALUES ('group', ?, ?, datetime('now'), ?)").run(title, req.user.id, isAnnouncement ? 1 : 0);
    const id = c.lastInsertRowid;
    for (const uid of validIds) {
      db.prepare("INSERT OR IGNORE INTO conversation_members (conversation_id, user_id, role) VALUES (?, ?, ?)").run(id, uid, uid === req.user.id ? 'admin' : 'member');
    }
    return id;
  })();
  res.status(201).json({ ok: true, conversationId: cid, conversation: getConversationForUser(cid, req.user.id) });
});

// Get messages in a conversation
router.get('/messages/conversations/:id/messages', requireAuth, (req, res) => {
  const conversationId = Number(req.params.id);
  const conv = getConversationForUser(conversationId, req.user.id);
  if (!conv) return res.status(404).json({ error: 'Conversation not found' });
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
  const beforeId = Number(req.query.beforeId) || null;
  let rows;
  if (beforeId) {
    rows = db.prepare(
      `SELECT m.*, u.name AS sender_name, u.role AS sender_role
       FROM messages m JOIN users u ON u.id = m.sender_user_id
       WHERE m.conversation_id = ? AND m.id < ?
       ORDER BY m.id DESC LIMIT ?`
    ).all(conversationId, beforeId, limit);
  } else {
    rows = db.prepare(
      `SELECT m.*, u.name AS sender_name, u.role AS sender_role
       FROM messages m JOIN users u ON u.id = m.sender_user_id
       WHERE m.conversation_id = ?
       ORDER BY m.id DESC LIMIT ?`
    ).all(conversationId, limit);
  }
  rows.reverse();
  res.json({
    conversation: {
      id: conv.id, type: conv.type, title: conv.type === 'direct' ? (otherParticipant(conv.id, req.user.id)?.name || 'Conversation') : conv.title,
      isAnnouncement: !!conv.is_announcement, muted: !!conv.muted, archived: !!conv.archived
    },
    messages: rows.map(m => ({
      id: m.id,
      conversationId: m.conversation_id,
      senderUserId: m.sender_user_id,
      senderName: m.sender_name,
      senderRole: m.sender_role,
      body: m.deleted_at ? '' : m.body,
      kind: m.kind,
      replyToMessageId: m.reply_to_message_id,
      createdAt: m.created_at,
      editedAt: m.edited_at,
      deletedAt: m.deleted_at,
      isMine: m.sender_user_id === req.user.id
    }))
  });
});

// Send message
router.post('/messages/conversations/:id/messages', requireAuth, (req, res) => {
  const conversationId = Number(req.params.id);
  const conv = getConversationForUser(conversationId, req.user.id);
  if (!conv) return res.status(404).json({ error: 'Conversation not found' });
  if (!canSendToConversation(conv, req.user)) return res.status(403).json({ error: 'Only admins can post in this announcement conversation' });

  const body = cleanText(req.body.body, 2000);
  const replyToMessageId = req.body.replyToMessageId ? Number(req.body.replyToMessageId) : null;
  if (!body) return res.status(400).json({ error: 'Message cannot be empty' });

  if (replyToMessageId) {
    const reply = db.prepare('SELECT id FROM messages WHERE id = ? AND conversation_id = ?').get(replyToMessageId, conversationId);
    if (!reply) return res.status(400).json({ error: 'Reply target not found' });
  }

  const msg = db.transaction(() => {
    const info = db.prepare(
      `INSERT INTO messages (conversation_id, sender_user_id, body, kind, reply_to_message_id) VALUES (?, ?, ?, 'text', ?)`
    ).run(conversationId, req.user.id, body, replyToMessageId || null);
    const preview = body.length > 120 ? body.slice(0, 117) + '...' : body;
    db.prepare("UPDATE conversations SET updated_at = datetime('now'), last_message_at = datetime('now'), last_message_preview = ? WHERE id = ?").run(preview, conversationId);
    db.prepare("UPDATE conversation_members SET archived = 0 WHERE conversation_id = ? AND user_id = ?").run(conversationId, req.user.id);
    return db.prepare(`SELECT m.*, u.name AS sender_name, u.role AS sender_role FROM messages m JOIN users u ON u.id = m.sender_user_id WHERE m.id = ?`).get(info.lastInsertRowid);
  })();

  // Notify other members (in-app)
  const members = db.prepare("SELECT user_id FROM conversation_members WHERE conversation_id = ? AND user_id <> ? AND removed_at IS NULL").all(conversationId, req.user.id);
  const senderName = req.user.name || 'Someone';
  for (const m of members) {
    const pref = getSetting(`user_prefs:${m.user_id}`, {});
    if (pref && pref.messageAlerts === false) continue;
    db.prepare('INSERT INTO notifications (user_id, title, body, kind) VALUES (?, ?, ?, ?)')
      .run(m.user_id, `New message from ${senderName}`, msg.body.slice(0, 160), 'message');
  }

  res.status(201).json({ ok: true, message: {
    id: msg.id, conversationId: msg.conversation_id, senderUserId: msg.sender_user_id, senderName: msg.sender_name, senderRole: msg.sender_role,
    body: msg.body, kind: msg.kind, replyToMessageId: msg.reply_to_message_id, createdAt: msg.created_at, editedAt: msg.edited_at, deletedAt: msg.deleted_at, isMine: true
  } });
});

// Mark conversation read
router.post('/messages/conversations/:id/read', requireAuth, (req, res) => {
  const conversationId = Number(req.params.id);
  const conv = getConversationForUser(conversationId, req.user.id);
  if (!conv) return res.status(404).json({ error: 'Conversation not found' });
  const last = db.prepare('SELECT MAX(id) AS id FROM messages WHERE conversation_id = ?').get(conversationId);
  const lastId = (last && last.id) ? last.id : 0;
  db.prepare('UPDATE conversation_members SET last_read_message_id = ? WHERE conversation_id = ? AND user_id = ?').run(lastId, conversationId, req.user.id);
  res.json({ ok: true, lastReadMessageId: lastId });
});

// Edit message (sender only, within window)
router.patch('/messages/:id', requireAuth, (req, res) => {
  const id = Number(req.params.id);
  const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
  if (!msg) return res.status(404).json({ error: 'Message not found' });
  if (msg.sender_user_id !== req.user.id) return res.status(403).json({ error: 'You can only edit your own messages' });
  if (msg.deleted_at) return res.status(400).json({ error: 'Message already deleted' });
  const settings = messagingSettings();
  const windowMin = Number(settings.editWindowMinutes ?? 10);
  const created = new Date(String(msg.created_at).replace(' ', 'T') + 'Z').getTime();
  if (Number.isFinite(created) && windowMin >= 0 && (Date.now() - created) > windowMin * 60 * 1000) {
    return res.status(400).json({ error: 'Edit window has expired' });
  }
  const body = cleanText(req.body.body, 2000);
  if (!body) return res.status(400).json({ error: 'Message cannot be empty' });
  db.prepare("UPDATE messages SET body = ?, edited_at = datetime('now') WHERE id = ?").run(body, id);
  // update preview if latest
  const last = db.prepare('SELECT id FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1').get(msg.conversation_id);
  if (last && last.id === id) {
    db.prepare("UPDATE conversations SET last_message_preview = ?, updated_at = datetime('now') WHERE id = ?").run(body.slice(0,120), msg.conversation_id);
  }
  res.json({ ok: true });
});

// Delete message (soft delete)
router.delete('/messages/:id', requireAuth, (req, res) => {
  const id = Number(req.params.id);
  const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
  if (!msg) return res.status(404).json({ error: 'Message not found' });
  const isOwner = msg.sender_user_id === req.user.id;
  const isAdmin = req.user.role === 'admin';
  if (!isOwner && !isAdmin) return res.status(403).json({ error: 'Not allowed' });
  db.prepare("UPDATE messages SET deleted_at = datetime('now'), deleted_by = ?, body = '' WHERE id = ?").run(req.user.id, id);
  res.json({ ok: true });
});

// Mute/archive conversation
router.post('/messages/conversations/:id/settings', requireAuth, (req, res) => {
  const conversationId = Number(req.params.id);
  const conv = getConversationForUser(conversationId, req.user.id);
  if (!conv) return res.status(404).json({ error: 'Conversation not found' });
  const muted = req.body.muted;
  const archived = req.body.archived;
  if (typeof muted === 'boolean') db.prepare('UPDATE conversation_members SET muted = ? WHERE conversation_id = ? AND user_id = ?').run(muted ? 1 : 0, conversationId, req.user.id);
  if (typeof archived === 'boolean') db.prepare('UPDATE conversation_members SET archived = ? WHERE conversation_id = ? AND user_id = ?').run(archived ? 1 : 0, conversationId, req.user.id);
  res.json({ ok: true });
});

// Search messages for user
router.get('/messages/search', requireAuth, (req, res) => {
  const q = cleanText(req.query.q || '', 80);
  if (!q) return res.json({ results: [] });
  const like = `%${q.toLowerCase()}%`;
  const rows = db.prepare(
    `SELECT m.id, m.conversation_id, m.body, m.created_at, m.sender_user_id, u.name AS sender_name,
            c.type AS conversation_type, c.title AS conversation_title
     FROM messages m
     JOIN conversation_members cm ON cm.conversation_id = m.conversation_id AND cm.user_id = ? AND cm.removed_at IS NULL
     JOIN users u ON u.id = m.sender_user_id
     JOIN conversations c ON c.id = m.conversation_id
     WHERE m.deleted_at IS NULL AND lower(m.body) LIKE ?
     ORDER BY m.id DESC LIMIT 50`
  ).all(req.user.id, like);
  res.json({ results: rows.map(r => ({ ...r, body: r.body.slice(0, 180) })) });
});

module.exports = router;
