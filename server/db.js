const Database = require('better-sqlite3');
const path = require('path');
const bcrypt = require('bcryptjs');

const db = new Database(process.env.DB_PATH || path.join(__dirname, '..', 'kahe.sqlite'));
db.pragma('journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'student', -- student | staff | admin
  student_id TEXT,                      -- roll / registration number (students)
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS menu_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  price REAL NOT NULL,
  category TEXT NOT NULL DEFAULT 'Food & Meals', -- Food & Meals | Snacks & Beverages
  stock_quantity INTEGER, -- NULL means no quantity limit
  available INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  total REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | paid | picked_up | expired | cancelled
  qr_token TEXT,             -- jti of the pickup token (legacy compatibility)
  qr_token_value TEXT,       -- the exact signed JWT issued at payment time
  created_at TEXT DEFAULT (datetime('now')),
  paid_at TEXT,
  expires_at TEXT,           -- pickup deadline, only set after payment
  reservation_expires_at TEXT, -- unpaid orders release their stock after this
  picked_up_at TEXT,
  picked_up_by INTEGER,      -- staff/admin user id who confirmed pickup
  cancelled_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_orders_status_expiry ON orders(status, expires_at);

CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL,
  menu_item_id INTEGER NOT NULL,
  qty INTEGER NOT NULL,
  price_each REAL NOT NULL,
  FOREIGN KEY(order_id) REFERENCES orders(id),
  FOREIGN KEY(menu_item_id) REFERENCES menu_items(id)
);

CREATE TABLE IF NOT EXISTS refunds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL UNIQUE,   -- one refund decision per order
  user_id INTEGER NOT NULL,
  amount REAL NOT NULL,
  reason TEXT NOT NULL,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'requested', -- requested | approved | rejected
  created_at TEXT DEFAULT (datetime('now')),
  resolved_at TEXT,
  resolved_by TEXT,                  -- staff/admin id, or 'auto' for system refunds
  FOREIGN KEY(order_id) REFERENCES orders(id),
  FOREIGN KEY(user_id) REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_refunds_status ON refunds(status);

CREATE TABLE IF NOT EXISTS announcements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  posted_by TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS buses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bus_number TEXT NOT NULL,
  route_name TEXT NOT NULL,
  current_position REAL NOT NULL DEFAULT 0, -- float index into bus_stops (0 = at first stop)
  minutes_per_stop REAL NOT NULL DEFAULT 3, -- used to estimate scheduled time between stops
  delay_minutes REAL NOT NULL DEFAULT 0     -- current delay vs schedule, shown like a live update
);

CREATE TABLE IF NOT EXISTS bus_stops (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bus_id INTEGER NOT NULL,
  stop_name TEXT NOT NULL,
  stop_order INTEGER NOT NULL, -- 0-indexed, last stop = campus
  distance_km REAL NOT NULL DEFAULT 0,
  FOREIGN KEY(bus_id) REFERENCES buses(id)
);

CREATE TABLE IF NOT EXISTS student_status (
  user_id INTEGER PRIMARY KEY,
  attendance_pct REAL NOT NULL,
  fee_status TEXT NOT NULL,
  library_books_due INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Digital identity: one active signed QR token per student (token value never stores PII).
CREATE TABLE IF NOT EXISTS student_identity_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  token_jti TEXT NOT NULL UNIQUE,
  token_value TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active', -- active | revoked | replaced
  issued_at TEXT DEFAULT (datetime('now')),
  revoked_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_identity_user_status ON student_identity_tokens(user_id, status);

-- Attendance: gate entry/exit and classroom attendance.
CREATE TABLE IF NOT EXISTS attendance_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  kind TEXT NOT NULL, -- gate | classroom
  direction TEXT, -- in | out (gate); NULL for classroom
  status TEXT NOT NULL DEFAULT 'present', -- present | absent | late
  source TEXT NOT NULL DEFAULT 'manual', -- qr | manual
  location TEXT,
  note TEXT,
  marked_by INTEGER, -- staff/admin user id
  recorded_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY(user_id) REFERENCES users(id),
  FOREIGN KEY(marked_by) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_attendance_user_time ON attendance_logs(user_id, recorded_at DESC);

-- Fee assignments (admin assigns a fee to a student).
CREATE TABLE IF NOT EXISTS fee_assignments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  total_amount REAL NOT NULL,
  due_date TEXT,
  created_by INTEGER,
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY(user_id) REFERENCES users(id),
  FOREIGN KEY(created_by) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_fee_assignments_user ON fee_assignments(user_id);

-- Fee payments / transactions (supports partial installments).
CREATE TABLE IF NOT EXISTS fee_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  assignment_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  amount REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'INR',
  method TEXT NOT NULL DEFAULT 'mock', -- mock | razorpay | cash
  status TEXT NOT NULL DEFAULT 'pending', -- pending | paid | failed | refunded
  razorpay_order_id TEXT,
  razorpay_payment_id TEXT,
  razorpay_signature TEXT,
  receipt_no TEXT,
  idempotency_key TEXT,
  notes TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  paid_at TEXT,
  verified_at TEXT,
  FOREIGN KEY(assignment_id) REFERENCES fee_assignments(id),
  FOREIGN KEY(user_id) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_fee_payments_assignment ON fee_payments(assignment_id);
CREATE INDEX IF NOT EXISTS idx_fee_payments_user ON fee_payments(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_fee_payments_rzp_order ON fee_payments(razorpay_order_id) WHERE razorpay_order_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_fee_payments_idempotency ON fee_payments(idempotency_key) WHERE idempotency_key IS NOT NULL;

-- Parent/guardian contact info for a student.
CREATE TABLE IF NOT EXISTS parent_contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  relation TEXT,
  phone TEXT,
  email TEXT,
  is_primary INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY(user_id) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_parent_contacts_user ON parent_contacts(user_id);

-- In-app notifications.
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'info',
  is_read INTEGER NOT NULL DEFAULT 0,
  related_type TEXT,     -- e.g. 'attendance'
  related_id INTEGER,    -- e.g. attendance_logs.id
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY(user_id) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, is_read, created_at DESC);

-- Parent/guardian users linked to students (secure, admin-managed; never inferred from email/username).
CREATE TABLE IF NOT EXISTS parent_student_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  parent_user_id INTEGER NOT NULL,
  student_user_id INTEGER NOT NULL,
  linked_by INTEGER,
  linked_at TEXT DEFAULT (datetime('now')),
  status TEXT NOT NULL DEFAULT 'active', -- active | revoked
  FOREIGN KEY(parent_user_id) REFERENCES users(id),
  FOREIGN KEY(student_user_id) REFERENCES users(id),
  FOREIGN KEY(linked_by) REFERENCES users(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_parent_student_links_unique
  ON parent_student_links(parent_user_id, student_user_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_parent_student_links_parent ON parent_student_links(parent_user_id, status);
CREATE INDEX IF NOT EXISTS idx_parent_student_links_student ON parent_student_links(student_user_id, status);

-- Notification delivery tracking (in-app now; SMS/email/WhatsApp providers plug in later).
CREATE TABLE IF NOT EXISTS notification_delivery (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  notification_id INTEGER NOT NULL,
  channel TEXT NOT NULL DEFAULT 'in_app', -- in_app | sms | email | whatsapp
  status TEXT NOT NULL DEFAULT 'sent',    -- sent | failed | pending | corrected
  delivered_at TEXT,
  provider_reference TEXT,
  error_message TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY(notification_id) REFERENCES notifications(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_notification_delivery_notif ON notification_delivery(notification_id);
CREATE INDEX IF NOT EXISTS idx_notification_delivery_channel_status ON notification_delivery(channel, status);

-- Tracks one-time upgrades so staff edits are never overwritten on restart.
CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY,
  value TEXT
);

-- Centralized application settings (non-secret config stored as JSON).
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_by INTEGER,
  updated_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY(updated_by) REFERENCES users(id)
);

-- Audit log for sensitive/admin actions.
CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_user_id INTEGER,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  details_json TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY(actor_user_id) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_entity ON audit_logs(entity_type, entity_id);

-- Messaging: conversations and membership.
CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL DEFAULT 'direct', -- direct | group
  title TEXT,
  created_by INTEGER,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  last_message_at TEXT,
  last_message_preview TEXT,
  is_announcement INTEGER NOT NULL DEFAULT 0,
  metadata_json TEXT,
  FOREIGN KEY(created_by) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_conversations_updated ON conversations(updated_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS conversation_members (
  conversation_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  role TEXT NOT NULL DEFAULT 'member', -- member | admin
  joined_at TEXT DEFAULT (datetime('now')),
  last_read_message_id INTEGER DEFAULT 0,
  muted INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  removed_at TEXT,
  PRIMARY KEY (conversation_id, user_id),
  FOREIGN KEY(conversation_id) REFERENCES conversations(id),
  FOREIGN KEY(user_id) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_conv_members_user ON conversation_members(user_id, archived, removed_at);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL,
  sender_user_id INTEGER NOT NULL,
  body TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'text',
  reply_to_message_id INTEGER,
  created_at TEXT DEFAULT (datetime('now')),
  edited_at TEXT,
  deleted_at TEXT,
  deleted_by INTEGER,
  metadata_json TEXT,
  FOREIGN KEY(conversation_id) REFERENCES conversations(id),
  FOREIGN KEY(sender_user_id) REFERENCES users(id),
  FOREIGN KEY(reply_to_message_id) REFERENCES messages(id),
  FOREIGN KEY(deleted_by) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender_user_id, id DESC);
`);

// Schema upgrades for databases created by older versions.
function ensureColumn(table, column, ddl) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some(columnInfo => columnInfo.name === column)) db.exec(ddl);
}
ensureColumn('menu_items', 'category', "ALTER TABLE menu_items ADD COLUMN category TEXT NOT NULL DEFAULT 'Food & Meals'");
ensureColumn('menu_items', 'stock_quantity', 'ALTER TABLE menu_items ADD COLUMN stock_quantity INTEGER');
ensureColumn('orders', 'qr_token_value', 'ALTER TABLE orders ADD COLUMN qr_token_value TEXT');
ensureColumn('orders', 'reservation_expires_at', 'ALTER TABLE orders ADD COLUMN reservation_expires_at TEXT');

// User/settings/profile upgrades
ensureColumn('users', 'phone', "ALTER TABLE users ADD COLUMN phone TEXT");
ensureColumn('users', 'department', "ALTER TABLE users ADD COLUMN department TEXT");
ensureColumn('users', 'year', "ALTER TABLE users ADD COLUMN year TEXT");
ensureColumn('users', 'token_version', "ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0");
ensureColumn('users', 'password_changed_at', "ALTER TABLE users ADD COLUMN password_changed_at TEXT");

// Fee/payment hardening upgrades
ensureColumn('fee_payments', 'amount_paise', "ALTER TABLE fee_payments ADD COLUMN amount_paise INTEGER");
ensureColumn('fee_payments', 'gateway_order_amount_paise', "ALTER TABLE fee_payments ADD COLUMN gateway_order_amount_paise INTEGER");
ensureColumn('fee_payments', 'gateway_currency', "ALTER TABLE fee_payments ADD COLUMN gateway_currency TEXT");
ensureColumn('fee_payments', 'updated_at', "ALTER TABLE fee_payments ADD COLUMN updated_at TEXT");
ensureColumn('fee_payments', 'failure_reason', "ALTER TABLE fee_payments ADD COLUMN failure_reason TEXT");
ensureColumn('fee_payments', 'cancelled_at', "ALTER TABLE fee_payments ADD COLUMN cancelled_at TEXT");
ensureColumn('fee_payments', 'refunded_at', "ALTER TABLE fee_payments ADD COLUMN refunded_at TEXT");

// Backfill amount_paise for existing rows
try {
  db.exec(`UPDATE fee_payments SET amount_paise = CAST(ROUND(amount * 100) AS INTEGER) WHERE amount_paise IS NULL AND amount IS NOT NULL`);
} catch (e) { /* ignore */ }

db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_fee_payments_rzp_payment ON fee_payments(razorpay_payment_id) WHERE razorpay_payment_id IS NOT NULL AND status = 'paid'`);
ensureColumn('orders', 'cancelled_at', 'ALTER TABLE orders ADD COLUMN cancelled_at TEXT');
ensureColumn('orders', 'picked_up_by', 'ALTER TABLE orders ADD COLUMN picked_up_by INTEGER REFERENCES users(id)');
ensureColumn('users', 'student_id', 'ALTER TABLE users ADD COLUMN student_id TEXT');

// Notification schema upgrades for existing databases.
ensureColumn('notifications', 'related_type', 'ALTER TABLE notifications ADD COLUMN related_type TEXT');
ensureColumn('notifications', 'related_id', 'ALTER TABLE notifications ADD COLUMN related_id INTEGER');
db.exec(
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_attendance_session
   ON notifications(user_id, related_type, related_id, kind)
   WHERE related_type IS NOT NULL AND related_id IS NOT NULL`
);
db.exec(
  "UPDATE orders SET reservation_expires_at = datetime(created_at, '+15 minutes') WHERE reservation_expires_at IS NULL AND status = 'pending'"
);

function runOnce(key, upgrade) {
  if (db.prepare('SELECT 1 FROM app_meta WHERE key = ?').get(key)) return;
  upgrade();
  db.prepare('INSERT INTO app_meta (key, value) VALUES (?, ?)').run(key, new Date().toISOString());
}

// ---- Seed data (only if empty) ----
const userCount = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
if (userCount === 0) {
  const insertUser = db.prepare(
    'INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)'
  );
  const pass = bcrypt.hashSync('password123', 8);
  insertUser.run('Demo Student', 'student@college.edu', pass, 'student');
  insertUser.run('Canteen Staff', 'staff@college.edu', pass, 'staff');
  insertUser.run('College Admin', 'admin@college.edu', pass, 'admin');

  const insertMenu = db.prepare(
    'INSERT INTO menu_items (name, price, category, stock_quantity, available) VALUES (?, ?, ?, ?, 1)'
  );
  insertMenu.run('Masala Dosa', 50, 'Food & Meals', 15);
  insertMenu.run('Idly (3 pcs)', 35, 'Food & Meals', 15);
  insertMenu.run('Parotta (2 pcs)', 45, 'Food & Meals', 15);
  insertMenu.run('Fried Rice', 60, 'Food & Meals', 15);
  insertMenu.run('Veg Sandwich', 40, 'Snacks & Beverages', null);
  insertMenu.run('Samosa (2 pcs)', 20, 'Snacks & Beverages', null);
  insertMenu.run('Veg Puff', 15, 'Snacks & Beverages', null);
  insertMenu.run('Veg Burger', 55, 'Snacks & Beverages', null);
  insertMenu.run('Tea', 12, 'Snacks & Beverages', null);
  insertMenu.run('Cold Coffee', 35, 'Snacks & Beverages', null);

  db.prepare(
    'INSERT INTO announcements (title, body, posted_by) VALUES (?, ?, ?)'
  ).run(
    'Mid-sem exam timetable released',
    'Check the notice board / student portal for your exam schedule. Hall tickets available from Monday.',
    'Exam Cell'
  );
  db.prepare(
    'INSERT INTO announcements (title, body, posted_by) VALUES (?, ?, ?)'
  ).run(
    'Canteen new menu items',
    'Fried rice and cold coffee added to the canteen menu starting this week.',
    'Canteen Committee'
  );

  const insertBus = db.prepare(
    'INSERT INTO buses (bus_number, route_name, current_position, minutes_per_stop, delay_minutes) VALUES (?, ?, ?, ?, ?)'
  );
  const insertStop = db.prepare(
    'INSERT INTO bus_stops (bus_id, stop_name, stop_order, distance_km) VALUES (?, ?, ?, ?)'
  );

  // stops: array of [name, distanceKm]
  function seedBus(busNumber, routeName, stops, minutesPerStop, startPosition, delayMinutes) {
    const busId = insertBus
      .run(busNumber, routeName, startPosition, minutesPerStop, delayMinutes)
      .lastInsertRowid;
    stops.forEach(([stopName, distanceKm], idx) => insertStop.run(busId, stopName, idx, distanceKm));
  }

  seedBus('#067', 'Route 1 - City Center', [
    ['City Center', 0],
    ['Main Market', 3],
    ['Bus Stand', 9],
    ['Ring Road', 15],
    ['College Gate', 21]
  ], 4, 1.3, 6);

  seedBus('#124', 'Route 2 - Railway Station', [
    ['Railway Station', 0],
    ['Old Bus Stand', 5],
    ['Anna Nagar', 12],
    ['College Gate', 18]
  ], 5, 3, 9);

  seedBus('#052', 'Route 3 - Bus Stand', [
    ['Central Bus Stand', 0],
    ['Textile Market', 4],
    ['Kumar Nagar', 10],
    ['PN Road', 16],
    ['College Gate', 22]
  ], 3.5, 0.4, 3);

  db.prepare(
    'INSERT INTO student_status (user_id, attendance_pct, fee_status, library_books_due) VALUES (1, 87.5, ?, 1)'
  ).run('Pending');
}

// Legacy data cleanup runs exactly once AFTER seeding, so a fresh database
// never gets duplicate items and staff edits survive restarts.
runOnce('legacy-menu-fixes-v1', () => {
  const setMenuCategory = db.prepare('UPDATE menu_items SET category = ? WHERE name = ?');
  [
    ['Food & Meals', 'Masala Dosa'],
    ['Food & Meals', 'Fried Rice'],
    ['Snacks & Beverages', 'Veg Sandwich'],
    ['Snacks & Beverages', 'Samosa (2 pcs)'],
    ['Snacks & Beverages', 'Cold Coffee'],
    ['Snacks & Beverages', 'Veg Puff']
  ].forEach(([category, name]) => setMenuCategory.run(category, name));
  db.prepare(
    "UPDATE menu_items SET stock_quantity = 15 WHERE category = 'Food & Meals' AND stock_quantity IS NULL"
  ).run();
});

runOnce('legacy-menu-items-v1', () => {
  const insertMenuIfMissing = db.prepare(
    `INSERT INTO menu_items (name, price, category, stock_quantity, available)
     SELECT ?, ?, ?, ?, 1
     WHERE NOT EXISTS (SELECT 1 FROM menu_items WHERE name = ?)`
  );
  [
    ['Idly (3 pcs)', 35, 'Food & Meals', 15],
    ['Parotta (2 pcs)', 45, 'Food & Meals', 15],
    ['Veg Burger', 55, 'Snacks & Beverages', null],
    ['Tea', 12, 'Snacks & Beverages', null]
  ].forEach(([name, price, category, stock]) => insertMenuIfMissing.run(name, price, category, stock, name));
});

// Demo fee assignment for the seeded student (id 1) so the fee dashboard is usable out of the box.
runOnce('seed-demo-fee-v1', () => {
  const student = db.prepare("SELECT id FROM users WHERE email = ?").get('student@college.edu');
  if (!student) return;
  const exists = db.prepare('SELECT 1 FROM fee_assignments WHERE user_id = ?').get(student.id);
  if (exists) return;
  const info = db.prepare(
    "INSERT INTO fee_assignments (user_id, title, total_amount, due_date, created_by) VALUES (?, ?, ?, ?, NULL)"
  ).run(student.id, 'Semester Tuition Fee', 100000, '2026-12-31');
  db.prepare('INSERT INTO notifications (user_id, title, body, kind) VALUES (?, ?, ?, ?)').run(
    student.id,
    'Fee assigned',
    'Semester Tuition Fee (₹100000) has been assigned to your account. You can pay in installments.',
    'fee'
  );
});


module.exports = db;
