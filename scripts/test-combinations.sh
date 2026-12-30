#!/usr/bin/env bash
set -euo pipefail

# Use a private cluster even when the shell has production credentials.
if command -v brew >/dev/null; then
  export PATH="$(brew --prefix postgresql@17)/bin:$PATH"
fi
unset PGHOSTADDR PGSERVICE PGOPTIONS PGDATABASE DATABASE_AUTHENTICATED_URL
scratch=$(mktemp -d /tmp/tape-combinations.XXXXXXXX)
cleanup() {
  if [[ -f "$scratch/db/postmaster.pid" ]]; then
    pg_ctl -D "$scratch/db" -m fast -w stop >/dev/null || return
  fi
  rm -rf "$scratch"
}
trap cleanup EXIT
export PGHOST=127.0.0.1 PGUSER=ci
PGPORT=$(node -e 'const server=require("net").createServer(); server.listen(0,"127.0.0.1",()=>{console.log(server.address().port); server.close()})')
PGPASSWORD=$(node -p 'require("crypto").randomBytes(18).toString("hex")')
export PGPORT PGPASSWORD
printf '%s\n' "$PGPASSWORD" > "$scratch/password"
initdb -D "$scratch/db" -U ci -A scram-sha-256 --pwfile="$scratch/password" --no-sync --locale=C -E UTF8 >/dev/null
pg_ctl -D "$scratch/db" -o "-h 127.0.0.1 -k $scratch -p $PGPORT -F" -w start -l "$scratch/server.log" >/dev/null || { cat "$scratch/server.log"; exit 1; }
createdb meeting_note
createdb tape_workflow_test
base="postgresql://ci:$PGPASSWORD@127.0.0.1:$PGPORT"
export DATABASE_URL="$base/meeting_note" TAPE_SHARING_TEST_DATABASE="$base/meeting_note"
export TAPE_RECORDER_TEST_DATABASE="$base/tape_workflow_test"
node scripts/migrate.mjs

# Run the independent suites in parallel and report both failures.
npm run test:hegel &
rules=$!
failed=0
TAPE_EXPLORATION=1 vitest run tests/upload-recording-import.integration.test.ts tests/meeting-lifecycle.integration.test.ts || failed=1
wait "$rules" || failed=1
echo "Combination checks finished in ${SECONDS}s"
exit "$failed"
