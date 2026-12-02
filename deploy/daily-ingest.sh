#!/bin/bash
# Stock Buddy daily ingest wrapper (launchd: com.stockbuddy.daily-ingest).
# Sun–Thu 15:15 (after DSE close) + 19:00 retry. The 19:00 run exits early
# if an ingest_daily already succeeded today at/after 15:00 local.
# Also rotates ~/.stock-buddy/daily-ingest.log when > 5 MB (keeps one .1 copy).
REPO=/Users/kuntal/Developer/skill/my-skills
DB="$REPO/data/stockbuddy.sqlite"
LOG="$HOME/.stock-buddy/daily-ingest.log"
export PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin

# Copy-truncate rotation: launchd holds the log fd open (append mode), so copy then truncate in place.
if [ -f "$LOG" ] && [ "$(stat -f %z "$LOG")" -gt $((5*1024*1024)) ]; then
  cp "$LOG" "$LOG.1" && : > "$LOG"
fi

echo "===== $(date '+%Y-%m-%d %H:%M:%S %Z') daily-ingest wrapper start ====="
cutoff_ms=$(( $(date -j -v15H -v0M -v0S +%s) * 1000 ))
if [ "${FORCE:-0}" != "1" ] && [ "$(date +%H)" -ge 17 ]; then
  ok=$(/usr/bin/sqlite3 "$DB" "select count(*) from ingest_runs where job_name='ingest_daily' and status='ok' and started_at >= $cutoff_ms;" 2>/dev/null || echo 0)
  if [ "${ok:-0}" -gt 0 ]; then
    echo "ingest_daily already succeeded today after 15:00 — skipping retry run."
    exit 0
  fi
fi

cd "$REPO" || exit 1
/opt/homebrew/bin/npm run ingest:daily
rc=$?
echo "===== $(date '+%Y-%m-%d %H:%M:%S %Z') daily-ingest wrapper end (exit $rc) ====="
exit $rc
