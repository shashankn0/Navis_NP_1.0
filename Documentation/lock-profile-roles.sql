-- Not run on any database as of 2026-12-21
-- Test on a Supabase branch or scratch project before running in the SQL editor
-- Use a trigger because RLS cannot compare the old and new role on update
-- Promote users from the SQL editor: the trigger locks roles for signed-in callers
-- Safe to run twice

CREATE OR REPLACE FUNCTION public.lock_profile_role()
RETURNS TRIGGER AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW; -- service role or SQL editor: allowed to set any role
  END IF;

  IF TG_OP = 'INSERT' THEN
    -- A user may create their own row, but only as a plain agent
    NEW.role := 'agent';
  ELSIF NEW.role IS DISTINCT FROM OLD.role THEN
    RAISE EXCEPTION 'The role of a profile can only be changed by an administrator (service role or SQL editor)'
      USING ERRCODE = '42501'; -- insufficient_privilege
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
-- Keep SECURITY INVOKER so auth.uid() sees the caller

DROP TRIGGER IF EXISTS lock_profile_role ON public.profiles;
CREATE TRIGGER lock_profile_role
  BEFORE INSERT OR UPDATE ON public.profiles
  FOR EACH ROW EXECUTE PROCEDURE public.lock_profile_role();

-- TEST BY HAND (on a branch or scratch project, not production). Replace <user-uuid> with the id
-- of a test user whose profile row exists
--
-- 1. As that user (SQL editor, simulating the app):
--      BEGIN;
--      SELECT set_config('request.jwt.claims', '{"sub":"<user-uuid>","role":"authenticated"}', true);
--      SET LOCAL ROLE authenticated;
--      UPDATE public.profiles SET role = 'admin' WHERE id = '<user-uuid>';
--    Expected: ERROR 42501 "The role of a profile can only be changed by an administrator ..."
--      ROLLBACK;
--
-- 2. Same setup, but UPDATE public.profiles SET full_name = 'Renamed' WHERE id = '<user-uuid>';
--    Expected: succeeds (only the role is locked). ROLLBACK afterwards
--
-- 3. In the plain SQL editor (no simulated user):
--      UPDATE public.profiles SET role = 'supervisor' WHERE id = '<user-uuid>';
--    Expected: succeeds. This is how you promote someone. Set it back after the test
