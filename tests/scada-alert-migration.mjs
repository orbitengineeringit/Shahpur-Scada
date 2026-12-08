import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

// Run against an isolated PostgreSQL engine. Supply the installed PGlite
// package directory as the first argument if it lives outside this project.
const require = createRequire(import.meta.url);
const { PGlite } = require(process.argv[2] ?? '@electric-sql/pglite');
const root = new URL('../', import.meta.url);
const source = async path => (await readFile(new URL(path, root), 'utf8')).replaceAll('\r\n', '\n');
const migration = file => source(`supabase/migrations/${file}`);
const db = new PGlite();

try {
  // Platform extension APIs are represented without external network and background jobs.
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE PUBLICATION supabase_realtime;
    CREATE SCHEMA cron; CREATE SCHEMA net; CREATE SCHEMA vault;
    CREATE TABLE cron.job (jobid bigint GENERATED ALWAYS AS IDENTITY, jobname text PRIMARY KEY,
      schedule text, command text, active boolean DEFAULT true);
    CREATE FUNCTION cron.schedule(text, text, text) RETURNS bigint LANGUAGE SQL AS $$
      INSERT INTO cron.job(jobname, schedule, command) VALUES ($1, $2, $3)
      ON CONFLICT (jobname) DO UPDATE SET schedule = excluded.schedule, command = excluded.command
      RETURNING jobid
    $$;
    CREATE TABLE net.requests(request_id bigint GENERATED ALWAYS AS IDENTITY, url text, headers jsonb,
      body jsonb, timeout_milliseconds integer);
    CREATE FUNCTION net.http_post(url text, headers jsonb, body jsonb, timeout_milliseconds integer)
    RETURNS bigint LANGUAGE SQL AS $$ INSERT INTO net.requests(url, headers, body, timeout_milliseconds)
      VALUES ($1, $2, $3, $4) RETURNING request_id $$;
    CREATE TABLE vault.secrets(id uuid DEFAULT gen_random_uuid(), secret text, name text UNIQUE);
    CREATE VIEW vault.decrypted_secrets AS SELECT id, secret AS decrypted_secret, name FROM vault.secrets;
    CREATE FUNCTION vault.create_secret(text, text) RETURNS uuid LANGUAGE SQL AS $$
      INSERT INTO vault.secrets(secret, name) VALUES ($1, $2) RETURNING id $$;
    CREATE FUNCTION vault.update_secret(uuid, text) RETURNS void LANGUAGE SQL AS $$
      UPDATE vault.secrets SET secret = $2 WHERE id = $1 $$;
  `);

  const initial = await migration('20251231212823_remix_migration_from_pg_dump.sql');
  for (const statement of ['CREATE TYPE public.tag_section', 'CREATE TABLE public.historian_logs', 'CREATE TABLE public.tag_config']) {
    const start = initial.indexOf(statement);
    if (start < 0) throw new Error(`Missing base schema statement ${statement}`);
    await db.exec(initial.slice(start, initial.indexOf('\n);', start) + 3));
  }
  const wtp = await migration('20260218075856_c2f4a1d8-f787-4022-b3c0-446833eea356.sql');
  await db.exec(wtp.match(/ALTER TYPE public\.tag_section ADD VALUE[^;]+;/)[0]);
  await db.exec(await migration('20260919143000_harden_historian_snapshots.sql'));
  await db.exec(await migration('20260919212000_durable_telemetry.sql'));
  await db.exec(await migration('20260919213000_fix_telemetry_section_cast.sql'));
  await db.exec(`INSERT INTO public.tag_config(tag_id, section, label) VALUES ('OHT1-LT', 'oht', 'Water level');`);
  await db.exec(await source('tests/telemetry-persistence.sql'));
  console.log('Existing telemetry persistence SQL passed against the repository enum and table definitions');

  const alerts = await migration('20261208090000_shahpur_scada_alerts.sql');
  const platformExtensions = /^CREATE EXTENSION IF NOT EXISTS (?:pg_cron|pg_net|supabase_vault);\n/gm;
  await db.exec(alerts.replace(platformExtensions, ''));
  await db.exec(await source('tests/scada-alert-persistence.sql'));
  console.log('Alert migration and SQL behavior passed with isolated cron, HTTP and Vault adapters');
} catch (error) {
  console.error(`Migration verification failed: ${error.message}`);
  if (error.where) console.error(error.where);
  process.exitCode = 1;
} finally {
  await db.close();
}
