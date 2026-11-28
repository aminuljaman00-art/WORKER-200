# WORKER-200 — PortPos -> Nagad fleet (15 tabs)

Windows/Node automation that drives 15 dedicated Chrome tabs, one per worker id (**51..65**), and
pays each customer row on the PortPos gateway with **Nagad**. Every 5 s the runner polls the API for
all 15 ids; a tab only starts working when a row arrives, otherwise it stays parked.

## What it does

- Polls `GET /api/get-data?worker=N` for `N = 51..65` every 5 s, all in parallel (no serial lock).
- Freezes every delivered row to `jobs\` **before** touching the portal (the API serves a row once).
- Per job: portal -> Postpaid + fixed mobile number + amount -> verify -> CONTINUE -> Nagad -> account
  number from the row's `phone` -> OTP -> PIN -> result.
- Reports back with `GET /api/report?status=...&id=<cid>&worker=N` / `/api/loan-failed`.
- On success the tab stays on the result page; on any error the tab is closed and re-parked.

## Requirements

- Windows, Node.js 18+ (the shortcut uses `C:\Program Files\OpenClawDesk\resources\node\node.exe`,
  edit `start.ps1` if your path differs).
- Google Chrome installed (the script launches its own copy on CDP port **9333** with the profile in
  `chrome-profile\`).

## Setup

1. Clone this repo somewhere **without spaces issues** (any folder is fine) and keep the layout
   (`runner.js` + `lib\` together).
2. Set the API host in `lib\config.js` -> `API_BASE`.
3. Optional: change the fixed portal number in `worker.js` -> `TARGET_PHONE`.
4. Run `start.ps1` (or the desktop shortcut made by `make-shortcut.ps1`). A terminal opens and logs
   everything live; closing the terminal kills the script **and** its dedicated Chrome.

## Files

| File | Role |
| --- | --- |
| `start.ps1` | entry point: banner + `node runner.js` |
| `runner.js` | poll loop, tab repair/re-park, dispatch, single-instance lock (`state\runner.lock`) |
| `worker.js` | one job end to end (row -> portal -> Nagad -> reports) |
| `lib\cdp.js` | tiny Chrome DevTools Protocol client (no puppeteer) |
| `lib\portal.js` | PortPos DOM helpers (`checkoutInfo`, `fillNumberAmount`, `submitContinue`, ...) |
| `lib\nagad.js` | Nagad checkout helpers + report/status calls + text markers |
| `lib\config.js` | `API_BASE` |
| `watch.ps1` | second window that tails `logs\runner.log` |
| `_manual.js` | manual driver (same logic) - `node _manual.js`, `--once`, `--ids 51,57`, `--row "..."` |
| `_report_now.js` | one-off report: `node _report_now.js <cid> <worker> [status]` |
| `_tabdump.js` | read-only dump of a tab (visible text, buttons, input boxes) |
| `_watchassign.js` | read-only watcher for API session assignment |

## Runtime folders (created automatically, not in the repo)

- `jobs\` - frozen rows (delivered + `done\`)
- `logs\` - `runner.log`, `worker-<id>.log`
- `state\` - `runner.lock`
- `chrome-profile\` - the dedicated Chrome profile

## Report statuses

`SHOW_CODE` (once, when the OTP screen appears) · `WRONG_OTP` (attempts 1-2) · `WRONG_PIN` (1st) ·
`REVIEW` + `DONE` (3rd OTP / 2nd PIN / expired / unknown) · `loan-failed` then `DONE` on success ·
no report when the code/PIN never arrives.
