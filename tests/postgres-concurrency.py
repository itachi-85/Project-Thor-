"""Run the migration and a real concurrent-writer test in network-isolated PostgreSQL."""
import concurrent.futures
import json
from pathlib import Path
import subprocess
import time
import uuid


MIGRATION = Path(__file__).resolve().parents[1] / "supabase/migrations/202612010001_thor_record_sync.sql"
IMAGE = "postgres:17-alpine"
OWNER = "11111111-1111-4111-8111-111111111111"
PROFILE = "thor-phase1-v1"


def run(*args, **kwargs):
    return subprocess.run(args, text=True, capture_output=True, check=True, **kwargs).stdout.strip()


def main():
    container = run("docker", "run", "--rm", "-d", "--network", "none", "-e", "POSTGRES_HOST_AUTH_METHOD=trust", IMAGE)
    try:
        for attempt in range(60):
            try:
                # PID 1 is the final server only; the setup daemon must finish.
                run("docker", "exec", container, "sh", "-c", "test \"$(cat /proc/1/comm)\" = postgres && pg_isready -U postgres")
                break
            except subprocess.CalledProcessError:
                if attempt == 59:
                    raise
                time.sleep(0.3)

        def sql(statement):
            return run("docker", "exec", "-i", container, "psql", "-XqAt", "-v", "ON_ERROR_STOP=1",
                       "-U", "postgres", input=statement)

        print(sql("SELECT version();"), flush=True)
        sql(f"""CREATE ROLE authenticated NOLOGIN;
          CREATE ROLE anon NOLOGIN;
          CREATE SCHEMA auth;
          CREATE TABLE auth.users(id uuid PRIMARY KEY);
          INSERT INTO auth.users VALUES ('{OWNER}');
          CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$
            SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;""")
        sql(MIGRATION.read_text())

        def submit(mutation, wait=0):
            payload = json.dumps([mutation])
            result = sql(f"""BEGIN;
               SET LOCAL ROLE authenticated;
               SET LOCAL request.jwt.claim.sub = '{OWNER}';
               SELECT public.thor_sync_push_v1($payload${payload}$payload$::jsonb);
               SELECT pg_sleep({wait});
               COMMIT;""")
            return json.loads(result.splitlines()[0])[0]

        def operation(body, base):
            return dict(opId=str(uuid.uuid4()), scope=PROFILE, type="workout", id=body["id"],
                        baseRevision=base, payload=body)

        body = dict(id="synthetic", date="2026-11-24", day=0, name="Initial workout", phase="Original",
                    plan=[dict(exercise="Bench", range="6–8", numbers=[1])], status="in-progress",
                    createdAt="2026-11-24T12:00:00Z")
        assert submit(operation(body, 0))["status"] == "applied"
        updates = [operation({**body, "status": "complete"}, 1),
                   operation({**body, "name": "Independent reviewer edit"}, 1)]
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            pending = [pool.submit(submit, update, 1) for update in updates]
            answers = [item.result() for item in pending]
        applied = next(result for result in answers if result["status"] == "applied")
        rejected = next(result for result in answers if result["status"] == "conflict")
        assert rejected["reason"] == "revision" and rejected["record"] == applied["record"]
        assert applied["record"]["revision"] == 2 and applied["record"]["cursor"] == 2
        assert submit(updates[0]) == answers[0] and submit(updates[1]) == answers[1]
        print("PASS Native PostgreSQL concurrent compare-and-set, commit-ordered cursor and exact replay", flush=True)
    finally:
        subprocess.run(["docker", "stop", container], capture_output=True, check=False)


if __name__ == "__main__":
    main()
