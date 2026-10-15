-- ==========================================================================================
-- HARDEN DOCUMENT ACCESS
-- Run in the Supabase SQL editor, on a STAGING copy of the project first.
--
-- Problem this fixes (from Documentation/supabase_setup.sql):
--   * RLS policies on documents / document_chunks are `USING (true)` / `WITH CHECK (true)` with no
--     `TO` clause, so they apply to EVERY role, including `anon`. The anon key is public (it ships
--     in the browser bundle), so anyone on the internet could read, edit and delete these tables
--     through the REST API, if the anon role has table privileges (the Supabase default).
--   * search_document_chunks / search_documents are SECURITY DEFINER (they bypass RLS) and were
--     left executable by PUBLIC, so the anon key could also call them over /rest/v1/rpc and read
--     every chunk of every document.
--   * insert_sample_document_data (a test helper) was executable by any signed-in user.
--
-- What it does:
--   * documents / document_chunks: signed-in users can READ everything. The knowledge base is
--     shared by design (there is no organization/tenant column anywhere in this schema).
--   * Clients cannot INSERT or UPDATE documents or document_chunks at all. Every legitimate write
--     goes through an edge function using the service-role key (which bypasses RLS). This matters
--     beyond tidiness: process-document downloads whatever storage_path a documents row names,
--     with the service-role key, so a client that could edit that column could aim the download
--     at any object in the bucket.
--   * DELETE on documents: only the uploader (documents.uploaded_by), or an admin / manager /
--     supervisor.
--   * `anon` loses all access to both tables.
--   * The search functions are callable only by service_role (the retrieve-similar-chunks edge
--     function, which authenticates the user itself, then queries with the service-role key).
--   * The sample-data helper is dropped.
--
-- READ BEFORE RUNNING
--   * This script removes EVERY existing policy on documents and document_chunks, not just the
--     ones created by supabase_setup.sql. A single leftover permissive policy would defeat the fix.
--   * The app calls edge functions that are NOT in this repository: list-documents,
--     delete-document, manage-api-key, update-user-settings, and others. If one of them reads or
--     writes `documents` with a user JWT (not the service-role key), test it after running this.
--     In particular, any such function that INSERTs or UPDATEs documents will now be denied (switch
--     it to the service-role key), and delete-document will fail for users who did not upload the
--     document unless they are admin / manager / supervisor.
--   * Storage bucket policies (the `documents` bucket) are NOT changed here. Review them too.
--   * Not run or tested against a live database by the author. Roll back with the block at the
--     bottom if something breaks.
-- ==========================================================================================

BEGIN;

-- ------------------------------------------------------------------------------------------
-- 1. Helper: is the caller an admin-like user? SECURITY DEFINER so the lookup on profiles is not
--    itself subject to profiles' RLS (avoids the recursion fixed in fix-rls-policies.sql).
-- ------------------------------------------------------------------------------------------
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

-- ------------------------------------------------------------------------------------------
-- 2. Row Level Security policies
-- ------------------------------------------------------------------------------------------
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

-- documents: everyone signed in may read (shared knowledge base)
CREATE POLICY documents_select_authenticated ON public.documents
  FOR SELECT TO authenticated
  USING (true);

-- documents: no client INSERT / UPDATE policies (see header). Deleting is limited to the uploader
-- or an admin-like user.
CREATE POLICY documents_delete_own_or_admin ON public.documents
  FOR DELETE TO authenticated
  USING (uploaded_by = auth.uid() OR public.is_document_admin());

-- document_chunks: read-only for signed-in users; the edge functions write with the service role
CREATE POLICY document_chunks_select_authenticated ON public.document_chunks
  FOR SELECT TO authenticated
  USING (true);

-- ------------------------------------------------------------------------------------------
-- 3. Table privileges (RLS is not enough if a role has no business touching the table at all)
-- ------------------------------------------------------------------------------------------
REVOKE ALL ON public.documents FROM anon;
REVOKE ALL ON public.document_chunks FROM anon;

REVOKE ALL ON public.documents FROM authenticated;
GRANT SELECT, DELETE ON public.documents TO authenticated;

REVOKE ALL ON public.document_chunks FROM authenticated;
GRANT SELECT ON public.document_chunks TO authenticated;

-- ------------------------------------------------------------------------------------------
-- 4. Search functions: service_role only; pin the search_path of the SECURITY DEFINER bodies
--    ("extensions" is where Supabase installs pgvector on most projects; "public" on others)
-- ------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.search_document_chunks(vector, double precision, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.search_documents(vector, double precision, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.search_document_chunks(vector, double precision, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.search_documents(vector, double precision, integer) TO service_role;

ALTER FUNCTION public.search_document_chunks(vector, double precision, integer)
  SET search_path = public, extensions, pg_temp;
ALTER FUNCTION public.search_documents(vector, double precision, integer)
  SET search_path = public, extensions, pg_temp;

-- ------------------------------------------------------------------------------------------
-- 5. Remove the test-data helper
-- ------------------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.insert_sample_document_data();

COMMIT;

-- ==========================================================================================
-- VERIFY (run after COMMIT)
-- ==========================================================================================
-- 1) Policies should be exactly the three created above (two SELECT, one DELETE):
--      SELECT tablename, policyname, roles, cmd FROM pg_policies
--      WHERE schemaname = 'public' AND tablename IN ('documents', 'document_chunks') ORDER BY 1, 2;
--
-- 2) From a terminal, with ONLY the public anon key; all four must now FAIL (401/403/empty):
--      curl -s "$SUPABASE_URL/rest/v1/documents?select=id&limit=1"            -H "apikey: $ANON_KEY"
--      curl -s "$SUPABASE_URL/rest/v1/document_chunks?select=id&limit=1"      -H "apikey: $ANON_KEY"
--      curl -s -X POST "$SUPABASE_URL/rest/v1/rpc/search_document_chunks" \
--           -H "apikey: $ANON_KEY" -H "Content-Type: application/json" \
--           -d "{\"query_embedding\": $(python -c 'print([0.1]*384)'), \"similarity_threshold\": 0, \"match_count\": 5}"
--      curl -s -X DELETE "$SUPABASE_URL/rest/v1/documents?id=eq.00000000-0000-0000-0000-000000000000" -H "apikey: $ANON_KEY"
--
-- 3) In the app, signed in: list documents, search, upload a .txt, delete one you uploaded.

-- ==========================================================================================
-- ROLLBACK (restores the previous, open behaviour: only use it to get unblocked)
-- ==========================================================================================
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
