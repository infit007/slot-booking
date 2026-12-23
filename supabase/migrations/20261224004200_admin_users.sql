-- ============================================================================
-- Migration: Add public.admin_users table for Supabase Auth admin allowlist
-- Source of truth: server/sql/schema.sql (keep in sync)
-- Safe to re-run (idempotent).
-- ============================================================================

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

-- Enable RLS: deny direct client access via anon/authenticated roles.
-- Backend verifies JWT via Supabase Auth and checks this table over pg.Pool.
ALTER TABLE public.admin_users ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "No public access to admin_users" ON public.admin_users;
CREATE POLICY "No public access to admin_users"
  ON public.admin_users
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

-- ----------------------------------------------------------------------------
-- Seed initial admin user (run manually in Supabase Dashboard -> SQL Editor
-- AFTER creating the user in Authentication -> Users -> Add user):
--
--   INSERT INTO public.admin_users (user_id, email, is_active)
--   SELECT id, email, true
--   FROM auth.users
--   WHERE lower(email) = lower('admin@example.com')
--   ON CONFLICT (user_id) DO UPDATE
--     SET is_active = true, updated_at = NOW();
-- ----------------------------------------------------------------------------
