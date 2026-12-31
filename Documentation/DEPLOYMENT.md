# Supabase deployment (PowerShell)

Order matters. Try this on a staging or throwaway project first. Never deploy with
`--no-verify-jwt`: it switches off the gateway's token check.

## 0. Go to the repo root (the folder that contains `supabase\functions`)

```powershell
cd "<path to your clone of Navis_NP_1.0>"
```

## 1. Link the CLI to your Supabase project (Project Settings > General > Reference ID)

```powershell
npx supabase link --project-ref <YOUR-PROJECT-REF>
```

## 2. Database (Supabase dashboard > SQL editor), in this order

1. `Documentation\supabase_setup.sql`: tables, vector indexes, search functions. New projects
   only: it creates OPEN policies for testing. It does not create every table the app uses (for
   example `profiles`, `calls` and `tickets`), so those must already exist.
2. `Documentation\harden-document-access.sql`: closes those policies and the search functions.
   **Read its header first:** some edge functions the app calls are not in this repo, so test the
   app afterwards.

## 3. Deploy the three document functions

`supabase\functions\_shared` (the embedding module) is bundled into each one automatically.
Embeddings use Supabase's built-in `gte-small` model: no API key and no secret to set.
Optional secret: `DOCUMENTS_BUCKET` (defaults to `documents`).

```powershell
npx supabase functions deploy upload-document
npx supabase functions deploy process-document
npx supabase functions deploy retrieve-similar-chunks
```

## 4. Re-index documents that were embedded by the old mock

Existing chunks are not searchable until you do. The service role key is a server-side secret:
never commit it or put it in the browser app.

```powershell
$env:SUPABASE_URL = "https://<YOUR-PROJECT-REF>.supabase.co"
$env:SUPABASE_SERVICE_ROLE_KEY = "<service role key: Project Settings > API>"
node Backend\scripts\reprocess-documents.mjs          # dry run: lists the documents
node Backend\scripts\reprocess-documents.mjs --yes    # reprocess them, one at a time
```

## 5. Verify

```powershell
npx supabase functions list
```

## Function tests (local, no install, Node 22.18+)

```powershell
node --test supabase\functions\process-document\lib\document-processor.test.ts
node --test supabase\functions\process-document\lib\office-extractor.test.ts
node --test supabase\functions\_shared\embedding-generator.test.ts
cd supabase\functions\process-document\test; node --import ./register.mjs --test handler.test.mts
```

## Troubleshooting

```powershell
# Function logs
npx supabase functions logs process-document
npx supabase functions logs retrieve-similar-chunks

# Serve locally. Supabase says the built-in embedding model works in local setups too; if
# `Supabase.ai` is undefined, update the Supabase CLI so its Edge Runtime is v1.36.0 or newer.
npx supabase functions serve
```
