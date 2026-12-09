// MySQL data layer for TijusPro LMS.
//
// Replaces the previous synchronous better-sqlite3 access. Everything here is
// async (mysql2/promise). The `prepare(sql)` helper deliberately mirrors the
// shape better-sqlite3 used (`prepare(sql).get/all/run(...params)`) so the rest
// of the app converts with minimal churn — the only call-site change is adding
// `await`.
//
// Connection settings come from the environment (see .env.example). On
// Hostinger the app runs on the same host as MySQL, so DB_HOST=localhost.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');

const CONFIG = {
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '3306', 10),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'tijuspro',
  waitForConnections: true,
  connectionLimit: parseInt(process.env.DB_POOL || '10', 10),
  queueLimit: 0,
  // Return DATE/DATETIME columns as plain strings ('YYYY-MM-DD HH:MM:SS')
  // instead of JS Date objects, preserving the string semantics the app and
  // frontend relied on under SQLite.
  dateStrings: true,
  // Return DECIMAL/NUMERIC (e.g. AVG/ROUND/SUM results) as JS numbers rather
  // than strings, so `.toFixed()` and numeric comparisons keep working.
  decimalNumbers: true,
  // Needed for executing multi-statement schema files / SQL dumps via exec().
  multipleStatements: true,
  charset: 'utf8mb4',
};

let pool;
function getPool() {
  if (!pool) pool = mysql.createPool(CONFIG);
  return pool;
}

// ---- core helpers -------------------------------------------------------
async function all(sql, params = []) {
  const [rows] = await getPool().query(sql, params);
  return rows;
}
async function get(sql, params = []) {
  const rows = await all(sql, params);
  return rows[0];
}
async function run(sql, params = []) {
  const [r] = await getPool().query(sql, params);
  // Map to the better-sqlite3 result shape the app expects.
  return { lastInsertRowid: r.insertId, changes: r.affectedRows };
}
// Multi-statement execution (schema files, SQL dumps). No params.
async function exec(sql) {
  await getPool().query(sql);
}

// better-sqlite3-style prepared-statement shim. Returns an object whose
// get/all/run accept positional params, exactly like the old API — just async.
function prepare(sql) {
  return {
    get: (...p) => get(sql, p),
    all: (...p) => all(sql, p),
    run: (...p) => run(sql, p),
  };
}

// Run `fn` inside a transaction. `fn` receives a handle with the same
// prepare()/get()/all()/run() API, but bound to the transaction's connection.
async function tx(fn) {
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    const handle = {
      all: async (sql, params = []) => (await conn.query(sql, params))[0],
      get: async (sql, params = []) => (await conn.query(sql, params))[0][0],
      run: async (sql, params = []) => {
        const [r] = await conn.query(sql, params);
        return { lastInsertRowid: r.insertId, changes: r.affectedRows };
      },
      prepare: (sql) => ({
        get: (...p) => conn.query(sql, p).then(([r]) => r[0]),
        all: (...p) => conn.query(sql, p).then(([r]) => r),
        run: (...p) => conn.query(sql, p).then(([r]) => ({ lastInsertRowid: r.insertId, changes: r.affectedRows })),
      }),
    };
    const out = await fn(handle);
    await conn.commit();
    return out;
  } catch (err) {
    try { await conn.rollback(); } catch { /* ignore */ }
    throw err;
  } finally {
    conn.release();
  }
}

// ---- schema / migrations / seed ----------------------------------------
async function columnExists(table, column) {
  const row = await get(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ? LIMIT 1`,
    [table, column]
  );
  return !!row;
}

async function addColumnIfMissing(table, column, definition) {
  if (!(await columnExists(table, column))) {
    await exec(`ALTER TABLE \`${table}\` ADD COLUMN ${definition}`);
  }
}

// Best-effort index creation. MySQL has no CREATE INDEX IF NOT EXISTS, so check
// information_schema first. These indexes are not cosmetic: an unindexed
// `DELETE ... WHERE col=?` makes InnoDB examine — and lock — every row in the
// table, which deadlocks against ordinary concurrent writes.
async function addIndexIfMissing(table, indexName, columns) {
  const row = await get(
    `SELECT 1 FROM information_schema.statistics
     WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ? LIMIT 1`,
    [table, indexName]
  );
  if (row) return;
  try {
    await exec(`ALTER TABLE \`${table}\` ADD INDEX \`${indexName}\` (${columns})`);
    console.log(`[migrate] added index ${indexName} on ${table}(${columns})`);
  } catch (err) {
    console.warn(`[db] could not add index ${indexName} on ${table} (continuing): ${err.message}`);
  }
}

// Best-effort: create the target database if it doesn't exist. On managed hosts
// (e.g. Hostinger) the DB user often lacks CREATE-DATABASE privilege but the
// database already exists, so a failure here is non-fatal — we log and continue.
async function ensureDatabase() {
  try {
    const conn = await mysql.createConnection({
      host: CONFIG.host, port: CONFIG.port, user: CONFIG.user, password: CONFIG.password,
    });
    await conn.query(`CREATE DATABASE IF NOT EXISTS \`${CONFIG.database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    await conn.end();
  } catch (err) {
    console.warn(`[db] could not ensure database '${CONFIG.database}' exists (continuing): ${err.message}`);
  }
}

// Create all tables (idempotent), apply column migrations for older databases,
// and seed default rows. Safe to call on every startup.
async function initSchema() {
  await ensureDatabase();
  const schema = fs.readFileSync(path.join(__dirname, 'schema.mysql.sql'), 'utf8');
  await exec(schema);

  // Column migrations (no-ops on a fresh schema, which already has them; these
  // protect databases created before a column was added).
  await addColumnIfMissing('users', 'payout_rate', 'payout_rate DOUBLE DEFAULT 0');
  await addColumnIfMissing('users', 'payout_type', "payout_type VARCHAR(20) DEFAULT 'monthly'");
  await addColumnIfMissing('users', 'avatar_url', "avatar_url VARCHAR(512) DEFAULT ''");
  await addColumnIfMissing('users', 'phone', "phone VARCHAR(30) DEFAULT ''");
  // Teams / assignment hierarchy + gender (manual assignment, ratings).
  await addColumnIfMissing('users', 'gender', "gender VARCHAR(20) DEFAULT ''");
  await addColumnIfMissing('users', 'team_id', 'team_id INT NULL');
  await addColumnIfMissing('users', 'advisor_id', 'advisor_id INT NULL');
  await addColumnIfMissing('users', 'assigned_tutor_id', 'assigned_tutor_id INT NULL');
  // Blacklist (temporary sign-in block, status='blacklisted') — why, when, by whom.
  await addColumnIfMissing('users', 'blacklist_reason', 'blacklist_reason TEXT NULL');
  await addColumnIfMissing('users', 'blacklisted_at', 'blacklisted_at DATETIME NULL');
  await addColumnIfMissing('users', 'blacklisted_by', 'blacklisted_by INT NULL');
  // Kajabi offer a course is sold through (picked in the course form).
  await addColumnIfMissing('courses', 'kajabi_offer_id', "kajabi_offer_id VARCHAR(64) DEFAULT ''");
  await addColumnIfMissing('courses', 'kajabi_offer_title', "kajabi_offer_title VARCHAR(255) DEFAULT ''");
  await addColumnIfMissing('tutor_applications', 'tutor_user_id', 'tutor_user_id INT NULL');
  // Owner of each login session, so a password change can sign that user out everywhere.
  await addColumnIfMissing('user_sessions', 'user_id', 'user_id INT NULL');
  // Sessions saved before that column existed have no owner, so a password
  // change would silently skip them. Fill it in from the stored session data;
  // if this server can't parse JSON, drop them instead (users just log in again).
  try {
    await exec(`UPDATE user_sessions
      SET user_id = CAST(JSON_UNQUOTE(JSON_EXTRACT(data, '$.userId')) AS UNSIGNED)
      WHERE user_id IS NULL AND JSON_VALID(data) AND JSON_EXTRACT(data, '$.userId') IS NOT NULL`);
  } catch {
    await exec('DELETE FROM user_sessions WHERE user_id IS NULL');
  }
  // Zoom meeting made for a session when the video provider is Zoom.
  await addColumnIfMissing('sessions', 'zoom_meeting_id', 'zoom_meeting_id VARCHAR(20) NULL');
  await addColumnIfMissing('app_settings', 'video_provider', "video_provider VARCHAR(20) DEFAULT 'livekit'");
  await addColumnIfMissing('app_settings', 'zoom_account_id', "zoom_account_id VARCHAR(255) DEFAULT ''");
  await addColumnIfMissing('app_settings', 'zoom_client_id', "zoom_client_id VARCHAR(255) DEFAULT ''");
  await addColumnIfMissing('app_settings', 'zoom_client_secret', "zoom_client_secret VARCHAR(255) DEFAULT ''");
  // Zoom Meeting SDK app (a "General app") — lets people join meetings inside the site.
  await addColumnIfMissing('app_settings', 'zoom_sdk_key', "zoom_sdk_key VARCHAR(255) DEFAULT ''");
  await addColumnIfMissing('app_settings', 'zoom_sdk_secret', "zoom_sdk_secret VARCHAR(255) DEFAULT ''");
  await addColumnIfMissing('app_settings', 'hubspot_token', "hubspot_token TEXT");
  await addColumnIfMissing('app_settings', 'livekit_url', "livekit_url VARCHAR(255) DEFAULT ''");
  await addColumnIfMissing('app_settings', 'livekit_api_key', "livekit_api_key VARCHAR(255) DEFAULT ''");
  await addColumnIfMissing('app_settings', 'livekit_api_secret', "livekit_api_secret VARCHAR(255) DEFAULT ''");
  // Baseline for the LiveKit data-transfer estimate: attendance before it is ignored.
  await addColumnIfMissing('app_settings', 'livekit_usage_reset_at', 'livekit_usage_reset_at DATETIME NULL');
  await addColumnIfMissing('app_settings', 'kajabi_client_id', "kajabi_client_id VARCHAR(255) DEFAULT ''");
  await addColumnIfMissing('app_settings', 'kajabi_client_secret', "kajabi_client_secret VARCHAR(255) DEFAULT ''");
  await addColumnIfMissing('meetings', 'host_name', "host_name VARCHAR(120) DEFAULT ''");
  await addColumnIfMissing('meetings', 'host_email', "host_email VARCHAR(160) DEFAULT ''");
  await addColumnIfMissing('smtp_settings', 'provider', "provider VARCHAR(20) DEFAULT 'smtp'");
  await addColumnIfMissing('smtp_settings', 'resend_api_key', "resend_api_key VARCHAR(255) DEFAULT ''");
  await addColumnIfMissing('smtp_settings', 'resend_monthly_cap', 'resend_monthly_cap INT DEFAULT 0');
  await addColumnIfMissing('smtp_settings', 'resend_quota_used', "resend_quota_used VARCHAR(64) DEFAULT ''");
  await addColumnIfMissing('smtp_settings', 'resend_quota_at', 'resend_quota_at DATETIME NULL');
  await addColumnIfMissing('smtp_settings', 'gmail_user', "gmail_user VARCHAR(255) DEFAULT ''");
  await addColumnIfMissing('smtp_settings', 'gmail_app_password', "gmail_app_password VARCHAR(255) DEFAULT ''");
  await addColumnIfMissing('sessions', 'student_id', 'student_id INT NULL');
  // Enroll form details: main stream (a course), package, booked hours. The
  // contact intimation keeps the same, plus the course the contact went on.
  for (const table of ['enrollments', 'contact_enrollments']) {
    await addColumnIfMissing(table, 'main_stream_id', 'main_stream_id INT NULL');
    await addColumnIfMissing(table, 'package_id', 'package_id INT NULL');
    await addColumnIfMissing(table, 'individual_hours', 'individual_hours DECIMAL(8,2) NULL');
    await addColumnIfMissing(table, 'mock_hours', 'mock_hours DECIMAL(8,2) NULL');
    // Course Package = a Kajabi offer (id + title at the time it was picked).
    await addColumnIfMissing(table, 'kajabi_offer_id', 'kajabi_offer_id VARCHAR(64) NULL');
    await addColumnIfMissing(table, 'kajabi_offer_title', 'kajabi_offer_title VARCHAR(255) NULL');
  }
  await addColumnIfMissing('contact_enrollments', 'course_id', 'course_id INT NULL');
  // A course's tutor is optional ("None" in the course form).
  const courseTutor = await get(
    `SELECT IS_NULLABLE AS nullable FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'courses' AND column_name = 'tutor_id'`
  );
  if (courseTutor?.nullable === 'NO') await exec('ALTER TABLE courses MODIFY tutor_id INT NULL');
  // Payroll: per-row shift breakdown snapshot taken at pay time.
  await addColumnIfMissing('payroll_runs', 'breakdown', 'breakdown TEXT');
  // Zoom Contacts: when each synced session ran, for the "not synced yet" count.
  // Sessions synced before the column existed take it from their attendance.
  await addColumnIfMissing('zoom_synced_instances', 'start_time_utc', 'start_time_utc DATETIME NULL');
  await addIndexIfMissing('zoom_synced_instances', 'idx_zoom_synced_meeting', 'meeting_id');
  await exec(`UPDATE zoom_synced_instances s
    JOIN (SELECT instance_uuid, MIN(start_time_utc) AS st FROM zoom_attendance GROUP BY instance_uuid) a
      ON a.instance_uuid = s.instance_uuid
    SET s.start_time_utc = a.st WHERE s.start_time_utc IS NULL`);

  // Indexes the cascading deletes depend on. Without them a delete by
  // tutor_id / session_id / user_id full-scans its table and takes a lock on
  // every row it reads — on `signaling`, which is written by every live-session
  // poll, that reliably deadlocks. (No-ops on a fresh schema.)
  await addIndexIfMissing('courses', 'idx_courses_tutor', 'tutor_id');
  await addIndexIfMissing('user_sessions', 'idx_user_sessions_user', 'user_id');
  await addIndexIfMissing('meeting_records', 'idx_meeting_records_session', 'session_id');
  await addIndexIfMissing('signaling', 'idx_signaling_from_user', 'from_user_id');
  await addIndexIfMissing('password_resets', 'idx_password_resets_user', 'user_id');

  // Teaching staff are paid per hour at the rate of the shift they worked in
  // (see SHIFTS in server.js), so move anyone still on the old 'monthly'
  // default onto the shift scale. Guarded by a flag so it runs exactly once —
  // an admin who deliberately picks another payout type later is left alone.
  await addColumnIfMissing('app_settings', 'payroll_shift_migrated', 'payroll_shift_migrated TINYINT DEFAULT 0');
  await run("INSERT IGNORE INTO app_settings (id, currency) VALUES (1, 'INR')");
  const migrated = (await get("SELECT payroll_shift_migrated AS f FROM app_settings WHERE id=1"))?.f;
  if (!migrated) {
    await run("UPDATE users SET payout_type='shift' WHERE role IN ('tutor','advisor','manager') AND (payout_type IS NULL OR payout_type='' OR payout_type='monthly')");
    await run("UPDATE app_settings SET payroll_shift_migrated=1 WHERE id=1");
  }

  // One-time attendance timezone repair. Old attendance_logs were recorded on
  // the server's UTC clock while sessions are scheduled in the academy's local
  // zone (IST, +5:30). That gap made the payroll clamp discard every session as
  // "not taken" (zero pay). Shift the clearly-UTC rows forward by APP_TZ's
  // offset so they land inside their scheduled window. Guarded by a flag so it
  // runs exactly once; only rows whose join is >60 min BEFORE the scheduled
  // start are touched, so correctly-clocked rows are never moved. Set
  // ATTENDANCE_TZ_OFFSET_MINUTES in .env for a non-IST academy (e.g. 480 = +8h).
  await addColumnIfMissing('app_settings', 'attendance_tz_fixed', 'attendance_tz_fixed TINYINT DEFAULT 0');
  const tzFixed = (await get("SELECT attendance_tz_fixed AS f FROM app_settings WHERE id=1"))?.f;
  if (!tzFixed) {
    const offset = parseInt(process.env.ATTENDANCE_TZ_OFFSET_MINUTES || '330', 10);
    const res = await run(
      `UPDATE attendance_logs a
       JOIN sessions s ON s.session_id = a.session_id
       SET a.join_time  = DATE_ADD(a.join_time,  INTERVAL ? MINUTE),
           a.leave_time = CASE WHEN a.leave_time IS NULL THEN NULL
                               ELSE DATE_ADD(a.leave_time, INTERVAL ? MINUTE) END
       WHERE a.join_time IS NOT NULL
         AND TIMESTAMPDIFF(
               MINUTE,
               a.join_time,
               STR_TO_DATE(REPLACE(SUBSTRING(s.start_time,1,16),'T',' '), '%Y-%m-%d %H:%i')
             ) > 60`,
      [offset, offset]
    );
    await run("UPDATE app_settings SET attendance_tz_fixed=1 WHERE id=1");
    console.log(`[migrate] attendance timezone fix: shifted ${res.changes} row(s) by +${offset} min`);
  }

  // Single-row settings defaults.
  await run("INSERT IGNORE INTO app_settings (id, currency) VALUES (1, 'INR')");

  // Default categories.
  const catCount = (await get("SELECT COUNT(*) AS n FROM categories")).n;
  if (catCount === 0) {
    for (const c of ['Technology', 'Marketing', 'Language', 'Design']) {
      await run("INSERT IGNORE INTO categories (name) VALUES (?)", [c]);
    }
  }

  await seedUsers();
}

async function seedUsers() {
  const usersCount = (await get("SELECT COUNT(*) AS n FROM users")).n;

  // Seed ONLY the superadmin into an empty users table, so a fresh database has
  // a working login. No demo student/tutor/manager/advisor accounts — those
  // only polluted the dashboard counts. (Only runs when the table is empty, so
  // it never resurrects a deleted admin on an existing install.)
  if (usersCount === 0) {
    await run(
      "INSERT IGNORE INTO users (name,email,portal,role,password_hash,avatar_color,must_change_password) VALUES (?,?,?,?,?,?,0)",
      ['Super Admin', 'admin@tijuspro.com', 'superadmin', 'superadmin', bcrypt.hashSync('admin123', 10), '#E97A2B']
    );
  }

  // No tutor seed. A previous one re-inserted a fixed list of tutors on every
  // startup, so accounts an admin had deliberately deleted came back on the
  // next restart (and all shared one seeded password). Tutors are created
  // through the admin UI.
}

module.exports = { getPool, all, get, run, exec, prepare, tx, initSchema, columnExists, addIndexIfMissing, CONFIG };
