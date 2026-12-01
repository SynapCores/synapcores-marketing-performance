# Dashboard rollups timer (agentNet)

The app folds `pm_events` into the `pm_roll_*` tables (see `src/lib/rollups/plan.ts`).
At boot it runs one refresh itself (and a full backfill the first time); after that this
timer calls it every 2 minutes.

Install (root):

    install -m 755 mktperf-rollups-refresh.sh /usr/local/sbin/mktperf-rollups-refresh.sh
    install -m 644 mktperf-rollups.service mktperf-rollups.timer /etc/systemd/system/
    systemctl daemon-reload && systemctl enable --now mktperf-rollups.timer

Check: `systemctl list-timers mktperf-rollups.timer`, `journalctl -u mktperf-rollups.service`
(silent on success), `journalctl -u mktperf-app | grep '\[rollups\]'` (full rebuilds, slow
runs, an hourly summary).

Remove: `systemctl disable --now mktperf-rollups.timer`, then delete the three files and
`systemctl daemon-reload`. With the timer gone the rollups age past ROLLUP_MAX_AGE_MS
(10 min) and the dashboard reads `pm_events` live again. `DASHBOARD_ROLLUPS=off` in the
app's environment turns the feature off entirely.

Notes:

- One app process per engine: the refresh's single flight is per process. A second app
  process against the same engine (e.g. a debug `next start`) could delete the other's
  uncommitted rows mid-run.
- The timer reads the token from `/var/lib/mktperf-app/rollup-refresh.token`. If the app's
  `ROLLUP_TOKEN_FILE` is ever moved, set the same path for the timer
  (`Environment=ROLLUP_TOKEN_FILE=…` in a drop-in for mktperf-rollups.service).
