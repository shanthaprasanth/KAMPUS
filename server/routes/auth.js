const express = require('express');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const db = require('../db');
const { requireAuth } = require('../middleware/auth');
const { rateLimit } = require('../middleware/rateLimit');

const router = express.Router();
const authLimiter = rateLimit({ max: 10, windowMs: 10 * 60 * 1000 });

// Register (open registration for demo - student role only)
router.post('/register', authLimiter, (req, res) => {
  const name = String(req.body.name || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const studentId = String(req.body.studentId || '').trim();

  if (!name || !email || !password) {
    return res.status(400).json({ error: 'name, email, password are required' });
  }
  if (name.length > 80) {
    return res.status(400).json({ error: 'Name is too long' });
  }
  if (!/^[^\s@]+@college\.edu$/.test(email)) {
    return res.status(400).json({ error: 'Use your college email (@college.edu)' });
  }
  if (password.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters' });
  }
  if (studentId.length > 40 || (studentId && !/^[A-Za-z0-9/-]+$/.test(studentId))) {
    return res.status(400).json({ error: 'Student ID may contain letters, numbers, / and - only' });
  }

  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existing) return res.status(409).json({ error: 'Email already registered' });

  const hash = bcrypt.hashSync(password, 8);
  const result = db
    .prepare('INSERT INTO users (name, email, password_hash, role, student_id) VALUES (?, ?, ?, ?, ?)')
    .run(name, email, hash, 'student', studentId || null);

  const user = { id: result.lastInsertRowid, name, email, role: 'student', studentId: studentId || null };
  const token = jwt.sign(user, process.env.JWT_SECRET, { expiresIn: '12h' });
  res.json({ token, user });
});

// Login
router.post('/login', authLimiter, (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  if (!email || !password) {
    return res.status(400).json({ error: 'email and password are required' });
  }

  const row = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!row || !bcrypt.compareSync(password, row.password_hash)) {
    return res.status(401).json({ error: 'Invalid email or password' });
  }

  const user = {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    studentId: row.student_id || null
  };
  const token = jwt.sign(user, process.env.JWT_SECRET, { expiresIn: '12h' });
  res.json({ token, user });
});

// Current user info
router.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

module.exports = router;
