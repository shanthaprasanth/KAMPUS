const fs = require('fs');
const path = require('path');

// First run on a new machine: create a private .env with random secrets.
// It is gitignored, so every clone gets its own keys with no manual setup.
const envPath = path.join(__dirname, '..', '.env');
if (!fs.existsSync(envPath)) {
  const crypto = require('crypto');
  const secret = () => crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(envPath, [
    '# Generated automatically on first run. Delete to regenerate.',
    `JWT_SECRET=${secret()}`,
    `QR_SECRET=${secret()}`,
    'PORT=3000',
    'CORS_ORIGIN=false',
    ''
  ].join('\n'), { mode: 0o600 });
  console.log('Created .env with fresh local secrets.');
}
require('dotenv').config();

const express = require('express');
const cors = require('cors');

// Fail fast instead of serving broken auth/QR tokens if config is missing.
for (const name of ['JWT_SECRET', 'QR_SECRET']) {
  if (!process.env[name]) {
    console.error(`Missing required environment variable: ${name}. See .env.example.`);
    process.exit(1);
  }
}

const authRoutes = require('./routes/auth');
const canteenRoutes = require('./routes/canteen');
const announcementRoutes = require('./routes/announcements');
const busRoutes = require('./routes/bus');
const studentRoutes = require('./routes/student');
const featureRoutes = require('./routes/features');
const settingsRoutes = require('./routes/settings');
const messageRoutes = require('./routes/messages');
const attendanceRoutes = require('./routes/attendance');

const app = express();

// Same-origin by default. Set CORS_ORIGIN to allow a separate frontend.
app.use(cors({ origin: process.env.CORS_ORIGIN && process.env.CORS_ORIGIN !== 'false'
  ? process.env.CORS_ORIGIN
  : false }));
app.use(express.json({
  limit: '32kb',
  verify: (req, res, buf) => {
    // Preserve raw body for Razorpay webhook signature verification.
    if (req.originalUrl && req.originalUrl.startsWith('/api/fees/razorpay/webhook')) {
      req.rawBody = buf.toString('utf8');
    }
  }
}));

// API routes - one module per feature, all sharing the same auth
app.use('/api/auth', authRoutes);
app.use('/api/canteen', canteenRoutes);
app.use('/api/announcements', announcementRoutes);
app.use('/api/bus', busRoutes);
app.use('/api/student', studentRoutes);
app.use('/api', featureRoutes);
app.use('/api', settingsRoutes);
app.use('/api', messageRoutes);
app.use('/api', attendanceRoutes);

// Basic health check
app.get('/api/health', (req, res) => res.json({ ok: true }));

// Static frontend (plain HTML/CSS/JS)
app.use(express.static(path.join(__dirname, '..', 'public')));

// Unknown API paths get JSON, not the SPA shell.
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// Express 4 does not catch rejected async handlers automatically.
app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({ error: err.status ? err.message : 'Internal server error' });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, "0.0.0.0", () => {
  console.log(`KAMPUS server running on http://localhost:${PORT}`);
  console.log('Demo logins:');
  console.log('  Student: student@college.edu / password123');
  console.log('  Staff:   staff@college.edu / password123');
  console.log('  Admin:   admin@college.edu / password123');
});
