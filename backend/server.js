// TijusPro LMS - Node.js Backend (Express + MySQL/MariaDB)
require('dotenv').config(); // load .env (DB creds, LiveKit, secrets) into process.env
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const nodemailer = require('nodemailer');
const db = require('./db');
const { MySQLSessionStore, revokeUserSessions } = require('./sessionStore');
const { seedTutors } = require('./seeds/tutors');
const { seedTeams } = require('./seeds/teams');

const app = express();
// Status for "an outside service (Zoom, HubSpot, Kajabi) rejected the request".
// Not 502: the host's proxy replaces 5xx replies with its own HTML page, which
// hides the real error message. Not 401 either: the client treats that as
// "your login expired" and signs the user out.
const UPSTREAM_FAILED = 424;
const PORT = process.env.PORT || 8000;
// Uploads (recordings, course materials, avatars) must live OUTSIDE the
// deployed app folder, otherwise every deploy that replaces the project tree
// wipes them. Set UPLOADS_ROOT to a persistent path on the host (e.g. a
// directory in the home folder that deploys never touch). Falls back to the
// in-repo ./uploads for local development.
let UPLOADS_ROOT = process.env.UPLOADS_ROOT
  ? path.resolve(process.env.UPLOADS_ROOT)
  : path.join(__dirname, 'uploads');
let UPLOAD_DIR = path.join(UPLOADS_ROOT, 'recordings');
let MATERIALS_DIR = path.join(UPLOADS_ROOT, 'materials');
let AVATARS_DIR = path.join(UPLOADS_ROOT, 'avatars');
// Tutor application photos / CVs. Never served statically (see the /uploads
// guard below) — applicant documents are only readable by a superadmin.
let APPLICATIONS_DIR = path.join(UPLOADS_ROOT, 'applications');
const FRONTEND_DIST = path.join(__dirname, '..', 'frontend', 'dist');

// LiveKit (SFU) — used for large webinar-style sessions (50-100+ participants).
// Credentials seed from env (LIVEKIT_URL/API_KEY/API_SECRET) at boot, but a
// server saved in Settings → Integrations overrides them so the superadmin can
// point the app at a new LiveKit server without redeploying. `livekit` is the
// live cache; loadLivekitCreds() refreshes it from the DB. Get credentials from
// a LiveKit Cloud project (https://cloud.livekit.io) or a self-hosted server.
const livekit = {
  url: process.env.LIVEKIT_URL || '',            // wss://your-project.livekit.cloud
  apiKey: process.env.LIVEKIT_API_KEY || '',
  apiSecret: process.env.LIVEKIT_API_SECRET || '',
  source: (process.env.LIVEKIT_URL && process.env.LIVEKIT_API_KEY && process.env.LIVEKIT_API_SECRET) ? 'env' : 'none',
};
const livekitConfigured = () => !!(livekit.url && livekit.apiKey && livekit.apiSecret);
// Pull any stored LiveKit server from the DB and overlay it onto the env-seeded
// cache. A complete DB record (url + key + secret) wins; otherwise env stands.
async function loadLivekitCreds() {
  try {
    const s = (await db.get("SELECT livekit_url, livekit_api_key, livekit_api_secret FROM app_settings WHERE id=1")) || {};
    if (s.livekit_url && s.livekit_api_key && s.livekit_api_secret) {
      livekit.url = s.livekit_url;
      livekit.apiKey = s.livekit_api_key;
      livekit.apiSecret = s.livekit_api_secret;
      livekit.source = 'database';
    } else if (process.env.LIVEKIT_URL && process.env.LIVEKIT_API_KEY && process.env.LIVEKIT_API_SECRET) {
      livekit.url = process.env.LIVEKIT_URL;
      livekit.apiKey = process.env.LIVEKIT_API_KEY;
      livekit.apiSecret = process.env.LIVEKIT_API_SECRET;
      livekit.source = 'env';
    } else {
      livekit.url = ''; livekit.apiKey = ''; livekit.apiSecret = ''; livekit.source = 'none';
    }
  } catch (err) {
    console.warn('[livekit] could not load stored credentials:', err.message);
  }
}
// livekit-server-sdk v2 is ESM-only; load it lazily via dynamic import so this
// CommonJS file keeps working even when the package isn't installed.
let _livekitSdk = null;
async function getLiveKit() {
  if (!_livekitSdk) _livekitSdk = await import('livekit-server-sdk');
  return _livekitSdk;
}
const livekitRoomName = (sessionId) => `session-${sessionId}`;
const livekitHttpUrl = () => livekit.url.replace(/^ws/, 'http');

// The wall clock everything is measured against. Sessions are scheduled from a
// datetime-local input in the admin's local time (the academy's zone), and the
// payroll shift bands are wall-clock too — so the timestamps we record ourselves
// (joins, leaves, clock-ins) MUST be on that same clock. Using the server's
// local time is NOT enough: hosting runs in UTC, so `new Date().getHours()`
// yields UTC while the schedule is (e.g.) IST — a 5h30 gap that made the payroll
// clamp discard every session as "not taken". Pin the clock to APP_TZ instead,
// independent of where the server runs. Override via APP_TZ in .env.
const APP_TZ = process.env.APP_TZ || 'Asia/Kolkata';
// Format a Date as 'YYYY-MM-DD HH:MM:SS' in APP_TZ, no timezone suffix.
function fmtInTz(d) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: APP_TZ, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(d).reduce((o, p) => { o[p.type] = p.value; return o; }, {});
  // Intl can emit '24' for midnight in some engines; normalise to '00'.
  const hh = parts.hour === '24' ? '00' : parts.hour;
  return `${parts.year}-${parts.month}-${parts.day} ${hh}:${parts.minute}:${parts.second}`;
}
// Local 'YYYY-MM-DD HH:MM:SS' in the academy's timezone (APP_TZ).
function nowStr() {
  return fmtInTz(new Date());
}
// Parse one of our stored timestamp strings ('YYYY-MM-DD HH:MM:SS', or the same
// with a 'T') as plain wall-clock time, deliberately ignoring any timezone. We
// map it onto the UTC number line so arithmetic is stable no matter what zone
// the server runs in and DST never adds or removes an hour. Returns null when
// the string is empty or unparseable. Use this instead of `new Date(str)`
// anywhere the result feeds a payroll figure.
function parseTs(s) {
  if (!s) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(s));
  if (!m) return null;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6] || 0);
  return Number.isFinite(t) ? t : null;
}
// Whole minutes between two timestamp strings, never negative.
function durationMinutes(joinStr, leaveStr) {
  const a = parseTs(joinStr); const b = parseTs(leaveStr);
  if (a === null || b === null) return 0;
  const m = (b - a) / 60000;
  return Number.isFinite(m) && m > 0 ? Math.round(m) : 0;
}
// Is this a MySQL duplicate-key error? (replaces the old "UNIQUE" message check)
function isDup(err) {
  return !!err && (err.code === 'ER_DUP_ENTRY' || /duplicate/i.test(err.message || ''));
}

// The visitor's IP. Production sits behind Cloudflare, which sets
// CF-Connecting-IP to the real client and overwrites any value the client
// sends. X-Forwarded-For's first entry can't be trusted there: Cloudflare
// appends the real IP to whatever the client sent, so a script could rotate a
// fake first entry on every request. Without Cloudflare (local dev) fall back
// to that first entry, then the socket address.
function clientIp(req) {
  return String(req.headers['cf-connecting-ip'] || '').trim()
    || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
    || req.socket.remoteAddress || '';
}

// Soft per-client throttle for unauthenticated endpoints: at most `max` hits per
// `windowMs` per client IP. In-memory is enough: it only has to stop a script
// hammering a form, not survive restarts.
function makeRateLimiter(max, windowMs) {
  const hitsByKey = new Map();
  return (req) => {
    const key = clientIp(req);
    const now = Date.now();
    const hits = (hitsByKey.get(key) || []).filter((t) => now - t < windowMs);
    const limited = hits.length >= max;
    if (!limited) hits.push(now);
    hitsByKey.set(key, hits);
    if (hitsByKey.size > 5000) {
      for (const [k, v] of hitsByKey) if (!v.some((t) => now - t < windowMs)) hitsByKey.delete(k);
    }
    return { limited, key };
  };
}

// ============================================================
// Middleware
// ============================================================
app.use(express.json());

const ALLOWED_ORIGINS = [
  'http://localhost:5173',
  'http://localhost:3000',
  'http://127.0.0.1:5173',
];

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.includes(origin)) {
    res.header('Access-Control-Allow-Origin', origin);
  }
  res.header('Access-Control-Allow-Credentials', 'true');
  res.header('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

app.use(session({
  secret: process.env.SESSION_SECRET || 'tijuspro-secret-key-change-in-prod',
  resave: false,
  saveUninitialized: false,
  // Persist sessions in MySQL so server restarts/deploys don't log users out.
  store: new MySQLSessionStore(),
  // Slide the 7-day window forward on every request, so an actively-used
  // session never expires mid-work — only 7 days of inactivity ends it.
  rolling: true,
  cookie: {
    maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
    httpOnly: true,
    sameSite: 'lax',
  },
}));

// Serve uploaded files. Create the upload dirs, but never let a bad/unwritable
// UPLOADS_ROOT (e.g. a path the account can't write — EACCES) crash the whole
// app on boot. If the configured root can't be prepared, log loudly and fall
// back to the in-app ./uploads so the site stays up (those files won't survive
// deploys — fix UPLOADS_ROOT to a writable, persistent path you own).
function ensureUploadDirs(root) {
  for (const d of [path.join(root, 'recordings'), path.join(root, 'materials'), path.join(root, 'avatars'), path.join(root, 'applications')]) {
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  }
}
try {
  ensureUploadDirs(UPLOADS_ROOT);
} catch (err) {
  const fallback = path.join(__dirname, 'uploads');
  console.error(`[uploads] Cannot use UPLOADS_ROOT="${UPLOADS_ROOT}" (${err.code || err.message}). ` +
    `Falling back to "${fallback}". Set UPLOADS_ROOT to a writable, persistent directory you own ` +
    `(e.g. ~/domains/<site>/lms-uploads) so recordings survive deploys.`);
  UPLOADS_ROOT = fallback;
  UPLOAD_DIR = path.join(UPLOADS_ROOT, 'recordings');
  MATERIALS_DIR = path.join(UPLOADS_ROOT, 'materials');
  AVATARS_DIR = path.join(UPLOADS_ROOT, 'avatars');
  APPLICATIONS_DIR = path.join(UPLOADS_ROOT, 'applications');
  ensureUploadDirs(UPLOADS_ROOT);
}
console.log(`[uploads] serving /uploads from ${UPLOADS_ROOT}`);
// Warn loudly if uploads live inside the deployed project tree: a deploy that
// replaces the tree wipes them, and every recording/material then shows as
// "Missing". This is the #1 cause of vanished recordings — set UPLOADS_ROOT to a
// persistent path outside the app folder (see backend/.env.example).
{
  const rel = path.relative(path.resolve(__dirname, '..'), path.resolve(UPLOADS_ROOT));
  const insideAppTree = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  if (insideAppTree) {
    console.warn(`[uploads] WARNING: UPLOADS_ROOT="${UPLOADS_ROOT}" is inside the app folder, so ` +
      `recordings, course materials and avatars will be DELETED on every deploy that replaces the ` +
      `project tree (they then show as "Missing" in the app). Set UPLOADS_ROOT to a persistent ` +
      `directory outside the app, e.g. /home/<user>/lms-uploads, and restart Node.`);
  }
}
app.use('/uploads/applications', (req, res) => res.status(404).json({ error: 'Not found' }));
app.use('/uploads', express.static(UPLOADS_ROOT));

// Multer for file uploads
const upload = multer({ dest: UPLOAD_DIR });
const materialStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, MATERIALS_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    const safe = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60);
    cb(null, `${Date.now()}_${safe}${ext}`);
  },
});
const materialUpload = multer({ storage: materialStorage, limits: { fileSize: 200 * 1024 * 1024 } });
const avatarStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, AVATARS_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${req.session.userId}_${Date.now()}${ext}`);
  },
});
const avatarUpload = multer({
  storage: avatarStorage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!/^image\/(png|jpe?g|gif|webp)$/.test(file.mimetype)) {
      req.fileValidationError = 'Only image files allowed';
      return cb(null, false);
    }
    cb(null, true);
  },
});

// Public tutor application uploads: an optional photo and CV. Filenames are
// random so nothing about the applicant leaks through the name on disk.
// Allowed MIME types per field, mapped to the extension stored on disk. The
// extension comes from this map, never from the client's filename, so a file
// can't be saved (and later served) as .html/.svg.


const APPLICATION_FILE_TYPES = {
  photo: { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' },
  resume: {
    'application/pdf': '.pdf',
    'application/msword': '.doc',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  },
};
const APPLICATION_EXT_TYPES = Object.assign({}, ...Object.values(APPLICATION_FILE_TYPES).map((m) =>
  Object.fromEntries(Object.entries(m).map(([mime, ext]) => [ext, mime]))));
const applicationUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, APPLICATIONS_DIR),
    filename: (req, file, cb) => {
      const ext = APPLICATION_FILE_TYPES[file.fieldname][file.mimetype];
      cb(null, `${Date.now()}_${crypto.randomBytes(12).toString('hex')}${ext}`);
    },
  }),
  limits: { fileSize: 5 * 1024 * 1024, files: 2, fields: 60 },
  fileFilter: (req, file, cb) => {
    const allowed = APPLICATION_FILE_TYPES[file.fieldname];
    if (!allowed) return cb(new Error('Unexpected file field'));
    if (!Object.hasOwn(allowed, file.mimetype)) {
      req.fileValidationError = file.fieldname === 'photo'
        ? 'Photo must be a PNG, JPG or WEBP image'
        : 'CV must be a PDF or Word document';
      return cb(null, false);
    }
    cb(null, true);
  },
}).fields([{ name: 'photo', maxCount: 1 }, { name: 'resume', maxCount: 1 }]);

// ============================================================
// Database handle. getDB() returns the async MySQL data layer; its
// prepare(sql).get/all/run(...) mirror the old better-sqlite3 API but return
// promises, so every call site simply awaits.
// ============================================================
const getDB = () => db;

// ============================================================
// Email Helper
// ============================================================
// Gmail's own errors are terse ("Invalid login", a bare timeout). Say what to
// check, since the two real causes look nothing alike.
function gmailFailureReason(err) {
  const msg = (err && err.message) || 'Unknown error';
  if (err && (err.responseCode === 535 || /Invalid login|BadCredentials|Username and Password not accepted/i.test(msg))) {
    return `Gmail rejected the login (${msg}). Check the address, and that the password is a 16-character App Password from an account with 2-Step Verification on — a normal account password will not work.`;
  }
  if (/ETIMEDOUT|ESOCKET|ECONNREFUSED|ENOTFOUND|EDNS|timeout|Greeting never received/i.test(msg)) {
    return `Could not reach smtp.gmail.com on port 465 or 587 (${msg}). The host is most likely blocking outbound SMTP — ask the hosting provider to open it, or use Resend, which sends over HTTPS instead.`;
  }
  return msg;
}

async function sendEmail(to, subject, html, { replyTo } = {}) {
  const cfg = await db.get("SELECT * FROM smtp_settings WHERE id=1");
  const provider = (cfg && cfg.provider) || 'smtp';
  const from = (cfg && (cfg.from_email || cfg.user)) || '';

  // ---- Resend (HTTP API) -------------------------------------------------
  if (provider === 'resend') {
    if (!cfg || !cfg.resend_api_key) {
      console.log(`[EMAIL] Resend not configured. Would send to ${to}: ${subject}`);
      return { sent: false, reason: 'Resend not configured' };
    }
    if (!from) return { sent: false, reason: 'From address required for Resend' };
    try {
      const resp = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${cfg.resend_api_key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, to, subject, html, ...(replyTo ? { reply_to: replyTo } : {}) }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        console.error(`[EMAIL] Resend failed to ${to}:`, data.message || resp.status);
        return { sent: false, reason: data.message || `Resend error ${resp.status}` };
      }
      // Resend reports used monthly quota via this response header (no polling
      // endpoint exists). Cache the latest value so the UI can display it.
      const quota = resp.headers.get('x-resend-monthly-quota');
      if (quota != null && quota !== '') {
        try { await db.run("UPDATE smtp_settings SET resend_quota_used=?, resend_quota_at=NOW() WHERE id=1", [String(quota)]); } catch { /* non-fatal */ }
      }
      console.log(`[EMAIL] Sent via Resend to ${to}: ${subject}`);
      return { sent: true };
    } catch (err) {
      console.error(`[EMAIL] Resend error to ${to}:`, err.message);
      return { sent: false, reason: err.message };
    }
  }

  // ---- Gmail SMTP (app password) -----------------------------------------
  if (provider === 'gmail') {
    if (!cfg || !cfg.gmail_user || !cfg.gmail_app_password) {
      console.log(`[EMAIL] Gmail not configured. Would send to ${to}: ${subject}`);
      return { sent: false, reason: 'Gmail not configured' };
    }
    // Gmail forces the sender to the authenticated account; from_email can
    // only add a display name (e.g. "Tiju's Academy <acct@gmail.com>").
    const mail = { from: cfg.from_email || cfg.gmail_user, to, subject, html, ...(replyTo ? { replyTo } : {}) };
    // 465 first, then 587 (STARTTLS): hosts commonly block one of the two
    // outbound, and a blocked port looks like a hang rather than a refusal.
    const attempts = [
      { port: 465, secure: true },
      { port: 587, secure: false, requireTLS: true },
    ];
    let last = null;
    for (const a of attempts) {
      try {
        const transporter = nodemailer.createTransport({
          host: 'smtp.gmail.com',
          ...a,
          auth: { user: cfg.gmail_user, pass: cfg.gmail_app_password },
          connectionTimeout: 15000,
          greetingTimeout: 15000,
          socketTimeout: 20000,
        });
        await transporter.sendMail(mail);
        console.log(`[EMAIL] Sent via Gmail (port ${a.port}) to ${to}: ${subject}`);
        return { sent: true };
      } catch (err) {
        last = err;
        console.error(`[EMAIL] Gmail error on port ${a.port} to ${to}:`, err.message);
        // Bad credentials fail the same way on every port, so stop there.
        if (err.responseCode === 535 || /Invalid login|BadCredentials|Username and Password not accepted/i.test(err.message || '')) break;
      }
    }
    return { sent: false, reason: gmailFailureReason(last) };
  }

  // ---- Hostinger / generic SMTP (nodemailer) -----------------------------
  if (!cfg || !cfg.host || !cfg.user) {
    console.log(`[EMAIL] SMTP not configured. Would send to ${to}: ${subject}`);
    return { sent: false, reason: 'SMTP not configured' };
  }
  try {
    const transporter = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port || 587,
      secure: cfg.port === 465,
      auth: { user: cfg.user, pass: cfg.pass },
    });
    await transporter.sendMail({
      from: from || cfg.user,
      to,
      subject,
      html,
      ...(replyTo ? { replyTo } : {}),
    });
    console.log(`[EMAIL] Sent to ${to}: ${subject}`);
    return { sent: true };
  } catch (err) {
    console.error(`[EMAIL] Failed to send to ${to}:`, err.message);
    return { sent: false, reason: err.message };
  }
}

// ============================================================
// Auth helpers
// ============================================================
async function requireAuth(req, res) {
  if (!req.session.userId) { res.status(401).json({ error: 'Not authenticated' }); return null; }
  const user = await db.get("SELECT id,name,email,portal,role,specialization,status,avatar_color,avatar_url,must_change_password FROM users WHERE id=?", [req.session.userId]);
  if (!user) { req.session.destroy(() => {}); res.status(401).json({ error: 'User not found' }); return null; }
  // A blacklisted or deactivated user is signed out on their next request, not just blocked at login.
  if (user.status === 'blacklisted') { req.session.destroy(() => {}); res.status(401).json({ error: 'Account suspended' }); return null; }
  if (user.status === 'inactive') { req.session.destroy(() => {}); res.status(401).json({ error: 'Account deactivated' }); return null; }
  return user;
}

async function requireRole(req, res, roles) {
  const user = await requireAuth(req, res);
  if (!user) return null;
  if (!roles.includes(user.role)) { res.status(403).json({ error: 'Forbidden' }); return null; }
  return user;
}

// Managers run Tutor Management and the Students page: they may edit, invite,
// blacklist and deactivate tutor and student accounts — never other staff or
// admins. Returns false (and answers 403) when a manager targets anyone else.
async function managerTutorOrStudentOnly(actor, res, targetId) {
  if (actor.role !== 'manager') return true;
  const t = await db.get("SELECT role FROM users WHERE id=?", [targetId]);
  if (t && !['tutor', 'student'].includes(t.role)) { res.status(403).json({ error: 'Managers can only manage tutor and student accounts' }); return false; }
  return true;
}

async function auditLog(userId, action, targetType, targetId, details) {
  try {
    await db.run("INSERT INTO audit_logs (user_id,action,target_type,target_id,details,ip_address) VALUES (?,?,?,?,?,?)", [userId, action, targetType || null, targetId || null, details || null, '']);
  } catch (err) {
    console.error('[audit] failed:', err.message);
  }
}

// ============================================================
// Routes
// ============================================================

// Health — reports DB connectivity (never throws, so the UI can show status).
app.get('/api/health', async (req, res) => {
  try {
    const count = (await db.get("SELECT COUNT(*) as c FROM users")).c;
    res.json({ status: 'ok', timestamp: new Date().toISOString(), database: 'connected', users_count: count });
  } catch (err) {
    res.status(503).json({ status: 'error', timestamp: new Date().toISOString(), database: 'disconnected', error: err.message });
  }
});

// Tutor seed — the /seed page. Superadmin only. ?dry_run=1 reports what would
// be created without writing. Existing emails are skipped, so re-running is safe.
app.post('/api/seed/tutors', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const dryRun = req.query.dry_run === '1' || req.body?.dry_run === true;
  try {
    const result = await seedTutors({ dryRun });
    const rated = result.existing.filter((t) => t.rate_set);
    if (!dryRun && (result.created.length || rated.length)) {
      const parts = [];
      if (result.created.length) parts.push(`Created ${result.created.length} tutor(s): ${result.created.map((t) => `${t.email} @${t.rate}/hr`).join(', ')}`);
      if (rated.length) parts.push(`Set hourly rate on ${rated.length} existing tutor(s): ${rated.map((t) => `${t.email} @${t.rate}/hr`).join(', ')}`);
      await auditLog(user.id, 'seed_tutors', 'user', null, parts.join('; '));
    }
    res.json(result);
  } catch (err) {
    console.error('[seed] tutors failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Sales team seed  the /seed page. Superadmin only. The first-time password
// is typed on the page. ?dry_run=1 previews; re-running skips existing emails.
app.post('/api/seed/teams', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const dryRun = req.query.dry_run === '1' || req.body?.dry_run === true;
  try {
    const result = await seedTeams({ dryRun, password: req.body?.password || '' });
    if (!dryRun) {
      const people = result.teams.flatMap((t) => [t.manager, ...t.advisors]);
      const created = people.filter((p) => p.status === 'created');
      const placed = people.filter((p) => p.status === 'team_set');
      const newTeams = result.teams.filter((t) => t.team === 'created');
      if (created.length || placed.length || newTeams.length) {
        await auditLog(user.id, 'seed_teams', 'team', null,
          [newTeams.length && `Teams: ${newTeams.map((t) => t.name).join(', ')}`,
           created.length && `Created: ${created.map((p) => `${p.email} (${p.role})`).join(', ')}`,
           placed.length && `Placed in team: ${placed.map((p) => p.email).join(', ')}`].filter(Boolean).join('; '));
      }
    }
    res.json(result);
  } catch (err) {
    console.error('[seed] teams failed:', err.message);
    res.status(400).json({ error: err.message });
  }
});

// Login
app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Email and password required' });

  const user = await db.get("SELECT * FROM users WHERE email=?", [email]);
  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    auditLog(0, 'login_failed', 'user', null, `Failed: ${email}`);
    return res.status(401).json({ error: 'Invalid credentials' });
  }
  if (user.status === 'inactive') return res.status(403).json({ error: 'Account deactivated' });
  if (user.status === 'blacklisted') return res.status(403).json({ error: 'Your account has been suspended. Please contact the academy.' });

  // Fresh session ID on login so a pre-login session ID can't be reused.
  await new Promise((resolve, reject) => req.session.regenerate((err) => (err ? reject(err) : resolve())));
  req.session.userId = user.id;
  req.session.role = user.role;
  auditLog(user.id, 'login', 'user', user.id);

  res.json({ user: { id: user.id, name: user.name, email: user.email, portal: user.portal, role: user.role, specialization: user.specialization, status: user.status, avatar_color: user.avatar_color, avatar_url: user.avatar_url || '', must_change_password: !!user.must_change_password } });
});

// Logout
app.post('/api/auth/logout', (req, res) => {
  if (req.session.userId) auditLog(req.session.userId, 'logout', 'user', req.session.userId);
  req.session.destroy(() => {});
  res.json({ message: 'Logged out' });
});

// Session check
app.get('/api/auth/session', async (req, res) => {
  if (!req.session.userId) return res.json({ authenticated: false });
  const user = await db.get("SELECT id,name,email,portal,role,specialization,status,avatar_color,avatar_url,must_change_password FROM users WHERE id=?", [req.session.userId]);
  if (!user || user.status === 'blacklisted' || user.status === 'inactive') {
    if (user) req.session.destroy(() => {});
    return res.json({ authenticated: false });
  }
  res.json({ authenticated: true, user });
});

// Profile avatar upload (self-service for any logged-in user)
app.post('/api/profile/avatar', async (req, res) => {
  const u = await requireAuth(req, res); if (!u) return;
  avatarUpload.single('avatar')(req, res, async (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: 'File too large (max 10 MB)' });
      return res.status(400).json({ error: err.message || 'Upload failed' });
    }
    if (req.fileValidationError) return res.status(400).json({ error: req.fileValidationError });
    if (!req.file) return res.status(400).json({ error: 'No file provided' });
    const prior = await db.get("SELECT avatar_url FROM users WHERE id=?", [u.id]);
    const url = `/uploads/avatars/${req.file.filename}`;
    await db.run("UPDATE users SET avatar_url=? WHERE id=?", [url, u.id]);
    if (prior && prior.avatar_url) {
      const abs = path.join(__dirname, prior.avatar_url.replace(/^\/+/, ''));
      try { fs.unlinkSync(abs); } catch {}
    }
    auditLog(u.id, 'update_avatar', 'user', u.id);
    res.json({ message: 'Avatar updated', avatar_url: url });
  });
});

app.delete('/api/profile/avatar', async (req, res) => {
  const u = await requireAuth(req, res); if (!u) return;
  const prior = await db.get("SELECT avatar_url FROM users WHERE id=?", [u.id]);
  await db.run("UPDATE users SET avatar_url='' WHERE id=?", [u.id]);
  if (prior && prior.avatar_url) {
    const abs = path.join(__dirname, prior.avatar_url.replace(/^\/+/, ''));
    try { fs.unlinkSync(abs); } catch {}
  }
  auditLog(u.id, 'remove_avatar', 'user', u.id);
  res.json({ message: 'Avatar removed' });
});

// Bootstrap
app.get('/api/bootstrap', async (req, res) => {
  const user = await requireAuth(req, res); if (!user) return;
  const data = { user, courses: [], students: [], tutors: [] };

  if (user.role === 'student') {
    data.courses = await db.all("SELECT c.*,u.name as tutor_name,e.progress_percentage,e.grade,e.status as enrollment_status FROM courses c JOIN enrollments e ON e.course_id=c.id LEFT JOIN users u ON u.id=c.tutor_id WHERE e.student_id=?", [user.id]);
  } else if (user.role === 'tutor') {
    data.courses = await db.all("SELECT c.* FROM courses c WHERE c.tutor_id=?", [user.id]);
    data.students = await db.all("SELECT DISTINCT u.id,u.name,u.email,u.status,u.avatar_color,e.course_id,e.progress_percentage,e.grade,c.name as course_name FROM users u LEFT JOIN enrollments e ON e.student_id=u.id LEFT JOIN courses c ON c.id=e.course_id WHERE u.role='student' AND (c.tutor_id=? OR u.assigned_tutor_id=? OR EXISTS(SELECT 1 FROM student_tutors st WHERE st.student_id=u.id AND st.tutor_id=?)) ORDER BY u.name", [user.id, user.id, user.id]);
  } else {
    data.courses = await db.all("SELECT c.*,u.name as tutor_name FROM courses c LEFT JOIN users u ON u.id=c.tutor_id WHERE (c.tutor_id IS NULL OR u.id IS NOT NULL) ORDER BY c.name");
    data.students = await db.all("SELECT id,name,email,status,avatar_color,specialization FROM users WHERE role='student' ORDER BY name");
    data.tutors = await db.all("SELECT id,name,email,status,avatar_color,specialization FROM users WHERE role='tutor' ORDER BY name");
  }
  res.json(data);
});

// Portal data
app.get('/api/portal-data', async (req, res) => {
  const user = await requireAuth(req, res); if (!user) return;
  const data = {};

  switch (user.role) {
    case 'student': {
      data.courses = await db.all("SELECT c.*,u.name as tutor_name,e.progress_percentage,e.grade,e.status as enrollment_status FROM courses c JOIN enrollments e ON e.course_id=c.id LEFT JOIN users u ON u.id=c.tutor_id WHERE e.student_id=? ORDER BY c.name", [user.id]);
      data.upcoming_sessions = await db.all("SELECT s.*,c.name as course_name,u.name as tutor_name FROM sessions s JOIN courses c ON c.id=s.course_id JOIN users u ON u.id=s.tutor_id JOIN enrollments e ON e.course_id=s.course_id AND e.student_id=? WHERE s.start_time>? AND s.status='scheduled' AND (s.student_id IS NULL OR s.student_id=?) ORDER BY s.start_time LIMIT 20", [user.id, nowStr(), user.id]);
      // Sessions in the student's enrolled courses happening right now.
      data.live_sessions = await db.all("SELECT s.*, c.name as course_name, u.name as tutor_name, (SELECT COUNT(*) FROM attendance_logs a WHERE a.session_id=s.session_id AND a.leave_time IS NULL) as active_participants FROM sessions s JOIN courses c ON c.id=s.course_id JOIN users u ON u.id=s.tutor_id JOIN enrollments e ON e.course_id=s.course_id AND e.student_id=? WHERE s.status='live' AND (s.student_id IS NULL OR s.student_id=?) ORDER BY s.start_time DESC", [user.id, user.id]);
      data.attendance_stats = await db.get("SELECT COUNT(*) as total_sessions, SUM(CASE WHEN a.log_id IS NOT NULL THEN 1 ELSE 0 END) as attended FROM sessions s JOIN enrollments e ON e.course_id=s.course_id AND e.student_id=? LEFT JOIN attendance_logs a ON a.session_id=s.session_id AND a.student_id=? WHERE s.status='completed' AND (s.student_id IS NULL OR s.student_id=?)", [user.id, user.id, user.id]);
      break;
    }
    case 'tutor': {
      data.courses = await db.all("SELECT c.* FROM courses c WHERE c.tutor_id=? ORDER BY c.name", [user.id]);
      data.students = await db.all("SELECT DISTINCT u.id,u.name,u.email,u.status,u.avatar_color,e.course_id,e.progress_percentage,e.grade,c.name as course_name FROM users u LEFT JOIN enrollments e ON e.student_id=u.id LEFT JOIN courses c ON c.id=e.course_id WHERE u.role='student' AND (c.tutor_id=? OR u.assigned_tutor_id=? OR EXISTS(SELECT 1 FROM student_tutors st WHERE st.student_id=u.id AND st.tutor_id=?)) ORDER BY u.name", [user.id, user.id, user.id]);
      // A session counts as "conducted" if it was completed OR anyone actually
      // joined (attendance log exists).
      data.sessions = await db.all("SELECT s.*, c.name as course_name, (s.status='completed' OR EXISTS(SELECT 1 FROM attendance_logs a WHERE a.session_id=s.session_id)) as conducted FROM sessions s JOIN courses c ON c.id=s.course_id WHERE s.tutor_id=? ORDER BY s.start_time DESC LIMIT 50", [user.id]);
      // Teaching stats: count + summed hours, computed in JS so we don't depend
      // on SQL date math over string timestamps.
      const tsRows = await db.all("SELECT s.start_time, s.end_time FROM sessions s WHERE s.tutor_id=? AND (s.status='completed' OR EXISTS(SELECT 1 FROM attendance_logs a WHERE a.session_id=s.session_id))", [user.id]);
      let total_hours = 0;
      for (const r of tsRows) {
        const h = (new Date(r.end_time) - new Date(r.start_time)) / 3600000;
        if (Number.isFinite(h) && h > 0) total_hours += h;
      }
      data.teaching_stats = { total_sessions: tsRows.length, total_hours };
      data.payout = await db.get("SELECT payout_rate, payout_type FROM users WHERE id=?", [user.id]);
      // This month's pay exactly as the payroll screen computes it — the tutor
      // and the admin must never be looking at two different numbers.
      data.payout_period = nowStr().slice(0, 7);
      const ownRun = await computePayroll(data.payout_period, user.id);
      data.payout_current = ownRun ? ownRun.rows[0] || null : null;
      data.payout_currency = ownRun ? ownRun.currency : 'INR';
      break;
    }
    case 'advisor': {
      // Scoped to the students assigned to this advisor (manual assignment).
      data.students = await db.all("SELECT u.id,u.name,u.email,u.status,u.avatar_color, COUNT(e.enrollment_id) as enrolled_courses, ROUND(AVG(e.progress_percentage),1) as avg_progress, GROUP_CONCAT(DISTINCT e.grade) as grades FROM users u LEFT JOIN enrollments e ON e.student_id=u.id WHERE u.role='student' AND u.advisor_id=? GROUP BY u.id ORDER BY u.name", [user.id]);
      data.at_risk = await db.all("SELECT u.id,u.name,u.email,u.avatar_color, ROUND(AVG(e.progress_percentage),1) as avg_progress FROM users u JOIN enrollments e ON e.student_id=u.id WHERE u.role='student' AND u.advisor_id=? GROUP BY u.id HAVING avg_progress<40 ORDER BY avg_progress", [user.id]);
      data.courses = await db.all("SELECT c.*,u.name as tutor_name FROM courses c LEFT JOIN users u ON u.id=c.tutor_id WHERE (c.tutor_id IS NULL OR u.id IS NOT NULL)");
      break;
    }
    case 'manager': {
      // Manager scope = users whose team is one this manager owns.
      const teamIds = (await db.all("SELECT id FROM teams WHERE manager_id=?", [user.id])).map((t) => t.id);
      const tids = teamIds.length ? teamIds : [0]; // avoid empty IN ()
      const inClause = tids.map(() => '?').join(',');
      data.team_ids = teamIds;
      data.stats = {
        total_students: (await db.get(`SELECT COUNT(*) as c FROM users WHERE role='student' AND team_id IN (${inClause})`, tids)).c,
        total_tutors: (await db.get(`SELECT COUNT(*) as c FROM users WHERE role='tutor' AND team_id IN (${inClause})`, tids)).c,
        total_advisors: (await db.get(`SELECT COUNT(*) as c FROM users WHERE role='advisor' AND team_id IN (${inClause})`, tids)).c,
        total_courses: (await db.get("SELECT COUNT(*) as c FROM courses WHERE status='active'")).c,
        total_enrollments: (await db.get(`SELECT COUNT(*) as c FROM enrollments e JOIN users u ON u.id=e.student_id WHERE e.status='active' AND u.team_id IN (${inClause})`, tids)).c,
        total_sessions: (await db.get("SELECT COUNT(*) as c FROM sessions")).c,
        completed_sessions: (await db.get("SELECT COUNT(*) as c FROM sessions WHERE status='completed'")).c,
      };
      data.tutors = await db.all(`SELECT u.id,u.name,u.email,u.status,u.avatar_color,u.specialization, COUNT(DISTINCT c.id) as course_count, SUM(c.students_count) as total_students, COUNT(DISTINCT CASE WHEN s.status='completed' THEN s.session_id END) as sessions_completed FROM users u LEFT JOIN courses c ON c.tutor_id=u.id LEFT JOIN sessions s ON s.tutor_id=u.id WHERE u.role='tutor' AND u.team_id IN (${inClause}) GROUP BY u.id ORDER BY u.name`, tids);
      data.courses = await db.all("SELECT c.*,u.name as tutor_name FROM courses c LEFT JOIN users u ON u.id=c.tutor_id WHERE (c.tutor_id IS NULL OR u.id IS NOT NULL) ORDER BY c.category,c.name");
      data.enrollment_by_category = await db.all(`SELECT c.category, COUNT(e.enrollment_id) as count FROM courses c LEFT JOIN enrollments e ON e.course_id=c.id LEFT JOIN users u ON u.id=e.student_id WHERE u.team_id IN (${inClause}) GROUP BY c.category ORDER BY count DESC`, tids);
      // Assignment UI data: this manager's teams, their students (with current
      // advisor/tutor), and the advisor & tutor pools within those teams.
      data.teams_list = await db.all("SELECT id, name FROM teams WHERE manager_id=? ORDER BY name", [user.id]);
      data.team_students = await db.all(`SELECT u.id,u.name,u.email,u.avatar_color,u.status,u.team_id,u.advisor_id,u.assigned_tutor_id, a.name as advisor_name, t.name as tutor_name, tm.name as team_name FROM users u LEFT JOIN users a ON a.id=u.advisor_id LEFT JOIN users t ON t.id=u.assigned_tutor_id LEFT JOIN teams tm ON tm.id=u.team_id WHERE u.role='student' AND u.team_id IN (${inClause}) ORDER BY u.name`, tids);
      data.team_advisors = await db.all(`SELECT id,name,team_id FROM users WHERE role='advisor' AND team_id IN (${inClause}) ORDER BY name`, tids);
      data.team_tutors = await db.all(`SELECT id,name,team_id FROM users WHERE role='tutor' AND team_id IN (${inClause}) ORDER BY name`, tids);
      break;
    }
    case 'superadmin': {
      data.stats = {
        total_users: (await db.get("SELECT COUNT(*) as c FROM users")).c,
        total_students: (await db.get("SELECT COUNT(*) as c FROM users WHERE role='student'")).c,
        total_tutors: (await db.get("SELECT COUNT(*) as c FROM users WHERE role='tutor'")).c,
        total_advisors: (await db.get("SELECT COUNT(*) as c FROM users WHERE role='advisor'")).c,
        total_managers: (await db.get("SELECT COUNT(*) as c FROM users WHERE role='manager'")).c,
        total_courses: (await db.get("SELECT COUNT(*) as c FROM courses")).c,
        active_sessions: (await db.get("SELECT COUNT(*) as c FROM sessions WHERE status IN ('scheduled','live')")).c,
        total_enrollments: (await db.get("SELECT COUNT(*) as c FROM enrollments")).c,
      };
      data.users = await db.all("SELECT id,name,email,portal,role,status,avatar_color,specialization,gender,team_id,advisor_id,assigned_tutor_id,created_at FROM users ORDER BY created_at DESC");
      data.courses = await db.all("SELECT c.*,u.name as tutor_name FROM courses c LEFT JOIN users u ON u.id=c.tutor_id WHERE (c.tutor_id IS NULL OR u.id IS NOT NULL) ORDER BY c.name");
      data.audit_logs = await db.all("SELECT a.*,u.name as user_name FROM audit_logs a LEFT JOIN users u ON u.id=a.user_id ORDER BY a.created_at DESC LIMIT 50");
      // Sessions happening right now (status='live'), with who's currently in.
      data.live_sessions = await db.all("SELECT s.session_id, s.start_time, s.status, s.room_name, c.name as course_name, u.name as tutor_name, (SELECT COUNT(*) FROM attendance_logs a WHERE a.session_id=s.session_id AND a.leave_time IS NULL) as active_participants FROM sessions s JOIN courses c ON c.id=s.course_id LEFT JOIN users u ON u.id=s.tutor_id WHERE s.status='live' ORDER BY s.start_time DESC");
      // Dashboard charts (read-only aggregates).
      data.charts = {
        sessions_by_status: await db.all("SELECT status, COUNT(*) as count FROM sessions GROUP BY status ORDER BY count DESC"),
        enrollment_by_category: await db.all("SELECT c.category, COUNT(e.enrollment_id) as count FROM courses c LEFT JOIN enrollments e ON e.course_id=c.id GROUP BY c.category ORDER BY count DESC"),
        progress_distribution: await db.all(`SELECT bucket, COUNT(*) as count FROM (
            SELECT CASE
              WHEN progress_percentage <= 25 THEN '0-25%'
              WHEN progress_percentage <= 50 THEN '26-50%'
              WHEN progress_percentage <= 75 THEN '51-75%'
              ELSE '76-100%' END as bucket
            FROM enrollments
          ) AS pd GROUP BY bucket ORDER BY bucket`),
      };
      break;
    }
  }
  res.json(data);
});

// Students
app.get('/api/students', async (req, res) => {
  const user = await requireRole(req, res, ['tutor','advisor','manager','superadmin']); if (!user) return;
  res.json(await db.all("SELECT u.id,u.name,u.email,u.role,u.specialization,u.status,u.avatar_color,u.created_at,u.team_id, (SELECT name FROM teams WHERE id=u.team_id) AS team_name, u.assigned_tutor_id, (SELECT name FROM users t WHERE t.id=u.assigned_tutor_id) AS assigned_tutor_name, COUNT(DISTINCT e.enrollment_id) as enrolled_courses, GROUP_CONCAT(DISTINCT c.name ORDER BY c.name SEPARATOR ', ') as course_names, ROUND(AVG(e.progress_percentage),1) as avg_progress, MIN(e.enrollment_date) as enrolled_at FROM users u LEFT JOIN enrollments e ON e.student_id=u.id LEFT JOIN courses c ON c.id=e.course_id WHERE u.role='student' GROUP BY u.id ORDER BY u.name"));
});

// Full profile for a single student (everything related to them)
app.get('/api/students/:id', async (req, res) => {
  const user = await requireRole(req, res, ['tutor','advisor','manager','superadmin']); if (!user) return;
  const id = parseInt(req.params.id);
  // A tutor may only view a student assigned to them or enrolled in one of their courses.
  if (user.role === 'tutor') {
    const own = await db.get("SELECT 1 FROM users u WHERE u.id=? AND (u.assigned_tutor_id=? OR EXISTS(SELECT 1 FROM student_tutors st WHERE st.student_id=u.id AND st.tutor_id=?) OR EXISTS(SELECT 1 FROM enrollments e JOIN courses c ON c.id=e.course_id WHERE e.student_id=u.id AND c.tutor_id=?)) LIMIT 1", [id, user.id, user.id, user.id]);
    if (!own) return res.status(403).json({ error: 'Not your student' });
  }
  const profile = await db.get("SELECT id,name,email,status,avatar_color,avatar_url,created_at FROM users WHERE id=? AND role='student'", [id]);
  if (!profile) return res.status(404).json({ error: 'Student not found' });

  const enrollments = await db.all("SELECT e.enrollment_id,e.course_id,e.progress_percentage,e.grade,e.status,e.enrollment_date,c.name as course_name,c.category,u.name as tutor_name FROM enrollments e JOIN courses c ON c.id=e.course_id LEFT JOIN users u ON u.id=c.tutor_id WHERE e.student_id=? ORDER BY e.enrollment_date DESC", [id]);

  const sessions = await db.all("SELECT s.session_id,s.start_time,s.end_time,s.status,c.name as course_name,u.name as tutor_name FROM sessions s JOIN courses c ON c.id=s.course_id LEFT JOIN users u ON u.id=s.tutor_id JOIN enrollments e ON e.course_id=s.course_id AND e.student_id=? WHERE (s.student_id IS NULL OR s.student_id=?) ORDER BY s.start_time DESC LIMIT 50", [id, id]);

  const attendance = await db.all("SELECT a.log_id,a.session_id,a.join_time,a.leave_time,a.duration_minutes,c.name as course_name,s.start_time FROM attendance_logs a JOIN sessions s ON s.session_id=a.session_id JOIN courses c ON c.id=s.course_id WHERE a.student_id=? ORDER BY a.timestamp DESC LIMIT 100", [id]);

  const stats = {
    enrolled_courses: enrollments.length,
    avg_progress: enrollments.length ? Math.round(enrollments.reduce((s, e) => s + (e.progress_percentage || 0), 0) / enrollments.length) : 0,
    total_sessions: sessions.length,
    sessions_attended: attendance.length,
  };

  res.json({ profile, enrollments, sessions, attendance, stats });
});

// Tutors
app.get('/api/tutors', async (req, res) => {
  const user = await requireRole(req, res, ['manager','superadmin']); if (!user) return;
  res.json(await db.all("SELECT u.id,u.name,u.email,u.phone,u.role,u.status,u.blacklist_reason,u.blacklisted_at,u.avatar_color,u.specialization,u.payout_rate,u.payout_type,u.team_id, (SELECT name FROM teams WHERE id=u.team_id) AS team_name, COUNT(DISTINCT c.id) as course_count FROM users u LEFT JOIN courses c ON c.tutor_id=u.id WHERE u.role='tutor' GROUP BY u.id ORDER BY u.name"));
});

// Parse a stored JSON array column, tolerating junk.
function parseJsonArray(s) { try { const v = JSON.parse(s || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } }

// Tutor profile (admin) — everything the Tutors → profile page shows.
app.get('/api/tutors/:id', async (req, res) => {
  const user = await requireRole(req, res, ['manager','superadmin']); if (!user) return;
  const id = parseInt(req.params.id, 10);
  const profile = await db.get(
    `SELECT u.id,u.name,u.email,u.phone,u.status,u.avatar_color,u.avatar_url,u.specialization,u.gender,u.team_id,
            u.payout_rate,u.payout_type,u.blacklist_reason,u.blacklisted_at,u.created_at,
            t.name AS team_name, b.name AS blacklisted_by_name
     FROM users u LEFT JOIN teams t ON t.id=u.team_id LEFT JOIN users b ON b.id=u.blacklisted_by
     WHERE u.id=? AND u.role='tutor'`, [id]);
  if (!profile) return res.status(404).json({ error: 'Tutor not found' });

  const courses = await db.all(
    `SELECT c.id,c.name,c.category,c.status,
            (SELECT COUNT(*) FROM enrollments e WHERE e.course_id=c.id) AS student_count
     FROM courses c WHERE c.tutor_id=? ORDER BY c.name`, [id]);

  // Students: primary tutor (users.assigned_tutor_id) plus additional faculty.
  const students = await db.all(
    `SELECT s.id,s.name,s.email,s.status,'Primary' AS relation FROM users s WHERE s.role='student' AND s.assigned_tutor_id=?
     UNION
     SELECT s.id,s.name,s.email,s.status,'Additional' AS relation FROM student_tutors st JOIN users s ON s.id=st.student_id
       WHERE st.tutor_id=? AND (s.assigned_tutor_id IS NULL OR s.assigned_tutor_id<>?)
     ORDER BY name`, [id, id, id]);

  const sessions = await db.all(
    `SELECT s.session_id,s.start_time,s.end_time,s.status,c.name AS course_name,st.name AS student_name
     FROM sessions s LEFT JOIN courses c ON c.id=s.course_id LEFT JOIN users st ON st.id=s.student_id
     WHERE s.tutor_id=? ORDER BY s.start_time DESC LIMIT 50`, [id]);
  const sessionCounts = await db.get(
    "SELECT COUNT(*) AS total, SUM(status='completed') AS completed FROM sessions WHERE tutor_id=?", [id]);

  const rating = await db.get("SELECT ROUND(AVG(stars),1) AS avg, COUNT(*) AS n FROM ratings WHERE ratee_id=?", [id]);

  // The application they were hired from (Make as Tutor), else one with the same email.
  const app = await db.get(
    `SELECT id,position,total_experience,current_employer,current_designation,expected_ctc,notice_period,education,
            photo_path<>'' AS has_photo, resume_path<>'' AS has_resume, created_at
     FROM tutor_applications WHERE tutor_user_id=? OR email=? ORDER BY (tutor_user_id=?) DESC, created_at DESC LIMIT 1`,
    [id, profile.email, id]);
  const application = app ? { ...app, education: parseJsonArray(app.education), has_photo: !!app.has_photo, has_resume: !!app.has_resume } : null;

  res.json({
    profile, courses, students, sessions, application,
    stats: {
      courses: courses.length,
      students: students.length,
      sessions: sessionCounts.total || 0,
      completed_sessions: Number(sessionCounts.completed) || 0,
      rating: rating.n ? rating.avg : null,
      rating_count: rating.n,
    },
  });
});

// Courses
app.get('/api/courses', async (req, res) => {
  const user = await requireAuth(req, res); if (!user) return;
  res.json(await db.all("SELECT c.*,u.name as tutor_name FROM courses c LEFT JOIN users u ON u.id=c.tutor_id WHERE (c.tutor_id IS NULL OR u.id IS NOT NULL) ORDER BY c.name"));
});

// Linked Kajabi offer: id + title (title kept so the list shows it without a
// Kajabi call). A blank id unlinks.
const kajabiOfferFields = (b) => {
  const id = String(b.kajabi_offer_id || '').trim();
  if (!/^[\w-]{1,64}$/.test(id)) return { kajabi_offer_id: '', kajabi_offer_title: '' };
  return { kajabi_offer_id: id, kajabi_offer_title: String(b.kajabi_offer_title || '').trim().slice(0, 255) };
};

app.post('/api/courses', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin','manager']); if (!user) return;
  const { name, category, tutor_id, color, icon } = req.body;
  if (!name || !category) return res.status(400).json({ error: 'Name and category required' });
  const offer = kajabiOfferFields(req.body);
  const r = await db.run("INSERT INTO courses (name,category,tutor_id,color,icon,kajabi_offer_id,kajabi_offer_title) VALUES (?,?,?,?,?,?,?)", [name, category, tutor_id || null, color || '#3B82F6', icon || 'book', offer.kajabi_offer_id, offer.kajabi_offer_title]);
  auditLog(user.id, 'create_course', 'course', r.lastInsertRowid, `Created: ${name}`);
  res.status(201).json({ id: r.lastInsertRowid, message: 'Course created' });
});

app.put('/api/courses', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin','manager']); if (!user) return;
  const { id, ...fields } = req.body;
  if (!id) return res.status(400).json({ error: 'Course ID required' });
  if (fields.kajabi_offer_id !== undefined) Object.assign(fields, kajabiOfferFields(fields));
  const allowed = ['name','category','tutor_id','color','icon','status','kajabi_offer_id','kajabi_offer_title'];
  const sets = []; const vals = [];
  for (const k of allowed) { if (fields[k] !== undefined) { sets.push(`${k}=?`); vals.push(k === 'tutor_id' ? (fields[k] || null) : fields[k]); } }
  if (!sets.length) return res.status(400).json({ error: 'No fields to update' });
  vals.push(id);
  await db.run(`UPDATE courses SET ${sets.join(',')} WHERE id=?`, vals);
  auditLog(user.id, 'update_course', 'course', id);
  res.json({ message: 'Course updated' });
});

// InnoDB resolves a deadlock by rolling one transaction back and asking for a
// retry — the loser did nothing wrong. The cascading deletes below touch tables
// that live traffic writes constantly (signaling, attendance_logs), so they can
// lose that race; retry a couple of times before surfacing the error.
async function txRetry(fn, attempts = 3) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.tx(fn);
    } catch (err) {
      const retryable = err.code === 'ER_LOCK_DEADLOCK' || err.code === 'ER_LOCK_WAIT_TIMEOUT';
      if (!retryable || attempt >= attempts) throw err;
      await new Promise((r) => setTimeout(r, 100 * attempt));
    }
  }
}

app.delete('/api/courses', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const id = parseInt(req.query.id);
  if (!id) return res.status(400).json({ error: 'Course ID required' });
  const permanent = req.query.permanent === 'true';
  if (permanent) {
    try {
      await txRetry(async (t) => {
        // One indexed statement per child table instead of a statement per
        // session. A multi-table DELETE ... JOIN is used rather than
        // `session_id IN (SELECT ...)`: MySQL cannot flatten that subquery in a
        // DELETE, so it would scan and lock every row of the child table.
        for (const child of ['attendance_logs', 'meeting_records', 'signaling']) {
          await t.run(
            `DELETE c FROM ${child} c JOIN sessions s ON s.session_id = c.session_id WHERE s.course_id=?`,
            [id]
          );
        }
        await t.run("DELETE FROM sessions WHERE course_id=?", [id]);
        await t.run("DELETE FROM enrollments WHERE course_id=?", [id]);
        await t.run("DELETE FROM courses WHERE id=?", [id]);
      });
      auditLog(user.id, 'delete_course', 'course', id);
      res.json({ message: 'Course permanently deleted' });
    } catch (err) {
      res.status(500).json({ error: 'Failed to delete course: ' + err.message });
    }
  } else {
    await db.run("UPDATE courses SET status='archived' WHERE id=?", [id]);
    auditLog(user.id, 'archive_course', 'course', id);
    res.json({ message: 'Course archived' });
  }
});

// Categories
app.get('/api/categories', async (req, res) => {
  const user = await requireAuth(req, res); if (!user) return;
  res.json(await db.all("SELECT id,name FROM categories ORDER BY name"));
});

app.post('/api/categories', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin','manager']); if (!user) return;
  const name = (req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Name required' });
  try {
    const r = await db.run("INSERT INTO categories (name) VALUES (?)", [name]);
    auditLog(user.id, 'create_category', 'category', r.lastInsertRowid, `Created: ${name}`);
    res.status(201).json({ id: r.lastInsertRowid, name });
  } catch (err) {
    if (isDup(err)) return res.status(400).json({ error: 'Category already exists' });
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/categories', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin','manager']); if (!user) return;
  const { id, name } = req.body;
  const newName = (name || '').trim();
  if (!id || !newName) return res.status(400).json({ error: 'ID and name required' });
  const cat = await db.get("SELECT name FROM categories WHERE id=?", [id]);
  if (!cat) return res.status(404).json({ error: 'Category not found' });
  if (cat.name === newName) return res.json({ message: 'No change' });
  try {
    await db.tx(async (t) => {
      await t.run("UPDATE categories SET name=? WHERE id=?", [newName, id]);
      await t.run("UPDATE courses SET category=? WHERE category=?", [newName, cat.name]);
    });
    auditLog(user.id, 'update_category', 'category', id, `Renamed: ${cat.name} -> ${newName}`);
    res.json({ message: 'Category updated' });
  } catch (err) {
    if (isDup(err)) return res.status(400).json({ error: 'Category name already exists' });
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/categories', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const id = parseInt(req.query.id);
  if (!id) return res.status(400).json({ error: 'Category ID required' });
  const cat = await db.get("SELECT name FROM categories WHERE id=?", [id]);
  if (!cat) return res.status(404).json({ error: 'Category not found' });
  const inUse = (await db.get("SELECT COUNT(*) as n FROM courses WHERE category=?", [cat.name])).n;
  if (inUse > 0) return res.status(400).json({ error: `Category in use by ${inUse} course(s)` });
  await db.run("DELETE FROM categories WHERE id=?", [id]);
  auditLog(user.id, 'delete_category', 'category', id, `Deleted: ${cat.name}`);
  res.json({ message: 'Category deleted' });
});

// ============================================================
// Course Materials
// ============================================================
async function canManageMaterials(user, courseId) {
  if (!user) return false;
  if (user.role === 'superadmin') return true;
  const row = await db.get("SELECT 1 FROM course_material_managers WHERE course_id=? AND user_id=?", [courseId, user.id]);
  return !!row;
}

// List materials for a course
app.get('/api/course-materials', async (req, res) => {
  const user = await requireAuth(req, res); if (!user) return;
  const courseId = parseInt(req.query.course_id);
  if (!courseId) return res.status(400).json({ error: 'course_id required' });
  const canManage = await canManageMaterials(user, courseId);
  let rows;
  if (canManage) {
    rows = await db.all("SELECT m.*, u.name as created_by_name FROM course_materials m LEFT JOIN users u ON u.id=m.created_by WHERE m.course_id=? ORDER BY m.sort_order, m.created_at DESC", [courseId]);
  } else {
    // Students & non-managers see enabled only; must be enrolled (students) or any auth user otherwise
    if (user.role === 'student') {
      const enrolled = await db.get("SELECT 1 FROM enrollments WHERE student_id=? AND course_id=? AND status='active'", [user.id, courseId]);
      if (!enrolled) return res.status(403).json({ error: 'Not enrolled' });
    }
    rows = await db.all("SELECT id, course_id, title, description, type, file_path, url, original_name, sort_order, created_at FROM course_materials WHERE course_id=? AND is_enabled=1 ORDER BY sort_order, created_at DESC", [courseId]);
  }
  res.json({ can_manage: canManage, materials: rows });
});

// Create material — file upload or link
app.post('/api/course-materials', materialUpload.single('file'), async (req, res) => {
  const user = await requireAuth(req, res); if (!user) return;
  const courseId = parseInt(req.body.course_id);
  if (!courseId) return res.status(400).json({ error: 'course_id required' });
  if (!(await canManageMaterials(user, courseId))) return res.status(403).json({ error: 'Not authorized to manage materials for this course' });
  const title = (req.body.title || '').trim();
  const description = (req.body.description || '').trim();
  const url = (req.body.url || '').trim();
  if (!title) {
    if (req.file) try { fs.unlinkSync(req.file.path); } catch {}
    return res.status(400).json({ error: 'Title required' });
  }
  let type, filePath = '', originalName = '';
  if (req.file) {
    type = 'file';
    filePath = `/uploads/materials/${req.file.filename}`;
    originalName = req.file.originalname;
  } else if (url) {
    type = 'link';
  } else {
    return res.status(400).json({ error: 'Provide either a file or a URL' });
  }
  const r = await db.run(
    "INSERT INTO course_materials (course_id, title, description, type, file_path, url, original_name, created_by) VALUES (?,?,?,?,?,?,?,?)",
    [courseId, title, description, type, filePath, url, originalName, user.id]
  );
  auditLog(user.id, 'create_material', 'course_material', r.lastInsertRowid, `Course ${courseId}: ${title}`);
  res.status(201).json({ id: r.lastInsertRowid, message: 'Material added' });
});

// Update material (title/description/is_enabled/sort_order)
app.put('/api/course-materials', async (req, res) => {
  const user = await requireAuth(req, res); if (!user) return;
  const { id, ...fields } = req.body;
  if (!id) return res.status(400).json({ error: 'id required' });
  const mat = await db.get("SELECT course_id FROM course_materials WHERE id=?", [id]);
  if (!mat) return res.status(404).json({ error: 'Material not found' });
  if (!(await canManageMaterials(user, mat.course_id))) return res.status(403).json({ error: 'Not authorized' });
  const allowed = ['title','description','is_enabled','sort_order','url'];
  const sets = []; const vals = [];
  for (const k of allowed) {
    if (fields[k] !== undefined) {
      sets.push(`${k}=?`);
      vals.push(k === 'is_enabled' ? (fields[k] ? 1 : 0) : fields[k]);
    }
  }
  if (!sets.length) return res.status(400).json({ error: 'No fields to update' });
  vals.push(id);
  await db.run(`UPDATE course_materials SET ${sets.join(',')} WHERE id=?`, vals);
  auditLog(user.id, 'update_material', 'course_material', id);
  res.json({ message: 'Material updated' });
});

// Delete material
app.delete('/api/course-materials', async (req, res) => {
  const user = await requireAuth(req, res); if (!user) return;
  const id = parseInt(req.query.id);
  if (!id) return res.status(400).json({ error: 'id required' });
  const mat = await db.get("SELECT * FROM course_materials WHERE id=?", [id]);
  if (!mat) return res.status(404).json({ error: 'Material not found' });
  if (!(await canManageMaterials(user, mat.course_id))) return res.status(403).json({ error: 'Not authorized' });
  await db.run("DELETE FROM course_materials WHERE id=?", [id]);
  if (mat.type === 'file' && mat.file_path) {
    const abs = path.join(__dirname, mat.file_path.replace(/^\/+/, ''));
    try { fs.unlinkSync(abs); } catch {}
  }
  auditLog(user.id, 'delete_material', 'course_material', id);
  res.json({ message: 'Material deleted' });
});

// ============================================================
// Course Material Managers (assign / unassign)
// ============================================================
app.get('/api/course-material-managers', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin','manager']); if (!user) return;
  const courseId = parseInt(req.query.course_id);
  if (!courseId) return res.status(400).json({ error: 'course_id required' });
  const rows = await db.all(
    "SELECT mm.user_id, u.name, u.email, u.role, mm.assigned_at FROM course_material_managers mm JOIN users u ON u.id=mm.user_id WHERE mm.course_id=? ORDER BY u.name",
    [courseId]
  );
  res.json(rows);
});

app.post('/api/course-material-managers', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const courseId = parseInt(req.body.course_id);
  const userId = parseInt(req.body.user_id);
  if (!courseId || !userId) return res.status(400).json({ error: 'course_id and user_id required' });
  const target = await db.get("SELECT id,role FROM users WHERE id=?", [userId]);
  if (!target) return res.status(404).json({ error: 'User not found' });
  if (!['tutor','manager','advisor','superadmin'].includes(target.role)) return res.status(400).json({ error: 'User role cannot manage materials' });
  try {
    await db.run("INSERT INTO course_material_managers (course_id,user_id,assigned_by) VALUES (?,?,?)", [courseId, userId, user.id]);
    auditLog(user.id, 'assign_material_manager', 'course', courseId, `Assigned user ${userId}`);
    res.status(201).json({ message: 'Manager assigned' });
  } catch (err) {
    if (isDup(err)) return res.status(400).json({ error: 'Already assigned' });
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/course-material-managers', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const courseId = parseInt(req.query.course_id);
  const userId = parseInt(req.query.user_id);
  if (!courseId || !userId) return res.status(400).json({ error: 'course_id and user_id required' });
  await db.run("DELETE FROM course_material_managers WHERE course_id=? AND user_id=?", [courseId, userId]);
  auditLog(user.id, 'unassign_material_manager', 'course', courseId, `Removed user ${userId}`);
  res.json({ message: 'Manager removed' });
});

// Enrollments
// Optional details picked in the Enroll form: main stream (a course), package
// and booked individual / mock hours. Blank values are skipped. Returns
// { fields } holding only these columns, or { error }.
async function enrollmentDetails(body) {
  const b = body || {};
  const blank = (v) => v === undefined || v === null || v === '';
  const f = {};
  if (!blank(b.main_stream_id)) {
    const id = parseInt(b.main_stream_id, 10);
    if (!id || !(await db.get("SELECT 1 FROM courses WHERE id=?", [id]))) return { error: 'Main stream not found' };
    f.main_stream_id = id;
  }
  if (!blank(b.package_id)) {
    const id = parseInt(b.package_id, 10);
    if (!id || !(await db.get("SELECT 1 FROM packages WHERE id=?", [id]))) return { error: 'Package not found' };
    f.package_id = id;
  }
  if (!blank(b.kajabi_offer_id)) {
    const id = String(b.kajabi_offer_id).trim();
    if (!/^[\w-]{1,64}$/.test(id)) return { error: 'Course package not found' };
    const cached = await db.get("SELECT data FROM kajabi_offers WHERE id=?", [id]);
    let title = '';
    try { title = cached ? JSON.parse(cached.data).title || '' : ''; } catch { /* fall back to the sent title */ }
    f.kajabi_offer_id = id;
    f.kajabi_offer_title = (title || String(b.kajabi_offer_title || '')).trim().slice(0, 255);
  }
  for (const [k, label] of [['individual_hours', 'individual hours'], ['mock_hours', 'mock hours']]) {
    if (blank(b[k])) continue;
    const n = Number(b[k]);
    if (!Number.isFinite(n) || n < 0 || n > 10000) return { error: `Invalid ${label}` };
    f[k] = Math.round(n * 100) / 100;
  }
  return { fields: f };
}

app.get('/api/enrollments', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin','manager','advisor']); if (!user) return;
  res.json(await db.all("SELECT e.*,u.name as student_name,u.email as student_email,u.avatar_color, c.name as course_name,c.category as course_category,t.name as tutor_name, ms.name as main_stream_name, COALESCE(NULLIF(e.kajabi_offer_title,''), p.name) as package_name FROM enrollments e JOIN users u ON u.id=e.student_id JOIN courses c ON c.id=e.course_id LEFT JOIN users t ON t.id=c.tutor_id LEFT JOIN courses ms ON ms.id=e.main_stream_id LEFT JOIN packages p ON p.id=e.package_id ORDER BY e.enrollment_date DESC"));
});

app.post('/api/enrollments', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin','manager','advisor']); if (!user) return;
  const { student_id, course_id } = req.body;
  if (!student_id || !course_id) return res.status(400).json({ error: 'Student and Course required' });
  const existing = await db.get("SELECT 1 FROM enrollments WHERE student_id=? AND course_id=?", [student_id, course_id]);
  if (existing) return res.status(400).json({ error: 'Already enrolled' });
  const { fields: details, error } = await enrollmentDetails(req.body);
  if (error) return res.status(400).json({ error });
  // Every enroll form asks for the main stream before enrolling.
  if (!details.main_stream_id) return res.status(400).json({ error: 'Main stream required' });
  const cols = ['student_id', 'course_id', ...Object.keys(details)];
  const r = await db.run(
    `INSERT INTO enrollments (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
    [student_id, course_id, ...Object.values(details)]);
  await db.run("UPDATE courses SET students_count=(SELECT COUNT(*) FROM enrollments WHERE course_id=courses.id AND status IN ('active','completed')) WHERE id=?", [course_id]);
  auditLog(user.id, 'create_enrollment', 'enrollment', r.lastInsertRowid);
  res.status(201).json({ enrollment_id: r.lastInsertRowid, message: 'Enrolled' });
});

app.put('/api/enrollments', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin','manager','advisor']); if (!user) return;
  const { enrollment_id, ...fields } = req.body;
  if (!enrollment_id) return res.status(400).json({ error: 'Enrollment ID required' });
  const allowed = ['progress_percentage','grade','status'];
  const sets = []; const vals = [];
  for (const k of allowed) { if (fields[k] !== undefined) { sets.push(`${k}=?`); vals.push(fields[k]); } }
  // Enroll form details; a blank value that was sent clears that detail.
  const { fields: details, error } = await enrollmentDetails(fields);
  if (error) return res.status(400).json({ error });
  for (const k of ['main_stream_id', 'package_id', 'individual_hours', 'mock_hours']) {
    if (fields[k] === undefined) continue;
    sets.push(`${k}=?`); vals.push(k in details ? details[k] : null);
  }
  if (fields.kajabi_offer_id !== undefined) {
    sets.push('kajabi_offer_id=?', 'kajabi_offer_title=?');
    vals.push(details.kajabi_offer_id || null, details.kajabi_offer_title || null);
  }
  if (!sets.length) return res.status(400).json({ error: 'No fields' });
  vals.push(enrollment_id);
  await db.run(`UPDATE enrollments SET ${sets.join(',')} WHERE enrollment_id=?`, vals);
  auditLog(user.id, 'update_enrollment', 'enrollment', enrollment_id);
  res.json({ message: 'Updated' });
});

app.delete('/api/enrollments', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin','manager']); if (!user) return;
  const id = parseInt(req.query.id);
  if (!id) return res.status(400).json({ error: 'ID required' });
  const permanent = req.query.permanent === 'true';
  // Grab the course up front so we can refresh its denormalized students_count
  // after the enrollment is removed / dropped (POST already keeps it in sync).
  const enr = await db.get("SELECT course_id FROM enrollments WHERE enrollment_id=?", [id]);
  const recount = async () => {
    if (enr) await db.run("UPDATE courses SET students_count=(SELECT COUNT(*) FROM enrollments WHERE course_id=courses.id AND status IN ('active','completed')) WHERE id=?", [enr.course_id]);
  };
  if (permanent) {
    try {
      await db.run("DELETE FROM enrollments WHERE enrollment_id=?", [id]);
      await recount();
      auditLog(user.id, 'delete_enrollment', 'enrollment', id);
      res.json({ message: 'Enrollment permanently deleted' });
    } catch (err) {
      res.status(500).json({ error: 'Failed to delete enrollment: ' + err.message });
    }
  } else {
    await db.run("UPDATE enrollments SET status='dropped' WHERE enrollment_id=?", [id]);
    await recount();
    auditLog(user.id, 'drop_enrollment', 'enrollment', id);
    res.json({ message: 'Dropped' });
  }
});

// Sessions
app.get('/api/sessions', async (req, res) => {
  const user = await requireAuth(req, res); if (!user) return;
  let rows;
  if (user.role === 'student') {
    // Common sessions (student_id IS NULL) for enrolled courses, plus any
    // session assigned privately to this student.
    rows = await db.all("SELECT s.*,c.name as course_name,u.name as tutor_name FROM sessions s JOIN courses c ON c.id=s.course_id JOIN users u ON u.id=s.tutor_id JOIN enrollments e ON e.course_id=s.course_id AND e.student_id=? WHERE (s.student_id IS NULL OR s.student_id=?) ORDER BY s.start_time DESC", [user.id, user.id]);
  } else if (user.role === 'tutor') {
    rows = await db.all("SELECT s.*,c.name as course_name,su.name as student_name FROM sessions s JOIN courses c ON c.id=s.course_id LEFT JOIN users su ON su.id=s.student_id WHERE s.tutor_id=? ORDER BY s.start_time DESC", [user.id]);
  } else {
    rows = await db.all("SELECT s.*,c.name as course_name,u.name as tutor_name,su.name as student_name FROM sessions s JOIN courses c ON c.id=s.course_id JOIN users u ON u.id=s.tutor_id LEFT JOIN users su ON su.id=s.student_id ORDER BY s.start_time DESC");
  }
  res.json(rows);
});

// A tutor scheduling on a course they don't own may only run a private
// session for a student assigned to them who is enrolled in that course.
// Returns an error message, or null when allowed.
async function tutorScheduleError(user, course_id, sid) {
  if (user.role !== 'tutor') return null;
  const ownsCourse = await db.get("SELECT 1 FROM courses WHERE id=? AND tutor_id=?", [course_id, user.id]);
  if (ownsCourse) return null;
  if (!sid) return 'Pick your assigned student for a course you do not teach';
  const ok = await db.get("SELECT 1 FROM users u JOIN enrollments e ON e.student_id=u.id AND e.course_id=? WHERE u.id=? AND (u.assigned_tutor_id=? OR EXISTS(SELECT 1 FROM student_tutors st WHERE st.student_id=u.id AND st.tutor_id=?)) LIMIT 1", [course_id, sid, user.id, user.id]);
  return ok ? null : 'Not your student for this course';
}

// Edit a scheduled session (course, student, times). Tutors may edit only
// their own sessions; live or finished sessions can't be changed.
app.put('/api/sessions/:id', async (req, res) => {
  const user = await requireRole(req, res, ['tutor','superadmin']); if (!user) return;
  const id = parseInt(req.params.id);
  const sess = await db.get("SELECT * FROM sessions WHERE session_id=?", [id]);
  if (!sess) return res.status(404).json({ error: 'Session not found' });
  if (user.role === 'tutor' && sess.tutor_id !== user.id) return res.status(403).json({ error: 'Not your session' });
  if (sess.status !== 'scheduled') return res.status(400).json({ error: 'Only scheduled sessions can be edited' });
  const b = req.body || {};
  const course_id = b.course_id !== undefined ? parseInt(b.course_id) || null : sess.course_id;
  const start_time = b.start_time || sess.start_time;
  const end_time = b.end_time || sess.end_time;
  const sid = b.student_id !== undefined ? ((b.student_id && b.student_id !== 'all') ? parseInt(b.student_id) || null : null) : sess.student_id;
  if (!course_id) return res.status(400).json({ error: 'Course required' });
  if (String(end_time).replace(' ', 'T') <= String(start_time).replace(' ', 'T')) return res.status(400).json({ error: 'End time must be after start time' });
  const denied = await tutorScheduleError(user, course_id, sid);
  if (denied) return res.status(403).json({ error: denied });
  await db.run("UPDATE sessions SET course_id=?, student_id=?, start_time=?, end_time=? WHERE session_id=?", [course_id, sid, start_time, end_time, id]);
  auditLog(user.id, 'update_session', 'session', id);
  res.json({ ok: true });
});

app.post('/api/sessions', async (req, res) => {
  const user = await requireRole(req, res, ['tutor','superadmin']); if (!user) return;
  const { course_id, start_time, end_time, tutor_id, student_id } = req.body;
  if (!course_id || !start_time || !end_time) return res.status(400).json({ error: 'Missing fields' });
  const room = 'tijus-' + course_id + '-' + crypto.randomBytes(6).toString('hex');
  const tid = user.role === 'tutor' ? user.id : (tutor_id || user.id);
  // student_id null/empty/'all' => a common session visible to every enrolled
  // student; a numeric id => a private session for just that student.
  const sid = (student_id && student_id !== 'all') ? parseInt(student_id) || null : null;
  const denied = await tutorScheduleError(user, course_id, sid);
  if (denied) return res.status(403).json({ error: denied });
  const r = await db.run("INSERT INTO sessions (course_id,tutor_id,student_id,start_time,end_time,room_name) VALUES (?,?,?,?,?,?)", [course_id, tid, sid, start_time, end_time, room]);
  auditLog(user.id, 'create_session', 'session', r.lastInsertRowid);
  res.status(201).json({ session_id: r.lastInsertRowid, room_name: room });
});

app.delete('/api/sessions', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const id = parseInt(req.query.id);
  if (!id) return res.status(400).json({ error: 'Session ID required' });
  try {
    await txRetry(async (t) => {
      await t.run("DELETE FROM attendance_logs WHERE session_id=?", [id]);
      await t.run("DELETE FROM meeting_records WHERE session_id=?", [id]);
      await t.run("DELETE FROM signaling WHERE session_id=?", [id]);
      await t.run("DELETE FROM sessions WHERE session_id=?", [id]);
    });
    auditLog(user.id, 'delete_session', 'session', id);
    res.json({ message: 'Session permanently deleted' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete session: ' + err.message });
  }
});

// Test video call
app.post('/api/test-call', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  try {
    // Create or reuse hidden test course
    let testCourse = await db.get("SELECT id FROM courses WHERE name='__test_call__'");
    if (!testCourse) {
      const r = await db.run("INSERT INTO courses (name,category,tutor_id,status) VALUES ('__test_call__','Technology',?,?)", [user.id, 'draft']);
      testCourse = { id: r.lastInsertRowid };
    }
    const room = 'test-' + crypto.randomBytes(8).toString('hex');
    const now = new Date();
    const end = new Date(now.getTime() + 3600000);
    const r = await db.run("INSERT INTO sessions (course_id,tutor_id,start_time,end_time,room_name) VALUES (?,?,?,?,?)",
      [testCourse.id, user.id, now.toISOString(), end.toISOString(), room]);
    const sessionId = r.lastInsertRowid;
    auditLog(user.id, 'create_test_call', 'session', sessionId);
    res.status(201).json({ session_id: sessionId, room_name: room });
  } catch (err) {
    res.status(500).json({ error: 'Failed to create test call: ' + err.message });
  }
});

// ============================================================
// Temporary meetings (link, optionally + 5-digit passcode; no account needed)
// ============================================================
const meetingRoomName = (code) => `meet-${code}`;
// A random link code not yet used in `table` (meetings or zoom_links).
async function genMeetingCode(table = 'meetings') {
  for (let i = 0; i < 20; i++) {
    const code = crypto.randomBytes(5).toString('hex'); // 10 hex chars
    if (!(await db.get(`SELECT 1 FROM ${table} WHERE code=?`, [code]))) return code;
  }
  return crypto.randomBytes(8).toString('hex');
}
const genPasscode = () => String(10000 + (crypto.randomBytes(4).readUInt32BE(0) % 90000)); // 5 digits

// Superadmin or tutor: create a meeting → returns the join code + passcode.
app.post('/api/meetings', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin','tutor']); if (!user) return;
  const title = (req.body?.title || 'Meeting').toString().trim().slice(0, 80) || 'Meeting';
  const hostName = (req.body?.name || (user.role === 'tutor' ? user.name : '') || '').toString().trim().slice(0, 80);
  const hostEmail = (req.body?.email || (user.role === 'tutor' ? user.email : '') || '').toString().trim().slice(0, 120);
  const code = await genMeetingCode();
  // Empty passcode = anyone with the link can join.
  const passcode = req.body?.passcode_required ? genPasscode() : '';
  const r = await db.run("INSERT INTO meetings (code,passcode,title,host_name,host_email,created_by) VALUES (?,?,?,?,?,?)",
    [code, passcode, title, hostName, hostEmail, user.id]);
  auditLog(user.id, 'create_meeting', 'meeting', r.lastInsertRowid, title);
  res.status(201).json({ id: r.lastInsertRowid, code, passcode, title, host_name: hostName, host_email: hostEmail, status: 'active' });
});

// List meetings (newest first), active and ended. Superadmin sees all of them,
// a tutor only the ones they created.
app.get('/api/meetings', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin','tutor']); if (!user) return;
  const cols = "SELECT id,code,passcode,title,host_name,host_email,status,created_at FROM meetings";
  res.json(user.role === 'superadmin'
    ? await db.all(`${cols} ORDER BY created_at DESC`)
    : await db.all(`${cols} WHERE created_by=? ORDER BY created_at DESC`, [user.id]));
});

// End a meeting (passcode stops working) or, with ?permanent=true, delete it
// from history entirely. Ending also drops the LiveKit room. Tutors can only
// touch meetings they created.
app.delete('/api/meetings', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin','tutor']); if (!user) return;
  const id = parseInt(req.query.id);
  if (!id) return res.status(400).json({ error: 'Meeting ID required' });
  const permanent = req.query.permanent === 'true';
  const m = await db.get("SELECT * FROM meetings WHERE id=?", [id]);
  if (!m || (user.role === 'tutor' && m.created_by !== user.id)) return res.status(404).json({ error: 'Meeting not found' });
  if (livekitConfigured()) {
    try {
      const { RoomServiceClient } = await getLiveKit();
      const svc = new RoomServiceClient(livekitHttpUrl(), livekit.apiKey, livekit.apiSecret);
      await svc.deleteRoom(meetingRoomName(m.code));
    } catch { /* room may not exist */ }
  }
  if (permanent) {
    await db.run("DELETE FROM meetings WHERE id=?", [id]);
    auditLog(user.id, 'delete_meeting', 'meeting', id, m.title);
    return res.json({ message: 'Meeting deleted' });
  }
  await db.run("UPDATE meetings SET status='ended' WHERE id=?", [id]);
  auditLog(user.id, 'end_meeting', 'meeting', id, m.title);
  res.json({ message: 'Meeting ended' });
});

// Public: basic info for the join page (no passcode required).
app.get('/api/meetings/info', async (req, res) => {
  const code = (req.query.code || '').toString();
  const m = await db.get("SELECT title,status,passcode FROM meetings WHERE code=?", [code]);
  if (!m) return res.status(404).json({ error: 'Meeting not found' });
  res.json({ title: m.title, active: m.status === 'active', passcode_required: !!m.passcode });
});

// Public: exchange code + passcode (if the meeting has one) + display name for
// a LiveKit token. No login.
app.post('/api/meetings/token', async (req, res) => {
  const { code, passcode, name } = req.body || {};
  if (!code) return res.status(400).json({ error: 'Code required' });
  const m = await db.get("SELECT * FROM meetings WHERE code=?", [code.toString()]);
  if (!m || m.status !== 'active') return res.status(404).json({ error: 'Meeting not found or ended' });
  if (m.passcode && m.passcode !== (passcode || '').toString().trim()) return res.status(403).json({ error: 'Invalid passcode' });
  if (!livekitConfigured()) return res.status(503).json({ error: 'Video is not configured on the server' });
  const displayName = (name || 'Guest').toString().trim().slice(0, 40) || 'Guest';
  const room = meetingRoomName(m.code);
  const identity = 'g-' + crypto.randomBytes(6).toString('hex');
  try {
    const { AccessToken, RoomServiceClient } = await getLiveKit();
    try {
      const svc = new RoomServiceClient(livekitHttpUrl(), livekit.apiKey, livekit.apiSecret);
      await svc.createRoom({ name: room, emptyTimeout: 8 * 60 });
    } catch { /* room already exists */ }
    const at = new AccessToken(livekit.apiKey, livekit.apiSecret, {
      identity,
      name: displayName,
      metadata: JSON.stringify({ name: displayName, guest: true }),
    });
    at.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true, canPublishData: true });
    const token = await at.toJwt();
    res.json({ url: livekit.url, token, room, identity, title: m.title, name: displayName });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to join meeting' });
  }
});

// Join session
app.post('/api/join-session', async (req, res) => {
  const user = await requireAuth(req, res); if (!user) return;
  const { session_id } = req.body;
  if (!session_id) return res.status(400).json({ error: 'Session ID required' });
  const sess = await db.get("SELECT s.*, CASE WHEN c.name='__test_call__' THEN 'Test Call' ELSE c.name END as course_name FROM sessions s JOIN courses c ON c.id=s.course_id WHERE s.session_id=?", [session_id]);
  if (!sess) return res.status(404).json({ error: 'Not found' });
  const isTestCall = await db.get("SELECT 1 FROM courses WHERE id=? AND name='__test_call__'", [sess.course_id]);
  if (!isTestCall && user.role === 'student') {
    const enrolled = await db.get("SELECT 1 FROM enrollments WHERE student_id=? AND course_id=?", [user.id, sess.course_id]);
    // A student who booked this session (1-on-1 slot) gets in without enrollment.
    const booked = enrolled ? null : await db.get("SELECT 1 FROM availability_slots WHERE session_id=? AND booked_by=?", [session_id, user.id]);
    if (!enrolled && !booked) return res.status(403).json({ error: 'Not enrolled' });
  }
  await db.run("INSERT INTO attendance_logs (session_id,student_id,join_time) VALUES (?,?,?)", [session_id, user.id, nowStr()]);
  if (sess.status === 'scheduled') await db.run("UPDATE sessions SET status='live' WHERE session_id=?", [session_id]);
  await db.run("INSERT INTO signaling (session_id,from_user_id,type,payload) VALUES (?,?,'join',?)", [session_id, user.id, JSON.stringify({ name: user.name, role: user.role })]);
  res.json({ room_name: sess.room_name, session: sess, user: { id: user.id, name: user.name, role: user.role } });
});

// Leave session
app.post('/api/leave-session', async (req, res) => {
  const user = await requireAuth(req, res); if (!user) return;
  const { session_id } = req.body;
  if (!session_id) return res.status(400).json({ error: 'Session ID required' });
  // Close this user's open attendance log(s), computing duration in JS.
  const open = await db.all("SELECT log_id, join_time FROM attendance_logs WHERE session_id=? AND student_id=? AND leave_time IS NULL", [session_id, user.id]);
  const leave = nowStr();
  for (const l of open) {
    await db.run("UPDATE attendance_logs SET leave_time=?, duration_minutes=? WHERE log_id=?", [leave, durationMinutes(l.join_time, leave), l.log_id]);
  }
  await db.run("INSERT INTO signaling (session_id,from_user_id,type,payload) VALUES (?,?,'leave','')", [session_id, user.id]);
  res.json({ message: 'Left session' });
});

// End a live session: mark it completed, close open attendance logs, and
// (LiveKit) disconnect everyone by deleting the room. Tutors may only end
// their own sessions; admins/managers any.
app.post('/api/end-session', async (req, res) => {
  const user = await requireRole(req, res, ['tutor', 'advisor', 'manager', 'superadmin']); if (!user) return;
  const { session_id } = req.body;
  if (!session_id) return res.status(400).json({ error: 'Session ID required' });
  const sess = await db.get("SELECT * FROM sessions WHERE session_id=?", [session_id]);
  if (!sess) return res.status(404).json({ error: 'Session not found' });
  if (user.role === 'tutor' && sess.tutor_id !== user.id) {
    return res.status(403).json({ error: 'Not your session' });
  }
  await db.run("UPDATE sessions SET status='completed' WHERE session_id=?", [session_id]);
  const open = await db.all("SELECT log_id, join_time FROM attendance_logs WHERE session_id=? AND leave_time IS NULL", [session_id]);
  const leave = nowStr();
  for (const l of open) {
    await db.run("UPDATE attendance_logs SET leave_time=?, duration_minutes=? WHERE log_id=?", [leave, durationMinutes(l.join_time, leave), l.log_id]);
  }
  // Tell WebRTC peers the session ended, and tear down the LiveKit room.
  await db.run("INSERT INTO signaling (session_id,from_user_id,type,payload) VALUES (?,?,'leave','')", [session_id, user.id]);
  if (livekitConfigured()) {
    try {
      const { RoomServiceClient } = await getLiveKit();
      const svc = new RoomServiceClient(livekitHttpUrl(), livekit.apiKey, livekit.apiSecret);
      await svc.deleteRoom(livekitRoomName(session_id));
    } catch { /* room may not exist */ }
  }
  auditLog(user.id, 'end_session', 'session', session_id);
  res.json({ message: 'Session ended' });
});

// ============================================================
// Tutor availability & student booking
//
// Tutors publish specific date/time slots they're free. A student can browse
// any tutor's open slots and book one — booking creates a real session (with a
// LiveKit room) that both sides join. The booked student is granted access to
// that session via availability_slots.booked_by (see join-session /
// canAccessSession), so no course enrollment is needed. Booked sessions hang off
// one shared hidden '1-on-1 Session' course (tutor_id 0, status 'draft') purely
// to satisfy sessions.course_id — it stays out of course lists because those
// only keep courses with no tutor (NULL) or a tutor that exists.
// ============================================================

// Tutors that have at least one open, future slot (student browse list).
app.get('/api/availability/tutors', async (req, res) => {
  const user = await requireAuth(req, res); if (!user) return;
  const rows = await db.all(
    `SELECT u.id, u.name, u.avatar_color, u.avatar_url, u.specialization,
       (SELECT COUNT(*) FROM availability_slots a WHERE a.tutor_id=u.id AND a.status='open' AND a.start_time > ?) AS open_slots
     FROM users u WHERE u.role='tutor' AND u.status='active'
     HAVING open_slots > 0 ORDER BY u.name`, [nowStr()]);
  res.json(rows);
});

// List slots. A tutor sees ALL their own slots (with the booking student's name);
// everyone else must pass ?tutor_id and sees only that tutor's OPEN future slots.
app.get('/api/availability', async (req, res) => {
  const user = await requireAuth(req, res); if (!user) return;
  if (user.role === 'tutor') {
    const rows = await db.all(
      `SELECT a.*, u.name AS student_name, u.avatar_color AS student_color
       FROM availability_slots a LEFT JOIN users u ON u.id=a.booked_by
       WHERE a.tutor_id=? ORDER BY a.start_time`, [user.id]);
    return res.json(rows);
  }
  // Admin overview: every tutor's slots (with tutor + booking-student names).
  if (user.role === 'superadmin' && !req.query.tutor_id) {
    const rows = await db.all(
      `SELECT a.*, t.name AS tutor_name, t.avatar_color AS tutor_color, st.name AS student_name
       FROM availability_slots a
       JOIN users t ON t.id=a.tutor_id
       LEFT JOIN users st ON st.id=a.booked_by
       ORDER BY a.start_time DESC`);
    return res.json(rows);
  }
  const tutorId = parseInt(req.query.tutor_id);
  if (!tutorId) return res.status(400).json({ error: 'tutor_id required' });
  const rows = await db.all(
    `SELECT a.id, a.tutor_id, a.start_time, a.end_time, a.note, a.status
     FROM availability_slots a
     WHERE a.tutor_id=? AND a.status='open' AND a.start_time > ?
     ORDER BY a.start_time`, [tutorId, nowStr()]);
  res.json(rows);
});

// Tutor (or admin on a tutor's behalf) publishes a new availability slot.
app.post('/api/availability', async (req, res) => {
  const user = await requireRole(req, res, ['tutor', 'superadmin']); if (!user) return;
  const start_time = (req.body.start_time || '').toString().trim();
  const end_time = (req.body.end_time || '').toString().trim();
  const note = (req.body.note || '').toString().trim().slice(0, 255);
  if (!start_time || !end_time) return res.status(400).json({ error: 'Start and end time required' });
  const tid = user.role === 'tutor' ? user.id : (parseInt(req.body.tutor_id) || user.id);
  if (!(new Date(start_time) < new Date(end_time))) return res.status(400).json({ error: 'End time must be after start time' });
  if (!(new Date(end_time) > new Date())) return res.status(400).json({ error: 'Slot must be in the future' });
  // Reject overlap with an existing (non-cancelled) slot for this tutor.
  const clash = await db.get(
    "SELECT 1 FROM availability_slots WHERE tutor_id=? AND status<>'cancelled' AND start_time < ? AND end_time > ? LIMIT 1",
    [tid, end_time, start_time]);
  if (clash) return res.status(400).json({ error: 'Overlaps an existing slot' });
  const r = await db.run("INSERT INTO availability_slots (tutor_id,start_time,end_time,note) VALUES (?,?,?,?)", [tid, start_time, end_time, note]);
  auditLog(user.id, 'create_availability', 'availability_slot', r.lastInsertRowid);
  res.status(201).json({ id: r.lastInsertRowid, message: 'Availability added' });
});

// Tutor removes one of their OPEN slots (booked slots can't be deleted here).
app.delete('/api/availability', async (req, res) => {
  const user = await requireRole(req, res, ['tutor', 'superadmin']); if (!user) return;
  const id = parseInt(req.query.id);
  if (!id) return res.status(400).json({ error: 'Slot ID required' });
  const slot = await db.get("SELECT * FROM availability_slots WHERE id=?", [id]);
  if (!slot) return res.status(404).json({ error: 'Slot not found' });
  if (user.role === 'tutor' && slot.tutor_id !== user.id) return res.status(403).json({ error: 'Not your slot' });
  if (slot.status === 'booked') return res.status(400).json({ error: 'This slot is booked — end/cancel the session instead' });
  await db.run("DELETE FROM availability_slots WHERE id=?", [id]);
  auditLog(user.id, 'delete_availability', 'availability_slot', id);
  res.json({ message: 'Slot removed' });
});

// Tutor (or admin) edits one of their OPEN slots (booked slots can't be edited here).
app.put('/api/availability', async (req, res) => {
  const user = await requireRole(req, res, ['tutor', 'superadmin']); if (!user) return;
  const id = parseInt(req.query.id);
  if (!id) return res.status(400).json({ error: 'Slot ID required' });
  const slot = await db.get("SELECT * FROM availability_slots WHERE id=?", [id]);
  if (!slot) return res.status(404).json({ error: 'Slot not found' });
  if (user.role === 'tutor' && slot.tutor_id !== user.id) return res.status(403).json({ error: 'Not your slot' });
  if (slot.status === 'booked') return res.status(400).json({ error: 'This slot is booked — end/cancel the session instead' });
  const start_time = (req.body.start_time || '').toString().trim();
  const end_time = (req.body.end_time || '').toString().trim();
  const note = (req.body.note || '').toString().trim().slice(0, 255);
  if (!start_time || !end_time) return res.status(400).json({ error: 'Start and end time required' });
  if (!(new Date(start_time) < new Date(end_time))) return res.status(400).json({ error: 'End time must be after start time' });
  if (!(new Date(end_time) > new Date())) return res.status(400).json({ error: 'Slot must be in the future' });
  // Reject overlap with any OTHER (non-cancelled) slot for this tutor.
  const clash = await db.get(
    "SELECT 1 FROM availability_slots WHERE tutor_id=? AND id<>? AND status<>'cancelled' AND start_time < ? AND end_time > ? LIMIT 1",
    [slot.tutor_id, id, end_time, start_time]);
  if (clash) return res.status(400).json({ error: 'Overlaps an existing slot' });
  await db.run("UPDATE availability_slots SET start_time=?, end_time=?, note=? WHERE id=?", [start_time, end_time, note, id]);
  auditLog(user.id, 'update_availability', 'availability_slot', id);
  res.json({ message: 'Slot updated' });
});

// Student books an open slot → creates a session (+ room) atomically.
app.post('/api/book-slot', async (req, res) => {
  const user = await requireRole(req, res, ['student']); if (!user) return;
  const slotId = parseInt(req.body.slot_id);
  if (!slotId) return res.status(400).json({ error: 'slot_id required' });
  try {
    const result = await db.tx(async (t) => {
      const slot = await t.get("SELECT * FROM availability_slots WHERE id=? FOR UPDATE", [slotId]);
      if (!slot) throw Object.assign(new Error('Slot not found'), { http: 404 });
      if (slot.status !== 'open') throw Object.assign(new Error('Slot is no longer available'), { http: 409 });
      if (!(new Date(slot.start_time) > new Date())) throw Object.assign(new Error('Slot is in the past'), { http: 400 });
      // Shared hidden course that exists only to satisfy sessions.course_id.
      let c = await t.get("SELECT id FROM courses WHERE name='1-on-1 Session' AND status='draft' LIMIT 1");
      if (!c) {
        const cr = await t.run("INSERT INTO courses (name,category,tutor_id,status) VALUES ('1-on-1 Session','Tutoring',0,'draft')", []);
        c = { id: cr.lastInsertRowid };
      }
      const room = 'tijus-bk-' + slotId + '-' + crypto.randomBytes(5).toString('hex');
      const sr = await t.run("INSERT INTO sessions (course_id,tutor_id,start_time,end_time,room_name) VALUES (?,?,?,?,?)",
        [c.id, slot.tutor_id, slot.start_time, slot.end_time, room]);
      await t.run("UPDATE availability_slots SET status='booked', booked_by=?, session_id=? WHERE id=?", [user.id, sr.lastInsertRowid, slotId]);
      return { session_id: sr.lastInsertRowid, room_name: room, start_time: slot.start_time, end_time: slot.end_time, tutor_id: slot.tutor_id };
    });
    auditLog(user.id, 'book_slot', 'availability_slot', slotId);
    res.status(201).json({ message: 'Booked', ...result });
  } catch (err) {
    res.status(err.http || 500).json({ error: err.message || 'Failed to book slot' });
  }
});

// A student's booked sessions (upcoming + past), with tutor + session status.
app.get('/api/my-bookings', async (req, res) => {
  const user = await requireRole(req, res, ['student']); if (!user) return;
  const rows = await db.all(
    `SELECT a.id, a.start_time, a.end_time, a.note, a.session_id,
       s.status AS session_status, s.room_name,
       t.name AS tutor_name, t.avatar_color AS tutor_color
     FROM availability_slots a
     JOIN sessions s ON s.session_id=a.session_id
     JOIN users t ON t.id=a.tutor_id
     WHERE a.booked_by=? ORDER BY a.start_time DESC`, [user.id]);
  res.json(rows);
});

// ICE servers for the built-in WebRTC room. STUN alone only works when both
// peers can reach each other directly; anyone on mobile data / symmetric NAT /
// a strict firewall needs a TURN relay or their tile stays black. Configure ONE of:
//   CF_TURN_KEY_ID + CF_TURN_API_TOKEN  -> Cloudflare Realtime TURN (short-lived creds)
//   TURN_URLS (comma-separated) + TURN_USERNAME + TURN_CREDENTIAL -> any static TURN
const STUN_SERVERS = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
let cfTurnCache = { at: 0, servers: null };
async function getTurnServers() {
  const keyId = process.env.CF_TURN_KEY_ID, token = process.env.CF_TURN_API_TOKEN;
  if (keyId && token) {
    if (cfTurnCache.servers && Date.now() - cfTurnCache.at < 6 * 3600 * 1000) return cfTurnCache.servers;
    try {
      const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: 86400 }),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      const list = Array.isArray(j.iceServers) ? j.iceServers : (j.iceServers ? [j.iceServers] : []);
      if (list.length) { cfTurnCache = { at: Date.now(), servers: list }; return list; }
    } catch (e) {
      console.error('[ice-servers] Cloudflare TURN credential request failed:', e.message);
      if (cfTurnCache.servers) return cfTurnCache.servers;
    }
  }
  const urls = (process.env.TURN_URLS || '').split(',').map(u => u.trim()).filter(Boolean);
  if (urls.length && process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
    return [{ urls, username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL }];
  }
  return [];
}
app.get('/api/ice-servers', async (req, res) => {
  const user = await requireAuth(req, res); if (!user) return;
  const turn = await getTurnServers();
  res.set('Cache-Control', 'no-store');
  res.json({ iceServers: [...STUN_SERVERS, ...turn], turn: turn.length > 0 });
});

// Signaling
app.get('/api/signaling', async (req, res) => {
  const user = await requireAuth(req, res); if (!user) return;
  const sid = parseInt(req.query.session_id);
  const lastId = parseInt(req.query.last_id) || 0;
  if (!sid) return res.status(400).json({ error: 'Session ID required' });
  const signals = await db.all("SELECT * FROM signaling WHERE session_id=? AND id>? AND from_user_id!=? AND (to_user_id IS NULL OR to_user_id=?) AND consumed=0 ORDER BY id", [sid, lastId, user.id, user.id]);
  if (signals.length) {
    // Only consume DIRECTED signals (offer/answer/ice aimed at one peer).
    // Broadcast join/leave (to_user_id NULL) must stay readable so that EVERY
    // other participant — including someone who joins later — receives them.
    const directed = signals.filter(s => s.to_user_id != null).map(s => s.id);
    if (directed.length) {
      await db.run(`UPDATE signaling SET consumed=1 WHERE id IN (${directed.join(',')})`);
    }
  }
  res.json(signals);
});

app.post('/api/signaling', async (req, res) => {
  const user = await requireAuth(req, res); if (!user) return;
  const { session_id, type, payload, to_user_id } = req.body;
  if (!session_id || !type) return res.status(400).json({ error: 'Missing fields' });
  const p = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const r = await db.run("INSERT INTO signaling (session_id,from_user_id,to_user_id,type,payload) VALUES (?,?,?,?,?)", [session_id, user.id, to_user_id || null, type, p]);
  res.json({ id: r.lastInsertRowid });
});

// Attendance
app.get('/api/attendance-logs', async (req, res) => {
  const user = await requireAuth(req, res); if (!user) return;
  const sid = req.query.session_id;
  let rows;
  if (sid) {
    rows = await db.all("SELECT a.*,u.name as student_name,u.avatar_color FROM attendance_logs a JOIN users u ON u.id=a.student_id WHERE a.session_id=? ORDER BY a.join_time", [parseInt(sid)]);
  } else if (user.role === 'student') {
    rows = await db.all("SELECT a.*,c.name as course_name,s.start_time FROM attendance_logs a JOIN sessions s ON s.session_id=a.session_id JOIN courses c ON c.id=s.course_id WHERE a.student_id=? ORDER BY a.timestamp DESC", [user.id]);
  } else if (user.role === 'tutor') {
    // Scope tutors to attendance for their own sessions only
    rows = await db.all("SELECT a.*,u.name as student_name,u.avatar_color,c.name as course_name,s.start_time FROM attendance_logs a JOIN users u ON u.id=a.student_id JOIN sessions s ON s.session_id=a.session_id JOIN courses c ON c.id=s.course_id WHERE s.tutor_id=? ORDER BY a.timestamp DESC LIMIT 200", [user.id]);
  } else {
    rows = await db.all("SELECT a.*,u.name as student_name,u.avatar_color,c.name as course_name,s.start_time FROM attendance_logs a JOIN users u ON u.id=a.student_id JOIN sessions s ON s.session_id=a.session_id JOIN courses c ON c.id=s.course_id ORDER BY a.timestamp DESC LIMIT 200");
  }
  res.json(rows);
});

// ============================================================
// Staff Attendance & Salary / Payroll
// ============================================================
// Roles that draw a salary (and can clock in). Students are excluded.
const STAFF_ROLES = ['tutor', 'advisor', 'manager'];

// 'YYYY-MM' -> bounds for that calendar month. `start`/`end` are datetime
// strings for the half-open range [start, end) used against session timestamps;
// `startDate`/`endDate` are the date-only ('YYYY-MM-DD') bounds used against the
// staff_attendance.work_date column. Returns null for a malformed period.
function periodBounds(period) {
  const m = /^(\d{4})-(\d{2})$/.exec(period || '');
  if (!m) return null;
  const y = parseInt(m[1], 10);
  const mo = parseInt(m[2], 10);
  if (mo < 1 || mo > 12) return null;
  const ny = mo === 12 ? y + 1 : y;
  const nmo = mo === 12 ? 1 : mo + 1;
  const startDate = `${period}-01`;
  const endDate = `${ny}-${String(nmo).padStart(2, '0')}-01`;
  return { start: `${startDate} 00:00:00`, end: `${endDate} 00:00:00`, startDate, endDate };
}

// ---- Shift model -------------------------------------------------------
// Teaching staff are paid per hour at the rate of the shift the work fell in.
// The four shifts tile the whole 24h clock (shift 3 wraps past midnight), and
// each carries a rate BAND — the actual per-hour rate for one staff member in
// one shift lives in user_shift_rates and is always clamped to that band. A
// staff member with no row for a shift is paid that shift's minimum.
const SHIFTS = [
  { key: 'shift1', label: 'Shift 1', from: '08:00', to: '18:00', min_rate: 75, max_rate: 150 },
  { key: 'shift2', label: 'Shift 2', from: '18:00', to: '23:00', min_rate: 120, max_rate: 190 },
  { key: 'shift3', label: 'Shift 3', from: '23:00', to: '02:00', min_rate: 175, max_rate: 225 },
  { key: 'shift4', label: 'Shift 4', from: '02:00', to: '08:00', min_rate: 200, max_rate: 300 },
];
const SHIFT_KEYS = SHIFTS.map((s) => s.key);
// Minute-of-day boundaries between shifts: 02:00, 08:00, 18:00, 23:00.
const SHIFT_BOUNDARIES = [120, 480, 1080, 1380];

// Which shift does this minute-of-day (0-1439) belong to?
function shiftForMinute(m) {
  if (m >= 480 && m < 1080) return 'shift1';
  if (m >= 1080 && m < 1380) return 'shift2';
  if (m >= 1380 || m < 120) return 'shift3';
  return 'shift4';
}
// An all-zero {shift1..shift4} bucket.
function emptyShiftMinutes() {
  return SHIFT_KEYS.reduce((o, k) => { o[k] = 0; return o; }, {});
}
// Split the wall-clock interval [s, e) — as returned by parseTs — into minutes
// per shift. Walks shift boundaries rather than individual minutes, so even a
// multi-day interval costs a handful of iterations.
function splitRangeByShift(s, e) {
  const out = emptyShiftMinutes();
  if (s === null || e === null || !(e > s)) return out;
  let cur = s;
  while (cur < e) {
    const minuteOfDay = Math.floor(cur / 60000) % 1440;
    const next = SHIFT_BOUNDARIES.find((b) => b > minuteOfDay);
    const minsLeftInShift = next !== undefined ? next - minuteOfDay : 1440 - minuteOfDay + SHIFT_BOUNDARIES[0];
    const segEnd = Math.min(cur + minsLeftInShift * 60000, e);
    out[shiftForMinute(minuteOfDay)] += (segEnd - cur) / 60000;
    cur = segEnd;
  }
  return out;
}
// Same, for two stored timestamp strings.
function splitMinutesByShift(startTs, endTs) {
  return splitRangeByShift(parseTs(startTs), parseTs(endTs));
}
function addShiftMinutes(into, more) {
  for (const k of SHIFT_KEYS) into[k] += more[k] || 0;
  return into;
}
function totalShiftHours(mins) {
  return SHIFT_KEYS.reduce((h, k) => h + mins[k] / 60, 0);
}
// One staff member's per-shift rate, defaulting to the band minimum and clamped
// to the band so a bad stored value can never pay outside the agreed scale.
function resolveShiftRates(rateRows) {
  const byShift = new Map((rateRows || []).map((r) => [r.shift, Number(r.rate)]));
  const out = {};
  for (const s of SHIFTS) {
    const v = byShift.has(s.key) ? byShift.get(s.key) : s.min_rate;
    out[s.key] = Number.isFinite(v) ? Math.min(Math.max(v, s.min_rate), s.max_rate) : s.min_rate;
  }
  return out;
}
// Persist an admin-supplied {shift1..shift4} rate map for one user. Values are
// clamped to their band, so nothing outside the agreed pay scale can be stored
// even if the request says otherwise. A missing/empty map leaves rates alone.
async function saveShiftRates(userId, rates) {
  if (!userId || !rates || typeof rates !== 'object') return;
  for (const s of SHIFTS) {
    const raw = rates[s.key];
    if (raw === undefined || raw === null || raw === '') continue;
    const v = Number(raw);
    if (!Number.isFinite(v)) continue;
    const clamped = Math.min(Math.max(v, s.min_rate), s.max_rate);
    await db.run(
      "INSERT INTO user_shift_rates (user_id,shift,rate) VALUES (?,?,?) ON DUPLICATE KEY UPDATE rate=VALUES(rate)",
      [userId, s.key, clamped]
    );
  }
}
async function shiftRatesFor(userIds) {
  const out = new Map();
  if (!userIds.length) return out;
  const rows = await db.all(
    `SELECT user_id, shift, rate FROM user_shift_rates WHERE user_id IN (${userIds.map(() => '?').join(',')})`,
    userIds
  );
  for (const id of userIds) out.set(id, resolveShiftRates(rows.filter((r) => r.user_id === id)));
  return out;
}

// Billable teaching time for a tutor in [start,end).
//
// Only the TUTOR's own attendance rows count: a session nobody taught is not
// payable, and students joining early or leaving late no longer stretch the
// bill. The billed span is clamped to the scheduled window, so a session left
// open for days — or opened again long after it ended — cannot inflate pay.
// Minutes are then split across the shifts they actually fell in.
async function tutorSessionShifts(tutorId, start, end) {
  const rows = await db.all(
    `SELECT s.session_id, s.start_time, s.end_time,
            MIN(CASE WHEN a.student_id = s.tutor_id THEN a.join_time END)       AS tutor_join,
            MAX(CASE WHEN a.student_id = s.tutor_id THEN a.leave_time END)      AS tutor_leave,
            MAX(CASE WHEN a.student_id = s.tutor_id THEN a.duration_minutes END) AS tutor_dur
     FROM sessions s
     JOIN attendance_logs a ON a.session_id = s.session_id
     WHERE s.tutor_id=? AND s.start_time>=? AND s.start_time<?
     GROUP BY s.session_id, s.start_time, s.end_time
     HAVING tutor_join IS NOT NULL`,
    [tutorId, start, end]
  );
  const minutes = emptyShiftMinutes();
  let sessions = 0;
  for (const r of rows) {
    const schedStart = parseTs(r.start_time);
    const schedEnd = parseTs(r.end_time);
    const join = parseTs(r.tutor_join);
    if (join === null) continue;
    // When the tutor never left, fall back to their recorded duration, then to
    // the scheduled end. Either way the clamp below caps it.
    let leave = parseTs(r.tutor_leave);
    if (leave === null && Number(r.tutor_dur) > 0) leave = join + Number(r.tutor_dur) * 60000;
    if (leave === null) leave = schedEnd;
    if (leave === null) continue;
    // Clamp to the scheduled window. Sessions with no usable schedule are billed
    // on the raw span.
    let from = join;
    let to = leave;
    if (schedStart !== null && schedEnd !== null && schedEnd > schedStart) {
      from = Math.max(from, schedStart);
      to = Math.min(to, schedEnd);
    }
    if (!(to > from)) continue;
    addShiftMinutes(minutes, splitRangeByShift(from, to));
    sessions += 1;
  }
  return { minutes, sessions, hours: totalShiftHours(minutes) };
}

// Billable time for non-teaching staff (advisors, managers) in a period, taken
// from their own clock-in/clock-out records. Days marked leave or absent are
// skipped; a day with hours but no clock times can't be placed on the clock, so
// it is credited to the shift its work_date's 09:00 falls in (shift 1).
async function staffAttendanceShifts(userId, startDate, endDate) {
  const rows = await db.all(
    "SELECT work_date, check_in, check_out, hours, status FROM staff_attendance WHERE user_id=? AND work_date>=? AND work_date<?",
    [userId, startDate, endDate]
  );
  const minutes = emptyShiftMinutes();
  let days = 0;
  for (const r of rows) {
    if (r.status === 'leave' || r.status === 'absent') continue;
    const inTs = parseTs(r.check_in);
    const outTs = parseTs(r.check_out);
    if (inTs !== null && outTs !== null && outTs > inTs) {
      addShiftMinutes(minutes, splitMinutesByShift(r.check_in, r.check_out));
      days += 1;
    } else if (Number(r.hours) > 0) {
      minutes.shift1 += Number(r.hours) * 60;
      days += 1;
    }
  }
  return { minutes, days, hours: totalShiftHours(minutes) };
}

// Build salary rows for a period — one per staff member who can draw a salary.
//
// Tutors are paid from the sessions they actually taught; advisors and managers
// from their clock-in records. Under the default 'shift' payout type the pay is
// the sum over shifts of (hours in that shift x that shift's rate). The other
// payout types an admin can pick are honoured too, so a rate that means "per
// month" is never multiplied by hours. Joined against payroll_runs so the
// caller knows who has already been marked paid.
async function computePayroll(period, onlyUserId = null) {
  const b = periodBounds(period);
  if (!b) return null;
  const currency = (await db.get("SELECT currency FROM app_settings WHERE id=1"))?.currency || 'INR';
  // Active staff, plus anyone already deactivated who still has work or a
  // recorded run in this period — someone let go mid-month must remain payable
  // for what they already did, and must not silently drop off the run.
  const staff = await db.all(
    `SELECT id, name, email, role, avatar_color, status, payout_rate, payout_type
     FROM users u
     WHERE role IN ('tutor','advisor','manager')
       AND (status='active'
            OR id IN (SELECT user_id FROM payroll_runs WHERE period=?)
            OR EXISTS(SELECT 1 FROM sessions s WHERE s.tutor_id=u.id AND s.start_time>=? AND s.start_time<?)
            OR EXISTS(SELECT 1 FROM staff_attendance sa WHERE sa.user_id=u.id AND sa.work_date>=? AND sa.work_date<?))
       ${onlyUserId ? 'AND id=?' : ''}
     ORDER BY role, name`,
    onlyUserId
      ? [period, b.start, b.end, b.startDate, b.endDate, onlyUserId]
      : [period, b.start, b.end, b.startDate, b.endDate]
  );
  const paidRows = await db.all("SELECT * FROM payroll_runs WHERE period=?", [period]);
  const paidByUser = new Map(paidRows.map((r) => [r.user_id, r]));
  const ratesByUser = await shiftRatesFor(staff.map((u) => u.id));
  const rows = [];
  for (const u of staff) {
    const rate = Number(u.payout_rate) || 0;
    const type = u.payout_type || 'shift';
    const shiftRates = ratesByUser.get(u.id) || resolveShiftRates([]);
    const worked = u.role === 'tutor'
      ? await tutorSessionShifts(u.id, b.start, b.end)
      : await staffAttendanceShifts(u.id, b.startDate, b.endDate);
    const hours = Math.round(worked.hours * 100) / 100;
    const sessions = worked.sessions || 0;
    const days = worked.days || 0;

    // Per-shift hours and money, rounded for display only — the gross is summed
    // from unrounded minutes so the parts always add up to the whole.
    const shifts = SHIFTS.map((s) => ({
      key: s.key, label: s.label, from: s.from, to: s.to,
      hours: Math.round((worked.minutes[s.key] / 60) * 100) / 100,
      rate: shiftRates[s.key],
      amount: Math.round((worked.minutes[s.key] / 60) * shiftRates[s.key] * 100) / 100,
    }));

    let gross = 0;
    let units = hours;
    let unitLabel = 'hours';
    switch (type) {
      case 'shift':
        gross = SHIFT_KEYS.reduce((sum, k) => sum + (worked.minutes[k] / 60) * shiftRates[k], 0);
        break;
      case 'per_hour':
        gross = worked.hours * rate;
        break;
      case 'per_session':
        gross = sessions * rate; units = sessions; unitLabel = 'sessions';
        break;
      case 'per_course': {
        const n = (await db.get("SELECT COUNT(*) AS n FROM courses WHERE tutor_id=?", [u.id]))?.n || 0;
        gross = n * rate; units = n; unitLabel = 'courses';
        break;
      }
      case 'monthly':
      default:
        // A flat monthly salary is NOT multiplied by anything.
        gross = rate; units = 1; unitLabel = 'month';
        break;
    }
    gross = Math.round(gross * 100) / 100;

    const paid = paidByUser.get(u.id);
    rows.push({
      user_id: u.id, name: u.name, email: u.email, role: u.role, avatar_color: u.avatar_color,
      status: u.status,
      payout_rate: rate, payout_type: type,
      hours, sessions, days,
      source: u.role === 'tutor' ? 'sessions' : 'attendance',
      shifts,
      units, unit_label: unitLabel,
      gross_amount: gross,
      paid: !!paid,
      paid_at: paid ? paid.paid_at : null,
      // What was actually paid, and whether the figure has drifted since.
      paid_amount: paid ? Number(paid.gross_amount) || 0 : null,
      drift: paid ? Math.round((gross - (Number(paid.gross_amount) || 0)) * 100) / 100 : 0,
    });
  }
  const totals = {
    staff_count: rows.length,
    gross_total: Math.round(rows.reduce((s, r) => s + r.gross_amount, 0) * 100) / 100,
    paid_count: rows.filter((r) => r.paid).length,
    pending_count: rows.filter((r) => !r.paid).length,
    // Only runs for staff still listed above, so a deleted user's orphaned run
    // can't inflate the period total.
    paid_total: Math.round(rows.reduce((s, r) => s + (r.paid_amount || 0), 0) * 100) / 100,
    hours_total: Math.round(rows.reduce((s, r) => s + r.hours, 0) * 100) / 100,
  };
  const shift_totals = SHIFTS.map((s, i) => ({
    key: s.key, label: s.label, from: s.from, to: s.to,
    min_rate: s.min_rate, max_rate: s.max_rate,
    hours: Math.round(rows.reduce((h, r) => h + r.shifts[i].hours, 0) * 100) / 100,
    amount: Math.round(rows.reduce((a, r) => a + (r.payout_type === 'shift' ? r.shifts[i].amount : 0), 0) * 100) / 100,
  }));
  return { period, currency, shifts: SHIFTS, rows, totals, shift_totals };
}

// List staff-attendance rows. Superadmin sees everyone (optionally filtered by
// user_id and/or period); staff see only their own.
app.get('/api/staff-attendance', async (req, res) => {
  const user = await requireAuth(req, res); if (!user) return;
  const isAdmin = user.role === 'superadmin';
  const params = [];
  let where = '1=1';
  if (!isAdmin) { where += ' AND sa.user_id=?'; params.push(user.id); }
  else if (req.query.user_id) { where += ' AND sa.user_id=?'; params.push(parseInt(req.query.user_id)); }
  if (req.query.period) {
    const b = periodBounds(req.query.period);
    if (b) { where += ' AND sa.work_date>=? AND sa.work_date<?'; params.push(b.startDate, b.endDate); }
  }
  const rows = await db.all(
    `SELECT sa.*, u.name as staff_name, u.role as staff_role, u.avatar_color FROM staff_attendance sa JOIN users u ON u.id=sa.user_id WHERE ${where} ORDER BY sa.work_date DESC, u.name LIMIT 500`,
    params
  );
  res.json(rows);
});

// Self clock in / out for the logged-in staff member. One row per day: first
// call of the day records check-in, the next records check-out and hours.
app.post('/api/staff-attendance/clock', async (req, res) => {
  const user = await requireRole(req, res, [...STAFF_ROLES, 'superadmin']); if (!user) return;
  const now = nowStr();
  const today = now.slice(0, 10);
  const existing = await db.get("SELECT * FROM staff_attendance WHERE user_id=? AND work_date=?", [user.id, today]);
  if (!existing) {
    await db.run("INSERT INTO staff_attendance (user_id,work_date,check_in,status,recorded_by) VALUES (?,?,?,'present',?)", [user.id, today, now, user.id]);
    return res.json({ message: 'Clocked in', action: 'in', check_in: now });
  }
  if (!existing.check_out) {
    const hrs = Math.round(((new Date(now) - new Date(existing.check_in)) / 3600000) * 100) / 100;
    await db.run("UPDATE staff_attendance SET check_out=?, hours=? WHERE id=?", [now, hrs > 0 ? hrs : 0, existing.id]);
    return res.json({ message: 'Clocked out', action: 'out', check_out: now, hours: hrs > 0 ? hrs : 0 });
  }
  return res.status(400).json({ error: 'Already clocked out for today' });
});

// Admin upsert — create or adjust one staff member's day (manual entry). Hours
// are taken as given, or derived from check_in/check_out when both are present.
app.post('/api/staff-attendance', async (req, res) => {
  const admin = await requireRole(req, res, ['superadmin']); if (!admin) return;
  const { user_id, work_date, check_in, check_out, hours, status, note } = req.body;
  if (!user_id || !work_date) return res.status(400).json({ error: 'Staff and date required' });
  let h = Number(hours) || 0;
  if (!h && check_in && check_out) {
    const d = (new Date(check_out) - new Date(check_in)) / 3600000;
    if (Number.isFinite(d) && d > 0) h = Math.round(d * 100) / 100;
  }
  const st = ['present', 'half_day', 'leave', 'absent'].includes(status) ? status : 'present';
  await db.run(
    `INSERT INTO staff_attendance (user_id,work_date,check_in,check_out,hours,status,note,recorded_by)
     VALUES (?,?,?,?,?,?,?,?)
     ON DUPLICATE KEY UPDATE check_in=VALUES(check_in), check_out=VALUES(check_out), hours=VALUES(hours), status=VALUES(status), note=VALUES(note), recorded_by=VALUES(recorded_by)`,
    [user_id, work_date, check_in || '', check_out || '', h, st, note || '', admin.id]
  );
  auditLog(admin.id, 'upsert_staff_attendance', 'staff_attendance', user_id, `${work_date}: ${st} ${h}h`);
  res.json({ message: 'Attendance saved' });
});

app.delete('/api/staff-attendance', async (req, res) => {
  const admin = await requireRole(req, res, ['superadmin']); if (!admin) return;
  const id = parseInt(req.query.id);
  if (!id) return res.status(400).json({ error: 'Record ID required' });
  await db.run("DELETE FROM staff_attendance WHERE id=?", [id]);
  auditLog(admin.id, 'delete_staff_attendance', 'staff_attendance', id);
  res.json({ message: 'Deleted' });
});

// The shift bands themselves, plus (optionally) one staff member's stored rates.
// The admin form uses this to render the rate inputs with the right limits.
app.get('/api/shift-rates', async (req, res) => {
  const admin = await requireRole(req, res, ['superadmin', 'manager']); if (!admin) return;
  const userId = parseInt(req.query.user_id);
  if (userId && !(await managerTutorOrStudentOnly(admin, res, userId))) return;
  const rates = userId
    ? resolveShiftRates(await db.all("SELECT shift, rate FROM user_shift_rates WHERE user_id=?", [userId]))
    : resolveShiftRates([]);
  res.json({ shifts: SHIFTS, rates });
});

// Computed payroll for a period (defaults to the current month).
app.get('/api/payroll', async (req, res) => {
  const admin = await requireRole(req, res, ['superadmin']); if (!admin) return;
  const period = req.query.period || nowStr().slice(0, 7);
  const result = await computePayroll(period);
  if (!result) return res.status(400).json({ error: 'Invalid period (expected YYYY-MM)' });
  res.json(result);
});

// Mark one, several, or all staff as paid for a period. The computed salary is
// snapshotted into payroll_runs so the history doesn't drift if rates or
// records change later. Idempotent per (user, period).
app.post('/api/payroll/pay', async (req, res) => {
  const admin = await requireRole(req, res, ['superadmin']); if (!admin) return;
  const { period } = req.body;
  if (!periodBounds(period)) return res.status(400).json({ error: 'Invalid period (expected YYYY-MM)' });
  const computed = await computePayroll(period);
  if (!computed) return res.status(400).json({ error: 'Invalid period (expected YYYY-MM)' });
  let targets = computed.rows;
  if (req.body.user_id) {
    targets = targets.filter((r) => r.user_id === Number(req.body.user_id));
  } else if (Array.isArray(req.body.user_ids)) {
    const set = new Set(req.body.user_ids.map(Number));
    targets = targets.filter((r) => set.has(r.user_id));
  } // else: everyone in the run
  if (!targets.length) return res.status(400).json({ error: 'No matching staff to pay' });
  const now = nowStr();
  for (const r of targets) {
    await db.run(
      `INSERT INTO payroll_runs (user_id,period,role,payout_type,payout_rate,units,unit_label,gross_amount,currency,status,breakdown,paid_by,paid_at)
       VALUES (?,?,?,?,?,?,?,?,?,'paid',?,?,?)
       ON DUPLICATE KEY UPDATE payout_type=VALUES(payout_type), payout_rate=VALUES(payout_rate), units=VALUES(units), unit_label=VALUES(unit_label), gross_amount=VALUES(gross_amount), currency=VALUES(currency), breakdown=VALUES(breakdown), paid_by=VALUES(paid_by), paid_at=VALUES(paid_at)`,
      [r.user_id, period, r.role, r.payout_type, r.payout_rate, r.units, r.unit_label, r.gross_amount, computed.currency,
       JSON.stringify({ hours: r.hours, sessions: r.sessions, days: r.days, source: r.source, shifts: r.shifts }),
       admin.id, now]
    );
  }
  auditLog(admin.id, 'pay_payroll', 'payroll', null, `${period}: paid ${targets.length} staff`);
  res.json({ message: `Marked ${targets.length} staff as paid`, count: targets.length });
});

// Undo a payment for a user in a period (removes the run so it shows Pending).
app.post('/api/payroll/unpay', async (req, res) => {
  const admin = await requireRole(req, res, ['superadmin']); if (!admin) return;
  const { period, user_id } = req.body;
  if (!period || !user_id) return res.status(400).json({ error: 'Period and user required' });
  // Record what was being reverted before the row goes — otherwise the only
  // evidence that money was marked paid disappears with it.
  const prev = await db.get("SELECT gross_amount, currency, paid_at FROM payroll_runs WHERE period=? AND user_id=?", [period, user_id]);
  await db.run("DELETE FROM payroll_runs WHERE period=? AND user_id=?", [period, user_id]);
  auditLog(admin.id, 'unpay_payroll', 'payroll', user_id,
    prev ? `${period}: reverted ${prev.currency} ${prev.gross_amount} (paid ${prev.paid_at})` : period);
  res.json({ message: 'Payment reverted' });
});

// Paid-run history, newest first (optionally filtered by staff member).
app.get('/api/payroll/history', async (req, res) => {
  const admin = await requireRole(req, res, ['superadmin']); if (!admin) return;
  const params = [];
  let where = '1=1';
  if (req.query.user_id) { where += ' AND pr.user_id=?'; params.push(parseInt(req.query.user_id)); }
  const rows = await db.all(
    `SELECT pr.*, u.name as staff_name, u.role as staff_role FROM payroll_runs pr JOIN users u ON u.id=pr.user_id WHERE ${where} ORDER BY pr.period DESC, u.name LIMIT 500`,
    params
  );
  res.json(rows);
});

// Monthly payroll gross — powers the dashboard revenue graph. Sums gross_amount
// per period across the last N months (default 12), oldest→newest, with empty
// months filled to zero so the chart has a continuous axis.
app.get('/api/payroll/monthly', async (req, res) => {
  const admin = await requireRole(req, res, ['superadmin']); if (!admin) return;
  const months = Math.min(Math.max(parseInt(req.query.months) || 12, 1), 36);
  const rows = await db.all(
    "SELECT period, SUM(gross_amount) AS gross FROM payroll_runs GROUP BY period ORDER BY period DESC LIMIT ?",
    [months]
  );
  const byPeriod = new Map(rows.map((r) => [r.period, Number(r.gross) || 0]));
  // Build a continuous run of the last `months` YYYY-MM keys ending this month.
  const out = [];
  const now = new Date();
  for (let i = months - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const period = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    out.push({ period, gross: byPeriod.get(period) || 0 });
  }
  res.json(out);
});

// Meeting records
app.get('/api/meeting-records', async (req, res) => {
  const user = await requireAuth(req, res); if (!user) return;
  let rows;
  if (user.role === 'student') {
    rows = await db.all("SELECT mr.*,c.name as course_name,s.start_time FROM meeting_records mr JOIN sessions s ON s.session_id=mr.session_id JOIN courses c ON c.id=s.course_id JOIN enrollments e ON e.course_id=s.course_id AND e.student_id=? ORDER BY mr.creation_date DESC", [user.id]);
  } else if (user.role === 'tutor') {
    // Tutors only see recordings from their own sessions.
    rows = await db.all("SELECT mr.*,c.name as course_name,s.start_time FROM meeting_records mr JOIN sessions s ON s.session_id=mr.session_id JOIN courses c ON c.id=s.course_id WHERE s.tutor_id=? ORDER BY mr.creation_date DESC", [user.id]);
  } else {
    rows = await db.all("SELECT mr.*,c.name as course_name,s.start_time,u.name as tutor_name FROM meeting_records mr JOIN sessions s ON s.session_id=mr.session_id JOIN courses c ON c.id=s.course_id JOIN users u ON u.id=s.tutor_id ORDER BY mr.creation_date DESC");
  }
  // Flag orphaned rows whose underlying file is gone (e.g. uploads wiped on a
  // redeploy) so the UI can disable Play/Download instead of 404-ing. Resolve
  // against UPLOADS_ROOT via playback_url (served at /uploads) — file_path
  // holds an absolute path that may be stale across machines/deploys.
  for (const r of rows) {
    const pb = r.playback_url || '';
    const rel = pb.startsWith('/uploads/') ? pb.slice('/uploads/'.length) : pb.replace(/^\/+/, '');
    r.file_exists = !!rel && fs.existsSync(path.join(UPLOADS_ROOT, rel));
  }
  res.json(rows);
});

// Delete a recording (file + row). Tutors may delete only their own sessions'
// recordings; superadmin any.
app.delete('/api/meeting-records', async (req, res) => {
  const user = await requireRole(req, res, ['tutor','superadmin']); if (!user) return;
  const id = parseInt(req.query.id);
  if (!id) return res.status(400).json({ error: 'Record ID required' });
  const rec = await db.get("SELECT mr.*, s.tutor_id FROM meeting_records mr JOIN sessions s ON s.session_id=mr.session_id WHERE mr.record_id=?", [id]);
  if (!rec) return res.status(404).json({ error: 'Recording not found' });
  if (user.role === 'tutor' && rec.tutor_id !== user.id) return res.status(403).json({ error: 'Not your recording' });
  try { if (rec.file_path && fs.existsSync(rec.file_path)) fs.unlinkSync(rec.file_path); } catch { /* file already gone */ }
  await db.run("DELETE FROM meeting_records WHERE record_id=?", [id]);
  auditLog(user.id, 'delete_recording', 'meeting_record', id);
  res.json({ message: 'Recording deleted' });
});

// Reports
app.get('/api/reports', async (req, res) => {
  const user = await requireRole(req, res, ['advisor','manager','superadmin']); if (!user) return;
  const data = {
    total_students: (await db.get("SELECT COUNT(*) as c FROM users WHERE role='student'")).c,
    active_students: (await db.get("SELECT COUNT(*) as c FROM users WHERE role='student' AND status='active'")).c,
    total_tutors: (await db.get("SELECT COUNT(*) as c FROM users WHERE role='tutor'")).c,
    total_courses: (await db.get("SELECT COUNT(*) as c FROM courses WHERE status='active'")).c,
    total_enrollments: (await db.get("SELECT COUNT(*) as c FROM enrollments")).c,
    active_enrollments: (await db.get("SELECT COUNT(*) as c FROM enrollments WHERE status='active'")).c,
    completed_enrollments: (await db.get("SELECT COUNT(*) as c FROM enrollments WHERE status='completed'")).c,
    total_sessions: (await db.get("SELECT COUNT(*) as c FROM sessions")).c,
    completed_sessions: (await db.get("SELECT COUNT(*) as c FROM sessions WHERE status='completed'")).c,
    avg_progress: +((await db.get("SELECT AVG(progress_percentage) as v FROM enrollments")).v || 0).toFixed(1),
    courses_by_category: await db.all("SELECT category, COUNT(*) as count FROM courses GROUP BY category ORDER BY count DESC"),
    enrollments_by_course: await db.all("SELECT c.name, COUNT(e.enrollment_id) as count FROM courses c LEFT JOIN enrollments e ON e.course_id=c.id GROUP BY c.id ORDER BY count DESC LIMIT 10"),
    student_status_breakdown: await db.all("SELECT status, COUNT(*) as count FROM users WHERE role='student' GROUP BY status"),
    grade_distribution: await db.all("SELECT grade, COUNT(*) as count FROM enrollments WHERE grade!='' GROUP BY grade ORDER BY grade"),
  };
  // Attendance rate = expected (student, completed-session) pairs that were
  // actually attended, over all expected pairs. The "attended" count must be a
  // SUBSET of "possible" — count each enrolled student at most once per session
  // (a student who rejoins writes several attendance_logs rows), ignore the
  // tutor's own logs, and ignore logs from sessions that aren't completed.
  // Counting raw attendance_logs rows in the numerator inflated this well past
  // 100% (duplicate joins + tutor rows + live-session logs).
  const totalPossible = (await db.get("SELECT COUNT(*) as c FROM sessions s JOIN enrollments e ON e.course_id=s.course_id WHERE s.status='completed'")).c;
  const totalAttended = (await db.get(
    `SELECT COUNT(*) as c FROM sessions s
     JOIN enrollments e ON e.course_id=s.course_id
     WHERE s.status='completed'
       AND EXISTS(SELECT 1 FROM attendance_logs a
                  WHERE a.session_id=s.session_id AND a.student_id=e.student_id)`
  )).c;
  data.avg_attendance_rate = totalPossible > 0 ? +((totalAttended / totalPossible) * 100).toFixed(1) : 0;
  res.json(data);
});

// Users CRUD
app.get('/api/users', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  res.json(await db.all("SELECT id,name,email,portal,role,status,avatar_color,specialization,payout_rate,payout_type,must_change_password,created_at FROM users ORDER BY created_at DESC"));
});

app.post('/api/users', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin', 'manager']); if (!user) return;
  const { name, email, phone, role, password, specialization, avatar_color, gender, team_id, payout_rate, payout_type, shift_rates } = req.body;
  if (!name || !email || !role) return res.status(400).json({ error: 'Name, email, role required' });
  if (user.role === 'manager' && !['tutor','student'].includes(role)) return res.status(403).json({ error: 'Managers can only create tutor and student accounts' });
  if (!['student','tutor','advisor','manager','superadmin'].includes(role)) return res.status(400).json({ error: 'Invalid role' });
  if (await db.get("SELECT 1 FROM users WHERE email=?", [email])) return res.status(400).json({ error: 'Email exists' });
  // No password given: generate a random one (it goes out in the welcome email
  // and must be changed on first login) rather than a guessable default.
  const plainPassword = password || makeTempPassword();
  const hash = bcrypt.hashSync(plainPassword, 10);
  // A student a manager adds lands in that manager's (first) team, so it shows
  // up under their My Team.
  let teamId = team_id || null;
  if (!teamId && user.role === 'manager' && role === 'student') teamId = (await managerTeamIds(user.id))[0] || null;
  const r = await db.run(
    "INSERT INTO users (name,email,phone,portal,role,password_hash,avatar_color,specialization,gender,team_id,payout_rate,payout_type,must_change_password) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,1)",
    [name, email, phone || '', role, role, hash, avatar_color || '#4F46E5', specialization || '', gender || '', teamId,
     Number(payout_rate) || 0, payout_type || (STAFF_ROLES.includes(role) ? 'shift' : 'monthly')]
  );
  await saveShiftRates(r.lastInsertRowid, shift_rates);
  auditLog(user.id, 'create_user', 'user', r.lastInsertRowid, `Created: ${name} (${role})`);
  // Send welcome email (non-blocking, don't fail user creation if email fails)
  const loginUrl = `${req.protocol}://${req.get('host')}/login`;
  sendEmail(email, "Welcome to Tiju's Academy",
    `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px">
      <h2 style="color:#4F46E5">Welcome to Tiju's Academy!</h2>
      <p>Hello <strong>${name}</strong>,</p>
      <p>Your account has been created with the following details:</p>
      <table style="border-collapse:collapse;margin:16px 0">
        <tr><td style="padding:8px 16px;font-weight:bold;color:#555">Role:</td><td style="padding:8px 16px">${role.charAt(0).toUpperCase() + role.slice(1)}</td></tr>
        <tr><td style="padding:8px 16px;font-weight:bold;color:#555">Email:</td><td style="padding:8px 16px">${email}</td></tr>
        <tr><td style="padding:8px 16px;font-weight:bold;color:#555">Password:</td><td style="padding:8px 16px"><code>${plainPassword}</code></td></tr>
      </table>
      <p><a href="${loginUrl}" style="display:inline-block;padding:12px 24px;background:#4F46E5;color:#fff;text-decoration:none;border-radius:6px">Log In Now</a></p>
      <p style="color:#888;font-size:14px;margin-top:20px">Please change your password after your first login.</p>
      <hr style="border:none;border-top:1px solid #eee;margin:20px 0"/>
      <p style="color:#aaa;font-size:12px">Tiju's Academy LMS</p>
    </div>`
  ).catch(() => {});
  res.status(201).json({ id: r.lastInsertRowid, message: 'User created' });
});

app.put('/api/users', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin', 'manager']); if (!user) return;
  const { id, password, shift_rates, ...fields } = req.body;
  if (!id) return res.status(400).json({ error: 'User ID required' });
  if (!(await managerTutorOrStudentOnly(user, res, id))) return;
  if (user.role === 'manager' && fields.role !== undefined) {
    const target = await db.get("SELECT role FROM users WHERE id=?", [id]);
    if (!target || fields.role !== target.role) return res.status(403).json({ error: 'Managers cannot change roles' });
  }
  // 'blacklisted' is only entered through the Blacklist action (it needs a
  // reason). Re-saving an already-blacklisted user's form keeps it as is;
  // moving them to another status via Edit clears the stored reason.
  if (fields.status === 'blacklisted') {
    const cur = await db.get("SELECT status FROM users WHERE id=?", [id]);
    if (!cur || cur.status !== 'blacklisted') return res.status(400).json({ error: 'Use the Blacklist action to blacklist a user (a reason is required)' });
    delete fields.status;
  }
  await saveShiftRates(id, shift_rates);
  if (fields.status !== undefined) {
    await db.run("UPDATE users SET blacklist_reason=NULL, blacklisted_at=NULL, blacklisted_by=NULL WHERE id=? AND status='blacklisted'", [id]);
  }
  const allowed = ['name','email','phone','role','status','specialization','avatar_color','payout_rate','payout_type','gender','team_id','advisor_id','assigned_tutor_id'];
  const nullable = ['team_id','advisor_id','assigned_tutor_id'];
  const sets = []; const vals = [];
  for (const k of allowed) {
    if (fields[k] !== undefined) {
      sets.push(`${k}=?`); vals.push(nullable.includes(k) && (fields[k] === '' || fields[k] === null) ? null : fields[k]);
      if (k === 'role') { sets.push('portal=?'); vals.push(fields[k]); }
    }
  }
  if (password) { sets.push('password_hash=?'); vals.push(bcrypt.hashSync(password, 10)); sets.push('must_change_password=1'); }
  if (!sets.length) {
    // Shift rates are stored in their own table, so a shift-rates-only edit is
    // a valid update even though no users column changed.
    if (shift_rates) return res.json({ message: 'Updated' });
    return res.status(400).json({ error: 'No fields' });
  }
  vals.push(id);
  const before = fields.payout_rate !== undefined || fields.payout_type !== undefined
    ? await db.get("SELECT payout_rate, payout_type FROM users WHERE id=?", [id]) : null;
  await db.run(`UPDATE users SET ${sets.join(',')} WHERE id=?`, vals);
  if (password) await revokeUserSessions(id, req.sessionID);
  auditLog(user.id, 'update_user', 'user', id, before
    ? `pay: ${before.payout_type} ${before.payout_rate} -> ${fields.payout_type ?? before.payout_type} ${fields.payout_rate ?? before.payout_rate}`
    : undefined);
  res.json({ message: 'Updated' });
});

// Shared invite email body (single + bulk invite).
function inviteEmailHtml(name, email, tempPassword, loginUrl) {
  return `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px">
      <h2 style="color:#4F46E5">You're invited to Tiju's Academy</h2>
      <p>Hello <strong>${name}</strong>,</p>
      <p>Use the details below to log in:</p>
      <table style="border-collapse:collapse;margin:16px 0">
        <tr><td style="padding:8px 16px;font-weight:bold;color:#555">Email:</td><td style="padding:8px 16px">${email}</td></tr>
        <tr><td style="padding:8px 16px;font-weight:bold;color:#555">Password:</td><td style="padding:8px 16px"><code>${tempPassword}</code></td></tr>
      </table>
      <p><a href="${loginUrl}" style="display:inline-block;padding:12px 24px;background:#4F46E5;color:#fff;text-decoration:none;border-radius:6px">Log In</a></p>
      <p style="color:#888;font-size:14px;margin-top:20px">You'll be asked to set your own password after the first login.</p>
    </div>`;
}

const makeTempPassword = () => crypto.randomBytes(6).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) + '1!';

// Invite: reset the user's password to a fresh temp one and email the login
// link + password. The temp password is also returned so the admin can share
// it if SMTP is off.
app.post('/api/users/invite', async (req, res) => {
  const admin = await requireRole(req, res, ['superadmin', 'manager']); if (!admin) return;
  const { user_id } = req.body;
  if (!user_id) return res.status(400).json({ error: 'User ID required' });
  const u = await db.get("SELECT id,name,email,role FROM users WHERE id=?", [user_id]);
  if (!u) return res.status(404).json({ error: 'User not found' });
  // An invite resets the password and hands it back, so letting a manager
  // invite staff accounts would let them take those over.
  if (admin.role === 'manager' && !['tutor', 'student'].includes(u.role)) return res.status(403).json({ error: 'Managers can only invite tutor and student accounts' });
  const tempPassword = makeTempPassword();
  await db.run("UPDATE users SET password_hash=?, must_change_password=1 WHERE id=?", [bcrypt.hashSync(tempPassword, 10), u.id]);
  await revokeUserSessions(u.id, req.sessionID);
  const loginUrl = `${req.protocol}://${req.get('host')}/login`;
  const emailResult = await sendEmail(u.email, "Your Tiju's Academy login", inviteEmailHtml(u.name, u.email, tempPassword, loginUrl));
  auditLog(admin.id, 'invite_user', 'user', u.id);
  res.json({ message: 'Invite ready', email: u.email, password: tempPassword, login_url: loginUrl, emailed: emailResult.sent });
});

// Bulk invite: reset every active student's password to a fresh temp one and
// email each their login details. The batch runs in the background and the
// client polls /invite-all/status — a minutes-long batch must not ride on one
// HTTP response, because losing that response would lose the temp passwords
// for students whose email failed (the passwords are already reset by then).
let inviteAllJob = null; // latest bulk-invite job; kept after finish so results survive a dropped connection

// Superadmin only: it resets every student's password, and the job's results
// (shared by the status endpoint) include temp passwords for failed emails.
app.post('/api/users/invite-all', async (req, res) => {
  const admin = await requireRole(req, res, ['superadmin']); if (!admin) return;
  if (inviteAllJob && inviteAllJob.running) return res.status(409).json({ error: 'A bulk invite is already running' });
  const role = req.body?.role === 'tutor' ? 'tutor' : 'student';
  const users = await db.all("SELECT id,name,email FROM users WHERE role=? AND status NOT IN ('inactive','blacklisted') AND email IS NOT NULL AND email!=''", [role]);
  const loginUrl = `${req.protocol}://${req.get('host')}/login`;
  const job = { running: true, role, total: users.length, processed: 0, emailed: 0, failed: [], login_url: loginUrl, startedAt: new Date().toISOString(), finishedAt: null, error: null };
  inviteAllJob = job;
  res.status(202).json({ message: 'Bulk invite started', total: users.length });

  (async () => {
    for (const u of users) {
      // Each step is error-contained: one student failing must not halt the
      // batch or reject the (already-answered) handler.
      const tempPassword = makeTempPassword();
      try {
        const hash = await bcrypt.hash(tempPassword, 10); // async — doesn't block the event loop like hashSync
        await db.run("UPDATE users SET password_hash=?, must_change_password=1 WHERE id=?", [hash, u.id]);
        await revokeUserSessions(u.id);
      } catch (err) {
        job.failed.push({ name: u.name, email: u.email, password: '', reason: `Password reset failed: ${err.message}. Re-run Invite for this student.` });
        job.processed++;
        continue;
      }
      try {
        const emailResult = await sendEmail(u.email, "Your Tiju's Academy login", inviteEmailHtml(u.name, u.email, tempPassword, loginUrl));
        if (emailResult.sent) job.emailed++;
        else job.failed.push({ name: u.name, email: u.email, password: tempPassword, reason: emailResult.reason || '' });
      } catch (err) {
        job.failed.push({ name: u.name, email: u.email, password: tempPassword, reason: err.message || 'Email failed' });
      }
      auditLog(admin.id, 'invite_user', 'user', u.id);
      job.processed++;
      await new Promise((r) => setTimeout(r, 300)); // pace SMTP logins to avoid provider throttling
    }
    job.running = false;
    job.finishedAt = new Date().toISOString();
    auditLog(admin.id, 'invite_all', 'user', null, `Invited ${job.total} ${role}(s), ${job.emailed} emailed, ${job.failed.length} failed`);
  })().catch((err) => {
    job.running = false;
    job.finishedAt = new Date().toISOString();
    job.error = err.message || 'Bulk invite failed';
  });
});

// Poll the bulk invite job: progress while running, full results when done.
app.get('/api/users/invite-all/status', async (req, res) => {
  const admin = await requireRole(req, res, ['superadmin']); if (!admin) return;
  res.json(inviteAllJob || { running: false, total: null });
});

// Blacklist: temporarily block sign-in, with a required reason. Active
// sessions end on the user's next request (see requireAuth).
app.post('/api/users/:id/blacklist', async (req, res) => {
  const admin = await requireRole(req, res, ['superadmin', 'manager']); if (!admin) return;
  const id = parseInt(req.params.id, 10);
  if (!(await managerTutorOrStudentOnly(admin, res, id))) return;
  const reason = String(req.body?.reason ?? '').trim().slice(0, 2000);
  if (!reason) return res.status(400).json({ error: 'A reason is required' });
  if (id === admin.id) return res.status(400).json({ error: 'You cannot blacklist yourself' });
  const u = await db.get("SELECT id, name, role FROM users WHERE id=?", [id]);
  if (!u) return res.status(404).json({ error: 'User not found' });
  if (u.role === 'superadmin') return res.status(400).json({ error: 'A superadmin cannot be blacklisted' });
  await db.run("UPDATE users SET status='blacklisted', blacklist_reason=?, blacklisted_at=?, blacklisted_by=? WHERE id=?", [reason, nowStr(), admin.id, id]);
  await auditLog(admin.id, 'blacklist_user', 'user', id, `${u.name}: ${reason}`);
  res.json({ message: 'Blacklisted' });
});

app.post('/api/users/:id/unblacklist', async (req, res) => {
  const admin = await requireRole(req, res, ['superadmin', 'manager']); if (!admin) return;
  const id = parseInt(req.params.id, 10);
  if (!(await managerTutorOrStudentOnly(admin, res, id))) return;
  const u = await db.get("SELECT id, name, status FROM users WHERE id=?", [id]);
  if (!u) return res.status(404).json({ error: 'User not found' });
  if (u.status !== 'blacklisted') return res.status(400).json({ error: 'User is not blacklisted' });
  await db.run("UPDATE users SET status='active', blacklist_reason=NULL, blacklisted_at=NULL, blacklisted_by=NULL WHERE id=?", [id]);
  await auditLog(admin.id, 'unblacklist_user', 'user', id, u.name);
  res.json({ message: 'Removed from blacklist' });
});

app.delete('/api/users', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin', 'manager']); if (!user) return;
  const id = parseInt(req.query.id);
  if (!id) return res.status(400).json({ error: 'ID required' });
  if (!(await managerTutorOrStudentOnly(user, res, id))) return;
  if (id === user.id) return res.status(400).json({ error: 'Cannot delete yourself' });
  const permanent = req.query.permanent === 'true';
  if (permanent && user.role === 'manager') {
    const target = await db.get("SELECT role FROM users WHERE id=?", [id]);
    if (target && target.role === 'student') return res.status(403).json({ error: 'Managers can deactivate students but not delete them' });
  }
  if (permanent) {
    try {
      await txRetry(async (t) => {
        // Children of the sessions this user tutored, one indexed statement
        // per table rather than one per session — a tutor with a few hundred
        // sessions used to hold hundreds of locks for the whole transaction.
        for (const child of ['attendance_logs', 'meeting_records', 'signaling']) {
          await t.run(
            `DELETE c FROM ${child} c JOIN sessions s ON s.session_id = c.session_id WHERE s.tutor_id=?`,
            [id]
          );
        }
        await t.run("DELETE FROM attendance_logs WHERE student_id=?", [id]);
        await t.run("DELETE FROM enrollments WHERE student_id=?", [id]);
        await t.run("DELETE FROM sessions WHERE tutor_id=?", [id]);
        await t.run("DELETE FROM courses WHERE tutor_id=?", [id]);
        await t.run("DELETE FROM password_resets WHERE user_id=?", [id]);
        await t.run("DELETE FROM audit_logs WHERE user_id=?", [id]);
        await t.run("DELETE FROM signaling WHERE from_user_id=?", [id]);
        await t.run("DELETE FROM users WHERE id=?", [id]);
      });
      auditLog(user.id, 'delete_user', 'user', id);
      res.json({ message: 'Permanently deleted' });
    } catch (err) {
      res.status(500).json({ error: 'Failed to delete user: ' + err.message });
    }
  } else {
    await db.run("UPDATE users SET status='inactive' WHERE id=?", [id]);
    auditLog(user.id, 'deactivate_user', 'user', id);
    res.json({ message: 'Deactivated' });
  }
});

// Clear data
app.post('/api/clear-data', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const { target } = req.body;
  try {
    if (target === 'all') {
      await db.tx(async (t) => {
        await t.run("DELETE FROM signaling");
        await t.run("DELETE FROM meeting_records");
        await t.run("DELETE FROM attendance_logs");
        await t.run("DELETE FROM enrollments");
        await t.run("DELETE FROM sessions");
        await t.run("DELETE FROM courses");
        await t.run("DELETE FROM ticket_messages");
        await t.run("DELETE FROM tickets");
        await t.run("DELETE FROM password_resets");
        await t.run("DELETE FROM audit_logs");
        await t.run("DELETE FROM users WHERE id != ?", [user.id]);
      });
      auditLog(user.id, 'clear_all_data', 'system', null);
      res.json({ message: 'All data cleared (except your account)' });
    } else if (target === 'students') {
      await db.tx(async (t) => {
        const ids = (await t.all("SELECT id FROM users WHERE role='student'")).map(u => u.id);
        for (const id of ids) {
          await t.run("DELETE FROM attendance_logs WHERE student_id=?", [id]);
          await t.run("DELETE FROM enrollments WHERE student_id=?", [id]);
          await t.run("DELETE FROM ticket_messages WHERE ticket_id IN (SELECT id FROM tickets WHERE student_id=?)", [id]);
          await t.run("DELETE FROM tickets WHERE student_id=?", [id]);
          await t.run("DELETE FROM password_resets WHERE user_id=?", [id]);
          await t.run("DELETE FROM users WHERE id=?", [id]);
        }
      });
      auditLog(user.id, 'clear_students', 'system', null);
      res.json({ message: 'All students cleared' });
    } else if (target === 'tutors') {
      await db.tx(async (t) => {
        const ids = (await t.all("SELECT id FROM users WHERE role='tutor'")).map(u => u.id);
        for (const id of ids) {
          const sids = (await t.all("SELECT session_id FROM sessions WHERE tutor_id=?", [id])).map(s => s.session_id);
          for (const sid of sids) {
            await t.run("DELETE FROM attendance_logs WHERE session_id=?", [sid]);
            await t.run("DELETE FROM meeting_records WHERE session_id=?", [sid]);
            await t.run("DELETE FROM signaling WHERE session_id=?", [sid]);
          }
          await t.run("DELETE FROM sessions WHERE tutor_id=?", [id]);
          await t.run("DELETE FROM enrollments WHERE course_id IN (SELECT id FROM courses WHERE tutor_id=?)", [id]);
          await t.run("DELETE FROM courses WHERE tutor_id=?", [id]);
          await t.run("DELETE FROM password_resets WHERE user_id=?", [id]);
          await t.run("DELETE FROM users WHERE id=?", [id]);
        }
      });
      auditLog(user.id, 'clear_tutors', 'system', null);
      res.json({ message: 'All tutors cleared' });
    } else if (target === 'courses') {
      await db.tx(async (t) => {
        await t.run("DELETE FROM attendance_logs");
        await t.run("DELETE FROM meeting_records");
        await t.run("DELETE FROM signaling");
        await t.run("DELETE FROM sessions");
        await t.run("DELETE FROM enrollments");
        await t.run("DELETE FROM courses");
      });
      auditLog(user.id, 'clear_courses', 'system', null);
      res.json({ message: 'All courses, sessions, and enrollments cleared' });
    } else if (target === 'sessions') {
      await db.tx(async (t) => {
        await t.run("DELETE FROM attendance_logs");
        await t.run("DELETE FROM meeting_records");
        await t.run("DELETE FROM signaling");
        await t.run("DELETE FROM sessions");
      });
      auditLog(user.id, 'clear_sessions', 'system', null);
      res.json({ message: 'All sessions and attendance cleared' });
    } else if (target === 'audit_logs') {
      await db.run("DELETE FROM audit_logs");
      res.json({ message: 'Audit logs cleared' });
    } else {
      res.status(400).json({ error: 'Invalid target. Use: all, students, tutors, courses, sessions, audit_logs' });
    }
  } catch (err) {
    res.status(500).json({ error: 'Failed to clear data: ' + err.message });
  }
});

// ============================================================
// App Settings (currency, etc.)
// ============================================================
app.get('/api/app-settings', async (req, res) => {
  const user = await requireAuth(req, res); if (!user) return;
  const s = (await db.get("SELECT currency, video_provider, zoom_account_id, zoom_client_id, zoom_client_secret, zoom_sdk_key, zoom_sdk_secret, hubspot_token, kajabi_client_id, kajabi_client_secret FROM app_settings WHERE id=1")) || {};
  const isAdmin = user.role === 'superadmin';
  res.json({
    currency: s.currency || 'INR',
    // Default to LiveKit when it's configured; otherwise fall back to WebRTC.
    video_provider: s.video_provider || (livekitConfigured() ? 'livekit' : 'webrtc'),
    zoom_account_id: s.zoom_account_id || '',
    zoom_client_id: s.zoom_client_id || '',
    // Never echo the secret back; just report whether one is stored.
    zoom_has_secret: !!s.zoom_client_secret,
    // Availability is safe for everyone; the actual server url/key identify the
    // LiveKit server and are only exposed to the superadmin (Integrations panel).
    livekit_configured: livekitConfigured(),
    ...(isAdmin ? {
      // `source` is 'database' (added in the UI), 'env' (from .env) or 'none';
      // the secret is write-only (presence only).
      livekit_url: livekit.url || '',
      livekit_api_key: livekit.apiKey || '',
      livekit_has_secret: !!livekit.apiSecret,
      livekit_source: livekit.source,
      // Zoom Meeting SDK app (join inside the site); the secret is write-only.
      zoom_sdk_key: s.zoom_sdk_key || '',
      zoom_sdk_has_secret: !!s.zoom_sdk_secret,
    } : {}),
    // Never echo the HubSpot token back; report whether one is stored or
    // available via the .env default.
    hubspot_connected: !!(s.hubspot_token || process.env.HUBSPOT_TOKEN),
    // Kajabi: report whether a Client ID + Secret are stored (or env defaults).
    kajabi_connected: !!((s.kajabi_client_id && s.kajabi_client_secret) || (process.env.KAJABI_CLIENT_ID && process.env.KAJABI_CLIENT_SECRET)),
  });
});

app.put('/api/app-settings', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const currency = (req.body.currency || '').trim().toUpperCase();
  const allowed = ['INR','USD','EUR','GBP','AED','AUD','CAD','SGD','JPY'];
  if (!allowed.includes(currency)) return res.status(400).json({ error: 'Unsupported currency' });
  await db.run(`INSERT INTO app_settings (id, currency) VALUES (1, ?)
    ON DUPLICATE KEY UPDATE currency=VALUES(currency)`, [currency]);
  auditLog(user.id, 'update_currency', 'app_settings', 1, `Set currency to ${currency}`);
  res.json({ message: 'Settings updated', currency });
});

// Video / meeting provider settings (WebRTC built-in, or Zoom)
app.put('/api/video-settings', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const provider = (req.body.video_provider || 'webrtc').trim();
  if (!['webrtc', 'zoom', 'livekit'].includes(provider)) {
    return res.status(400).json({ error: 'Unsupported video provider' });
  }
  const accountId = (req.body.zoom_account_id || '').trim();
  const clientId = (req.body.zoom_client_id || '').trim();
  const clientSecret = (req.body.zoom_client_secret || '').trim(); // optional — blank keeps existing
  const lkUrl = (req.body.livekit_url || '').trim();
  const lkKey = (req.body.livekit_api_key || '').trim();
  const lkSecret = (req.body.livekit_api_secret || '').trim();    // optional — blank keeps existing
  await db.run("INSERT IGNORE INTO app_settings (id, currency) VALUES (1, 'INR')");
  const existing = (await db.get("SELECT zoom_client_secret, livekit_url, livekit_api_key, livekit_api_secret FROM app_settings WHERE id=1")) || {};

  if (provider === 'zoom') {
    const hasSecret = clientSecret || existing.zoom_client_secret;
    if (!accountId || !clientId || !hasSecret) {
      return res.status(400).json({ error: 'Zoom requires Account ID, Client ID and Client Secret' });
    }
  }

  // LiveKit server fields are saved whenever provided, regardless of the active
  // provider, so an admin can add a server then switch to it. When switching TO
  // LiveKit, ensure a complete set of credentials is available (DB, this save,
  // or env), otherwise live sessions would fail.
  const effUrl = lkUrl || existing.livekit_url || '';
  const effKey = lkKey || existing.livekit_api_key || '';
  const effSecret = lkSecret || existing.livekit_api_secret || '';
  const envComplete = !!(process.env.LIVEKIT_URL && process.env.LIVEKIT_API_KEY && process.env.LIVEKIT_API_SECRET);
  if (provider === 'livekit' && !((effUrl && effKey && effSecret) || envComplete)) {
    return res.status(400).json({ error: 'LiveKit requires a Server URL, API Key and API Secret. Add a server below, or set the LIVEKIT_* env vars.' });
  }

  // Persist zoom fields (secret only when provided) and livekit fields (secret
  // only when provided), in one update.
  const sets = ['video_provider=?', 'zoom_account_id=?', 'zoom_client_id=?'];
  const params = [provider, accountId, clientId];
  if (clientSecret) { sets.push('zoom_client_secret=?'); params.push(clientSecret); }
  if (lkUrl) { sets.push('livekit_url=?'); params.push(lkUrl); }
  if (lkKey) { sets.push('livekit_api_key=?'); params.push(lkKey); }
  if (lkSecret) { sets.push('livekit_api_secret=?'); params.push(lkSecret); }
  await db.run(`UPDATE app_settings SET ${sets.join(', ')} WHERE id=1`, params);

  // Refresh the in-memory LiveKit cache so a newly added server takes effect
  // immediately, without a backend restart.
  await loadLivekitCreds();
  auditLog(user.id, 'update_video_settings', 'app_settings', 1, `Set video provider to ${provider}`);
  res.json({ message: 'Video settings saved', video_provider: provider, livekit_source: livekit.source });
});

// Request a Server-to-Server OAuth token from Zoom using stored credentials.
async function getZoomAccessToken() {
  const s = (await db.get("SELECT zoom_account_id, zoom_client_id, zoom_client_secret FROM app_settings WHERE id=1")) || {};
  if (!s.zoom_account_id || !s.zoom_client_id || !s.zoom_client_secret) {
    const e = new Error('Zoom credentials not configured'); e.code = 'NOT_CONFIGURED'; throw e;
  }
  const basic = Buffer.from(`${s.zoom_client_id}:${s.zoom_client_secret}`).toString('base64');
  const resp = await fetch(`https://zoom.us/oauth/token?grant_type=account_credentials&account_id=${encodeURIComponent(s.zoom_account_id)}`, {
    method: 'POST',
    headers: { Authorization: `Basic ${basic}` },
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.access_token) {
    throw new Error(data.reason || data.error || `Zoom auth failed (HTTP ${resp.status})`);
  }
  return data.access_token;
}

// Live Zoom integration status — actually tries to obtain a token.
app.get('/api/zoom-status', async (req, res) => {
  const user = await requireAuth(req, res); if (!user) return;
  const s = (await db.get("SELECT video_provider, zoom_account_id, zoom_client_id, zoom_client_secret, zoom_sdk_key, zoom_sdk_secret FROM app_settings WHERE id=1")) || {};
  const provider = s.video_provider || 'webrtc';
  const configured = !!(s.zoom_account_id && s.zoom_client_id && s.zoom_client_secret);
  // Meeting SDK app saved → /join/<code> links open the meeting inside the site.
  const sdk_configured = !!(s.zoom_sdk_key && s.zoom_sdk_secret);
  if (!configured) return res.json({ provider, configured: false, connected: false, sdk_configured });
  try {
    await getZoomAccessToken();
    res.json({ provider, configured: true, connected: true, sdk_configured });
  } catch (err) {
    res.json({ provider, configured: true, connected: false, sdk_configured, error: err.message });
  }
});

// Zoom Meeting SDK credentials: a Zoom "General app" with Meeting SDK turned on,
// created in the same Zoom account that hosts the meetings. Separate from the
// Server-to-Server app above, which can't sign Meeting SDK tokens. The secret is
// write-only: blank keeps the stored one.
app.put('/api/zoom-sdk-settings', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const key = String(req.body.zoom_sdk_key || '').trim();
  const secret = String(req.body.zoom_sdk_secret || '').trim();
  if (!key) return res.status(400).json({ error: 'Client ID is required' });
  if (key.length > 255 || secret.length > 255) return res.status(400).json({ error: 'Client ID and Client Secret must be 255 characters or fewer' });
  await db.run("INSERT IGNORE INTO app_settings (id, currency) VALUES (1, 'INR')");
  const existing = (await db.get("SELECT zoom_sdk_secret FROM app_settings WHERE id=1")) || {};
  if (!secret && !existing.zoom_sdk_secret) return res.status(400).json({ error: 'Client Secret is required' });
  if (secret) await db.run("UPDATE app_settings SET zoom_sdk_key=?, zoom_sdk_secret=? WHERE id=1", [key, secret]);
  else await db.run("UPDATE app_settings SET zoom_sdk_key=? WHERE id=1", [key]);
  auditLog(user.id, 'update_zoom_sdk_settings', 'app_settings', 1, 'Saved Zoom Meeting SDK credentials');
  res.json({ message: 'Zoom Meeting SDK settings saved' });
});

// ============================================================
// Zoom meetings (superadmin) — create / list / edit / delete real Zoom
// meetings through the Server-to-Server OAuth app saved in Settings.
// ============================================================
// Tokens last an hour; reuse one for 50 minutes. The cache key includes the
// credentials so saving new ones in Settings takes effect straight away.
let zoomTokenCache = null;
async function zoomBearer() {
  const s = (await db.get("SELECT zoom_account_id, zoom_client_id, zoom_client_secret FROM app_settings WHERE id=1")) || {};
  const key = `${s.zoom_account_id}:${s.zoom_client_id}:${s.zoom_client_secret}`;
  if (!zoomTokenCache || zoomTokenCache.key !== key || Date.now() > zoomTokenCache.expires) {
    zoomTokenCache = { key, token: await getZoomAccessToken(), expires: Date.now() + 50 * 60 * 1000 };
  }
  return zoomTokenCache.token;
}
async function zoomApi(method, path, body) {
  const token = await zoomBearer();
  const resp = await fetch(`https://api.zoom.us/v2${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (resp.status === 401) zoomTokenCache = null;
  if (resp.status === 204) return null;
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const e = new Error(data.message || `Zoom request failed (HTTP ${resp.status})`);
    e.status = resp.status;
    throw e;
  }
  return data;
}

// Zoom silently drops join-before-host when the account or group locks it
// off. Compare what was asked for with what Zoom saved and explain.
const zoomJbhWarning = (body, saved) => (body.settings.join_before_host && saved && saved.join_before_host === false
  ? 'Zoom kept "Let people join before the host" off. It is locked in the Zoom account settings (Zoom web portal > Settings > Meeting > Allow participants to join before host).'
  : undefined);
const zoomFail = (res, err) => res.status(err.code === 'NOT_CONFIGURED' ? 400 : UPSTREAM_FAILED).json({ error: err.message });
const isZoomUserId = (v) => typeof v === 'string' && /^[\w.@+-]{1,128}$/.test(v);
const isZoomMeetingId = (v) => /^\d{1,20}$/.test(String(v));
const isZoomLinkCode = (v) => /^[a-f0-9]{10,16}$/.test(String(v));

// Keep the site's join link (/join/<code>) for a Zoom meeting in step with
// Zoom: called with the meeting object whenever the admin creates, opens or
// edits it. Returns the link's code (made on first use, then kept).
async function saveZoomLink(m, userId) {
  const meetingId = String(m.id);
  if (!isZoomMeetingId(meetingId)) return null;
  const joinUrl = /^https:\/\/([\w-]+\.)*zoom\.(us|com)\//.test(m.join_url || '') ? m.join_url : '';
  const fields = [String(m.topic || '').slice(0, 300), String(m.start_time || '').slice(0, 32),
    parseInt(m.duration, 10) || 0, String(m.password || '').slice(0, 64), joinUrl];
  const row = await db.get("SELECT code FROM zoom_links WHERE meeting_id=?", [meetingId]);
  if (row) {
    await db.run("UPDATE zoom_links SET topic=?, start_time=?, duration=?, passcode=?, join_url=? WHERE meeting_id=?", [...fields, meetingId]);
    return row.code;
  }
  const code = await genMeetingCode('zoom_links');
  try {
    await db.run("INSERT INTO zoom_links (code, meeting_id, topic, start_time, duration, passcode, join_url, created_by) VALUES (?,?,?,?,?,?,?,?)",
      [code, meetingId, ...fields, userId]);
    return code;
  } catch (err) {
    if (!isDup(err)) throw err;
    // Another request saved this meeting first; use its code.
    return (await db.get("SELECT code FROM zoom_links WHERE meeting_id=?", [meetingId]))?.code || null;
  }
}

// Meeting SDK signature: an HS256 JWT signed with the Meeting SDK app's Client
// Secret. Always role 0 (attendee), valid for 2 hours. iat is backdated a little
// to allow for clock skew between this server and Zoom.
function zoomSdkSignature(sdkKey, sdkSecret, meetingNumber) {
  const iat = Math.floor(Date.now() / 1000) - 30;
  const exp = iat + 2 * 60 * 60;
  const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const data = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({
    appKey: sdkKey, sdkKey, mn: String(meetingNumber), role: 0, iat, exp, tokenExp: exp, video_webrtc_mode: 1,
  })}`;
  return `${data}.${crypto.createHmac('sha256', sdkSecret).update(data).digest('base64url')}`;
}

// Turn the admin form into a Zoom meeting body. Returns { error } or { body }.
function zoomMeetingBody(b) {
  const topic = String(b.topic || '').trim();
  if (!topic) return { error: 'Topic is required' };
  if (topic.length > 200) return { error: 'Topic must be 200 characters or fewer' };
  const start = String(b.start_time || '');
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(start)) return { error: 'Please pick a start date and time' };
  const duration = parseInt(b.duration, 10);
  if (!(duration >= 1 && duration <= 1440)) return { error: 'Duration must be between 1 and 1440 minutes' };
  const timezone = String(b.timezone || 'Asia/Kolkata');
  if (!/^[\w/+-]{1,64}$/.test(timezone)) return { error: 'Invalid timezone' };
  const passcode = String(b.passcode || '').trim();
  if (passcode && !/^[A-Za-z0-9@\-_*]{1,10}$/.test(passcode)) return { error: 'Passcode: up to 10 letters, numbers or @ - _ *' };
  const recording = ['none', 'local', 'cloud'].includes(b.auto_recording) ? b.auto_recording : 'none';
  return {
    body: {
      topic,
      start_time: `${start}:00`,
      timezone,
      duration,
      agenda: String(b.agenda || '').slice(0, 2000),
      ...(passcode ? { password: passcode } : {}),
      settings: {
        // Zoom ignores join-before-host while the waiting room is on, so
        // asking for join-before-host turns the waiting room off.
        waiting_room: !!b.waiting_room && !b.join_before_host,
        join_before_host: !!b.join_before_host,
        ...(b.join_before_host ? { jbh_time: 0 } : {}),
        mute_upon_entry: !!b.mute_upon_entry,
        auto_recording: recording,
      },
    },
  };
}

// Zoom users on the account — meetings are hosted by one of them.
app.get('/api/zoom/users', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  try {
    const data = await zoomApi('GET', '/users?status=active&page_size=300');
    res.json((data.users || []).map((u) => ({
      id: u.id, email: u.email,
      name: u.display_name || [u.first_name, u.last_name].filter(Boolean).join(' ') || u.email,
    })));
  } catch (err) { zoomFail(res, err); }
});

// Add a Zoom user (host) to the account. Zoom emails them an activation link;
// they show up as a host once they accept it.
app.post('/api/zoom/users', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const email = String(req.body.email || '').trim().toLowerCase();
  const first = String(req.body.first_name || '').trim().slice(0, 64);
  const last = String(req.body.last_name || '').trim().slice(0, 64);
  const type = req.body.type === 2 || req.body.type === '2' ? 2 : 1;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 128) return res.status(400).json({ error: 'Please enter a valid email address' });
  if (!first) return res.status(400).json({ error: 'First name is required' });
  try {
    const u = await zoomApi('POST', '/users', { action: 'create', user_info: { email, type, first_name: first, last_name: last } });
    await auditLog(user.id, 'zoom_host_create', 'zoom_user', null, `${email} (${type === 2 ? 'licensed' : 'basic'})`);
    res.json({ id: u.id, email: u.email, message: `Invite sent to ${u.email}` });
  } catch (err) { zoomFail(res, err); }
});

app.get('/api/zoom/meetings', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const host = String(req.query.user || '');
  if (!isZoomUserId(host)) return res.status(400).json({ error: 'Pick a Zoom host' });
  const type = req.query.type === 'previous' ? 'previous_meetings' : 'upcoming';
  try {
    const data = await zoomApi('GET', `/users/${encodeURIComponent(host)}/meetings?type=${type}&page_size=300`);
    res.json(data.meetings || []);
  } catch (err) { zoomFail(res, err); }
});

// ============================================================
// Zoom cloud recordings  every host's cloud recordings in a date range, for
// the Recordings page. Files play through /api/zoom/recordings/play, which
// redirects to Zoom's signed file URL so the video streams straight from Zoom
// instead of through this server.
// ============================================================
// fileId � { uuid, url } from listings, so a play request needs no extra API call.
const zoomRecFiles = new Map();
const DAY_MS = 24 * 60 * 60 * 1000;
const isYmd = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));
const toYmd = (ms) => new Date(ms).toISOString().slice(0, 10);
// Preferred layout for the card thumbnail and the player.
const ZOOM_VIEW_ORDER = ['shared_screen_with_speaker_view', 'shared_screen_with_speaker_view(CC)', 'speaker_view', 'shared_screen_with_gallery_view', 'gallery_view', 'shared_screen', 'active_speaker'];
const zoomViewRank = (f) => { const i = ZOOM_VIEW_ORDER.indexOf(f.recording_type); return i === -1 ? ZOOM_VIEW_ORDER.length : i; };

function zoomRememberFiles(m) {
  if (zoomRecFiles.size > 5000) zoomRecFiles.clear();
  for (const f of m.recording_files || []) if (f.id && f.download_url) zoomRecFiles.set(f.id, { uuid: m.uuid, url: f.download_url });
}

function zoomRecordingRow(m, host) {
  zoomRememberFiles(m);
  const files = (m.recording_files || []).filter((f) => f.id && f.status !== 'processing');
  const main = files.filter((f) => f.file_type === 'MP4').sort((a, b) => zoomViewRank(a) - zoomViewRank(b))[0];
  const seconds = main && main.recording_start && main.recording_end
    ? Math.max(0, Math.round((Date.parse(main.recording_end) - Date.parse(main.recording_start)) / 1000))
    : (Number(m.duration) || 0) * 60;
  return {
    uuid: m.uuid, meeting_id: String(m.id), topic: m.topic || 'Untitled meeting', start_time: m.start_time,
    seconds, total_size: Number(m.total_size) || 0, host_name: host.name, host_email: host.email,
    share_url: m.share_url || null, video_file_id: main ? main.id : null,
    files: files.map((f) => ({ id: f.id, type: f.file_type, view: f.recording_type || '', size: Number(f.file_size) || 0, ext: f.file_extension || '' })),
  };
}

app.get('/api/zoom/recordings', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const to = isYmd(req.query.to) ? req.query.to : toYmd(Date.now());
  const from = isYmd(req.query.from) ? req.query.from : toYmd(Date.parse(to) - 30 * DAY_MS);
  if (from > to) return res.status(400).json({ error: 'The start date must be on or before the end date' });
  if (Date.parse(to) - Date.parse(from) > 366 * DAY_MS) return res.status(400).json({ error: 'Pick a range of one year or less' });
  // Zoom allows at most a month per request, so walk the range in 30-day windows.
  const windows = [];
  for (let start = Date.parse(from); start <= Date.parse(to); start += 30 * DAY_MS) {
    windows.push([toYmd(start), toYmd(Math.min(start + 29 * DAY_MS, Date.parse(to)))]);
  }
  try {
    const users = (await zoomApi('GET', '/users?status=active&page_size=300')).users || [];
    const perHost = await Promise.all(users.map(async (u) => {
      const host = { name: u.display_name || [u.first_name, u.last_name].filter(Boolean).join(' ') || u.email, email: u.email };
      const rows = [];
      for (const [f, t] of windows) {
        let next = '';
        do {
          const data = await zoomApi('GET', `/users/${encodeURIComponent(u.id)}/recordings?page_size=300&from=${f}&to=${t}${next ? `&next_page_token=${encodeURIComponent(next)}` : ''}`);
          for (const m of data.meetings || []) rows.push(zoomRecordingRow(m, host));
          next = data.next_page_token || '';
        } while (next);
      }
      return rows;
    }));
    const seen = new Set();
    const out = perHost.flat().filter((r) => !seen.has(r.uuid) && seen.add(r.uuid));
    out.sort((a, b) => String(b.start_time).localeCompare(String(a.start_time)));
    res.json({ from, to, recordings: out });
  } catch (err) { zoomFail(res, err); }
});

// Stream or download one recording file. Zoom answers the file's download_url
// with a redirect to a short-lived signed URL; the browser is sent there.
app.get('/api/zoom/recordings/play', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const fileId = String(req.query.file || '');
  if (!/^[\w-]{1,128}$/.test(fileId)) return res.status(400).json({ error: 'Invalid file id' });
  try {
    let hit = zoomRecFiles.get(fileId);
    if (!hit) {
      // Not in memory (e.g. after a restart): look the meeting up again.
      const uuid = String(req.query.meeting || '');
      if (!uuid || uuid.length > 128) return res.status(404).json({ error: 'Recording not found  refresh the list' });
      zoomRememberFiles(await zoomApi('GET', `/meetings/${encodeURIComponent(encodeURIComponent(uuid))}/recordings`));
      hit = zoomRecFiles.get(fileId);
      if (!hit) return res.status(404).json({ error: 'Recording not found' });
    }
    const headers = { Authorization: `Bearer ${await zoomBearer()}` };
    if (req.headers.range) headers.Range = req.headers.range;
    const resp = await fetch(hit.url, { headers, redirect: 'manual' });
    const location = resp.headers.get('location');
    if (resp.status >= 300 && resp.status < 400 && location) {
      resp.body?.cancel().catch(() => {});
      res.set('Cache-Control', 'private, no-store');
      return res.redirect(302, location);
    }
    if (!resp.ok || !resp.body) {
      if (resp.status === 401) zoomTokenCache = null;
      return res.status(UPSTREAM_FAILED).json({ error: `Zoom refused the file (HTTP ${resp.status})` });
    }
    // No redirect: relay the bytes, keeping range support for seeking.
    res.status(resp.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-disposition']) {
      const v = resp.headers.get(h); if (v) res.set(h, v);
    }
    require('stream').Readable.fromWeb(resp.body).pipe(res);
  } catch (err) { zoomFail(res, err); }
});

// One meeting with passcode + start link (for Start / Copy invite / Edit), plus
// lms_code for the site's own join link. Saving the link here also refreshes its
// copy of the passcode and time.
app.get('/api/zoom/meetings/:id', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  if (!isZoomMeetingId(req.params.id)) return res.status(400).json({ error: 'Invalid meeting id' });
  try {
    const m = await zoomApi('GET', `/meetings/${req.params.id}`);
    res.json({ ...m, lms_code: await saveZoomLink(m, user.id).catch(() => null) });
  } catch (err) { zoomFail(res, err); }
});

// Session summary for the Zoom page. Upcoming: the meeting's details. Past
// (past=1): also the actual times, attendance and the AI Companion summary for
// one session. The past-meetings list hands back the scheduled meeting's uuid,
// which Zoom often can't find, so we ask for the sessions that actually ran
// (instances) and use those; `instance` picks one, default the latest.
// Each part may be missing (deleted meeting, no AI summary), so they load
// independently and report their own error instead of failing the request.
const isZoomUuid = (v) => /^[A-Za-z0-9+/=]{1,64}$/.test(v);
// Zoom wants a UUID that starts with "/" or contains "//" double-encoded.
const encZoomUuid = (u) => (u.startsWith('/') || u.includes('//') ? encodeURIComponent(encodeURIComponent(u)) : encodeURIComponent(u));

// Everyone who joined one past session. Zoom pages 300 rows at a time; follow
// the pages (capped) for big classes.
async function zoomPastParticipants(uuid) {
  const enc = encZoomUuid(uuid);
  const rows = [];
  let token = '';
  for (let i = 0; i < 10; i++) {
    const page = await zoomApi('GET', `/past_meetings/${enc}/participants?page_size=300${token ? `&next_page_token=${encodeURIComponent(token)}` : ''}`);
    rows.push(...(page.participants || []));
    token = page.next_page_token;
    if (!token) break;
  }
  return rows;
}

app.get('/api/zoom/meetings/:id/summary', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  if (!isZoomMeetingId(req.params.id)) return res.status(400).json({ error: 'Invalid meeting id' });
  const past = req.query.past === '1';
  const wanted = String(req.query.instance || req.query.uuid || '');
  if (wanted && !isZoomUuid(wanted)) return res.status(400).json({ error: 'Invalid meeting uuid' });
  const part = (p) => p.then((data) => ({ data }), (err) => ({ error: err.message }));
  try {
    const [meeting, inst] = await Promise.all([
      part(zoomApi('GET', `/meetings/${req.params.id}`)),
      past ? part(zoomApi('GET', `/past_meetings/${req.params.id}/instances`)) : null,
    ]);
    const instances = (inst?.data?.meetings || [])
      .filter((m) => m.uuid && isZoomUuid(m.uuid))
      .sort((x, y) => String(y.start_time).localeCompare(String(x.start_time)))
      .map((m) => ({ uuid: m.uuid, start_time: m.start_time }));
    const chosen = past
      ? (instances.find((m) => m.uuid === wanted) || instances[0])?.uuid || wanted
      : '';

    let details = null; let participants = null; let ai = null;
    if (chosen) {
      const enc = encZoomUuid(chosen);
      [details, participants, ai] = await Promise.all([
        part(zoomApi('GET', `/past_meetings/${enc}`)),
        part(zoomPastParticipants(chosen)),
        part(zoomApi('GET', `/meetings/${enc}/meeting_summary`)),
      ]);
    }
    const neverHeld = past && !instances.length && participants?.error;
    const lmsCode = !past && meeting.data ? await saveZoomLink(meeting.data, user.id).catch(() => null) : null;
    res.json({
      meeting: meeting.data || null, meeting_error: meeting.error || null, lms_code: lmsCode,
      instances, instance: chosen || null,
      past: details?.data || null, past_error: details?.error || null,
      participants: participants?.data || [],
      participants_error: neverHeld ? 'Zoom has no record of this meeting being held.' : (participants?.error || null),
      ai_summary: ai?.data || null, ai_summary_error: ai?.error || null,
    });
  } catch (err) { zoomFail(res, err); }
});

// ============================================================
// Zoom Contacts — everyone who has joined the account's Zoom meetings.
// A background sync walks every host's past meetings → their sessions
// (instances) → participants and stores them in zoom_attendance. Sessions
// already stored are skipped, so later syncs only fetch what's new. The client
// polls the status endpoint, like the bulk invite.
// ============================================================
let zoomContactsJob = null;

// "2026-09-05T08:30:00Z" → "2026-09-05 08:30:00" (UTC) for a DATETIME column.
const zoomUtc = (iso) => (iso && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(iso) ? iso.slice(0, 19).replace('T', ' ') : null);
const zoomPersonKey = (p) => {
  const email = String(p.user_email || '').trim().toLowerCase();
  return (email ? email : `name:${String(p.name || '').trim().toLowerCase()}`).slice(0, 255);
};

async function syncZoomSession(meetingId, topic, inst) {
  const rows = await zoomPastParticipants(inst.uuid);
  // One row per person: merge rejoins and sum their time.
  const people = new Map();
  for (const r of rows) {
    const key = zoomPersonKey(r);
    if (key === 'name:') continue;
    const p = people.get(key) || { name: r.name || '', email: String(r.user_email || '').trim().toLowerCase(), seconds: 0 };
    p.seconds += Number(r.duration) || 0;
    people.set(key, p);
  }
  for (const [key, p] of people) {
    await db.run(
      `INSERT INTO zoom_attendance (instance_uuid, meeting_id, topic, start_time_utc, person_key, name, email, seconds)
       VALUES (?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE name=VALUES(name), email=VALUES(email), seconds=VALUES(seconds)`,
      [inst.uuid, meetingId, String(topic).slice(0, 300), zoomUtc(inst.start_time), key, p.name.slice(0, 255), p.email.slice(0, 255), p.seconds]
    );
  }
  await db.run("INSERT IGNORE INTO zoom_synced_instances (instance_uuid, meeting_id, start_time_utc, synced_at) VALUES (?,?,?,UTC_TIMESTAMP())", [inst.uuid, meetingId, zoomUtc(inst.start_time)]);
  return people.size;
}

// Every host's past meetings: meeting id → { topic, start_time } (the latest
// occurrence when Zoom lists a meeting more than once).
async function listZoomPastMeetings() {
  const users = (await zoomApi('GET', '/users?status=active&page_size=300')).users || [];
  const meetings = new Map();
  for (const u of users) {
    let token = '';
    do {
      const page = await zoomApi('GET', `/users/${encodeURIComponent(u.id)}/meetings?type=previous_meetings&page_size=300${token ? `&next_page_token=${encodeURIComponent(token)}` : ''}`);
      for (const m of page.meetings || []) {
        if (!m.id) continue;
        const id = String(m.id);
        const prev = meetings.get(id);
        if (!prev || String(m.start_time || '') > String(prev.start_time || '')) meetings.set(id, { topic: m.topic || '', start_time: m.start_time || '' });
      }
      token = page.next_page_token;
    } while (token);
  }
  return meetings;
}

// Past meetings whose latest session isn't synced yet, newest first. A meeting
// is pending when Zoom now lists a later start than the one recorded when a
// sync last checked it. Meetings never checked (synced before that record
// existed) fall back to their stored sessions: covered when one started no more
// than 12h before the listed time (people often start a little early or late).
async function pendingZoomMeetings(meetings) {
  const synced = new Map((await db.all(
    "SELECT meeting_id, MAX(start_time_utc) AS last FROM zoom_synced_instances GROUP BY meeting_id"
  )).map((r) => [String(r.meeting_id), r.last]));
  const checked = new Map((await db.all("SELECT meeting_id, listed_start FROM zoom_checked_meetings"))
    .map((r) => [String(r.meeting_id), r.listed_start]));
  const pending = [];
  for (const [id, m] of meetings) {
    if (!m.start_time) continue;
    if (checked.has(id)) {
      if (m.start_time > checked.get(id)) pending.push({ id, topic: m.topic, start_time: m.start_time });
      continue;
    }
    const last = synced.get(id);
    const lastMs = last ? Date.parse(`${String(last).replace(' ', 'T')}Z`) : NaN;
    if (!last || Number.isNaN(lastMs) || lastMs < Date.parse(m.start_time) - 12 * 3600 * 1000) {
      pending.push({ id, topic: m.topic, start_time: m.start_time });
    }
  }
  return pending.sort((a, b) => b.start_time.localeCompare(a.start_time));
}

// Reads only the pending meetings — the rest are already stored, and asking
// Zoom about each of them again costs one API call per meeting.
async function runZoomContactsSync(job) {
  const pending = await pendingZoomMeetings(await listZoomPastMeetings());
  job.meetings = pending.length;
  const done = new Set((await db.all("SELECT instance_uuid FROM zoom_synced_instances")).map((r) => r.instance_uuid));

  // A few meetings at a time: quick enough, and well inside Zoom's rate limits.
  const queue = [...pending];
  const worker = async () => {
    while (queue.length) {
      const { id, topic, start_time: listedStart } = queue.shift();
      try {
        const inst = await zoomApi('GET', `/past_meetings/${id}/instances`);
        let ok = true;
        for (const i of inst.meetings || []) {
          if (!i.uuid || !isZoomUuid(i.uuid) || done.has(i.uuid)) continue;
          try {
            job.people_rows += await syncZoomSession(id, topic, i);
            job.new_sessions++;
          } catch { job.errors++; ok = false; }
        }
        // Fully read: no longer "not synced" until Zoom lists a newer start.
        if (ok && listedStart) {
          await db.run(
            "INSERT INTO zoom_checked_meetings (meeting_id, listed_start, checked_at) VALUES (?,?,UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE listed_start=VALUES(listed_start), checked_at=VALUES(checked_at)",
            [id, String(listedStart).slice(0, 32)]);
        }
      } catch { job.errors++; }
      job.processed++;
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
}

app.post('/api/zoom/contacts/sync', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  if (zoomContactsJob?.running) return res.status(409).json({ error: 'A Zoom sync is already running' });
  const job = { running: true, meetings: null, processed: 0, new_sessions: 0, people_rows: 0, errors: 0, error: null, startedAt: new Date().toISOString(), finishedAt: null };
  zoomContactsJob = job;
  res.status(202).json({ message: 'Zoom sync started' });
  runZoomContactsSync(job)
    .catch((err) => { job.error = err.message || 'Zoom sync failed'; })
    .finally(() => {
      job.running = false;
      job.finishedAt = new Date().toISOString();
      auditLog(user.id, 'zoom_contacts_sync', 'zoom', null, `${job.new_sessions} new session(s), ${job.errors} error(s)${job.error ? `: ${job.error}` : ''}`);
    });
});

app.get('/api/zoom/contacts/sync', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  res.json(zoomContactsJob || { running: false });
});

app.get('/api/zoom/contacts', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const contacts = await db.all(
    `SELECT person_key AS id, MAX(name) AS name, MAX(email) AS email, COUNT(*) AS sessions, SUM(seconds) AS seconds,
            MIN(start_time_utc) AS first_seen, MAX(start_time_utc) AS last_seen
     FROM zoom_attendance GROUP BY person_key ORDER BY last_seen DESC`);
  const last = await db.get("SELECT MAX(synced_at) AS at FROM zoom_synced_instances");
  res.json({ contacts, last_synced: last?.at || null });
});

// Meetings held since the last sync: their latest session isn't stored yet.
// Attendees are only known once a session is synced, so this counts meetings,
// not people.
app.get('/api/zoom/contacts/pending', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  try {
    const meetings = await listZoomPastMeetings();
    const pending = await pendingZoomMeetings(meetings);
    res.json({ pending: pending.length, meetings: meetings.size, list: pending.slice(0, 100) });
  } catch (err) { zoomFail(res, err); }
});

app.get('/api/zoom/contacts/count', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const r = await db.get("SELECT COUNT(DISTINCT person_key) AS n FROM zoom_attendance");
  res.json({ count: Number(r?.n) || 0 });
});

// The sessions one contact attended (Zoom Contacts → click a person).
app.get('/api/zoom/contacts/sessions', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const key = String(req.query.key || '').slice(0, 255);
  if (!key) return res.status(400).json({ error: 'Contact required' });
  res.json(await db.all(
    "SELECT meeting_id, topic, start_time_utc, seconds FROM zoom_attendance WHERE person_key=? ORDER BY start_time_utc DESC",
    [key]));
});

app.post('/api/zoom/meetings', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const host = String(req.body.user || '');
  if (!isZoomUserId(host)) return res.status(400).json({ error: 'Pick a Zoom host' });
  const { error, body } = zoomMeetingBody(req.body);
  if (error) return res.status(400).json({ error });
  try {
    const m = await zoomApi('POST', `/users/${encodeURIComponent(host)}/meetings`, { ...body, type: 2 });
    await auditLog(user.id, 'zoom_meeting_create', 'zoom_meeting', null, `${m.id} ${body.topic}`);
    const lmsCode = await saveZoomLink(m, user.id).catch(() => null);
    res.json({ ...m, lms_code: lmsCode, warning: zoomJbhWarning(body, m.settings) });
  } catch (err) { zoomFail(res, err); }
});

// The client sends PUT like every other update; PATCH is still accepted so a
// browser tab opened before a deploy (running the old script) keeps working.
const updateZoomMeeting = async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  if (!isZoomMeetingId(req.params.id)) return res.status(400).json({ error: 'Invalid meeting id' });
  const { error, body } = zoomMeetingBody(req.body);
  if (error) return res.status(400).json({ error });
  try {
    await zoomApi('PATCH', `/meetings/${req.params.id}`, body);
    await auditLog(user.id, 'zoom_meeting_update', 'zoom_meeting', null, `${req.params.id} ${body.topic}`);
    // Read back what Zoom saved: refreshes the join link's passcode and time,
    // and shows whether join-before-host stuck.
    const saved = await zoomApi('GET', `/meetings/${req.params.id}`).catch(() => null);
    if (saved) await saveZoomLink(saved, user.id).catch(() => null);
    res.json({ message: 'Meeting updated', warning: zoomJbhWarning(body, saved && saved.settings) });
  } catch (err) { zoomFail(res, err); }
};
app.route('/api/zoom/meetings/:id').put(updateZoomMeeting).patch(updateZoomMeeting);

app.delete('/api/zoom/meetings/:id', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  if (!isZoomMeetingId(req.params.id)) return res.status(400).json({ error: 'Invalid meeting id' });
  try {
    await zoomApi('DELETE', `/meetings/${req.params.id}`);
    await auditLog(user.id, 'zoom_meeting_delete', 'zoom_meeting', null, String(req.params.id));
    // The site's join link stops working too.
    await db.run("DELETE FROM zoom_links WHERE meeting_id=?", [String(req.params.id)]).catch(() => {});
    res.json({ message: 'Meeting deleted' });
  } catch (err) { zoomFail(res, err); }
});

// ============================================================
// Zoom join links — /join/<code> opens the meeting inside the site with the
// Zoom Meeting SDK (Client View). Public by design: like a Zoom invite link,
// anyone holding the link can join. Codes are random, so they can't be guessed.
// ============================================================
const ZOOM_JOIN_PAGE = path.join(__dirname, 'zoom-join.html');
const zoomJoinRateLimited = makeRateLimiter(60, 10 * 60 * 1000);
const ZOOM_LINK_GONE = "This class link is not valid any more. Please ask Tiju's Academy for a new one.";

async function zoomSdkCreds() {
  const s = (await db.get("SELECT zoom_sdk_key, zoom_sdk_secret FROM app_settings WHERE id=1")) || {};
  return s.zoom_sdk_key && s.zoom_sdk_secret ? { key: s.zoom_sdk_key, secret: s.zoom_sdk_secret } : null;
}

// The join page. Cross-origin isolation (COOP + COEP) lets the SDK use
// SharedArrayBuffer for better video; Zoom's CDN sends the CORP header that
// needs. Set only on this page so the rest of the app is unaffected.
app.get('/join/:code', (req, res) => {
  res.set({
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cache-Control': 'no-store',
  });
  res.sendFile(ZOOM_JOIN_PAGE);
});

// Public: what the join page shows before joining.
app.get('/api/public/zoom-join/:code', async (req, res) => {
  const row = isZoomLinkCode(req.params.code)
    ? await db.get("SELECT topic, start_time, duration, join_url FROM zoom_links WHERE code=?", [req.params.code])
    : null;
  if (!row) return res.status(404).json({ error: ZOOM_LINK_GONE });
  res.json({
    topic: row.topic, start_time: row.start_time, duration: row.duration,
    join_url: row.join_url || '', in_browser: !!(await zoomSdkCreds()),
  });
});

// Public: name (+ optional email) → a Meeting SDK signature and the meeting
// number + passcode the SDK joins with.
app.post('/api/public/zoom-join/:code', async (req, res) => {
  if (zoomJoinRateLimited(req).limited) {
    return res.status(429).json({ error: 'Too many attempts from this connection. Please wait a few minutes and try again.' });
  }
  const row = isZoomLinkCode(req.params.code)
    ? await db.get("SELECT meeting_id, passcode FROM zoom_links WHERE code=?", [req.params.code])
    : null;
  if (!row) return res.status(404).json({ error: ZOOM_LINK_GONE });
  const name = String(req.body?.name || '').trim().slice(0, 64);
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!name) return res.status(400).json({ error: 'Please enter your name' });
  if (email && (email.length > 128 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    return res.status(400).json({ error: 'Please enter a valid email address, or leave it blank' });
  }
  const creds = await zoomSdkCreds();
  if (!creds) return res.status(409).json({ error: 'Joining in the browser is not set up yet. Please use the Zoom app button.' });
  res.json({
    signature: zoomSdkSignature(creds.key, creds.secret, row.meeting_id),
    meetingNumber: row.meeting_id,
    password: row.passcode || '',
    userName: name,
    userEmail: email,
  });
});

// ============================================================
// Classes on Zoom - when the video provider is Zoom, each LMS session gets its
// own Zoom meeting (made on first join, then reused) and everyone joins it on
// the site's /join/<code> page. Zoom handles the media, so there are no
// peer-to-peer connection problems (black tiles) on difficult networks.
// ============================================================
const zoomClassCreating = new Map(); // session_id -> Promise, so two first joins don't make two meetings

async function zoomClassHost(tutorId) {
  // Host the meeting as the tutor when they have a user on the Zoom account,
  // otherwise as the account owner ('me').
  const t = tutorId ? await db.get("SELECT email FROM users WHERE id=?", [tutorId]) : null;
  if (t && t.email) {
    try {
      const zu = await zoomApi('GET', `/users/${encodeURIComponent(t.email)}`);
      if (zu && zu.id && zu.status !== 'inactive') return zu.id;
    } catch { /* not a Zoom user */ }
  }
  return 'me';
}

async function ensureZoomClassMeeting(sess, userId) {
  if (sess.zoom_meeting_id) {
    const row = await db.get("SELECT code FROM zoom_links WHERE meeting_id=?", [sess.zoom_meeting_id]);
    if (row) return row.code;
  }
  const start = parseTs(sess.start_time), end = parseTs(sess.end_time);
  const duration = start && end && end > start ? Math.min(1440, Math.round((end - start) / 60000)) : 60;
  const startIso = /^(d{4}-d{2}-d{2})[T ](d{2}:d{2})/.exec(String(sess.start_time || ''));
  const host = await zoomClassHost(sess.tutor_id);
  const m = await zoomApi('POST', `/users/${encodeURIComponent(host)}/meetings`, {
    topic: String(sess.course_name || 'Live class').slice(0, 200),
    type: 2,
    ...(startIso ? { start_time: `${startIso[1]}T${startIso[2]}:00`, timezone: APP_TZ } : {}),
    duration,
    settings: { join_before_host: true, jbh_time: 0, waiting_room: false, mute_upon_entry: false, auto_recording: 'none' },
  });
  await db.run("UPDATE sessions SET zoom_meeting_id=? WHERE session_id=?", [String(m.id), sess.session_id]);
  const code = await saveZoomLink(m, userId);
  if (!code) throw new Error('Could not save the Zoom join link');
  return code;
}

app.post('/api/sessions/:id/zoom-class', async (req, res) => {
  const user = await requireAuth(req, res); if (!user) return;
  const sid = parseInt(req.params.id, 10);
  if (!sid) return res.status(400).json({ error: 'Session ID required' });
  const sess = await db.get("SELECT s.*, CASE WHEN c.name='__test_call__' THEN 'Test Call' ELSE c.name END as course_name FROM sessions s JOIN courses c ON c.id=s.course_id WHERE s.session_id=?", [sid]);
  if (!sess) return res.status(404).json({ error: 'Not found' });
  if (user.role === 'student' && sess.course_name !== 'Test Call') {
    const enrolled = await db.get("SELECT 1 FROM enrollments WHERE student_id=? AND course_id=?", [user.id, sess.course_id]);
    const booked = enrolled ? null : await db.get("SELECT 1 FROM availability_slots WHERE session_id=? AND booked_by=?", [sid, user.id]);
    if (!enrolled && !booked) return res.status(403).json({ error: 'Not enrolled' });
  }
  // Only someone join-session just let in (it logs attendance) gets the link.
  const joined = await db.get("SELECT 1 FROM attendance_logs WHERE session_id=? AND student_id=? LIMIT 1", [sid, user.id]);
  if (!joined) return res.status(403).json({ error: 'Join the session first' });
  const st = await db.get("SELECT video_provider FROM app_settings WHERE id=1");
  if (!st || st.video_provider !== 'zoom') return res.status(409).json({ error: 'Zoom is not the video provider' });
  try {
    let p = zoomClassCreating.get(sid);
    if (!p) {
      p = ensureZoomClassMeeting(sess, user.id).finally(() => zoomClassCreating.delete(sid));
      zoomClassCreating.set(sid, p);
    }
    const code = await p;
    res.json({ code, url: `/join/${code}` });
  } catch (err) {
    console.error('[zoom-class]', sid, err.message);
    zoomFail(res, err);
  }
});

// ============================================================
// HubSpot CRM — pull the contact list into the admin Contacts page
// ============================================================
// A token saved in Settings always wins; otherwise fall back to the default
// HUBSPOT_TOKEN from .env so the contact list works out of the box.
async function getHubspotToken() {
  const s = (await db.get("SELECT hubspot_token FROM app_settings WHERE id=1")) || {};
  return s.hubspot_token || process.env.HUBSPOT_TOKEN || '';
}

// Save / update the HubSpot private-app access token. Blank token disconnects.
app.put('/api/hubspot-settings', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  // Strip every whitespace/invisible character — pasted PATs often carry a
  // trailing newline, non-breaking space, or zero-width char that .trim() misses
  // and that makes HubSpot reject the token as MALFORMED_TOKEN.
  const token = (req.body.hubspot_token || '').replace(/[\s​-‍﻿]/g, '');
  await db.run("INSERT IGNORE INTO app_settings (id, currency) VALUES (1, 'INR')");
  // Blank means "disconnect"; only that explicitly clears the stored token.
  if (req.body.hubspot_token !== undefined) {
    await db.run("UPDATE app_settings SET hubspot_token=? WHERE id=1", [token]);
  }
  auditLog(user.id, 'update_hubspot_settings', 'app_settings', 1, token ? 'Connected HubSpot' : 'Disconnected HubSpot');
  res.json({ message: token ? 'HubSpot connected' : 'HubSpot disconnected', hubspot_connected: !!token });
});

// Live HubSpot status — verifies the token by hitting the account-info endpoint.
app.get('/api/hubspot-status', async (req, res) => {
  const user = await requireAuth(req, res); if (!user) return;
  const token = await getHubspotToken();
  if (!token) return res.json({ connected: false, configured: false });
  try {
    const resp = await fetch('https://api.hubapi.com/account-info/v3/details', {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!resp.ok) {
      const data = await resp.json().catch(() => ({}));
      return res.json({ connected: false, configured: true, error: data.message || `HTTP ${resp.status}` });
    }
    const info = await resp.json().catch(() => ({}));
    const count = await hubspotContactCount(token);
    res.json({ connected: true, configured: true, portal_id: info.portalId, count });
  } catch (err) {
    res.json({ connected: false, configured: true, error: err.message });
  }
});

const HUBSPOT_CONTACT_PROPS = ['email', 'firstname', 'lastname', 'phone', 'company', 'lifecyclestage', 'createdate'];

// Map a raw HubSpot contact record into the shape the Contacts table expects.
function mapHubspotContact(r) {
  const p = r.properties || {};
  const name = [p.firstname, p.lastname].filter(Boolean).join(' ').trim();
  return {
    id: r.id,
    name: name || '—',
    email: p.email || '',
    phone: p.phone || '',
    company: p.company || '',
    lifecycle_stage: p.lifecyclestage || '',
    created_at: p.createdate || r.createdAt || '',
  };
}

// Total number of contacts in the portal.
async function hubspotContactCount(token) {
  try {
    const resp = await fetch('https://api.hubapi.com/crm/v3/objects/contacts/search', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ limit: 1 }),
    });
    if (!resp.ok) return null;
    const data = await resp.json().catch(() => ({}));
    return typeof data.total === 'number' ? data.total : null;
  } catch { return null; }
}

// One page of contacts (100 at a time), paged server-side.
app.get('/api/hubspot/contacts', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin','manager']); if (!user) return;
  const token = await getHubspotToken();
  if (!token) return res.status(400).json({ error: 'HubSpot is not connected. Add a private-app token in Settings.' });

  const q = (req.query.q || '').trim();
  const after = (req.query.after || '').trim();
  const LIMIT = 100;
  try {
    let resp;
    if (q) {
      resp = await fetch('https://api.hubapi.com/crm/v3/objects/contacts/search', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: q,
          limit: LIMIT,
          ...(after ? { after } : {}),
          properties: HUBSPOT_CONTACT_PROPS,
          sorts: ['createdate'],
        }),
      });
    } else {
      const params = new URLSearchParams({ limit: String(LIMIT), properties: HUBSPOT_CONTACT_PROPS.join(',') });
      if (after) params.set('after', after);
      resp = await fetch(`https://api.hubapi.com/crm/v3/objects/contacts?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
    }
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      return res.status(UPSTREAM_FAILED).json({ error: data.message || `HubSpot request failed (HTTP ${resp.status})` });
    }
    const contacts = (data.results || []).map(mapHubspotContact);
    const next = data.paging && data.paging.next ? data.paging.next.after : '';
    let total = typeof data.total === 'number' ? data.total : null;
    if (total === null && !after) total = await hubspotContactCount(token);
    res.json({ contacts, after: next, total });
  } catch (err) {
    res.status(UPSTREAM_FAILED).json({ error: err.message });
  }
});

// ============================================================
// Kajabi — pull the contact/people list into the Kajabi Contacts page
// ============================================================
// Kajabi exposes an OAuth2 (client-credentials) API. Create an API client in
// Kajabi (Settings → … → API) to get a Client ID + Client Secret, then this
// app exchanges them for a bearer token and lists contacts. The base URL is
// overridable via KAJABI_API_BASE so it can be retargeted without code changes.
const KAJABI_API_BASE = (process.env.KAJABI_API_BASE || 'https://api.kajabi.com').replace(/\/+$/, '');

// Stored credentials win; otherwise fall back to env (KAJABI_CLIENT_ID/SECRET).
async function getKajabiCreds() {
  const s = (await db.get("SELECT kajabi_client_id, kajabi_client_secret FROM app_settings WHERE id=1")) || {};
  return {
    clientId: s.kajabi_client_id || process.env.KAJABI_CLIENT_ID || '',
    clientSecret: s.kajabi_client_secret || process.env.KAJABI_CLIENT_SECRET || '',
  };
}

// Cached bearer token (refreshed shortly before expiry). Reset on cred changes.
let _kajabiToken = { value: '', exp: 0 };
function resetKajabiToken() { _kajabiToken = { value: '', exp: 0 }; }
async function getKajabiToken() {
  const now = Date.now();
  if (_kajabiToken.value && now < _kajabiToken.exp) return _kajabiToken.value;
  const { clientId, clientSecret } = await getKajabiCreds();
  if (!clientId || !clientSecret) {
    const e = new Error('Kajabi credentials not configured'); e.code = 'NOT_CONFIGURED'; throw e;
  }
  // Kajabi's token endpoint is /v1/oauth/token and expects a form-encoded body.
  const resp = await fetch(`${KAJABI_API_BASE}/v1/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || `Kajabi auth failed (HTTP ${resp.status})`);
  }
  _kajabiToken = { value: data.access_token, exp: now + Math.max(60, (data.expires_in || 3600) - 60) * 1000 };
  return _kajabiToken.value;
}

// Map a Kajabi (JSON:API) contact record into the shared Contacts table shape.
// Kajabi contacts carry name/email/phone_number/subscribed/created_at; there's
// no company, so the "Stage" column shows the subscription state instead.
function mapKajabiContact(r) {
  const a = r.attributes || r || {};
  const name = (a.name || [a.first_name, a.last_name].filter(Boolean).join(' ')).trim();
  return {
    id: String(r.id || a.id || ''),
    name: name || '—',
    email: a.email || '',
    phone: a.phone_number || a.phone || '',
    company: a.company || a.company_name || '',
    lifecycle_stage: a.subscribed === true ? 'subscribed' : (a.subscribed === false ? 'unsubscribed' : ''),
    created_at: a.created_at || a.createdAt || '',
  };
}

// Save / update Kajabi API credentials. `disconnect: true` (or both blank)
// clears them. The secret is only overwritten when a non-blank value is sent.
app.put('/api/kajabi-settings', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  await db.run("INSERT IGNORE INTO app_settings (id, currency) VALUES (1, 'INR')");
  const clientId = (req.body.kajabi_client_id || '').trim();
  const clientSecret = (req.body.kajabi_client_secret || '').trim();
  if (req.body.disconnect) {
    await db.run("UPDATE app_settings SET kajabi_client_id='', kajabi_client_secret='' WHERE id=1");
    resetKajabiToken();
    auditLog(user.id, 'update_kajabi_settings', 'app_settings', 1, 'Disconnected Kajabi');
    return res.json({ message: 'Kajabi disconnected', kajabi_connected: false });
  }
  if (!clientId) return res.status(400).json({ error: 'Client ID is required' });
  if (clientSecret) {
    await db.run("UPDATE app_settings SET kajabi_client_id=?, kajabi_client_secret=? WHERE id=1", [clientId, clientSecret]);
  } else {
    await db.run("UPDATE app_settings SET kajabi_client_id=? WHERE id=1", [clientId]);
  }
  resetKajabiToken();
  const { clientSecret: effSecret } = await getKajabiCreds();
  auditLog(user.id, 'update_kajabi_settings', 'app_settings', 1, 'Connected Kajabi');
  res.json({ message: 'Kajabi credentials saved', kajabi_connected: !!(clientId && effSecret) });
});

// Total number of Kajabi contacts (from the list endpoint's meta.total).
async function kajabiContactCount(token) {
  try {
    const resp = await fetch(`${KAJABI_API_BASE}/v1/contacts?${new URLSearchParams({ 'page[size]': '1' }).toString()}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    });
    if (!resp.ok) return null;
    const data = await resp.json().catch(() => ({}));
    const meta = data.meta || {};
    if (typeof meta.total === 'number') return meta.total;
    if (typeof meta.total_count === 'number') return meta.total_count;
    return null;
  } catch { return null; }
}

// Live Kajabi status — verifies the credentials by obtaining a token, and
// reports the total contact count for the dashboard card.
app.get('/api/kajabi-status', async (req, res) => {
  const user = await requireAuth(req, res); if (!user) return;
  const { clientId, clientSecret } = await getKajabiCreds();
  const configured = !!(clientId && clientSecret);
  if (!configured) return res.json({ configured: false, connected: false });
  try {
    const token = await getKajabiToken();
    const count = await kajabiContactCount(token);
    res.json({ configured: true, connected: true, count });
  } catch (err) {
    res.json({ configured: true, connected: false, error: err.message });
  }
});

// The message from a failed Kajabi (JSON:API) response.
function kajabiError(data, status) {
  const e = data && data.errors && data.errors[0];
  return (e && (e.detail || e.title)) || (data && data.error) || `Kajabi request failed (HTTP ${status})`;
}

// One page of Kajabi contacts (100 at a time), paged server-side via JSON:API
// page[number]/page[size]. `q` is passed as a best-effort filter.
app.get('/api/kajabi/contacts', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin','manager']); if (!user) return;
  const { clientId, clientSecret } = await getKajabiCreds();
  if (!clientId || !clientSecret) return res.status(400).json({ error: 'Kajabi is not connected. Add API credentials in Settings.' });

  const q = (req.query.q || '').trim();
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const SIZE = 100;
  try {
    const token = await getKajabiToken();
    const params = new URLSearchParams({ 'page[size]': String(SIZE), 'page[number]': String(page) });
    if (q) params.set('filter[search]', q); // fuzzy search over name/email
    const resp = await fetch(`${KAJABI_API_BASE}/v1/contacts?${params.toString()}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      return res.status(UPSTREAM_FAILED).json({ error: kajabiError(data, resp.status) });
    }
    const records = Array.isArray(data.data) ? data.data : [];
    const contacts = records.map(mapKajabiContact);
    const meta = data.meta || {};
    const total = typeof meta.total === 'number' ? meta.total
      : (meta.pagination && typeof meta.pagination.total === 'number' ? meta.pagination.total : null);
    const hasNext = !!(data.links && data.links.next) || contacts.length === SIZE;
    res.json({ contacts, page, total, has_next: hasNext });
  } catch (err) {
    res.status(UPSTREAM_FAILED).json({ error: err.message });
  }
});

// Kajabi offers (Sales -> Pricing) for the Packages page and the course form's
// Course Package picker, read-only. Kajabi is slow, so offers are cached in
// kajabi_offers: the first load fills it, later loads read it, and a cache
// older than KAJABI_OFFERS_TTL refreshes in the background. ?refresh=1 waits
// for a fresh copy. Offers are fetched per site with their products included.
const KAJABI_OFFERS_TTL = 6 * 60 * 60 * 1000;
let kajabiOffersSync = null; // in-flight sync, shared by concurrent callers

async function fetchKajabiOffers() {
  const token = await getKajabiToken();
  const kget = async (p) => {
    const r = await fetch(`${KAJABI_API_BASE}${p}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
    return { ok: r.ok, status: r.status, body: await r.json().catch(() => ({})) };
  };
  // No site list (or no access to it) -> one unfiltered pass.
  const sites = await kget('/v1/sites?page[size]=100');
  const siteIds = sites.ok && Array.isArray(sites.body.data) && sites.body.data.length ? sites.body.data.map((s) => String(s.id)) : [null];

  const offers = [];
  const products = new Map();
  for (const siteId of siteIds) {
    for (let page = 1; page <= 30; page++) {
      const params = new URLSearchParams({ 'page[size]': '100', 'page[number]': String(page), include: 'products' });
      if (siteId) params.set('filter[site_id]', siteId);
      const r = await kget(`/v1/offers?${params.toString()}`);
      if (!r.ok) throw new Error(kajabiError(r.body, r.status));
      for (const p of (r.body.included || []).filter((x) => x.type === 'products')) products.set(String(p.id), p.attributes?.title || '');
      const data = Array.isArray(r.body.data) ? r.body.data : [];
      offers.push(...data);
      if (!(r.body.links && r.body.links.next) || data.length < 100) break;
    }
  }

  const seen = new Set();
  return offers.filter((o) => !seen.has(String(o.id)) && seen.add(String(o.id))).map((o) => {
    const a = o.attributes || {};
    const productRefs = (o.relationships && o.relationships.products && o.relationships.products.data) || [];
    return {
      id: String(o.id),
      title: a.title || a.internal_title || 'Untitled offer',
      internal_title: a.internal_title || '',
      description: a.description || '',
      image_url: a.image_url || '',
      price_in_cents: a.price_in_cents ?? null,
      currency: a.currency || '',
      payment_type: a.payment_type || '',
      price_description: a.price_description || '',
      free: !!a.free,
      checkout_url: a.checkout_url || '',
      products: productRefs.map((p) => products.get(String(p.id))).filter(Boolean),
      created_at: a.created_at || '',
    };
  });
}

// Replace the cache with a fresh copy from Kajabi. Concurrent calls share one run.
function syncKajabiOffers() {
  if (!kajabiOffersSync) {
    kajabiOffersSync = (async () => {
      const offers = await fetchKajabiOffers();
      const now = Date.now();
      await db.tx(async (t) => {
        await t.run('DELETE FROM kajabi_offers');
        for (let i = 0; i < offers.length; i++) {
          await t.run('INSERT INTO kajabi_offers (id, position, data, synced_at) VALUES (?,?,?,?)', [offers[i].id, i, JSON.stringify(offers[i]), now]);
        }
      });
      return offers;
    })().finally(() => { kajabiOffersSync = null; });
  }
  return kajabiOffersSync;
}

async function cachedKajabiOffers() {
  const rows = await db.all('SELECT data, synced_at FROM kajabi_offers ORDER BY position');
  const offers = [];
  for (const r of rows) { try { offers.push(JSON.parse(r.data)); } catch { /* skip a bad row */ } }
  // synced_at is epoch ms (BIGINT), so no timezone handling is needed.
  const syncedAt = rows[0] && Number(rows[0].synced_at) ? new Date(Number(rows[0].synced_at)) : null;
  return { offers, syncedAt, hasRows: rows.length > 0 };
}

app.get('/api/kajabi/offers', async (req, res) => {
  // Advisors read it too: the enroll forms' Course Package picker.
  const user = await requireRole(req, res, ['superadmin','manager','advisor']); if (!user) return;
  const { clientId, clientSecret } = await getKajabiCreds();
  if (!clientId || !clientSecret) return res.status(400).json({ error: 'Kajabi is not connected. Add API credentials in Settings.' });

  try {
    let cache = await cachedKajabiOffers();
    if (req.query.refresh === '1' || !cache.hasRows) {
      await syncKajabiOffers();
      cache = await cachedKajabiOffers();
    } else if (!cache.syncedAt || Date.now() - cache.syncedAt.getTime() > KAJABI_OFFERS_TTL) {
      syncKajabiOffers().catch((err) => console.error('[KAJABI] Offer sync failed:', err.message));
    }
    res.json({ offers: cache.offers, synced_at: cache.syncedAt ? cache.syncedAt.toISOString() : null });
  } catch (err) {
    res.status(UPSTREAM_FAILED).json({ error: err.message });
  }
});

// Everything Kajabi holds on one contact, for the contact detail page: profile
// and address, tags and notes, plus — when the contact is also a customer —
// their products, offers and purchases. A failed side request just leaves its
// section empty. `lms_user` is the LMS account with the same email, if any.
app.get('/api/kajabi/contacts/:id', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin','manager']); if (!user) return;
  const id = String(req.params.id || '');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return res.status(400).json({ error: 'Invalid contact id' });
  const { clientId, clientSecret } = await getKajabiCreds();
  if (!clientId || !clientSecret) return res.status(400).json({ error: 'Kajabi is not connected. Add API credentials in Settings.' });

  try {
    const token = await getKajabiToken();
    const kget = async (p) => {
      const r = await fetch(`${KAJABI_API_BASE}${p}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
      return { ok: r.ok, status: r.status, body: await r.json().catch(() => ({})) };
    };
    const main = await kget(`/v1/contacts/${id}?include=customer,offers,tags`);
    if (main.status === 404) return res.status(404).json({ error: 'Contact not found in Kajabi' });
    if (!main.ok || !main.body.data) return res.status(UPSTREAM_FAILED).json({ error: kajabiError(main.body, main.status) });

    const rec = main.body.data;
    const a = rec.attributes || {};
    const included = main.body.included || [];
    const ofType = (list, type) => list.filter((x) => x.type === type);
    const custRef = rec.relationships && rec.relationships.customer && rec.relationships.customer.data;
    const custId = custRef && custRef.id;

    // Customer products, notes and purchases in parallel. Results are also
    // filtered here in case Kajabi ignores a filter and returns everything.
    const [custRes, notesRes, purchasesRes] = await Promise.allSettled([
      custId ? kget(`/v1/customers/${custId}?include=products`) : null,
      kget(`/v1/contact_notes?filter[contact_id]=${id}&page[size]=50`),
      custId ? kget(`/v1/purchases?filter[customer_id]=${custId}&include=offer&page[size]=50`) : null,
    ]);
    const ok = (r) => (r.status === 'fulfilled' && r.value && r.value.ok ? r.value.body : null);
    const custBody = ok(custRes);
    const notesBody = ok(notesRes);
    const purchasesBody = ok(purchasesRes);

    const customerRec = (custBody && custBody.data) || ofType(included, 'customers')[0] || null;
    const ca = (customerRec && customerRec.attributes) || {};
    const offerList = [...ofType(included, 'offers'), ...ofType((purchasesBody && purchasesBody.included) || [], 'offers')];
    const offerTitle = (oid) => { const o = offerList.find((x) => x.id === oid); return o ? o.attributes.title : ''; };

    const lms = a.email ? await db.get("SELECT id, name, role, status FROM users WHERE LOWER(email)=LOWER(?)", [a.email]) : null;
    if (lms && lms.role === 'student') {
      lms.courses = (await db.all("SELECT c.name FROM enrollments e JOIN courses c ON c.id=e.course_id WHERE e.student_id=? ORDER BY c.name", [lms.id])).map((r) => r.name);
    }

    res.json({
      contact: {
        id: String(rec.id),
        name: (a.name || '').trim(),
        email: a.email || '',
        phone: a.phone_number || '',
        business_number: a.business_number || '',
        address: {
          line1: a.address_line_1 || '', line2: a.address_line_2 || '', city: a.address_city || '',
          state: a.address_state || '', zip: a.address_zip || '', country: a.address_country_name || a.address_country || '',
        },
        subscribed: a.subscribed,
        external_user_id: a.external_user_id || '',
        created_at: a.created_at || '',
        updated_at: a.updated_at || '',
      },
      tags: ofType(included, 'contact_tags').concat(ofType(included, 'tags')).map((t) => t.attributes && t.attributes.name).filter(Boolean),
      customer: customerRec ? {
        id: String(customerRec.id),
        net_revenue: ca.net_revenue ?? null,
        sign_in_count: ca.sign_in_count ?? null,
        last_request_at: ca.last_request_at || '',
        bounced_at: ca.bounced_at || '',
        public_bio: ca.public_bio || '',
        public_location: ca.public_location || '',
        public_website: ca.public_website || '',
        created_at: ca.created_at || '',
      } : null,
      products: ofType((custBody && custBody.included) || [], 'products').map((p) => ({
        id: String(p.id), title: p.attributes.title || '', type: p.attributes.product_type_name || '',
        status: p.attributes.publish_status || p.attributes.status || '', members: p.attributes.members_aggregate_count ?? null,
      })),
      offers: ofType(included, 'offers').map((o) => ({
        id: String(o.id), title: o.attributes.title || '', price_in_cents: o.attributes.price_in_cents ?? 0,
        currency: o.attributes.currency || '', payment_type: o.attributes.payment_type || '',
        price_description: o.attributes.price_description || '', free: !!o.attributes.free,
      })),
      purchases: ((purchasesBody && purchasesBody.data) || [])
        .filter((p) => p.relationships && p.relationships.customer && p.relationships.customer.data && p.relationships.customer.data.id === custId)
        .map((p) => ({
          id: String(p.id), amount_in_cents: p.attributes.amount_in_cents ?? 0, currency: p.attributes.currency || '',
          payment_type: p.attributes.payment_type || '', created_at: p.attributes.created_at || '',
          deactivated_at: p.attributes.deactivated_at || '', coupon_code: p.attributes.coupon_code || '',
          source: p.attributes.source || '',
          offer_title: offerTitle(p.relationships.offer && p.relationships.offer.data && p.relationships.offer.data.id),
        })),
      notes: ((notesBody && notesBody.data) || [])
        .filter((n) => n.relationships && n.relationships.contact && n.relationships.contact.data && String(n.relationships.contact.data.id) === id)
        .map((n) => ({ id: String(n.id), body: n.attributes.body || '', created_at: n.attributes.created_at || '' }))
        .sort((x, y) => String(y.created_at).localeCompare(String(x.created_at))),
      lms_user: lms || null,
    });
  } catch (err) {
    res.status(UPSTREAM_FAILED).json({ error: err.message });
  }
});

// ============================================================
// Contact enrollments — intimations to managers & advisors
// ============================================================
// Record an enrollment for a HubSpot contact and email every manager & advisor.
app.post('/api/contact-enrollments', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin','manager']); if (!user) return;
  const { hubspot_contact_id, name, email, phone, company, stage } = req.body || {};
  if (!name && !email) return res.status(400).json({ error: 'Contact name or email is required' });
  const { fields: details, error } = await enrollmentDetails(req.body);
  if (error) return res.status(400).json({ error });
  const courseId = parseInt(req.body.course_id, 10) || null;
  const course = courseId ? await db.get("SELECT name FROM courses WHERE id=?", [courseId]) : null;
  const mainStream = details.main_stream_id ? await db.get("SELECT name FROM courses WHERE id=?", [details.main_stream_id]) : null;
  const pkg = details.package_id ? await db.get("SELECT name FROM packages WHERE id=?", [details.package_id]) : null;

  const detailCols = Object.keys(details);
  const r = await db.run(
    `INSERT INTO contact_enrollments
      (hubspot_contact_id, contact_name, contact_email, contact_phone, contact_company, contact_stage, enrolled_by, enrolled_by_name, status, course_id${detailCols.map((k) => ', ' + k).join('')})
     VALUES (?,?,?,?,?,?,?,?, 'pending', ?${detailCols.map(() => ',?').join('')})`,
    [hubspot_contact_id || '', name || '', email || '', phone || '', company || '', stage || '', user.id, user.name, course ? courseId : null, ...Object.values(details)]
  );
  const enrollId = r.lastInsertRowid;
  auditLog(user.id, 'enroll_contact', 'contact_enrollment', enrollId, `Enrolled ${name || email}`);

  // Intimation → every manager & advisor with an email address.
  const recipients = await db.all(
    "SELECT name, email FROM users WHERE role IN ('manager','advisor') AND status!='inactive' AND email IS NOT NULL AND email!=''"
  );
  const subject = `New Enrollment: ${name || email}`;
  let emailed = 0;
  for (const rec of recipients) {
    const html = `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px">
      <h2 style="color:#E97A2B;margin-bottom:4px">New Contact Enrolled</h2>
      <p style="color:#555;margin-top:0">Hello <strong>${escapeHtml(rec.name)}</strong>, a contact was just enrolled from the Contacts module.</p>
      <table style="border-collapse:collapse;width:100%;margin:16px 0">
        ${[
          ['Name', name], ['Email', email], ['Phone', phone], ['Company', company], ['Stage', stage],
          ['Main stream', mainStream && mainStream.name], ['Course', course && course.name], ['Package', details.kajabi_offer_title || (pkg && pkg.name)],
          ['Individual hours', details.individual_hours], ['Mock hours', details.mock_hours], ['Enrolled by', user.name],
        ].map(([label, v], i) => `<tr><td style="padding:6px 10px;color:#888">${label}</td><td style="padding:6px 10px${i === 0 ? ';font-weight:600' : ''}">${v === undefined || v === null || v === '' ? '—' : escapeHtml(v)}</td></tr>`).join('')}
      </table>
      <p style="color:#888;font-size:13px">Open the <strong>Enrolls</strong> tab in your portal to review this enrollment.</p>
      <hr style="border:none;border-top:1px solid #eee;margin:20px 0"/>
      <p style="color:#aaa;font-size:12px">Tiju's Academy LMS</p>
    </div>`;
    const result = await sendEmail(rec.email, subject, html);
    if (result.sent) emailed++;
  }
  await db.run("UPDATE contact_enrollments SET notified=? WHERE id=?", [emailed, enrollId]);
  res.status(201).json({ message: 'Contact enrolled', enrollment_id: enrollId, recipients: recipients.length, emailed });
});

// List intimations — feeds the "Enrolls" tab for managers, advisors & superadmin.
app.get('/api/contact-enrollments', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin', 'manager', 'advisor']); if (!user) return;
  res.json(await db.all(
    `SELECT ce.*, c.name AS course_name, ms.name AS main_stream_name, COALESCE(NULLIF(ce.kajabi_offer_title,''), p.name) AS package_name
     FROM contact_enrollments ce
     LEFT JOIN courses c ON c.id=ce.course_id LEFT JOIN courses ms ON ms.id=ce.main_stream_id LEFT JOIN packages p ON p.id=ce.package_id
     ORDER BY ce.created_at DESC`));
});

// ============================================================
// Support tickets — student → advisor → manager → superadmin
// ============================================================

// Small HTML wrapper shared by every ticket notification email.
function ticketEmailHtml(heading, intro, ticket) {
  return `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px">
    <h2 style="color:#E97A2B;margin-bottom:4px">${heading}</h2>
    <p style="color:#555;margin-top:0">${intro}</p>
    <table style="border-collapse:collapse;width:100%;margin:16px 0">
      <tr><td style="padding:6px 10px;color:#888">Ticket #</td><td style="padding:6px 10px;font-weight:600">${ticket.id}</td></tr>
      <tr><td style="padding:6px 10px;color:#888">Subject</td><td style="padding:6px 10px;font-weight:600">${ticket.subject || '—'}</td></tr>
      <tr><td style="padding:6px 10px;color:#888">Priority</td><td style="padding:6px 10px">${ticket.priority || 'medium'}</td></tr>
      <tr><td style="padding:6px 10px;color:#888">Status</td><td style="padding:6px 10px">${ticket.status || 'open'}</td></tr>
    </table>
    <p style="color:#888;font-size:13px">Open the <strong>Tickets</strong> tab in your portal to respond.</p>
    <hr style="border:none;border-top:1px solid #eee;margin:20px 0"/>
    <p style="color:#aaa;font-size:12px">Tiju's Academy LMS</p>
  </div>`;
}

// Load a ticket plus the people on it (used for access checks & display).
async function getTicketWithContext(id) {
  return db.get(
    `SELECT t.*, s.name AS student_name, s.avatar_color AS student_color, s.team_id AS student_team_id,
            a.name AS advisor_name, m.name AS manager_name
     FROM tickets t
     JOIN users s ON s.id = t.student_id
     LEFT JOIN users a ON a.id = t.assigned_advisor_id
     LEFT JOIN users m ON m.id = t.assigned_manager_id
     WHERE t.id = ?`, [id]
  );
}

// Can `user` see/act on `ticket`? Student owner, the assigned advisor, the
// assigned manager (or the manager of the student's team), or any superadmin.
async function canAccessTicket(user, ticket) {
  if (!ticket) return false;
  if (user.role === 'superadmin') return true;
  if (user.role === 'student') return ticket.student_id === user.id;
  if (user.role === 'advisor') return ticket.assigned_advisor_id === user.id;
  if (user.role === 'manager') {
    if (ticket.assigned_manager_id === user.id) return true;
    if (ticket.student_team_id) {
      const team = await db.get("SELECT manager_id FROM teams WHERE id=?", [ticket.student_team_id]);
      return !!(team && team.manager_id === user.id);
    }
  }
  return false;
}

// Student raises a ticket. It is routed to their currently-assigned advisor.
app.post('/api/tickets', async (req, res) => {
  const user = await requireRole(req, res, ['student']); if (!user) return;
  const { subject, message, category, priority } = req.body || {};
  if (!subject || !subject.trim()) return res.status(400).json({ error: 'Subject is required' });
  if (!message || !message.trim()) return res.status(400).json({ error: 'Message is required' });

  const student = await db.get("SELECT id, advisor_id FROM users WHERE id=?", [user.id]);
  if (!student.advisor_id) {
    return res.status(400).json({ error: 'You have no advisor assigned yet. Please contact your manager.' });
  }
  const prio = ['low', 'medium', 'high'].includes(priority) ? priority : 'medium';

  const r = await db.run(
    `INSERT INTO tickets (student_id, subject, category, priority, status, assigned_advisor_id)
     VALUES (?,?,?,?, 'open', ?)`,
    [user.id, subject.trim(), (category || 'general').trim(), prio, student.advisor_id]
  );
  const ticketId = r.lastInsertRowid;
  await db.run(
    "INSERT INTO ticket_messages (ticket_id, author_id, author_name, author_role, body) VALUES (?,?,?,?,?)",
    [ticketId, user.id, user.name, 'student', message.trim()]
  );
  auditLog(user.id, 'create_ticket', 'ticket', ticketId, subject.trim());

  const advisor = await db.get("SELECT name, email FROM users WHERE id=? AND status!='inactive'", [student.advisor_id]);
  if (advisor && advisor.email) {
    const ticket = { id: ticketId, subject: subject.trim(), priority: prio, status: 'open' };
    await sendEmail(advisor.email, `New Support Ticket #${ticketId}: ${subject.trim()}`,
      ticketEmailHtml('New Support Ticket', `Hello <strong>${advisor.name}</strong>, ${user.name} has raised a support ticket.`, ticket));
  }
  res.status(201).json({ message: 'Ticket created', ticket_id: ticketId });
});

// Role-scoped ticket list.
app.get('/api/tickets', async (req, res) => {
  const user = await requireRole(req, res, ['student', 'advisor', 'manager', 'superadmin']); if (!user) return;
  let where = '1=1';
  let params = [];
  if (user.role === 'student') { where = 't.student_id = ?'; params = [user.id]; }
  else if (user.role === 'advisor') { where = 't.assigned_advisor_id = ?'; params = [user.id]; }
  else if (user.role === 'manager') {
    const tids = await managerTeamIds(user.id);
    const ids = tids.length ? tids : [0];
    const inClause = ids.map(() => '?').join(',');
    // Tickets escalated to this manager, or raised by a student in their team(s).
    where = `(t.assigned_manager_id = ? OR s.team_id IN (${inClause}))`;
    params = [user.id, ...ids];
  }
  const rows = await db.all(
    `SELECT t.*, s.name AS student_name, s.avatar_color AS student_color,
            a.name AS advisor_name, m.name AS manager_name,
            (SELECT COUNT(*) FROM ticket_messages tm WHERE tm.ticket_id = t.id) AS message_count
     FROM tickets t
     JOIN users s ON s.id = t.student_id
     LEFT JOIN users a ON a.id = t.assigned_advisor_id
     LEFT JOIN users m ON m.id = t.assigned_manager_id
     WHERE ${where}
     ORDER BY t.updated_at DESC`, params);
  res.json(rows);
});

// Actionable ticket count for the current user — feeds the sidebar badge.
// Counts tickets in the user's scope that still need attention (open/escalated).
app.get('/api/tickets/count', async (req, res) => {
  const user = await requireRole(req, res, ['student', 'advisor', 'manager', 'superadmin']); if (!user) return;
  let where = "t.status IN ('open','escalated')";
  let params = [];
  if (user.role === 'student') { where = "t.student_id = ? AND " + where; params = [user.id]; }
  else if (user.role === 'advisor') { where = "t.assigned_advisor_id = ? AND " + where; params = [user.id]; }
  else if (user.role === 'manager') {
    const tids = await managerTeamIds(user.id);
    const ids = tids.length ? tids : [0];
    const inClause = ids.map(() => '?').join(',');
    where = `(t.assigned_manager_id = ? OR s.team_id IN (${inClause})) AND ` + where;
    params = [user.id, ...ids];
  }
  const row = await db.get(
    `SELECT COUNT(*) AS n FROM tickets t JOIN users s ON s.id = t.student_id WHERE ${where}`, params);
  res.json({ count: row ? row.n : 0 });
});

// Ticket detail + full conversation thread.
app.get('/api/tickets/thread', async (req, res) => {
  const user = await requireRole(req, res, ['student', 'advisor', 'manager', 'superadmin']); if (!user) return;
  const id = parseInt(req.query.id);
  if (!id) return res.status(400).json({ error: 'id required' });
  const ticket = await getTicketWithContext(id);
  if (!(await canAccessTicket(user, ticket))) return res.status(403).json({ error: 'Forbidden' });
  const messages = await db.all(
    `SELECT tm.*, u.avatar_color FROM ticket_messages tm
     LEFT JOIN users u ON u.id = tm.author_id
     WHERE tm.ticket_id = ? ORDER BY tm.created_at ASC, tm.id ASC`, [id]);
  res.json({ ticket, messages });
});

// Post a reply on a ticket.
app.post('/api/tickets/reply', async (req, res) => {
  const user = await requireRole(req, res, ['student', 'advisor', 'manager', 'superadmin']); if (!user) return;
  const { ticket_id, message } = req.body || {};
  if (!message || !message.trim()) return res.status(400).json({ error: 'Message is required' });
  const ticket = await getTicketWithContext(ticket_id);
  if (!(await canAccessTicket(user, ticket))) return res.status(403).json({ error: 'Forbidden' });

  await db.run(
    "INSERT INTO ticket_messages (ticket_id, author_id, author_name, author_role, body) VALUES (?,?,?,?,?)",
    [ticket_id, user.id, user.name, user.role, message.trim()]
  );
  // A staff reply on a resolved/closed ticket reopens it for the student.
  if (user.role !== 'student' && (ticket.status === 'resolved' || ticket.status === 'closed')) {
    await db.run("UPDATE tickets SET status='open' WHERE id=?", [ticket_id]);
  } else {
    await db.run("UPDATE tickets SET updated_at=NOW() WHERE id=?", [ticket_id]);
  }
  auditLog(user.id, 'reply_ticket', 'ticket', ticket_id);

  // Notify the "other side": student replies → advisor/manager; staff reply → student.
  const notifyEmails = [];
  if (user.role === 'student') {
    const target = ticket.assigned_manager_id || ticket.assigned_advisor_id;
    if (target) notifyEmails.push(await db.get("SELECT name,email FROM users WHERE id=? AND status!='inactive'", [target]));
  } else {
    notifyEmails.push(await db.get("SELECT name,email FROM users WHERE id=? AND status!='inactive'", [ticket.student_id]));
  }
  for (const rec of notifyEmails.filter((x) => x && x.email)) {
    await sendEmail(rec.email, `Re: Support Ticket #${ticket_id}: ${ticket.subject}`,
      ticketEmailHtml('New Reply on Your Ticket', `Hello <strong>${rec.name}</strong>, ${user.name} replied to ticket #${ticket_id}.`, ticket));
  }
  res.json({ message: 'Reply posted' });
});

// Advisor (or superadmin) escalates a ticket to the student's team manager.
app.post('/api/tickets/escalate', async (req, res) => {
  const user = await requireRole(req, res, ['advisor', 'superadmin']); if (!user) return;
  const { ticket_id, note } = req.body || {};
  const ticket = await getTicketWithContext(ticket_id);
  if (!(await canAccessTicket(user, ticket))) return res.status(403).json({ error: 'Forbidden' });
  if (ticket.escalated) return res.status(400).json({ error: 'Ticket is already escalated' });

  // Resolve the manager from the student's team.
  let managerId = null;
  if (ticket.student_team_id) {
    const team = await db.get("SELECT manager_id FROM teams WHERE id=?", [ticket.student_team_id]);
    managerId = team ? team.manager_id : null;
  }
  if (!managerId) return res.status(400).json({ error: 'No team manager is set for this student. Ask the superadmin to assign one.' });

  await db.run(
    "UPDATE tickets SET assigned_manager_id=?, escalated=1, escalated_at=NOW(), status='escalated' WHERE id=?",
    [managerId, ticket_id]
  );
  await db.run(
    "INSERT INTO ticket_messages (ticket_id, author_id, author_name, author_role, body, is_system) VALUES (?,?,?,?,?,1)",
    [ticket_id, user.id, user.name, user.role, `Escalated to manager${note && note.trim() ? `: ${note.trim()}` : '.'}`]
  );
  auditLog(user.id, 'escalate_ticket', 'ticket', ticket_id);

  const manager = await db.get("SELECT name,email FROM users WHERE id=? AND status!='inactive'", [managerId]);
  if (manager && manager.email) {
    const t = { ...ticket, status: 'escalated' };
    await sendEmail(manager.email, `Escalated Ticket #${ticket_id}: ${ticket.subject}`,
      ticketEmailHtml('Ticket Escalated to You', `Hello <strong>${manager.name}</strong>, ${user.name} escalated ticket #${ticket_id} (raised by ${ticket.student_name}).`, t));
  }
  res.json({ message: 'Ticket escalated', manager_id: managerId });
});

// Change ticket status (resolve / close / reopen) — staff only.
app.post('/api/tickets/status', async (req, res) => {
  const user = await requireRole(req, res, ['advisor', 'manager', 'superadmin']); if (!user) return;
  const { ticket_id, status } = req.body || {};
  if (!['open', 'resolved', 'closed'].includes(status)) return res.status(400).json({ error: 'Invalid status' });
  const ticket = await getTicketWithContext(ticket_id);
  if (!(await canAccessTicket(user, ticket))) return res.status(403).json({ error: 'Forbidden' });

  await db.run("UPDATE tickets SET status=? WHERE id=?", [status, ticket_id]);
  const label = status === 'open' ? 'reopened' : status;
  await db.run(
    "INSERT INTO ticket_messages (ticket_id, author_id, author_name, author_role, body, is_system) VALUES (?,?,?,?,?,1)",
    [ticket_id, user.id, user.name, user.role, `Marked ticket as ${label}.`]
  );
  auditLog(user.id, 'ticket_status', 'ticket', ticket_id, status);
  res.json({ message: `Ticket ${label}` });
});

// ============================================================
// Teams, manual assignment & ratings
// ============================================================

// Team ids a manager owns (helper used for scoping).
async function managerTeamIds(managerId) {
  return (await db.all("SELECT id FROM teams WHERE manager_id=?", [managerId])).map((t) => t.id);
}

// Resolve a student's three rateable people: manager (via team), advisor, tutor.
async function resolveStudentTeam(student) {
  const out = { manager: null, advisor: null, tutor: null };
  const pick = (u) => (u ? { id: u.id, name: u.name, role: u.role, avatar_color: u.avatar_color } : null);
  if (student.advisor_id) out.advisor = pick(await db.get("SELECT id,name,role,avatar_color FROM users WHERE id=?", [student.advisor_id]));
  if (student.assigned_tutor_id) out.tutor = pick(await db.get("SELECT id,name,role,avatar_color FROM users WHERE id=?", [student.assigned_tutor_id]));
  if (student.team_id) {
    const team = await db.get("SELECT manager_id FROM teams WHERE id=?", [student.team_id]);
    if (team && team.manager_id) out.manager = pick(await db.get("SELECT id,name,role,avatar_color FROM users WHERE id=?", [team.manager_id]));
  }
  return out;
}

// --- Teams CRUD ---
// --- Packages: priced course offerings, managed by admins and managers ---
const PACKAGE_CLASS_TYPES = ['one_to_one', 'group'];
const PACKAGE_COUNTS = { sessions_count: 'number of classes', session_minutes: 'minutes per class', validity_days: 'validity' };

// Validate a package body. Returns { fields } (only whitelisted columns) or
// { error }. On an edit (partial) the name is only checked when it was sent.
function packageFields(body, partial) {
  const b = body || {};
  const f = {};
  if (b.name !== undefined || !partial) {
    const name = String(b.name ?? '').trim();
    if (!name) return { error: 'Package name required' };
    f.name = name.slice(0, 200);
  }
  if (b.course_id !== undefined) f.course_id = parseInt(b.course_id, 10) || null;
  if (b.class_type !== undefined) {
    if (!PACKAGE_CLASS_TYPES.includes(b.class_type)) return { error: 'Invalid class type' };
    f.class_type = b.class_type;
  }
  for (const [k, label] of Object.entries(PACKAGE_COUNTS)) {
    if (b[k] === undefined) continue;
    const n = Number(b[k]);
    if (!Number.isInteger(n) || n < 0) return { error: `Invalid ${label}` };
    f[k] = n;
  }
  if (b.price !== undefined) {
    const p = Number(b.price);
    if (!Number.isFinite(p) || p < 0) return { error: 'Invalid price' };
    f.price = Math.round(p * 100) / 100;
  }
  if (b.description !== undefined) f.description = String(b.description ?? '').slice(0, 5000);
  if (b.status !== undefined) {
    if (!['active', 'archived'].includes(b.status)) return { error: 'Invalid status' };
    f.status = b.status;
  }
  return { fields: f };
}

app.get('/api/packages', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin', 'manager']); if (!user) return;
  res.json(await db.all(
    `SELECT p.*, c.name AS course_name, u.name AS created_by_name
     FROM packages p LEFT JOIN courses c ON c.id=p.course_id LEFT JOIN users u ON u.id=p.created_by
     ORDER BY p.status='archived', p.name`));
});

app.post('/api/packages', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin', 'manager']); if (!user) return;
  const { fields, error } = packageFields(req.body, false);
  if (error) return res.status(400).json({ error });
  if (fields.course_id && !(await db.get("SELECT 1 FROM courses WHERE id=?", [fields.course_id]))) return res.status(400).json({ error: 'Course not found' });
  const cols = Object.keys(fields);
  const r = await db.run(
    `INSERT INTO packages (${cols.join(',')}, created_by) VALUES (${cols.map(() => '?').join(',')}, ?)`,
    [...cols.map((k) => fields[k]), user.id]);
  auditLog(user.id, 'create_package', 'package', r.lastInsertRowid, `Created package ${fields.name}`);
  res.status(201).json({ id: r.lastInsertRowid, message: 'Package created' });
});

app.put('/api/packages', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin', 'manager']); if (!user) return;
  const id = parseInt(req.body?.id, 10);
  if (!id) return res.status(400).json({ error: 'Package ID required' });
  const { fields, error } = packageFields(req.body, true);
  if (error) return res.status(400).json({ error });
  const cols = Object.keys(fields);
  if (!cols.length) return res.status(400).json({ error: 'No fields' });
  if (!(await db.get("SELECT 1 FROM packages WHERE id=?", [id]))) return res.status(404).json({ error: 'Package not found' });
  if (fields.course_id && !(await db.get("SELECT 1 FROM courses WHERE id=?", [fields.course_id]))) return res.status(400).json({ error: 'Course not found' });
  await db.run(`UPDATE packages SET ${cols.map((k) => `${k}=?`).join(',')} WHERE id=?`, [...cols.map((k) => fields[k]), id]);
  auditLog(user.id, 'update_package', 'package', id);
  res.json({ message: 'Package updated' });
});

// Deleting outright is superadmin-only; managers archive instead.
app.delete('/api/packages', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const id = parseInt(req.query.id, 10);
  if (!id) return res.status(400).json({ error: 'Package ID required' });
  const r = await db.run("DELETE FROM packages WHERE id=?", [id]);
  if (!r.changes) return res.status(404).json({ error: 'Package not found' });
  auditLog(user.id, 'delete_package', 'package', id);
  res.json({ message: 'Package deleted' });
});

app.get('/api/teams', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin', 'manager']); if (!user) return;
  const where = user.role === 'manager' ? 'WHERE t.manager_id=?' : '';
  const params = user.role === 'manager' ? [user.id] : [];
  const teams = await db.all(
    `SELECT t.*, m.name as manager_name,
       (SELECT COUNT(*) FROM users u WHERE u.team_id=t.id AND u.role='advisor') as advisors,
       (SELECT COUNT(*) FROM users u WHERE u.team_id=t.id AND u.role='tutor') as tutors,
       (SELECT COUNT(*) FROM users u WHERE u.team_id=t.id AND u.role='student') as students
     FROM teams t LEFT JOIN users m ON m.id=t.manager_id ${where} ORDER BY t.name`, params);
  res.json(teams);
});

// Team detail: the full hierarchy for one team -- manager, advisors with the
// students they advise, tutors with their assigned students, and students
// with no advisor yet.
app.get('/api/teams/:id/detail', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin', 'manager']); if (!user) return;
  const team = await db.get("SELECT * FROM teams WHERE id=?", [req.params.id]);
  if (!team) return res.status(404).json({ error: 'Team not found' });
  if (user.role === 'manager' && team.manager_id !== user.id) return res.status(403).json({ error: 'Not your team' });
  const manager = team.manager_id
    ? await db.get("SELECT id,name,email,phone,status,avatar_color,avatar_url FROM users WHERE id=?", [team.manager_id])
    : null;
  const advisors = await db.all(
    `SELECT id,name,email,phone,status,avatar_color,avatar_url FROM users WHERE role='advisor' AND team_id=? ORDER BY name`, [team.id]);
  const tutors = await db.all(
    `SELECT id,name,email,phone,status,avatar_color,avatar_url,specialization FROM users WHERE role='tutor' AND team_id=? ORDER BY name`, [team.id]);
  const students = await db.all(
    `SELECT u.id,u.name,u.email,u.phone,u.status,u.avatar_color,u.avatar_url,u.advisor_id,u.assigned_tutor_id,
       a.name AS advisor_name, t.name AS tutor_name,
       COUNT(DISTINCT e.enrollment_id) AS enrolled_courses,
       GROUP_CONCAT(DISTINCT c.name ORDER BY c.name SEPARATOR ', ') AS course_names,
       ROUND(AVG(e.progress_percentage),1) AS avg_progress
     FROM users u
     LEFT JOIN users a ON a.id=u.advisor_id
     LEFT JOIN users t ON t.id=u.assigned_tutor_id
     LEFT JOIN enrollments e ON e.student_id=u.id
     LEFT JOIN courses c ON c.id=e.course_id
     WHERE u.role='student' AND u.team_id=?
     GROUP BY u.id ORDER BY u.name`, [team.id]);
  res.json({ team, manager, advisors, tutors, students });
});

app.post('/api/teams', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const { name, manager_id } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: 'Team name required' });
  const r = await db.run("INSERT INTO teams (name, manager_id) VALUES (?,?)", [name.trim(), manager_id || null]);
  auditLog(user.id, 'create_team', 'team', r.lastInsertRowid, `Created team ${name}`);
  res.status(201).json({ id: r.lastInsertRowid, message: 'Team created' });
});

app.put('/api/teams', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const { id, ...fields } = req.body || {};
  if (!id) return res.status(400).json({ error: 'Team ID required' });
  const allowed = ['name', 'manager_id', 'status'];
  const sets = []; const vals = [];
  for (const k of allowed) { if (fields[k] !== undefined) { sets.push(`${k}=?`); vals.push(fields[k] === '' ? null : fields[k]); } }
  if (!sets.length) return res.status(400).json({ error: 'No fields' });
  vals.push(id);
  await db.run(`UPDATE teams SET ${sets.join(',')} WHERE id=?`, vals);
  auditLog(user.id, 'update_team', 'team', id);
  res.json({ message: 'Team updated' });
});

app.delete('/api/teams', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const id = parseInt(req.query.id);
  if (!id) return res.status(400).json({ error: 'Team ID required' });
  await db.tx(async (t) => {
    // Detach members and clear student assignments tied to this team.
    await t.run("UPDATE users SET team_id=NULL WHERE team_id=?", [id]);
    await t.run("DELETE FROM teams WHERE id=?", [id]);
  });
  auditLog(user.id, 'delete_team', 'team', id);
  res.json({ message: 'Team deleted' });
});

// --- Assignment: set a student's team / advisor / tutor ---
app.post('/api/assignments', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin', 'manager']); if (!user) return;
  const { student_id, team_id, advisor_id, assigned_tutor_id } = req.body || {};
  if (!student_id) return res.status(400).json({ error: 'student_id required' });
  const student = await db.get("SELECT id, role, team_id FROM users WHERE id=?", [student_id]);
  if (!student || student.role !== 'student') return res.status(404).json({ error: 'Student not found' });

  // Managers may only touch their own team's students, and may only assign
  // advisors/tutors that belong to one of their teams. A tutor-only change
  // comes from the Students page, which covers every student, so it only
  // checks that the tutor is a tutor.
  const tutorOnly = team_id === undefined && advisor_id === undefined;
  if (user.role === 'manager' && tutorOnly) {
    if (assigned_tutor_id) {
      const t = await db.get("SELECT role FROM users WHERE id=?", [assigned_tutor_id]);
      if (!t || t.role !== 'tutor') return res.status(400).json({ error: 'Selected tutor not found' });
    }
  } else if (user.role === 'manager') {
    const myTeams = await managerTeamIds(user.id);
    if (!myTeams.includes(student.team_id)) return res.status(403).json({ error: 'Student is not in your team' });
    for (const [field, val] of [['advisor', advisor_id], ['tutor', assigned_tutor_id]]) {
      if (val) {
        const u = await db.get("SELECT team_id, role FROM users WHERE id=?", [val]);
        if (!u || !myTeams.includes(u.team_id)) return res.status(400).json({ error: `Selected ${field} is not in your team` });
      }
    }
  }

  const sets = []; const vals = [];
  if (team_id !== undefined) { sets.push('team_id=?'); vals.push(team_id || null); }
  if (advisor_id !== undefined) { sets.push('advisor_id=?'); vals.push(advisor_id || null); }
  if (assigned_tutor_id !== undefined) { sets.push('assigned_tutor_id=?'); vals.push(assigned_tutor_id || null); }
  if (!sets.length) return res.status(400).json({ error: 'Nothing to assign' });
  vals.push(student_id);
  await db.run(`UPDATE users SET ${sets.join(',')} WHERE id=?`, vals);
  auditLog(user.id, 'assign_student', 'user', student_id, 'Updated team/advisor/tutor assignment');
  res.json({ message: 'Assignment saved' });
});

// --- Additional faculty: extra tutors for a student beyond the primary one ---
app.get('/api/students/:id/tutors', async (req, res) => {
  const user = await requireRole(req, res, ['tutor','advisor','manager','superadmin']); if (!user) return;
  const id = parseInt(req.params.id);
  res.json(await db.all(
    `SELECT st.id, st.tutor_id, u.name AS tutor_name, u.email AS tutor_email, u.specialization, u.avatar_color, st.created_at
     FROM student_tutors st JOIN users u ON u.id=st.tutor_id WHERE st.student_id=? ORDER BY u.name`, [id]));
});

app.post('/api/student-tutors', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin', 'manager']); if (!user) return;
  const { student_id, tutor_id } = req.body || {};
  if (!student_id || !tutor_id) return res.status(400).json({ error: 'student_id and tutor_id required' });
  const student = await db.get("SELECT id, role, team_id, assigned_tutor_id FROM users WHERE id=?", [student_id]);
  if (!student || student.role !== 'student') return res.status(404).json({ error: 'Student not found' });
  const tutor = await db.get("SELECT id, role, team_id FROM users WHERE id=?", [tutor_id]);
  if (!tutor || tutor.role !== 'tutor') return res.status(404).json({ error: 'Tutor not found' });
  if (student.assigned_tutor_id === tutor.id) return res.status(400).json({ error: 'Already the primary tutor for this student' });
  // Managers may only touch their own team's students and tutors (same rule as /api/assignments).
  if (user.role === 'manager') {
    const myTeams = await managerTeamIds(user.id);
    if (!myTeams.includes(student.team_id)) return res.status(403).json({ error: 'Student is not in your team' });
    if (!myTeams.includes(tutor.team_id)) return res.status(400).json({ error: 'Selected tutor is not in your team' });
  }
  try {
    const r = await db.run("INSERT INTO student_tutors (student_id, tutor_id) VALUES (?,?)", [student_id, tutor_id]);
    auditLog(user.id, 'add_student_tutor', 'user', student_id, `Added additional faculty ${tutor_id}`);
    res.json({ id: r.lastInsertRowid, message: 'Faculty added' });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'This tutor is already assigned to the student' });
    throw err;
  }
});

app.delete('/api/student-tutors', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin', 'manager']); if (!user) return;
  const id = parseInt(req.query.id);
  if (!id) return res.status(400).json({ error: 'ID required' });
  const row = await db.get("SELECT st.id, st.student_id, u.team_id FROM student_tutors st JOIN users u ON u.id=st.student_id WHERE st.id=?", [id]);
  if (!row) return res.status(404).json({ error: 'Not found' });
  if (user.role === 'manager') {
    const myTeams = await managerTeamIds(user.id);
    if (!myTeams.includes(row.team_id)) return res.status(403).json({ error: 'Student is not in your team' });
  }
  await db.run("DELETE FROM student_tutors WHERE id=?", [id]);
  auditLog(user.id, 'remove_student_tutor', 'user', row.student_id, 'Removed additional faculty');
  res.json({ message: 'Faculty removed' });
});

// --- Ratings ---
// Student view: their three people + their current rating of each.
app.get('/api/my-team', async (req, res) => {
  const user = await requireRole(req, res, ['student']); if (!user) return;
  const student = await db.get("SELECT id, team_id, advisor_id, assigned_tutor_id FROM users WHERE id=?", [user.id]);
  const people = await resolveStudentTeam(student);
  const mine = await db.all("SELECT ratee_id, stars, comment FROM ratings WHERE student_id=?", [user.id]);
  const byId = Object.fromEntries(mine.map((r) => [r.ratee_id, { stars: r.stars, comment: r.comment }]));
  const attach = (p) => (p ? { ...p, my_rating: byId[p.id] || null } : null);
  res.json({ manager: attach(people.manager), advisor: attach(people.advisor), tutor: attach(people.tutor) });
});

// Student submits/updates a rating (re-ratable; one live row per pair).
app.post('/api/ratings', async (req, res) => {
  const user = await requireRole(req, res, ['student']); if (!user) return;
  const { ratee_id, ratee_role, stars, comment } = req.body || {};
  const s = parseInt(stars);
  if (!ratee_id || !(s >= 1 && s <= 5)) return res.status(400).json({ error: 'ratee_id and stars (1-5) required' });
  // Only allow rating one of the student's resolved manager/advisor/tutor.
  const student = await db.get("SELECT id, team_id, advisor_id, assigned_tutor_id FROM users WHERE id=?", [user.id]);
  const people = await resolveStudentTeam(student);
  const allowedIds = [people.manager, people.advisor, people.tutor].filter(Boolean).map((p) => p.id);
  if (!allowedIds.includes(ratee_id)) return res.status(403).json({ error: 'You can only rate your assigned manager, advisor or tutor' });
  const role = ['manager', 'advisor', 'tutor'].includes(ratee_role) ? ratee_role : '';
  await db.run(
    `INSERT INTO ratings (student_id, ratee_id, ratee_role, stars, comment) VALUES (?,?,?,?,?)
     ON DUPLICATE KEY UPDATE stars=VALUES(stars), comment=VALUES(comment), ratee_role=VALUES(ratee_role)`,
    [user.id, ratee_id, role, s, comment || '']
  );
  auditLog(user.id, 'submit_rating', 'user', ratee_id, `${s}★`);
  res.json({ message: 'Rating saved' });
});

// Aggregated ratings — superadmin sees all; manager sees their team's people.
app.get('/api/ratings', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin', 'manager']); if (!user) return;
  let scope = '';
  let params = [];
  if (user.role === 'manager') {
    const myTeams = await managerTeamIds(user.id);
    const tids = myTeams.length ? myTeams : [0];
    const inClause = tids.map(() => '?').join(',');
    // The manager themself + advisors/tutors in their teams.
    scope = `AND (u.id=? OR u.team_id IN (${inClause}))`;
    params = [user.id, ...tids];
  }
  const rows = await db.all(
    `SELECT u.id, u.name, u.role, u.avatar_color,
        ROUND(AVG(r.stars),2) as avg_stars, COUNT(r.id) as rating_count
     FROM ratings r JOIN users u ON u.id=r.ratee_id
     WHERE 1=1 ${scope}
     GROUP BY u.id ORDER BY avg_stars DESC`, params);
  // Per-person detail (each student's rating).
  const detail = await db.all(
    `SELECT r.ratee_id, r.stars, r.comment, r.updated_at, s.name as student_name
     FROM ratings r JOIN users u ON u.id=r.ratee_id JOIN users s ON s.id=r.student_id
     WHERE 1=1 ${scope} ORDER BY r.updated_at DESC`, params);
  res.json({ people: rows, detail });
});

// ============================================================
// Database export / import (MySQL)
// ============================================================
// Render a value as a SQL literal for the dump.
function sqlLiteral(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'bigint') return v.toString();
  if (Buffer.isBuffer(v)) return `X'${v.toString('hex')}'`;
  return `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

// Export as a plain-text .sql dump (schema + INSERT statements), MySQL dialect.
app.get('/api/export-sql', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  res.setHeader('Content-Type', 'application/sql; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="tijuspro-backup-${stamp}.sql"`);
  try {
    res.write('SET FOREIGN_KEY_CHECKS=0;\n');
    const tables = (await db.all(
      "SELECT table_name AS t FROM information_schema.tables WHERE table_schema=DATABASE() AND table_type='BASE TABLE'"
    )).map((r) => r.t);
    for (const t of tables) {
      const created = await db.get(`SHOW CREATE TABLE \`${t}\``);
      const createSql = created['Create Table'] || created['CREATE TABLE'];
      res.write(`DROP TABLE IF EXISTS \`${t}\`;\n${createSql};\n`);
      const rows = await db.all(`SELECT * FROM \`${t}\``);
      for (const row of rows) {
        const cols = Object.keys(row);
        const colList = cols.map((c) => `\`${c}\``).join(', ');
        const vals = cols.map((c) => sqlLiteral(row[c])).join(', ');
        res.write(`INSERT INTO \`${t}\` (${colList}) VALUES (${vals});\n`);
      }
    }
    res.write('SET FOREIGN_KEY_CHECKS=1;\n');
    auditLog(user.id, 'export_sql', 'app_settings', 1, 'Exported database as SQL');
    res.end();
  } catch (err) {
    if (!res.headersSent) res.status(500).json({ error: 'Failed to generate SQL dump' });
    else res.end(`\n-- ERROR: ${err.message}\n`);
  }
});

// Import a database from a .sql dump (executes it). Superadmin only.
// NOTE: there is no automatic backup — take a dump (Export SQL) first.
app.post('/api/import-db', upload.single('database'), async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']);
  if (!user) { if (req.file) { try { fs.unlinkSync(req.file.path); } catch {} } return; }
  if (!req.file) return res.status(400).json({ error: 'No file uploaded (field "database")' });

  const tmpPath = req.file.path;
  const cleanup = () => { try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {} };

  try {
    const sql = fs.readFileSync(tmpPath, 'utf8');
    if (!sql.trim()) throw new Error('the uploaded file is empty');
    if (sql.includes(' ')) throw new Error('this looks like a binary file — upload a .sql dump');
    await db.exec(sql);
    const hasUsers = await db.get("SELECT 1 FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name='users'");
    if (!hasUsers) throw new Error('the SQL dump produced no "users" table');
    // Make sure migrations/seeds are applied so older dumps come up to date.
    await db.initSchema();
    auditLog(user.id, 'import_db', 'app_settings', 1, `Imported database from ${req.file.originalname}`);
    cleanup();
    res.json({ message: 'Database imported successfully. Existing accounts were replaced — you may need to log in again.' });
  } catch (err) {
    cleanup();
    res.status(400).json({ error: `Import failed: ${err.message}` });
  }
});

// ============================================================
// LiveKit (large webinar sessions)
// ============================================================
const PUBLISHER_ROLES = ['tutor', 'advisor', 'manager', 'superadmin'];

// Shared access check: can this user be in this session at all?
async function canAccessSession(user, sessionId) {
  const sess = await db.get("SELECT s.*, c.name as course_name FROM sessions s JOIN courses c ON c.id=s.course_id WHERE s.session_id=?", [sessionId]);
  if (!sess) return { ok: false, status: 404, error: 'Session not found' };
  const isTestCall = await db.get("SELECT 1 FROM courses WHERE id=? AND name='__test_call__'", [sess.course_id]);
  if (!isTestCall && user.role === 'student') {
    const enrolled = await db.get("SELECT 1 FROM enrollments WHERE student_id=? AND course_id=?", [user.id, sess.course_id]);
    // A student who booked this session (1-on-1 slot) gets in without enrollment.
    const booked = enrolled ? null : await db.get("SELECT 1 FROM availability_slots WHERE session_id=? AND booked_by=?", [sessionId, user.id]);
    if (!enrolled && !booked) return { ok: false, status: 403, error: 'Not enrolled' };
  }
  return { ok: true, sess };
}

// Issue a LiveKit access token for a session.
app.get('/api/livekit/token', async (req, res) => {
  const user = await requireAuth(req, res); if (!user) return;
  if (!livekitConfigured()) return res.status(503).json({ error: 'LiveKit not configured on the server' });
  const sessionId = parseInt(req.query.session_id);
  if (!sessionId) return res.status(400).json({ error: 'Session ID required' });
  const access = await canAccessSession(user, sessionId);
  if (!access.ok) return res.status(access.status).json({ error: access.error });

  const isHost = PUBLISHER_ROLES.includes(user.role);
  // Waiting room: a student gets no token until a host admits them. Test calls
  // skip it. `fresh=1` marks a new join attempt, which lets a student who was
  // declined earlier knock again; the waiting screen's polls leave it off.
  if (!isHost && access.sess.course_name !== '__test_call__') {
    const row = await db.get("SELECT status FROM session_lobby WHERE session_id=? AND user_id=?", [sessionId, user.id]);
    const fresh = req.query.fresh === '1';
    if (!row || (fresh && row.status === 'denied')) {
      await db.run(
        `INSERT INTO session_lobby (session_id,user_id,name,status,requested_at) VALUES (?,?,?,'waiting',?)
         ON DUPLICATE KEY UPDATE status='waiting', name=VALUES(name), requested_at=VALUES(requested_at), decided_at=NULL, decided_by=NULL`,
        [sessionId, user.id, user.name || '', nowStr()]
      );
      return res.json({ lobby: 'waiting' });
    }
    if (row.status !== 'admitted') return res.json({ lobby: row.status });
  }
  const canPublish = true;
  try {
    const { AccessToken, RoomServiceClient } = await getLiveKit();
    try {
      const svc = new RoomServiceClient(livekitHttpUrl(), livekit.apiKey, livekit.apiSecret);
      await svc.createRoom({ name: livekitRoomName(sessionId), emptyTimeout: 8 * 60 });
    } catch { /* room already exists */ }
    const at = new AccessToken(livekit.apiKey, livekit.apiSecret, {
      identity: String(user.id),
      name: user.name,
      metadata: JSON.stringify({ role: user.role, name: user.name }),
    });
    at.addGrant({
      roomJoin: true,
      room: livekitRoomName(sessionId),
      canPublish,
      canSubscribe: true,
      canPublishData: true,         // raise-hand / chat signalling
      roomAdmin: isHost,
    });
    const token = await at.toJwt();
    res.json({ url: livekit.url, token, can_publish: canPublish, identity: String(user.id), room: livekitRoomName(sessionId) });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to mint LiveKit token' });
  }
});

// Waiting room, host side. Tutors may only manage their own sessions.
async function lobbyHost(req, res, sessionId) {
  const user = await requireRole(req, res, PUBLISHER_ROLES); if (!user) return null;
  if (!sessionId) { res.status(400).json({ error: 'session_id required' }); return null; }
  const sess = await db.get("SELECT tutor_id FROM sessions WHERE session_id=?", [sessionId]);
  if (!sess) { res.status(404).json({ error: 'Session not found' }); return null; }
  if (user.role === 'tutor' && sess.tutor_id !== user.id) { res.status(403).json({ error: 'Not your session' }); return null; }
  return user;
}

app.get('/api/livekit/lobby', async (req, res) => {
  const sessionId = parseInt(req.query.session_id);
  const user = await lobbyHost(req, res, sessionId); if (!user) return;
  const rows = await db.all(
    "SELECT user_id, name, requested_at FROM session_lobby WHERE session_id=? AND status='waiting' ORDER BY requested_at, id",
    [sessionId]
  );
  res.json(rows);
});

// Admit or decline one waiting student, or every waiting student with user_id 'all'.
app.post('/api/livekit/lobby/decide', async (req, res) => {
  const sessionId = parseInt(req.body?.session_id);
  const user = await lobbyHost(req, res, sessionId); if (!user) return;
  const { user_id, admit } = req.body;
  if (user_id === undefined || user_id === null || user_id === '') return res.status(400).json({ error: 'user_id required' });
  const status = admit ? 'admitted' : 'denied';
  const all = user_id === 'all';
  const r = await db.run(
    `UPDATE session_lobby SET status=?, decided_at=?, decided_by=? WHERE session_id=? AND status='waiting'${all ? '' : ' AND user_id=?'}`,
    all ? [status, nowStr(), user.id, sessionId] : [status, nowStr(), user.id, sessionId, parseInt(user_id)]
  );
  auditLog(user.id, admit ? 'lobby_admit' : 'lobby_deny', 'session', sessionId, all ? 'all waiting' : `user ${user_id}`);
  res.json({ message: admit ? 'Admitted' : 'Declined', count: r.changes || 0 });
});

// Promote/demote a participant (tutor → student stage access).
app.post('/api/livekit/update-permission', async (req, res) => {
  const user = await requireRole(req, res, PUBLISHER_ROLES); if (!user) return;
  if (!livekitConfigured()) return res.status(503).json({ error: 'LiveKit not configured on the server' });
  const { session_id, identity, can_publish } = req.body;
  if (!session_id || !identity) return res.status(400).json({ error: 'session_id and identity required' });
  const sess = await db.get("SELECT tutor_id FROM sessions WHERE session_id=?", [session_id]);
  if (!sess) return res.status(404).json({ error: 'Session not found' });
  if (user.role === 'tutor' && sess.tutor_id !== user.id) {
    return res.status(403).json({ error: 'Not your session' });
  }
  try {
    const { RoomServiceClient } = await getLiveKit();
    const svc = new RoomServiceClient(livekitHttpUrl(), livekit.apiKey, livekit.apiSecret);
    await svc.updateParticipant(livekitRoomName(session_id), String(identity), undefined, {
      canPublish: !!can_publish,
      canSubscribe: true,
      canPublishData: true,
    });
    res.json({ message: can_publish ? 'Promoted to stage' : 'Removed from stage', identity: String(identity), can_publish: !!can_publish });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to update participant' });
  }
});

// Force-mute a participant's microphone. LiveKit deliberately does not allow
// the server to switch someone's mic back ON — that is the participant's own
// choice — so hosts mute here and ask over the data channel for an unmute.
app.post('/api/livekit/mute-participant', async (req, res) => {
  const user = await requireRole(req, res, PUBLISHER_ROLES); if (!user) return;
  if (!livekitConfigured()) return res.status(503).json({ error: 'LiveKit not configured on the server' });
  const { session_id, identity } = req.body;
  if (!session_id || !identity) return res.status(400).json({ error: 'session_id and identity required' });
  const sess = await db.get("SELECT tutor_id FROM sessions WHERE session_id=?", [session_id]);
  if (!sess) return res.status(404).json({ error: 'Session not found' });
  if (user.role === 'tutor' && sess.tutor_id !== user.id) {
    return res.status(403).json({ error: 'Not your session' });
  }
  try {
    const { RoomServiceClient } = await getLiveKit();
    const svc = new RoomServiceClient(livekitHttpUrl(), livekit.apiKey, livekit.apiSecret);
    const room = livekitRoomName(session_id);
    const p = await svc.getParticipant(room, String(identity));
    // TrackSource.MICROPHONE is 2; fall back to the AUDIO track type (0) when
    // the source is unset, and leave screen-share audio alone.
    const isMic = (t) => t.source === 2 || t.source === 'MICROPHONE'
      || ((t.source === 0 || t.source === undefined) && (t.type === 0 || t.type === 'AUDIO'));
    const audio = (p.tracks || []).filter(isMic);
    if (!audio.length) return res.json({ message: 'Participant has no live microphone', identity: String(identity), muted: true });
    for (const t of audio) await svc.mutePublishedTrack(room, String(identity), t.sid, true);
    auditLog(user.id, 'mute_participant', 'session', session_id, `Muted ${identity}`);
    res.json({ message: 'Participant muted', identity: String(identity), muted: true });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to mute participant' });
  }
});

// Live LiveKit connection status — verifies the active credentials by hitting
// the server (listRooms). Feeds the "existing connection" panel in Settings.
app.get('/api/livekit/status', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const base = {
    configured: livekitConfigured(),
    source: livekit.source,
    url: livekit.url || '',
    api_key: livekit.apiKey || '',
    has_secret: !!livekit.apiSecret,
  };
  if (!livekitConfigured()) return res.json({ ...base, connected: false });
  try {
    const { RoomServiceClient } = await getLiveKit();
    const svc = new RoomServiceClient(livekitHttpUrl(), livekit.apiKey, livekit.apiSecret);
    const rooms = await svc.listRooms();
    res.json({ ...base, connected: true, active_rooms: Array.isArray(rooms) ? rooms.length : 0 });
  } catch (err) {
    res.json({ ...base, connected: false, error: err.message || 'Could not reach LiveKit server' });
  }
});

// Remove the LiveKit server stored in the DB, reverting to the .env credentials
// (or none). Does not touch env vars.
app.delete('/api/livekit/server', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  await db.run("UPDATE app_settings SET livekit_url='', livekit_api_key='', livekit_api_secret='' WHERE id=1");
  await loadLivekitCreds();
  // If LiveKit was the active provider but is no longer configured, fall back to
  // WebRTC so live sessions keep working.
  if (!livekitConfigured()) {
    const cur = await db.get("SELECT video_provider FROM app_settings WHERE id=1");
    if (cur && cur.video_provider === 'livekit') {
      await db.run("UPDATE app_settings SET video_provider='webrtc' WHERE id=1");
    }
  }
  auditLog(user.id, 'remove_livekit_server', 'app_settings', 1);
  res.json({ message: 'Stored LiveKit server removed', livekit_source: livekit.source, livekit_configured: livekitConfigured() });
});

// Estimated video data transfer, derived from our own attendance logs.
const EST_MBPS_PER_PARTICIPANT = 2;            // ~2 Mbps up+down combined, typical
const EST_MB_PER_MINUTE = (EST_MBPS_PER_PARTICIPANT / 8) * 60; // = 15 MB/min
app.get('/api/livekit/usage', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  // Participant-minutes, computed in JS over the attendance logs (closed logs
  // use leave_time; ongoing ones count up to now).
  const logs = await db.all("SELECT session_id, join_time, leave_time FROM attendance_logs");
  // A superadmin reset sets a baseline; attendance that began before it no
  // longer counts toward either window. The logs themselves are untouched.
  const resetAt = (await db.get("SELECT livekit_usage_reset_at AS r FROM app_settings WHERE id=1"))?.r || null;
  const resetTs = parseTs(resetAt);
  const now = new Date();
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const windowStats = (since) => {
    const sessions = new Set();
    let participants = 0, minutes = 0;
    for (const l of logs) {
      const jt = new Date(l.join_time);
      if (!(jt >= since)) continue;
      if (resetTs !== null && !(parseTs(l.join_time) >= resetTs)) continue;
      participants++;
      sessions.add(l.session_id);
      const end = l.leave_time ? new Date(l.leave_time) : now;
      const m = (end - jt) / 60000;
      if (Number.isFinite(m) && m > 0) minutes += m;
    }
    return { sessions: sessions.size, participants, minutes };
  };
  const shape = (s) => {
    const minutes = Math.max(0, Math.round(s.minutes));
    return {
      sessions: s.sessions,
      participants: s.participants,
      minutes,
      est_gb: +(minutes * EST_MB_PER_MINUTE / 1024).toFixed(2),
    };
  };
  res.json({
    configured: livekitConfigured(),
    assumed_mbps: EST_MBPS_PER_PARTICIPANT,
    reset_at: resetAt,
    today: shape(windowStats(startOfDay)),
    month: shape(windowStats(startOfMonth)),
  });
});

// Zero the data-transfer estimate from now on. Only moves the baseline —
// attendance logs feed payroll and are never deleted here.
app.post('/api/livekit/usage/reset', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const resetAt = nowStr();
  await db.run("UPDATE app_settings SET livekit_usage_reset_at=? WHERE id=1", [resetAt]);
  auditLog(user.id, 'reset_livekit_usage', 'app_settings', 1);
  res.json({ message: 'Usage estimate reset', reset_at: resetAt });
});

// ============================================================
// SMTP Settings
// ============================================================
app.get('/api/smtp-settings', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const smtp = await db.get("SELECT host, port, `user`, pass, from_email, provider, resend_api_key, resend_monthly_cap, resend_quota_used, resend_quota_at, gmail_user, gmail_app_password FROM smtp_settings WHERE id=1");
  res.json(smtp || { host: '', port: 587, user: '', pass: '', from_email: '', provider: 'smtp', resend_api_key: '', resend_monthly_cap: 0, resend_quota_used: '', resend_quota_at: null, gmail_user: '', gmail_app_password: '' });
});

app.post('/api/smtp-settings', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const { host, port, user: smtpUser, pass, from_email, provider, resend_api_key, resend_monthly_cap, gmail_user, gmail_app_password } = req.body;
  // Note: resend_quota_used/resend_quota_at are written only by sendEmail (from
  // Resend's response header) and deliberately left out here so saving settings
  // never clobbers the cached usage figure.
  await db.run(`INSERT INTO smtp_settings (id, host, port, \`user\`, pass, from_email, provider, resend_api_key, resend_monthly_cap, gmail_user, gmail_app_password) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE host=VALUES(host), port=VALUES(port), \`user\`=VALUES(\`user\`), pass=VALUES(pass), from_email=VALUES(from_email), provider=VALUES(provider), resend_api_key=VALUES(resend_api_key), resend_monthly_cap=VALUES(resend_monthly_cap), gmail_user=VALUES(gmail_user), gmail_app_password=VALUES(gmail_app_password)`,
    [host || '', port || 587, smtpUser || '', pass || '', from_email || '', provider || 'smtp', resend_api_key || '', parseInt(resend_monthly_cap) || 0, String(gmail_user || '').trim(), String(gmail_app_password || '').replace(/\s+/g, '')]);
  auditLog(user.id, 'update_smtp_settings', 'settings', 1);
  res.json({ message: 'SMTP settings saved' });
});

app.post('/api/smtp-test', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin']); if (!user) return;
  const { to } = req.body;
  if (!to) return res.status(400).json({ error: 'Recipient email required' });
  const result = await sendEmail(to, 'Test Email - Tiju\'s Academy',
    '<h2>SMTP Test</h2><p>If you received this email, your SMTP configuration is working correctly.</p><p>— Tiju\'s Academy LMS</p>');
  if (result.sent) {
    res.json({ message: `Test email sent to ${to}` });
  } else {
    res.status(400).json({ error: `Failed to send: ${result.reason}` });
  }
});

// Password reset
app.post('/api/request-password-reset', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'Email required' });
  const u = await db.get("SELECT id, name FROM users WHERE email=?", [email]);
  if (!u) return res.json({ message: 'If the email exists, a reset link has been sent' });
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + 3600000).toISOString();
  await db.run("INSERT INTO password_resets (user_id,token,expires_at) VALUES (?,?,?)", [u.id, token, expires]);
  const resetUrl = `${req.protocol}://${req.get('host')}/reset-password?token=${token}`;
  const emailResult = await sendEmail(email, "Password Reset - Tiju's Academy",
    `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px">
      <h2 style="color:#4F46E5">Password Reset</h2>
      <p>Hello <strong>${u.name}</strong>,</p>
      <p>We received a request to reset your password. Click the button below to set a new password:</p>
      <p><a href="${resetUrl}" style="display:inline-block;padding:12px 24px;background:#4F46E5;color:#fff;text-decoration:none;border-radius:6px">Reset Password</a></p>
      <p style="color:#888;font-size:14px">This link expires in 1 hour. If you didn't request this, you can ignore this email.</p>
      <hr style="border:none;border-top:1px solid #eee;margin:20px 0"/>
      <p style="color:#aaa;font-size:12px">Tiju's Academy LMS</p>
    </div>`
  );
  const response = { message: 'If the email exists, a reset link has been sent' };
  if (!emailResult.sent) {
    response.dev_token = token;
    response.dev_note = 'SMTP not configured — use this token directly';
  }
  res.json(response);
});

app.post('/api/reset-password', async (req, res) => {
  const { token, password } = req.body;
  if (!token || !password) return res.status(400).json({ error: 'Token and password required' });
  if (password.length < 6) return res.status(400).json({ error: 'Min 6 characters' });
  const reset = await db.get("SELECT * FROM password_resets WHERE token=? AND used=0 AND expires_at>?", [token, nowStr()]);
  if (!reset) return res.status(400).json({ error: 'Invalid or expired token' });
  await db.run("UPDATE users SET password_hash=?,must_change_password=0 WHERE id=?", [bcrypt.hashSync(password, 10), reset.user_id]);
  await db.run("UPDATE password_resets SET used=1 WHERE id=?", [reset.id]);
  // Sign out every existing session — the reason for a reset is often a leak.
  await revokeUserSessions(reset.user_id);
  auditLog(reset.user_id, 'password_reset', 'user', reset.user_id);
  res.json({ message: 'Password reset successfully' });
});

// Upload recording
app.post('/api/upload-recording', upload.single('recording'), async (req, res) => {
  const user = await requireRole(req, res, ['tutor','superadmin']); if (!user) return;
  const sessionId = parseInt(req.body.session_id);
  if (!sessionId || !req.file) return res.status(400).json({ error: 'Session ID and file required' });
  // Reject empty captures — they'd create an unplayable record that just shows
  // up as "Missing"/0 bytes in the recordings list.
  if (!req.file.size) {
    try { fs.unlinkSync(req.file.path); } catch { /* temp already gone */ }
    return res.status(400).json({ error: 'Recording was empty (0 bytes) and was not saved.' });
  }
  const ext = path.extname(req.file.originalname) || '.webm';
  const filename = `recording-${sessionId}-${Date.now()}${ext}`;
  const dest = path.join(UPLOAD_DIR, filename);
  fs.renameSync(req.file.path, dest);
  const r = await db.run("INSERT INTO meeting_records (session_id,file_path,playback_url) VALUES (?,?,?)", [sessionId, dest, `/uploads/recordings/${filename}`]);
  auditLog(user.id, 'upload_recording', 'meeting_record', r.lastInsertRowid);
  console.log(`[recording] saved ${filename} (${(req.file.size / 1048576).toFixed(1)} MB) for session ${sessionId}`);
  res.status(201).json({ message: 'Uploaded', playback_url: `/uploads/recordings/${filename}` });
});

// ============================================================
// Tutor applications — public /register form + superadmin review
// ============================================================
const APPLICATION_SOURCES = ['indeed_naukri', 'linkedin', 'social_media', 'walk_in', 'referral', 'other'];
const APPLICATION_STATUSES = ['new', 'shortlisted', 'rejected', 'hired'];
const EDUCATION_FIELDS = ['qualification', 'institution', 'year', 'score'];
const REFERENCE_FIELDS = ['name', 'designation', 'company', 'email', 'phone'];
// Required on the /register form. A tutor's own profile counts as complete once
// these (plus job source and one qualification) are filled in.
const APPLICATION_REQUIRED = [
  ['full_name', 'Full name'], ['phone', 'Contact number'], ['email', 'Email'],
  ['emergency_name', 'Emergency contact name'], ['emergency_phone', 'Emergency contact number'],
  ['permanent_address', 'Permanent address'], ['current_address', 'Current address'],
  ['reason', 'Reason for applying'], ['motivation', 'Motivation'],
  ['signature', 'Signature'],
];

// ============================================================
// Support requests from the login page's "Support" button, emailed to tech
// support with the sender as reply-to. No account needed.
// ============================================================
const SUPPORT_EMAIL = 'techsupport@tijusacademy.com';
const supportRateLimited = makeRateLimiter(5, 60 * 60 * 1000);
const escapeHtml = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

app.post('/api/public/support', async (req, res) => {
  const b = req.body || {};
  // Honeypot: a hidden field real visitors never fill. Report success so bots
  // don't learn to skip it.
  if (b.website) return res.json({ message: 'Request sent' });
  if (supportRateLimited(req).limited) return res.status(429).json({ error: 'Too many requests from this connection. Please try again later.' });

  const str = (k, max) => String(b[k] ?? '').trim().slice(0, max);
  const name = str('name', 120);
  const email = str('email', 255);
  const subject = str('subject', 150).replace(/[\r\n]+/g, ' ');
  const description = str('description', 5000);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Please enter a valid email so we can reply' });
  if (!subject || !description) return res.status(400).json({ error: 'Subject and description are required' });

  const row = (label, value) => `<tr><td style="padding:6px 10px;color:#888">${label}</td><td style="padding:6px 10px;font-weight:600">${escapeHtml(value)}</td></tr>`;
  const html = `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px">
      <h2 style="color:#2E2B70;margin-bottom:4px">Support request</h2>
      <p style="color:#555;margin-top:0">Sent from the Tijus SmS login page.</p>
      <table style="border-collapse:collapse;width:100%;margin:16px 0">
        ${row('Name', name || 'Not given')}
        ${row('Email', email)}
        ${row('Subject', subject)}
      </table>
      <div style="white-space:pre-wrap;line-height:1.5;padding:12px 14px;background:#F5F4FA;border-radius:8px;color:#1B1935">${escapeHtml(description)}</div>
      <p style="color:#888;font-size:13px">Reply to this email to answer ${escapeHtml(name || email)} directly.</p>
    </div>`;
  const result = await sendEmail(SUPPORT_EMAIL, `[Support] ${subject}`, html, { replyTo: email });
  if (!result.sent) return res.status(UPSTREAM_FAILED).json({ error: `Could not send your message right now. Please email ${SUPPORT_EMAIL} directly.` });
  res.json({ message: 'Request sent' });
});

// Throttle for the unauthenticated submit endpoint: 5 applications per hour.
const applicationRateLimited = makeRateLimiter(5, 60 * 60 * 1000);

function removeApplicationFiles(files) {
  for (const list of Object.values(files || {})) {
    for (const f of list) { try { fs.unlinkSync(f.path); } catch {} }
  }
}

// Parse an array of row objects (or its JSON, from a multipart form), keeping
// only the known string fields, dropping blank rows and capping the row count.
function parseApplicationRows(raw, fields, maxRows) {
  let rows = raw;
  if (typeof raw === 'string' || raw == null) {
    try { rows = JSON.parse(raw || '[]'); } catch { return []; }
  }
  if (!Array.isArray(rows)) return [];
  return rows.slice(0, maxRows).map((r) => {
    const out = {};
    for (const f of fields) out[f] = String((r && r[f]) ?? '').trim().slice(0, 160);
    return out;
  }).filter((r) => fields.some((f) => r[f]));
}

app.post('/api/public/tutor-applications', (req, res) => {
  const { limited, key } = applicationRateLimited(req);
  if (limited) return res.status(429).json({ error: 'Too many applications from this connection. Please try again later.' });

  applicationUpload(req, res, async (err) => {
    const files = req.files || {};
    const fail = (status, error) => { removeApplicationFiles(files); res.status(status).json({ error }); };
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') return fail(400, 'Each file must be 5 MB or smaller');
      return fail(400, err.message || 'Upload failed');
    }
    if (req.fileValidationError) return fail(400, req.fileValidationError);

    const b = req.body || {};
    // Honeypot: a hidden field real visitors never fill. Report success so
    // bots don't learn to skip it.
    if (b.website) { removeApplicationFiles(files); return res.json({ message: 'Application received' }); }

    const str = (k, max = 160) => String(b[k] ?? '').trim().slice(0, max);
    const text = (k) => str(k, 4000);
    const a = {
      position: str('position') || 'Tutor',
      full_name: str('full_name'),
      phone: str('phone', 80),
      email: str('email', 255).toLowerCase(),
      blood_group: str('blood_group', 10),
      emergency_name: str('emergency_name'),
      emergency_phone: str('emergency_phone', 80),
      emergency_relationship: str('emergency_relationship', 80),
      job_source: str('job_source', 40),
      job_source_detail: str('job_source_detail'),
      permanent_address: text('permanent_address'),
      current_address: text('current_address'),
      reason: text('reason'),
      motivation: text('motivation'),
      total_experience: str('total_experience', 40),
      current_employer: str('current_employer'),
      current_designation: str('current_designation'),
      current_ctc: str('current_ctc', 60),
      expected_ctc: str('expected_ctc', 60),
      notice_period: str('notice_period', 60),
      job_description: text('job_description'),
      signature: str('signature'),
      place: str('place', 120),
    };
    const education = parseApplicationRows(b.education, EDUCATION_FIELDS, 8);
    const references = parseApplicationRows(b.references, REFERENCE_FIELDS, 5);

    const missing = APPLICATION_REQUIRED.filter(([k]) => !a[k]).map(([, label]) => label);
    if (missing.length) return fail(400, `Please fill in: ${missing.join(', ')}`);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a.email)) return fail(400, 'Please enter a valid email address');
    if (!APPLICATION_SOURCES.includes(a.job_source)) return fail(400, 'Please tell us where you heard about this job');
    if ((a.job_source === 'referral' || a.job_source === 'other') && !a.job_source_detail) {
      return fail(400, a.job_source === 'referral' ? "Please enter the referring employee's name" : 'Please specify where you heard about this job');
    }
    if (!education.length) return fail(400, 'Please add at least one education qualification');
    if (b.declaration !== 'true') return fail(400, 'Please accept the declaration');

    try {
      const photo = files.photo?.[0]?.filename || '';
      const resume = files.resume?.[0]?.filename || '';
      const r = await db.run(
        `INSERT INTO tutor_applications (position, full_name, phone, email, blood_group, emergency_name, emergency_phone,
          emergency_relationship, job_source, job_source_detail, permanent_address, current_address, reason, motivation,
          education, total_experience, current_employer, current_designation, current_ctc, expected_ctc, notice_period,
          job_description, references_json, signature, place, photo_path, resume_path, ip_address)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [a.position, a.full_name, a.phone, a.email, a.blood_group, a.emergency_name, a.emergency_phone,
          a.emergency_relationship, a.job_source, a.job_source_detail, a.permanent_address, a.current_address, a.reason, a.motivation,
          JSON.stringify(education), a.total_experience, a.current_employer, a.current_designation, a.current_ctc, a.expected_ctc, a.notice_period,
          a.job_description, JSON.stringify(references), a.signature, a.place, photo, resume, key.slice(0, 64)]
      );
      res.json({ message: 'Application received', id: r.lastInsertRowid });
    } catch (e) {
      console.error('[applications] insert failed:', e.message);
      fail(500, 'Could not save your application. Please try again.');
    }
  });
});

app.get('/api/tutor-applications', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin', 'manager']); if (!user) return;
  const rows = await db.all("SELECT * FROM tutor_applications ORDER BY created_at DESC, id DESC");
  res.json(rows.map(({ references_json, ip_address, photo_path, resume_path, education, ...r }) => ({
    ...r,
    education: parseJsonArray(education),
    references: parseJsonArray(references_json),
    has_photo: !!photo_path,
    has_resume: !!resume_path,
  })));
});

// Stream an application's photo or CV (kind "photo" | "resume"). These files sit
// outside the static /uploads mount on purpose; callers check who may see them.
function sendApplicationFile(res, row, kind) {
  const col = { photo: 'photo_path', resume: 'resume_path' }[kind];
  if (!col) return res.status(404).json({ error: 'Not found' });
  if (!row || !row[col]) return res.status(404).json({ error: 'No file' });
  const abs = path.join(APPLICATIONS_DIR, path.basename(row[col]));
  const ext = path.extname(abs).toLowerCase();
  const mime = Object.hasOwn(APPLICATION_FILE_TYPES[kind], APPLICATION_EXT_TYPES[ext]) ? APPLICATION_EXT_TYPES[ext] : null;
  if (!mime) return res.status(404).json({ error: 'Not found' });
  if (!fs.existsSync(abs)) return res.status(404).json({ error: 'File missing on server' });
  const base = row.full_name.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 60) || 'applicant';
  // Only images and PDFs render inline; Word files download. The type comes
  // from the server-chosen extension (plus nosniff), never from the upload.
  const disposition = mime.startsWith('image/') || mime === 'application/pdf' ? 'inline' : 'attachment';
  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Disposition', `${disposition}; filename="${base}_${kind}${ext}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.sendFile(abs, { headers: { 'Content-Type': mime } });
}

// An applicant's photo or CV, for the admin (Tutor Management).
app.get('/api/tutor-applications/:id/file/:kind', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin', 'manager']); if (!user) return;
  const row = await db.get("SELECT full_name, photo_path, resume_path FROM tutor_applications WHERE id=?", [req.params.id]);
  sendApplicationFile(res, row, req.params.kind);
});

// Applicant details an admin may correct, with the same length caps as the
// public form.
const APPLICATION_EDITABLE = {
  position: 160, full_name: 160, phone: 80, email: 255, blood_group: 10,
  emergency_name: 160, emergency_phone: 80, emergency_relationship: 80,
  permanent_address: 4000, current_address: 4000, reason: 4000, motivation: 4000,
  total_experience: 40, current_employer: 160, current_designation: 160,
  current_ctc: 60, expected_ctc: 60, notice_period: 60, job_description: 4000, place: 120,
};

app.put('/api/tutor-applications/:id', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin', 'manager']); if (!user) return;
  const { status, admin_notes } = req.body || {};
  if (status !== undefined && !APPLICATION_STATUSES.includes(status)) return res.status(400).json({ error: 'Invalid status' });
  const row = await db.get("SELECT id, full_name, status FROM tutor_applications WHERE id=?", [req.params.id]);
  if (!row) return res.status(404).json({ error: 'Application not found' });

  // Edited applicant details (Edit in the application popup).
  const sets = []; const vals = []; const changed = [];
  for (const [k, max] of Object.entries(APPLICATION_EDITABLE)) {
    if (req.body?.[k] === undefined) continue;
    let v = String(req.body[k] ?? '').trim().slice(0, max);
    if (k === 'email') v = v.toLowerCase();
    sets.push(`${k}=?`); vals.push(v); changed.push(k);
  }
  if (changed.includes('full_name') && !vals[changed.indexOf('full_name')]) return res.status(400).json({ error: 'Full name is required' });
  if (changed.includes('email') && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(vals[changed.indexOf('email')])) return res.status(400).json({ error: 'Please enter a valid email address' });
  if (changed.includes('phone') && !vals[changed.indexOf('phone')]) return res.status(400).json({ error: 'Contact number is required' });

  if (status !== undefined) { sets.push('status=?'); vals.push(status); }
  if (admin_notes !== undefined) { sets.push('admin_notes=?'); vals.push(String(admin_notes).slice(0, 4000)); }
  if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
  await db.run(`UPDATE tutor_applications SET ${sets.join(', ')} WHERE id=?`, [...vals, row.id]);

  if (status && status !== row.status) await auditLog(user.id, 'update_tutor_application', 'tutor_application', row.id, `${row.full_name}: ${row.status} → ${status}`);
  if (changed.length) await auditLog(user.id, 'edit_tutor_application', 'tutor_application', row.id, `${row.full_name}: ${changed.join(', ')}`);
  res.json({ message: 'Application updated' });
});

// Add or replace an application's photo and/or CV (fields "photo", "resume"),
// with the same type and 5 MB checks as the public form. `getRow` resolves the
// application once the upload has passed those checks; the old file is
// deleted once the new one is saved.
function uploadApplicationFiles(req, res, getRow, actorId, auditAction) {
  applicationUpload(req, res, async (err) => {
    const files = req.files || {};
    const fail = (status, error) => { removeApplicationFiles(files); res.status(status).json({ error }); };
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') return fail(400, 'Each file must be 5 MB or smaller');
      return fail(400, err.message || 'Upload failed');
    }
    if (req.fileValidationError) return fail(400, req.fileValidationError);
    const photo = files.photo?.[0]?.filename;
    const resume = files.resume?.[0]?.filename;
    if (!photo && !resume) return fail(400, 'Choose a photo or CV to upload');
    let row;
    try {
      row = await getRow();
      if (!row) return fail(404, 'Application not found');
      const sets = []; const vals = [];
      if (photo) { sets.push('photo_path=?'); vals.push(photo); }
      if (resume) { sets.push('resume_path=?'); vals.push(resume); }
      await db.run(`UPDATE tutor_applications SET ${sets.join(', ')} WHERE id=?`, [...vals, row.id]);
    } catch (e) {
      return fail(500, e.message || 'Could not save the file');
    }
    for (const old of [photo && row.photo_path, resume && row.resume_path]) {
      if (old) { try { fs.unlinkSync(path.join(APPLICATIONS_DIR, path.basename(old))); } catch {} }
    }
    await auditLog(actorId, auditAction, 'tutor_application', row.id, `${row.full_name}: ${[photo && 'photo', resume && 'CV'].filter(Boolean).join(' + ')}`);
    res.json({ message: 'File saved', has_photo: !!(photo || row.photo_path), has_resume: !!(resume || row.resume_path) });
  });
}

app.post('/api/tutor-applications/:id/files', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin', 'manager']); if (!user) return;
  const row = await db.get("SELECT id, full_name, photo_path, resume_path FROM tutor_applications WHERE id=?", [req.params.id]);
  if (!row) return res.status(404).json({ error: 'Application not found' });
  uploadApplicationFiles(req, res, async () => row, user.id, 'replace_tutor_application_file');
});

// Make as Tutor: create a tutor account from an application (name, email,
// phone), mark the application hired and link it to the account. Like Invite,
// the account gets a fresh temp password that is emailed and also returned so
// the admin can share it if email is off.
app.post('/api/tutor-applications/:id/make-tutor', async (req, res) => {
  const admin = await requireRole(req, res, ['superadmin', 'manager']); if (!admin) return;
  const a = await db.get("SELECT id, full_name, email, phone, tutor_user_id FROM tutor_applications WHERE id=?", [req.params.id]);
  if (!a) return res.status(404).json({ error: 'Application not found' });
  if (a.tutor_user_id && await db.get("SELECT 1 FROM users WHERE id=?", [a.tutor_user_id])) {
    return res.status(400).json({ error: 'A tutor account was already created from this application' });
  }
  const existing = await db.get("SELECT id, role FROM users WHERE email=?", [a.email]);
  if (existing) return res.status(400).json({ error: `An account with ${a.email} already exists (${existing.role})` });

  const tempPassword = makeTempPassword();
  let userId;
  try {
    const r = await db.run(
      "INSERT INTO users (name,email,phone,portal,role,password_hash,avatar_color,payout_rate,payout_type,must_change_password) VALUES (?,?,?,?,?,?,?,?,?,1)",
      [a.full_name, a.email, a.phone.slice(0, 30), 'tutor', 'tutor', bcrypt.hashSync(tempPassword, 10), '#4F46E5', 0, 'shift']
    );
    userId = r.lastInsertRowid;
  } catch (err) {
    if (isDup(err)) return res.status(400).json({ error: `An account with ${a.email} already exists` });
    throw err;
  }
  await db.run("UPDATE tutor_applications SET status='hired', tutor_user_id=? WHERE id=?", [userId, a.id]);
  await auditLog(admin.id, 'make_tutor_from_application', 'user', userId, `${a.full_name} <${a.email}> from application #${a.id}`);

  const loginUrl = `${req.protocol}://${req.get('host')}/login`;
  let emailed = false;
  try {
    emailed = (await sendEmail(a.email, "Your Tiju's Academy login", inviteEmailHtml(a.full_name, a.email, tempPassword, loginUrl))).sent;
  } catch { /* reported via emailed=false; the admin gets the password below */ }
  res.status(201).json({ message: 'Tutor created', user_id: userId, email: a.email, password: tempPassword, login_url: loginUrl, emailed });
});

app.delete('/api/tutor-applications/:id', async (req, res) => {
  const user = await requireRole(req, res, ['superadmin', 'manager']); if (!user) return;
  const row = await db.get("SELECT id, full_name, photo_path, resume_path FROM tutor_applications WHERE id=?", [req.params.id]);
  if (!row) return res.status(404).json({ error: 'Application not found' });
  await db.run("DELETE FROM tutor_applications WHERE id=?", [row.id]);
  for (const f of [row.photo_path, row.resume_path]) {
    if (f) { try { fs.unlinkSync(path.join(APPLICATIONS_DIR, path.basename(f))); } catch {} }
  }
  await auditLog(user.id, 'delete_tutor_application', 'tutor_application', row.id, row.full_name);
  res.json({ message: 'Application deleted' });
});

// ============================================================
// Tutor → My Profile: tutors fill in or correct their own /register details —
// whatever they missed when applying, or all of it if they never applied.
// It edits the application they were hired from, the record the admin sees in
// Tutor Management, and creates one for tutors who don't have one yet.
// ============================================================
// Everything on the form except name and email (their account's, which the
// admin changes) and the position applied for.
const PROFILE_EDITABLE = {
  phone: 80, blood_group: 10, emergency_name: 160, emergency_phone: 80, emergency_relationship: 80,
  job_source_detail: 160, permanent_address: 4000, current_address: 4000, reason: 4000, motivation: 4000,
  total_experience: 40, current_employer: 160, current_designation: 160, current_ctc: 60, expected_ctc: 60,
  notice_period: 60, job_description: 4000, signature: 160, place: 120,
};

// The tutor's own application: the one linked to their account (Make as
// Tutor), else an unlinked one with their email. Never another account's.
const ownApplication = (user) => db.get(
  `SELECT * FROM tutor_applications WHERE tutor_user_id=? OR (tutor_user_id IS NULL AND email=?)
   ORDER BY (tutor_user_id=?) DESC, created_at DESC, id DESC LIMIT 1`,
  [user.id, user.email, user.id]);

// Their application, linked to their account; a blank one (marked hired) when
// they never applied.
async function ensureOwnApplication(user) {
  const a = await ownApplication(user);
  if (a) {
    if (!a.tutor_user_id) await db.run("UPDATE tutor_applications SET tutor_user_id=? WHERE id=?", [user.id, a.id]);
    return a;
  }
  const u = await db.get("SELECT phone FROM users WHERE id=?", [user.id]);
  const r = await db.run(
    `INSERT INTO tutor_applications (position, full_name, phone, email, education, references_json, status, tutor_user_id)
     VALUES ('Tutor',?,?,?,'[]','[]','hired',?)`,
    [user.name, (u && u.phone) || '', user.email, user.id]);
  return db.get("SELECT * FROM tutor_applications WHERE id=?", [r.lastInsertRowid]);
}

// The profile form's data: the application's fields (or the account's name,
// email and phone before there is one) and what the form still lacks.
function profileDetails(a, fallback) {
  const src = a || fallback;
  const out = {
    position: src.position || 'Tutor', full_name: src.full_name || '', email: src.email || '',
    job_source: src.job_source || '',
  };
  for (const k of Object.keys(PROFILE_EDITABLE)) out[k] = src[k] || '';
  const education = parseJsonArray(a?.education);
  const references = parseJsonArray(a?.references_json);
  const missing = APPLICATION_REQUIRED.filter(([k]) => !out[k]).map(([, label]) => label);
  if (!out.job_source) missing.push('Where you heard about the job');
  if (!education.length) missing.push('Education qualification');
  return { ...out, education, references, has_photo: !!a?.photo_path, has_resume: !!a?.resume_path, missing };
}

app.get('/api/profile/details', async (req, res) => {
  const user = await requireRole(req, res, ['tutor']); if (!user) return;
  const a = await ownApplication(user);
  const u = a ? null : await db.get("SELECT phone FROM users WHERE id=?", [user.id]);
  res.json(profileDetails(a, { full_name: user.name, email: user.email, phone: (u && u.phone) || '' }));
});

// Save the form. Blank answers are allowed so a tutor can fill it in over
// several visits; the reply lists what is still missing.
app.put('/api/profile/details', async (req, res) => {
  const user = await requireRole(req, res, ['tutor']); if (!user) return;
  const b = req.body || {};
  if (b.declaration !== true) return res.status(400).json({ error: 'Please tick the declaration to save' });
  const sets = []; const vals = [];
  for (const [k, max] of Object.entries(PROFILE_EDITABLE)) {
    if (b[k] === undefined) continue;
    sets.push(`${k}=?`); vals.push(String(b[k] ?? '').trim().slice(0, max));
  }
  if (b.job_source !== undefined) {
    const src = String(b.job_source || '');
    if (src && !APPLICATION_SOURCES.includes(src)) return res.status(400).json({ error: 'Invalid job source' });
    sets.push('job_source=?'); vals.push(src);
  }
  if (b.education !== undefined) { sets.push('education=?'); vals.push(JSON.stringify(parseApplicationRows(b.education, EDUCATION_FIELDS, 8))); }
  if (b.references !== undefined) { sets.push('references_json=?'); vals.push(JSON.stringify(parseApplicationRows(b.references, REFERENCE_FIELDS, 5))); }
  if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });

  const a = await ensureOwnApplication(user);
  await db.run(`UPDATE tutor_applications SET ${sets.join(', ')} WHERE id=?`, [...vals, a.id]);
  await auditLog(user.id, 'update_own_profile', 'tutor_application', a.id, user.name);
  const saved = await db.get("SELECT * FROM tutor_applications WHERE id=?", [a.id]);
  res.json({ message: 'Profile saved', ...profileDetails(saved) });
});

// Add or replace their photo and/or CV.
app.post('/api/profile/details/files', async (req, res) => {
  const user = await requireRole(req, res, ['tutor']); if (!user) return;
  uploadApplicationFiles(req, res, () => ensureOwnApplication(user), user.id, 'update_own_profile_file');
});

// Their own photo or CV.
app.get('/api/profile/details/file/:kind', async (req, res) => {
  const user = await requireRole(req, res, ['tutor']); if (!user) return;
  sendApplicationFile(res, await ownApplication(user), req.params.kind);
});

// Any unmatched /api or /uploads request must return JSON, never the SPA's HTML
// — otherwise the client does JSON.parse('<!DOCTYPE ...') and throws "Unexpected
// token '<'". This guard runs after all real routes are registered, so it only
// catches paths that matched nothing above.
app.use(['/api', '/uploads'], (req, res) => {
  res.status(404).json({ error: `No such endpoint: ${req.method} ${req.path}` });
});

// ============================================================
// Serve frontend in production
// ============================================================
if (fs.existsSync(FRONTEND_DIST)) {
  app.use(express.static(FRONTEND_DIST));
  app.get('*', (req, res) => {
    res.sendFile(path.join(FRONTEND_DIST, 'index.html'));
  });
}

// ============================================================
// Start — initialise the database (schema + seeds) before listening.
// ============================================================
db.initSchema()
  .then(() => loadLivekitCreds())
  .then(() => {
    app.listen(PORT, () => {
      console.log(`TijusPro LMS running at http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Failed to initialise database:', err);
    process.exit(1);
  });
