// Load environment variables from .env file (local dev)
require('dotenv').config();

const express = require('express');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const cors = require('cors');
const { Pool, types } = require('pg');
const XLSX = require('xlsx');
const moment = require('moment');
const { body, validationResult } = require('express-validator');
const helmet = require('helmet');
const morgan = require('morgan');

// Keep PostgreSQL DATE (OID 1082) as raw 'YYYY-MM-DD' strings to avoid timezone shift bugs
types.setTypeParser(1082, (val) => val);

const app = express();
const PORT = process.env.PORT || 5000;

// Trust first proxy (Vercel) so express-rate-limit reads real client IP from X-Forwarded-For
app.set('trust proxy', 1);

// Default slot configuration (used as fallback if slot_configs row is absent)
const DEFAULT_TIME_SLOTS = [
  '09:00', '09:30', '10:00', '10:30', '11:00', '11:30',
  '12:00', '15:00', '15:30', '16:00'
];
const DEFAULT_SLOT_CAPACITY = 120;
const DEFAULT_DAILY_CAPACITY = 1200;

// Middleware
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      scriptSrc: ["'self'"],
      imgSrc: ["'self'", "data:", "https:"],
    },
  },
  crossOriginEmbedderPolicy: false,
}));
app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));

// CORS configuration (supports same-origin, localhost, configured origins, and Vercel previews)
const configuredOrigins = (process.env.CORS_ORIGIN || process.env.FRONTEND_URL || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const allowedOrigins = new Set([
  'http://localhost:3000',
  'https://slot-booking-lime.vercel.app',
  ...configuredOrigins,
]);

if (process.env.VERCEL_URL) {
  allowedOrigins.add(`https://${process.env.VERCEL_URL}`);
}

const corsOptions = {
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    if (allowedOrigins.has(origin) || /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(origin)) {
      return callback(null, true);
    }
    if (process.env.NODE_ENV !== 'production') {
      return callback(null, true);
    }
    return callback(new Error(`Origin ${origin} not allowed by CORS`));
  },
  credentials: true,
  optionsSuccessStatus: 200,
};
app.use(cors(corsOptions));
app.use(express.json());

// ============================================================================
// Database setup — PostgreSQL via pg.Pool (Vercel serverless + Supavisor :6543)
// Note: Do NOT use named prepared statements (`name` property) with Transaction Pooler.
// ============================================================================
const DATABASE_URL = (process.env.DATABASE_URL || '').trim();

let pool = null;
let dbConfigError = null;

const isLocalhostUrl = (urlStr) => {
  try {
    const parsed = new URL(urlStr);
    return parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  } catch {
    return false;
  }
};

if (!DATABASE_URL) {
  dbConfigError = 'DATABASE_URL is not configured (must be a postgres:// or postgresql:// connection string).';
} else if (!/^postgres(ql)?:\/\//i.test(DATABASE_URL)) {
  dbConfigError = 'DATABASE_URL must start with postgres:// or postgresql://.';
} else {
  const useSsl = !isLocalhostUrl(DATABASE_URL);
  pool = new Pool({
    connectionString: DATABASE_URL,
    max: 3,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000,
    ssl: useSsl ? { rejectUnauthorized: false } : false,
  });

  pool.on('error', (err) => {
    console.error('[DB POOL ERROR]', {
      code: err?.code,
      message: err?.message,
    });
  });
}

if (dbConfigError) {
  console.error('[DB CONFIG ERROR]', dbConfigError);
}

// Structured DB error logger
const logDbError = (context, error) => {
  console.error(`[DB ERROR] ${context}:`, {
    code: error?.code,
    message: error?.message,
    detail: error?.detail,
    hint: error?.hint,
  });
};

const CONNECTION_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'ETIMEDOUT',
  'ECONNRESET',
  '08000',
  '08001',
  '08003',
  '08006',
  '57P01',
  '53300',
]);

// Map PostgreSQL errors to clean, informative HTTP JSON responses
const handleDbError = (res, context, error) => {
  logDbError(context, error);

  const code = error?.code;
  if (code === '42P01') {
    return res.status(503).json({
      error: 'Database schema is not initialized. Run supabase/migrations/20261223234500_initial_schema.sql (or server/sql/schema.sql) in Supabase.',
      code,
    });
  }
  if (code === '23505') {
    return res.status(409).json({
      error: 'A conflicting booking record already exists.',
      code,
    });
  }
  if (code === '23514' || code === '22P02') {
    return res.status(400).json({
      error: 'Invalid data format or constraint violation.',
      code,
    });
  }
  if (CONNECTION_ERROR_CODES.has(code) || /timeout|connection terminated/i.test(error?.message || '')) {
    return res.status(503).json({
      error: 'Database connection unavailable. Please try again shortly.',
      code: code || 'CONNECTION_ERROR',
    });
  }

  return res.status(500).json({
    error: 'Database error while processing request.',
    code: code || undefined,
  });
};

// Guard middleware so missing/invalid DATABASE_URL returns 503 JSON instead of crashing serverless functions
const requireDb = (req, res, next) => {
  if (!pool) {
    console.error('[DB UNAVAILABLE]', req.method, req.originalUrl, dbConfigError);
    return res.status(503).json({
      error: 'Database service is not configured on the server.',
      details: dbConfigError,
    });
  }
  next();
};

// Helper: normalize phone number (strip spaces/dashes/parentheses)
const normalizePhone = (value) => String(value || '').replace(/[\s\-()]/g, '');

// Helper: load slot configuration from public.slot_configs with safe fallback
const getSlotConfig = async (clientOrPool = pool) => {
  try {
    const { rows } = await clientOrPool.query(
      'SELECT daily_capacity, slot_capacity, time_slots FROM public.slot_configs WHERE id = $1 LIMIT 1',
      [1]
    );

    if (rows.length === 0) {
      return {
        dailyCapacity: DEFAULT_DAILY_CAPACITY,
        slotCapacity: DEFAULT_SLOT_CAPACITY,
        timeSlots: DEFAULT_TIME_SLOTS,
      };
    }

    const row = rows[0];
    return {
      dailyCapacity: Number(row.daily_capacity) || DEFAULT_DAILY_CAPACITY,
      slotCapacity: Number(row.slot_capacity) || DEFAULT_SLOT_CAPACITY,
      timeSlots: Array.isArray(row.time_slots) && row.time_slots.length > 0
        ? row.time_slots
        : DEFAULT_TIME_SLOTS,
    };
  } catch (err) {
    if (err?.code !== '42P01') {
      logDbError('getSlotConfig', err);
    }
    return {
      dailyCapacity: DEFAULT_DAILY_CAPACITY,
      slotCapacity: DEFAULT_SLOT_CAPACITY,
      timeSlots: DEFAULT_TIME_SLOTS,
    };
  }
};

// Helper: check weekly booking restriction (Sunday–Saturday, matching moment().startOf('week'))
const checkWeeklyBookingRestriction = async (phone, slotDate, clientOrPool = pool) => {
  const startOfWeek = moment(slotDate, 'YYYY-MM-DD').startOf('week').format('YYYY-MM-DD');
  const endOfWeek = moment(slotDate, 'YYYY-MM-DD').endOf('week').format('YYYY-MM-DD');

  const { rows } = await clientOrPool.query(
    `SELECT COUNT(*)::int AS count
     FROM public.bookings
     WHERE phone = $1 AND date >= $2::date AND date <= $3::date`,
    [phone, startOfWeek, endOfWeek]
  );

  return rows[0]?.count || 0;
};

// Validation middleware
const validateBooking = [
  body('name')
    .trim()
    .isLength({ min: 2, max: 255 })
    .withMessage('Name must be between 2 and 255 characters long')
    .escape(),
  body('phone')
    .customSanitizer(normalizePhone)
    .matches(/^\+?[1-9]\d{0,15}$/)
    .withMessage('Must be a valid phone number'),
  body('purpose')
    .trim()
    .isLength({ min: 1, max: 255 })
    .withMessage('Purpose is required')
    .escape(),
  body('location')
    .trim()
    .isLength({ min: 1, max: 255 })
    .withMessage('Location is required')
    .escape(),
  body('date')
    .trim()
    .custom((value) => moment(value, 'YYYY-MM-DD', true).isValid())
    .withMessage('Must be a valid date in YYYY-MM-DD format'),
  body('time_slot')
    .trim()
    .matches(/^([01][0-9]|2[0-3]):[0-5][0-9]$/)
    .withMessage('Must be a valid time slot in HH:MM format'),
];

// ============================================================================
// Routes
// ============================================================================

// Health check & keep-alive endpoint (runs a real Postgres query to prevent Supabase free-tier pausing)
app.get('/api/health', async (req, res) => {
  if (!pool) {
    return res.status(503).json({
      status: 'ERROR',
      timestamp: new Date().toISOString(),
      database: 'Not Configured',
      error: dbConfigError,
      environment: process.env.NODE_ENV || 'development',
    });
  }

  try {
    const { rows } = await pool.query(
      'SELECT COUNT(*)::int AS configs FROM public.slot_configs'
    );

    return res.json({
      status: 'OK',
      timestamp: new Date().toISOString(),
      database: 'PostgreSQL Connected',
      configs: rows[0]?.configs ?? 0,
      environment: process.env.NODE_ENV || 'development',
    });
  } catch (err) {
    logDbError('GET /api/health', err);
    return res.status(503).json({
      status: 'DEGRADED',
      timestamp: new Date().toISOString(),
      database: 'Connection or Schema Error',
      code: err?.code,
      error: err?.code === '42P01'
        ? 'slot_configs table not found. Push Supabase migrations.'
        : 'Database health check failed.',
      environment: process.env.NODE_ENV || 'development',
    });
  }
});

// Get overall daily slot statistics (registered before /api/slots/:date)
app.get('/api/slots/status/overall', requireDb, async (req, res) => {
  const { date } = req.query;
  const targetDate = date && moment(date, 'YYYY-MM-DD', true).isValid()
    ? date
    : moment().format('YYYY-MM-DD');

  try {
    const [slotConfig, countResult] = await Promise.all([
      getSlotConfig(),
      pool.query(
        'SELECT COUNT(*)::int AS total FROM public.bookings WHERE date = $1::date',
        [targetDate]
      ),
    ]);

    const totalBookings = countResult.rows[0]?.total || 0;
    const maxSlots = slotConfig.dailyCapacity;
    const availableSlots = Math.max(0, maxSlots - totalBookings);

    return res.json({
      date: targetDate,
      availableSlots,
      totalBookings,
      maxSlots,
      utilizationRate: maxSlots > 0 ? ((totalBookings / maxSlots) * 100).toFixed(1) : '0.0',
    });
  } catch (err) {
    return handleDbError(res, `GET /api/slots/status/overall (${targetDate})`, err);
  }
});

// Get available slots for a specific date
app.get('/api/slots/:date', requireDb, async (req, res) => {
  const { date } = req.params;

  if (!moment(date, 'YYYY-MM-DD', true).isValid()) {
    return res.status(400).json({ error: 'Invalid date format. Expected YYYY-MM-DD.' });
  }

  try {
    const [slotConfig, countsResult] = await Promise.all([
      getSlotConfig(),
      pool.query(
        `SELECT time_slot, COUNT(*)::int AS count
         FROM public.bookings
         WHERE date = $1::date
         GROUP BY time_slot`,
        [date]
      ),
    ]);

    const { timeSlots, slotCapacity, dailyCapacity } = slotConfig;
    const slotBookings = {};
    let totalBookings = 0;

    countsResult.rows.forEach((row) => {
      const timeSlot = String(row.time_slot || '').substring(0, 5);
      const count = Number(row.count) || 0;
      slotBookings[timeSlot] = count;
      totalBookings += count;
    });

    const slotStatus = timeSlots.map((slot) => {
      const bookingCount = slotBookings[slot] || 0;
      const isAvailable = bookingCount < slotCapacity;
      const isFullyBooked = bookingCount >= slotCapacity;

      return {
        time: slot,
        bookingCount,
        maxCapacity: slotCapacity,
        isAvailable,
        isFullyBooked,
        availableSpots: Math.max(0, slotCapacity - bookingCount),
      };
    });

    const availableSlots = slotStatus.filter((slot) => slot.isAvailable).map((slot) => slot.time);
    const fullyBookedSlots = slotStatus.filter((slot) => slot.isFullyBooked).map((slot) => slot.time);

    return res.json({
      date,
      slotStatus,
      availableSlots,
      fullyBookedSlots,
      allSlots: timeSlots,
      totalBookings,
      maxBookings: dailyCapacity,
      slotCapacity,
    });
  } catch (err) {
    return handleDbError(res, `GET /api/slots/${date}`, err);
  }
});

// Check if user has already booked this week
app.get('/api/user/weekly-status', requireDb, async (req, res) => {
  const normalizedPhone = normalizePhone(req.query.phone);
  const { date } = req.query;

  if (!normalizedPhone) {
    return res.status(400).json({ error: 'Phone number is required' });
  }

  const slotDate = date && moment(date, 'YYYY-MM-DD', true).isValid()
    ? date
    : moment().format('YYYY-MM-DD');

  try {
    const weeklyBookings = await checkWeeklyBookingRestriction(normalizedPhone, slotDate);
    const hasBookedThisWeek = weeklyBookings > 0;

    return res.json({
      hasBookedThisWeek,
      weeklyBookings,
      canBook: !hasBookedThisWeek,
      message: hasBookedThisWeek
        ? 'You have already booked a slot this week'
        : 'You can book a slot this week',
    });
  } catch (error) {
    return handleDbError(res, 'GET /api/user/weekly-status', error);
  }
});

// Create a new booking (uses atomic RPC function; falls back to explicit advisory-locked transaction)
app.post('/api/bookings', requireDb, validateBooking, async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({
      error: errors.array()[0]?.msg || 'Validation failed',
      errors: errors.array(),
    });
  }

  const { name, phone, purpose, location, date, time_slot } = req.body;

  if (moment(date, 'YYYY-MM-DD', true).isBefore(moment(), 'day')) {
    return res.status(400).json({ error: 'Cannot book a slot for a past date.' });
  }

  try {
    // 1. Primary path: PostgreSQL atomic RPC function
    const rpcResult = await pool.query(
      'SELECT booking_id, error_code, error_message FROM public.create_booking_atomic($1, $2, $3, $4, $5::date, $6)',
      [name, phone, purpose, location, date, time_slot]
    );

    const row = rpcResult.rows[0];
    if (row?.error_code) {
      const statusCode = row.error_code === 'INVALID_SLOT' ? 400 : 409;
      return res.status(statusCode).json({
        error: row.error_message,
        code: row.error_code,
      });
    }

    return res.status(201).json({
      id: row?.booking_id,
      message: 'Booking created successfully',
      booking: { name, phone, purpose, location, date, time_slot },
    });
  } catch (rpcErr) {
    // If RPC function is not yet installed (42883), fall back to explicit transaction with advisory locks
    if (rpcErr?.code !== '42883') {
      return handleDbError(res, 'POST /api/bookings (rpc)', rpcErr);
    }

    console.warn('[WARN] create_booking_atomic function not found; using explicit BEGIN/COMMIT advisory-lock transaction.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`slot_booking_date:${date}`]);
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`slot_booking_phone:${phone}`]);

      const slotConfig = await getSlotConfig(client);

      if (!slotConfig.timeSlots.includes(time_slot)) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Selected time slot is not available.' });
      }

      const slotCountRes = await client.query(
        'SELECT COUNT(*)::int AS count FROM public.bookings WHERE date = $1::date AND time_slot = $2',
        [date, time_slot]
      );
      if ((slotCountRes.rows[0]?.count || 0) >= slotConfig.slotCapacity) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: `This time slot is fully booked (${slotConfig.slotCapacity}/${slotConfig.slotCapacity} capacity reached)`,
        });
      }

      const weeklyBookings = await checkWeeklyBookingRestriction(phone, date, client);
      if (weeklyBookings > 0) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: 'You have already booked a slot this week. Only one booking per week is allowed.',
        });
      }

      const dailyCountRes = await client.query(
        'SELECT COUNT(*)::int AS count FROM public.bookings WHERE date = $1::date',
        [date]
      );
      if ((dailyCountRes.rows[0]?.count || 0) >= slotConfig.dailyCapacity) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: `Daily booking limit reached (${slotConfig.dailyCapacity} bookings)`,
        });
      }

      const insertRes = await client.query(
        `INSERT INTO public.bookings (name, phone, purpose, location, date, time_slot)
         VALUES ($1, $2, $3, $4, $5::date, $6)
         RETURNING id`,
        [name, phone, purpose, location, date, time_slot]
      );

      await client.query('COMMIT');

      return res.status(201).json({
        id: insertRes.rows[0].id,
        message: 'Booking created successfully',
        booking: { name, phone, purpose, location, date, time_slot },
      });
    } catch (txErr) {
      await client.query('ROLLBACK').catch(() => {});
      return handleDbError(res, 'POST /api/bookings (transaction)', txErr);
    } finally {
      client.release();
    }
  }
});

// ============================================================================
// Admin Authentication (PostgreSQL auth.users + public.admin_users + HMAC token)
// Uses ONLY DATABASE_URL (pg.Pool) and SESSION_SECRET — no external HTTP calls.
// ============================================================================
let SESSION_SECRET = (process.env.SESSION_SECRET || '').trim();
if (!SESSION_SECRET) {
  SESSION_SECRET = crypto.randomBytes(32).toString('hex');
  console.warn('[AUTH WARN] SESSION_SECRET is not set. Using an ephemeral secret (set SESSION_SECRET in Vercel for persistent sessions across cold starts).');
}

const ADMIN_TOKEN_TTL_SECONDS = Math.max(
  300,
  parseInt(process.env.ADMIN_TOKEN_TTL_SECONDS || String(8 * 60 * 60), 10) || 8 * 60 * 60
);

// Brute-force protection: max 5 login attempts per 15 minutes per IP
const adminLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: {
    error: 'Too many login attempts. Please try again in 15 minutes.',
  },
});

const signAdminToken = (user) => {
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = {
    sub: user.user_id,
    email: user.email,
    role: 'admin',
    iat: nowSec,
    exp: nowSec + ADMIN_TOKEN_TTL_SECONDS,
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(encodedPayload)
    .digest('base64url');

  return {
    token: `${encodedPayload}.${signature}`,
    expiresAt: new Date(payload.exp * 1000).toISOString(),
  };
};

const verifyAdminToken = (token) => {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;

  const [encodedPayload, providedSig] = parts;
  if (!encodedPayload || !providedSig) return null;

  const expectedSig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(encodedPayload)
    .digest();
  const providedSigBuf = Buffer.from(providedSig, 'base64url');

  if (expectedSig.length !== providedSigBuf.length) return null;
  if (!crypto.timingSafeEqual(expectedSig, providedSigBuf)) return null;

  try {
    const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
    const nowSec = Math.floor(Date.now() / 1000);
    if (
      !payload ||
      payload.role !== 'admin' ||
      !payload.sub ||
      typeof payload.exp !== 'number' ||
      payload.exp <= nowSec
    ) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
};

const isAuthorizedAdmin = async (userId) => {
  const { rows } = await pool.query(
    'SELECT user_id, email FROM public.admin_users WHERE user_id = $1::uuid AND is_active = true LIMIT 1',
    [userId]
  );
  return rows[0] || null;
};

const verifyAdminCredentials = async (email, password) => {
  const queryWithFn = (cryptFn) =>
    pool.query(
      `SELECT
         u.id AS user_id,
         u.email,
         (u.encrypted_password = ${cryptFn}($2, u.encrypted_password)) AS password_ok
       FROM auth.users u
       INNER JOIN public.admin_users a ON a.user_id = u.id
       WHERE lower(u.email) = lower($1)
         AND a.is_active = true
       LIMIT 1`,
      [email, password]
    );

  try {
    const { rows } = await queryWithFn('crypt');
    return rows[0] || null;
  } catch (err) {
    // On Supabase, pgcrypto lives in the `extensions` schema if not on search_path
    if (err?.code === '42883') {
      const { rows } = await queryWithFn('extensions.crypt');
      return rows[0] || null;
    }
    throw err;
  }
};

const requireAdminAuth = async (req, res, next) => {
  if (!pool) {
    console.error('[DB UNAVAILABLE]', req.method, req.originalUrl, dbConfigError);
    return res.status(503).json({
      error: 'Database service is not configured on the server.',
      details: dbConfigError,
    });
  }

  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authentication required.' });
  }

  const token = authHeader.slice(7).trim();
  const payload = verifyAdminToken(token);
  if (!payload) {
    return res.status(401).json({ error: 'Invalid or expired session token.' });
  }

  try {
    const adminRecord = await isAuthorizedAdmin(payload.sub);
    if (!adminRecord) {
      return res.status(403).json({ error: 'Access denied. Account is not an active admin.' });
    }

    req.admin = { id: adminRecord.user_id, email: adminRecord.email };
    return next();
  } catch (err) {
    return handleDbError(res, 'requireAdminAuth', err);
  }
};

// Admin login endpoint (rate-limited: 5 attempts / 15 min per IP)
app.post(
  '/api/admin/login',
  adminLoginLimiter,
  [
    body('email').optional().trim().isString(),
    body('username').optional().trim().isString(),
    body('password').isString().notEmpty().withMessage('Password is required'),
  ],
  async (req, res) => {
    if (!pool) {
      return res.status(503).json({
        error: 'Database service is not configured on the server.',
        details: dbConfigError,
      });
    }

    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }

    const email = String(req.body.email || req.body.username || '').trim().toLowerCase();
    const password = String(req.body.password || '');

    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }

    try {
      const adminRow = await verifyAdminCredentials(email, password);
      if (!adminRow || !adminRow.password_ok) {
        return res.status(401).json({ error: 'Invalid email or password' });
      }

      const { token, expiresAt } = signAdminToken(adminRow);
      return res.json({
        token,
        expiresAt,
        user: {
          email: adminRow.email,
        },
      });
    } catch (err) {
      return handleDbError(res, 'POST /api/admin/login', err);
    }
  }
);

// Get all bookings (admin endpoint)
app.get('/api/admin/bookings', requireAdminAuth, requireDb, async (req, res) => {
  const { startDate, endDate } = req.query;

  try {
    let result;
    if (startDate && endDate) {
      if (!moment(startDate, 'YYYY-MM-DD', true).isValid() || !moment(endDate, 'YYYY-MM-DD', true).isValid()) {
        return res.status(400).json({ error: 'Invalid date range format. Expected YYYY-MM-DD.' });
      }
      result = await pool.query(
        `SELECT id, name, phone, purpose, location, date, time_slot, created_at
         FROM public.bookings
         WHERE date >= $1::date AND date <= $2::date
         ORDER BY date DESC, time_slot ASC`,
        [startDate, endDate]
      );
    } else {
      result = await pool.query(
        `SELECT id, name, phone, purpose, location, date, time_slot, created_at
         FROM public.bookings
         ORDER BY date DESC, time_slot ASC`
      );
    }

    return res.json(result.rows);
  } catch (err) {
    return handleDbError(res, 'GET /api/admin/bookings', err);
  }
});

// Delete a single booking (admin endpoint)
app.delete('/api/admin/bookings/:id', requireAdminAuth, requireDb, async (req, res) => {
  const parsedId = parseInt(req.params.id, 10);

  if (Number.isNaN(parsedId)) {
    return res.status(400).json({ error: 'Invalid booking ID' });
  }

  try {
    const { rows } = await pool.query(
      `DELETE FROM public.bookings
       WHERE id = $1
       RETURNING id, name, phone, purpose, location, date, time_slot, created_at`,
      [parsedId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Booking not found' });
    }

    return res.json({
      message: 'Booking deleted successfully',
      deletedBooking: rows[0],
    });
  } catch (err) {
    return handleDbError(res, `DELETE /api/admin/bookings/${parsedId}`, err);
  }
});

// Delete multiple bookings (admin endpoint)
app.delete('/api/admin/bookings', requireAdminAuth, requireDb, async (req, res) => {
  const { ids } = req.body;

  if (!ids || !Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: 'Booking IDs array is required' });
  }

  const validIds = ids.map((id) => parseInt(id, 10)).filter((id) => !Number.isNaN(id));
  if (validIds.length !== ids.length) {
    return res.status(400).json({ error: 'Invalid booking ID format' });
  }

  try {
    const { rows, rowCount } = await pool.query(
      `DELETE FROM public.bookings
       WHERE id = ANY($1::bigint[])
       RETURNING id, name, phone, purpose, location, date, time_slot, created_at`,
      [validIds]
    );

    return res.json({
      message: `${rowCount || 0} booking(s) deleted successfully`,
      deletedBookings: rows,
      deletedCount: rowCount || 0,
    });
  } catch (err) {
    return handleDbError(res, 'DELETE /api/admin/bookings', err);
  }
});

// Export bookings to Excel
app.get('/api/admin/export', requireAdminAuth, requireDb, async (req, res) => {
  const { startDate, endDate } = req.query;

  try {
    let result;
    if (startDate && endDate) {
      if (!moment(startDate, 'YYYY-MM-DD', true).isValid() || !moment(endDate, 'YYYY-MM-DD', true).isValid()) {
        return res.status(400).json({ error: 'Invalid date range format. Expected YYYY-MM-DD.' });
      }
      result = await pool.query(
        `SELECT id, name, phone, purpose, location, date, time_slot, created_at
         FROM public.bookings
         WHERE date >= $1::date AND date <= $2::date
         ORDER BY date DESC, time_slot ASC`,
        [startDate, endDate]
      );
    } else {
      result = await pool.query(
        `SELECT id, name, phone, purpose, location, date, time_slot, created_at
         FROM public.bookings
         ORDER BY date DESC, time_slot ASC`
      );
    }

    const excelData = result.rows.map((row) => ({
      ID: row.id,
      Name: row.name,
      Phone: row.phone,
      Purpose: row.purpose,
      Location: row.location,
      Date: row.date,
      'Time Slot': row.time_slot,
      'Created At': row.created_at,
    }));

    const workbook = XLSX.utils.book_new();
    const worksheet = XLSX.utils.json_to_sheet(excelData);
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Bookings');

    const filename = `bookings_${startDate || 'all'}_${endDate || 'all'}_${moment().format('YYYY-MM-DD_HH-mm')}.xlsx`;

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
    return res.send(buffer);
  } catch (err) {
    return handleDbError(res, 'GET /api/admin/export', err);
  }
});

// Get booking statistics
app.get('/api/admin/stats', requireAdminAuth, requireDb, async (req, res) => {
  const { date } = req.query;

  try {
    const slotConfig = await getSlotConfig();
    let countResult;

    if (date) {
      if (!moment(date, 'YYYY-MM-DD', true).isValid()) {
        return res.status(400).json({ error: 'Invalid date format. Expected YYYY-MM-DD.' });
      }
      countResult = await pool.query(
        'SELECT COUNT(*)::int AS total FROM public.bookings WHERE date = $1::date',
        [date]
      );
    } else {
      countResult = await pool.query('SELECT COUNT(*)::int AS total FROM public.bookings');
    }

    const total = countResult.rows[0]?.total || 0;
    const maxBookings = slotConfig.dailyCapacity;

    return res.json({
      totalBookings: total,
      maxBookings,
      availableBookings: Math.max(0, maxBookings - total),
    });
  } catch (err) {
    return handleDbError(res, 'GET /api/admin/stats', err);
  }
});

// Read slot configuration (admin)
app.get('/api/admin/config', requireAdminAuth, requireDb, async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT id, daily_capacity, slot_capacity, time_slots, updated_at FROM public.slot_configs WHERE id = $1 LIMIT 1',
      [1]
    );
    if (rows.length === 0) {
      return res.json({
        daily_capacity: DEFAULT_DAILY_CAPACITY,
        slot_capacity: DEFAULT_SLOT_CAPACITY,
        time_slots: DEFAULT_TIME_SLOTS,
      });
    }
    return res.json(rows[0]);
  } catch (err) {
    return handleDbError(res, 'GET /api/admin/config', err);
  }
});

// Update slot configuration (admin)
app.put(
  '/api/admin/config',
  requireAdminAuth,
  requireDb,
  [
    body('daily_capacity').isInt({ min: 1 }).withMessage('daily_capacity must be a positive integer'),
    body('slot_capacity').isInt({ min: 1 }).withMessage('slot_capacity must be a positive integer'),
    body('time_slots')
      .isArray({ min: 1 })
      .withMessage('time_slots must be a non-empty array of HH:MM strings'),
    body('time_slots.*')
      .matches(/^([01][0-9]|2[0-3]):[0-5][0-9]$/)
      .withMessage('Each time slot must be in HH:MM format'),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        error: errors.array()[0]?.msg || 'Validation failed',
        errors: errors.array(),
      });
    }

    const { daily_capacity, slot_capacity, time_slots } = req.body;
    const uniqueSlots = [...new Set(time_slots)].sort();

    try {
      const { rows } = await pool.query(
        `INSERT INTO public.slot_configs (id, daily_capacity, slot_capacity, time_slots, updated_at)
         VALUES (1, $1, $2, $3::text[], NOW())
         ON CONFLICT (id) DO UPDATE SET
           daily_capacity = EXCLUDED.daily_capacity,
           slot_capacity = EXCLUDED.slot_capacity,
           time_slots = EXCLUDED.time_slots,
           updated_at = NOW()
         RETURNING id, daily_capacity, slot_capacity, time_slots, updated_at`,
        [Number(daily_capacity), Number(slot_capacity), uniqueSlots]
      );
      return res.json(rows[0]);
    } catch (err) {
      return handleDbError(res, 'PUT /api/admin/config', err);
    }
  }
);

// API root info
app.get('/', (req, res) => {
  res.json({
    message: 'SLOG SOLUTIONS Slot Booking API',
    status: 'Server is running',
    endpoints: {
      health: '/api/health',
      slots: '/api/slots/:date',
      overallStatus: '/api/slots/status/overall?date=YYYY-MM-DD',
      weeklyStatus: '/api/user/weekly-status?phone=...&date=YYYY-MM-DD',
      bookings: '/api/bookings',
      admin: {
        bookings: '/api/admin/bookings',
        stats: '/api/admin/stats',
        export: '/api/admin/export',
        config: '/api/admin/config',
      },
    },
    timestamp: new Date().toISOString(),
  });
});

// JSON 404 handler for unknown API routes
app.use('/api/*', (req, res) => {
  res.status(404).json({ error: `API endpoint not found: ${req.originalUrl}` });
});

// Global error handler (including CORS rejections)
app.use((err, req, res, _next) => {
  console.error('[EXPRESS ERROR]', req.method, req.originalUrl, err.message);
  res.status(500).json({ error: err.message || 'Internal server error' });
});

// Start HTTP server only when executed directly (not when imported by Vercel serverless)
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
    console.log(`NODE_ENV: ${process.env.NODE_ENV || 'development'}`);
    console.log(`DATABASE_URL: ${DATABASE_URL ? 'Set' : 'Not set'}`);
  });
}

module.exports = app;
