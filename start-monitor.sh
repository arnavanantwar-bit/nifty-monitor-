#!/bin/bash
# ─────────────────────────────────────────────────────────────────────────────
#  NIFTY Monitor Launcher
#
#  Wraps nifty-monitor.cjs with:
#    • caffeinate  — prevents Mac from sleeping during market hours
#    • Auto-restart — recovers silently from transient crashes / API blips
#    • Clean exit   — stops the loop when market closes (exit code 0)
#
#  Usage:
#    ./start-monitor.sh             # live mode (places real orders)
#    ./start-monitor.sh --dry-run   # dry-run (dialogs only, no orders)
#
#  Start this before 9:15 AM IST. Press Ctrl+C to stop at any time.
# ─────────────────────────────────────────────────────────────────────────────

cd "$(dirname "$0")"

MODE="$1"   # --dry-run or empty (live)

echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
if [ "$MODE" = "--dry-run" ]; then
  echo "  NIFTY Monitor Launcher  ⚠️  DRY-RUN"
else
  echo "  NIFTY Monitor Launcher  🔴 LIVE MODE"
fi
echo "  caffeinate  : ON  (Mac will not sleep)"
echo "  Auto-restart: ON  (recovers from crashes)"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo ""

ATTEMPT=0

while true; do
  ATTEMPT=$((ATTEMPT + 1))
  [ $ATTEMPT -gt 1 ] && echo "  [Restart #$ATTEMPT]"

  # caffeinate -i : prevent idle sleep for the lifetime of the child process
  caffeinate -i node nifty-monitor.cjs $MODE
  EXIT_CODE=$?

  if [ $EXIT_CODE -eq 0 ]; then
    # Clean shutdown — market closed or user pressed Ctrl+C inside the script
    echo ""
    echo "  ✅  Monitor exited cleanly. Done."
    break
  else
    echo ""
    echo "  ⚠️   Monitor crashed (exit code $EXIT_CODE)."
    echo "  ⏳  Restarting in 15 seconds... (Ctrl+C to abort)"
    sleep 15
  fi
done
