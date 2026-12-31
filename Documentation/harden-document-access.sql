-- Not tested on a live database
-- Run in the Supabase SQL editor on a staging copy first
-- The base setup allows public access to document tables and search functions
-- This script replaces every document and chunk policy: one permissive policy would reopen access
-- Keep client writes disabled: an edited storage_path could aim the service-role download at any object in the bucket
-- delete-document with a user JWT will fail unless the caller uploaded the file or is admin, manager or supervisor
-- Move deployed insert and update operations to the service role
-- Review the separate storage bucket policies
-- Use the rollback block below if staging tests fail

BEGIN;

-- SECURITY DEFINER avoids recursive profile policy evaluation
CREATE OR REPLACE FUNCTION public.is_document_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.id = auth.uid()
      AND p.role::text IN ('admin', 'manager', 'supervisor')  -- ::text: role_enum may not list every value
  );
$$;

REVOKE ALL ON FUNCTION public.is_document_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_document_admin() TO authenticated, service_role;

ALTER TABLE public.documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.document_chunks ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  pol record;
BEGIN
  FOR pol IN
    SELECT policyname, tablename
    FROM pg_policies
    WHERE schemaname = 'public' AND tablename IN ('documents', 'document_chunks')
  LOOP
    EXECUTE format('DROP POLICY %I ON public.%I', pol.policyname, pol.tablename);
  END LOOP;
END
$$;

CREATE POLICY documents_select_authenticated ON public.documents
  FOR SELECT TO authenticated
  USING (true);

CREATE POLICY documents_delete_own_or_admin ON public.documents
  FOR DELETE TO authenticated
  USING (uploaded_by = auth.uid() OR public.is_document_admin());

CREATE POLICY document_chunks_select_authenticated ON public.document_chunks
  FOR SELECT TO authenticated
  USING (true);

REVOKE ALL ON public.documents FROM anon;
REVOKE ALL ON public.document_chunks FROM anon;

REVOKE ALL ON public.documents FROM authenticated;
GRANT SELECT, DELETE ON public.documents TO authenticated;

REVOKE ALL ON public.document_chunks FROM authenticated;
GRANT SELECT ON public.document_chunks TO authenticated;

-- Service role only: SECURITY DEFINER search functions bypass RLS
REVOKE ALL ON FUNCTION public.search_document_chunks(vector, double precision, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.search_documents(vector, double precision, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.search_document_chunks(vector, double precision, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.search_documents(vector, double precision, integer) TO service_role;

-- Pin the search path for SECURITY DEFINER functions
ALTER FUNCTION public.search_document_chunks(vector, double precision, integer)
  SET search_path = public, extensions, pg_temp;
ALTER FUNCTION public.search_documents(vector, double precision, integer)
  SET search_path = public, extensions, pg_temp;

DROP FUNCTION IF EXISTS public.insert_sample_document_data();

COMMIT;

-- Verify after COMMIT: expect two SELECT policies and one DELETE policy
--      SELECT tablename, policyname, roles, cmd FROM pg_policies
--      WHERE schemaname = 'public' AND tablename IN ('documents', 'document_chunks') ORDER BY 1, 2;
--
-- Check public anonymous access: all four requests must fail or return no rows
--      curl -s "$SUPABASE_URL/rest/v1/documents?select=id&limit=1"            -H "apikey: $ANON_KEY"
--      curl -s "$SUPABASE_URL/rest/v1/document_chunks?select=id&limit=1"      -H "apikey: $ANON_KEY"
--      curl -s -X POST "$SUPABASE_URL/rest/v1/rpc/search_document_chunks" \
--           -H "apikey: $ANON_KEY" -H "Content-Type: application/json" \
--           -d "{\"query_embedding\": $(python -c 'print([0.1]*384)'), \"similarity_threshold\": 0, \"match_count\": 5}"
--      curl -s -X DELETE "$SUPABASE_URL/rest/v1/documents?id=eq.00000000-0000-0000-0000-000000000000" -H "apikey: $ANON_KEY"
--
-- Sign in and test listing, searching, uploading and deleting your upload

-- Roll back only to recover service: this restores public access
-- BEGIN;
-- DO $$ DECLARE pol record; BEGIN
--   FOR pol IN SELECT policyname, tablename FROM pg_policies
--              WHERE schemaname = 'public' AND tablename IN ('documents', 'document_chunks')
--   LOOP EXECUTE format('DROP POLICY %I ON public.%I', pol.policyname, pol.tablename); END LOOP;
-- END $$;
-- CREATE POLICY documents_select ON public.documents FOR SELECT USING (true);
-- CREATE POLICY documents_insert ON public.documents FOR INSERT WITH CHECK (true);
-- CREATE POLICY documents_update ON public.documents FOR UPDATE USING (true);
-- CREATE POLICY documents_delete ON public.documents FOR DELETE USING (true);
-- CREATE POLICY document_chunks_select ON public.document_chunks FOR SELECT USING (true);
-- CREATE POLICY document_chunks_insert ON public.document_chunks FOR INSERT WITH CHECK (true);
-- CREATE POLICY document_chunks_update ON public.document_chunks FOR UPDATE USING (true);
-- CREATE POLICY document_chunks_delete ON public.document_chunks FOR DELETE USING (true);
-- GRANT ALL ON public.documents, public.document_chunks TO anon, authenticated;
-- GRANT EXECUTE ON FUNCTION public.search_document_chunks(vector, double precision, integer) TO PUBLIC;
-- GRANT EXECUTE ON FUNCTION public.search_documents(vector, double precision, integer) TO PUBLIC;
-- COMMIT;
