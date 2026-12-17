# Supabase integration tests

These tests exercise the local Supabase Auth/PostgREST stack, real organization and tenant RLS policies, and the offline IndexedDB queue. They are intentionally restricted to `localhost`, `127.0.0.1`, or `::1`; they cannot target the production project.

Start a local Supabase stack and apply the project's migrations using the Supabase CLI. Then provide the local API URL, its anon key, and the local service-role key:

```powershell
$env:VITE_SUPABASE_URL = 'http://127.0.0.1:54321'
$env:VITE_SUPABASE_ANON_KEY = '<local-anon-key>'
$env:SUPABASE_TEST_SERVICE_ROLE_KEY = '<local-service-role-key>'
npm run test:integration
```

The service-role key is used only for fixture setup and cleanup (creating users and removing the test customers/organizations). Requests under test use ordinary authenticated user sessions so RLS is active. Do not set these variables to hosted-project credentials.

Without all three variables, Node reports the integration cases as skipped. The regular `npm test` suite remains independent of Supabase infrastructure.
