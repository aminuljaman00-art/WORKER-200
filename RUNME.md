# PortPos → Nagad — 15 worker fleet (`auto/`)

## Start

Double-click desktop shortcut **"PortPos Nagad 15"**
(`C:\Users\Administrator\Desktop\PortPos Nagad 15.lnk` → `auto\start.ps1` → `node auto\runner.js`).

What happens:

1. Dedicated Chrome launches (own profile `auto\chrome-profile`, own debug port **9333**).
2. 15 tabs open, one per worker id **51..65**, each already on `https://gp.portpos.com/`
   with **Postpaid** selected. This takes ~2.5 min the first time (sequential, ~9–20 s/tab).
3. `all tabs parked. waiting for API data ...` — **no automation runs yet**.
4. Every worker id is polled every **5 s** (`/api/get-data?worker=NN`).
   `NO_DATA` → stay parked. First row for worker NN → that tab runs one job.
5. After the job the tab is closed and re-parked; the worker goes back to waiting.
6. **Closing the terminal window stops everything** (SIGBREAK/SIGINT handler closes tabs,
   kills the runner's Chrome child, exits).

## Files

| file | role |
|---|---|
| `runner.js` | fleet orchestrator: chrome, tab parking, 5 s poll, dedupe, job dispatch |
| `worker.js`  | one job: portal → postpaid → number/amount → invoice → Mobile+Nagad → PAY → 11-digit account → OTP → PIN → reports |
| `lib/cdp.js` | CDP client (`/json/new` needs **PUT**), dedicated browser launch |
| `lib/portal.js` | PortPos DOM ops, React-safe value setter, real key events for the digit boxes |
| `lib/nagad.js` | OTP/PIN fill, stage detection, report API (`/api/report`, `/api/loan-failed`) |
| `start.ps1` | what the shortcut runs |
| `make-shortcut.ps1` | (re)creates the desktop shortcut |
| `logs/worker-<id>.log` | per-worker job log |
| `state/worker-<id>.json` | per-worker live state |

## Rules baked in

- **Postpaid always** — `input#postpaid` is clicked on every parked tab and re-checked before submit.
- Tabs are fully independent; **no serial lock**. Only shared thing is the browser + API.
- `worker=51..65` is sent as-is to `/api/report`.
- `SHOW_CODE` exactly once per job; DONE only for `WRONG_NUMBER|REVIEW|REVERIFY_BALANCE`.
- `MAX_OTP_ATTEMPTS=3`, `MAX_PIN_ATTEMPTS=2`, `SUBMIT_NO_RESULT_MS=25000`, job budget 5 min.

## Known traps (do not re-learn)

- `payment.portpos.com` has 3 `.tab-pane`s; the hidden Cards pane holds a **disabled** "PAY BDT"
  button → always filter `offsetParent !== null`.
- Nagad is `.logo-item` **index 1**, the only enabled one; logos carry no text, match className.
- `#amount` ignores simulated typing → native value setter + `input`/`change`.
- Nagad checkout renders in the same page: poll `checkoutInfo()` until `stage` changes,
  a single read right after PAY still says `unknown`.
- The API occasionally returns junk before the JSON → parse from the first `{`.

## Open item

Queue for workers 51–65 is still `NO_DATA`. The first real row's JSON is how we learn the
real Nagad-account field name (`worker.js → Worker.pick` candidate list already covers the
likely names and prints the raw row keys when a job lands).
