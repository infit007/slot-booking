-- ============================================================================
-- Slot Booking System — Supabase PostgreSQL Schema (Idempotent Migration)
-- Run this script in the Supabase Dashboard -> SQL Editor -> New Query.
-- Safe to re-run multiple times.
-- ============================================================================

-- 1. Slot & daily capacity configuration table
CREATE TABLE IF NOT EXISTS public.slot_configs (
  id INTEGER PRIMARY KEY DEFAULT 1,
  daily_capacity INTEGER NOT NULL DEFAULT 1200 CHECK (daily_capacity > 0),
  slot_capacity INTEGER NOT NULL DEFAULT 120 CHECK (slot_capacity > 0),
  time_slots TEXT[] NOT NULL DEFAULT ARRAY[
    '09:00', '09:30', '10:00', '10:30', '11:00', '11:30',
    '12:00', '15:00', '15:30', '16:00'
  ],
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT slot_configs_singleton CHECK (id = 1)
);

-- Seed default configuration (idempotent)
INSERT INTO public.slot_configs (id, daily_capacity, slot_capacity, time_slots)
VALUES (
  1,
  1200,
  120,
  ARRAY[
    '09:00', '09:30', '10:00', '10:30', '11:00', '11:30',
    '12:00', '15:00', '15:30', '16:00'
  ]
)
ON CONFLICT (id) DO NOTHING;

-- 2. Bookings table (matches backend column names used in server/index.js)
CREATE TABLE IF NOT EXISTS public.bookings (
  id BIGSERIAL PRIMARY KEY,
  name VARCHAR(255) NOT NULL CHECK (char_length(trim(name)) >= 2),
  phone VARCHAR(20) NOT NULL CHECK (phone ~ '^\+?[1-9][0-9]{0,15}$'),
  purpose VARCHAR(255) NOT NULL CHECK (char_length(trim(purpose)) > 0),
  location VARCHAR(255) NOT NULL CHECK (char_length(trim(location)) > 0),
  date DATE NOT NULL,
  time_slot VARCHAR(5) NOT NULL CHECK (time_slot ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. Indexes for fast slot lookups, daily counts, and weekly phone checks
CREATE INDEX IF NOT EXISTS idx_bookings_date_time_slot
  ON public.bookings (date, time_slot);

CREATE INDEX IF NOT EXISTS idx_bookings_phone_date
  ON public.bookings (phone, date);

CREATE INDEX IF NOT EXISTS idx_bookings_created_at
  ON public.bookings (created_at DESC);

-- 4. Row Level Security (RLS)
-- Backend API uses SUPABASE_SERVICE_KEY (service_role), which bypasses RLS.
ALTER TABLE public.slot_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bookings ENABLE ROW LEVEL SECURITY;

-- Allow read-only access to non-sensitive slot configuration
DROP POLICY IF EXISTS "Allow read slot configs" ON public.slot_configs;
CREATE POLICY "Allow read slot configs"
  ON public.slot_configs
  FOR SELECT
  USING (true);

-- Explicit deny-all for anon/authenticated direct access to bookings PII
-- (service_role bypasses RLS automatically)
DROP POLICY IF EXISTS "No public access to bookings" ON public.bookings;
CREATE POLICY "No public access to bookings"
  ON public.bookings
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

-- 5. Atomic booking creation RPC to prevent race conditions / overbooking
-- Enforces per-slot capacity, daily capacity, and one booking per week per phone.
CREATE OR REPLACE FUNCTION public.create_booking_atomic(
  p_name TEXT,
  p_phone TEXT,
  p_purpose TEXT,
  p_location TEXT,
  p_date DATE,
  p_time_slot TEXT
)
RETURNS TABLE (
  booking_id BIGINT,
  error_code TEXT,
  error_message TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_daily_capacity INTEGER;
  v_slot_capacity INTEGER;
  v_allowed_slots TEXT[];
  v_slot_count INTEGER;
  v_daily_count INTEGER;
  v_weekly_count INTEGER;
  v_week_start DATE;
  v_week_end DATE;
  v_new_id BIGINT;
BEGIN
  -- Serialize concurrent bookings for the same date and for the same phone
  PERFORM pg_advisory_xact_lock(hashtext('slot_booking_date:' || p_date::TEXT));
  PERFORM pg_advisory_xact_lock(hashtext('slot_booking_phone:' || p_phone));

  -- Load active configuration (fallback to defaults if row missing)
  SELECT daily_capacity, slot_capacity, time_slots
    INTO v_daily_capacity, v_slot_capacity, v_allowed_slots
  FROM public.slot_configs
  WHERE id = 1;

  v_daily_capacity := COALESCE(v_daily_capacity, 1200);
  v_slot_capacity := COALESCE(v_slot_capacity, 120);

  IF v_allowed_slots IS NOT NULL AND NOT (p_time_slot = ANY(v_allowed_slots)) THEN
    RETURN QUERY SELECT NULL::BIGINT, 'INVALID_SLOT'::TEXT, 'Selected time slot is not available'::TEXT;
    RETURN;
  END IF;

  -- Check per-slot capacity
  SELECT COUNT(*) INTO v_slot_count
  FROM public.bookings
  WHERE date = p_date AND time_slot = p_time_slot;

  IF v_slot_count >= v_slot_capacity THEN
    RETURN QUERY SELECT
      NULL::BIGINT,
      'SLOT_FULL'::TEXT,
      format('This time slot is fully booked (%s/%s capacity reached)', v_slot_capacity, v_slot_capacity)::TEXT;
    RETURN;
  END IF;

  -- Check weekly booking limit (Sunday to Saturday, matching moment().startOf('week'))
  v_week_start := p_date - EXTRACT(DOW FROM p_date)::INTEGER;
  v_week_end := v_week_start + 6;

  SELECT COUNT(*) INTO v_weekly_count
  FROM public.bookings
  WHERE phone = p_phone
    AND date >= v_week_start
    AND date <= v_week_end;

  IF v_weekly_count > 0 THEN
    RETURN QUERY SELECT
      NULL::BIGINT,
      'WEEKLY_LIMIT'::TEXT,
      'You have already booked a slot this week. Only one booking per week is allowed.'::TEXT;
    RETURN;
  END IF;

  -- Check daily capacity
  SELECT COUNT(*) INTO v_daily_count
  FROM public.bookings
  WHERE date = p_date;

  IF v_daily_count >= v_daily_capacity THEN
    RETURN QUERY SELECT
      NULL::BIGINT,
      'DAILY_LIMIT'::TEXT,
      format('Daily booking limit reached (%s bookings)', v_daily_capacity)::TEXT;
    RETURN;
  END IF;

  -- Insert booking
  INSERT INTO public.bookings (name, phone, purpose, location, date, time_slot)
  VALUES (trim(p_name), trim(p_phone), trim(p_purpose), trim(p_location), p_date, p_time_slot)
  RETURNING id INTO v_new_id;

  RETURN QUERY SELECT v_new_id, NULL::TEXT, NULL::TEXT;
END;
$$;

-- Restrict RPC execution to service_role (backend only)
REVOKE ALL ON FUNCTION public.create_booking_atomic(TEXT, TEXT, TEXT, TEXT, DATE, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_booking_atomic(TEXT, TEXT, TEXT, TEXT, DATE, TEXT) TO service_role;

-- 6. Admin users allowlist (linked to Supabase auth.users)
CREATE TABLE IF NOT EXISTS public.admin_users (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  email TEXT NOT NULL UNIQUE,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_admin_users_active
  ON public.admin_users (user_id, is_active);

CREATE INDEX IF NOT EXISTS idx_admin_users_email_lower
  ON public.admin_users (lower(email));

ALTER TABLE public.admin_users ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "No public access to admin_users" ON public.admin_users;
CREATE POLICY "No public access to admin_users"
  ON public.admin_users
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);
