# Changes in this defensive fork

This file records what this fork changed relative to the upstream
[gommzystudio/device-activity-tracker](https://github.com/gommzystudio/device-activity-tracker),
why each change was made, and what has actually been verified. The README
describes how to run the tool. This file is the audit trail.

## Summary

The upstream project proved the research idea: time the delivery receipt,
infer device state. It was not safe to run as shipped. It bound to all
interfaces, had no access control, logged full phone numbers, tracked any
number typed into the box, and classified state from a plain average against
a single threshold. This fork keeps the RTT research function and fixes those
problems. It does not add new tracking capability.

## Consent and privacy

- **Consent gate (web UI).** Adding a target requires ticking a consent
  checkbox and choosing a basis: own number or explicit agreement. The server
  re-validates both fields; a hand-crafted socket message without them is
  rejected. The declared basis is stored with the masked target.
- **Consent gate (CLI).** Input must start with `OWN` or `AGREED` before the
  number, for example `OWN 491701234567`. Anything else is rejected and the
  prompt repeats.
- **Honest limit.** Consent here is a self-declaration by the operator. The
  software records the claim; it cannot verify the other person agreed.
- **Masked identifiers.** Phone numbers and JIDs appear in main logs and in
  stored records as `***` plus the last two digits. Full numbers are not
  written to the measurement store.
- **Honest limit.** Masking is not anonymisation. Last two digits plus
  timestamps and activity patterns can still identify someone in context.
  Exports remain personal data.

## Server security

- **Localhost by default.** The backend binds to `127.0.0.1` unless `HOST` is
  set. A non-localhost `HOST` without `TRACKER_AUTH_TOKEN` makes the server
  refuse to start, instead of silently exposing an open tracker.
- **Access token.** Socket.IO connections
  and `GET /api/export` require it. Comparison uses a timing-safe equality
  check. The dashboard sends the token from its token box; it applies after a
  page reload.
- **Single CORS origin.** Only `CLIENT_ORIGIN` (default
  `http://localhost:3000`) is allowed, for both HTTP and Socket.IO.
- **Rate limit.** Add-contact attempts are limited to 30 per minute per
  socket. Probe interval slowed to every 3.0 to 3.5 seconds, from roughly
  every 2 seconds upstream, which reduces load on the target device and the
  messaging network.
- **Request size cap.** JSON request bodies are limited to 32 KB.
- **Known limits, unchanged by this fork.** No TLS, so the token does not
  protect against a network observer. The dashboard stores the token in
  browser tab `sessionStorage`. `GET /health` is unauthenticated and reveals only
  that the server is up. Keep the server on localhost.

## Correctness fixes

- **Probe timing.** The WhatsApp reaction probe now records its start time
  before sending, matching the delete probe. Upstream recorded it after the
  send call, which understated RTT for that method.
- **Listener cleanup.** Stopping WhatsApp tracking removes the message,
  receipt, and presence listeners. Signal tracking removes its WebSocket
  listeners. Upstream left listeners attached, so stopped sessions kept
  processing events and could double-count after a restart.
- **No blind postinstall.** Removed the upstream install script that
  automatically installed client dependencies. Install both packages
  explicitly, preferably with `--ignore-scripts`.

## Classification and accuracy

Upstream used a running average and one threshold at 90 percent of the
median. One network spike could flip the displayed state. The fork replaces
that with a per-device classifier in `src/stats.ts`:

- **Calibration.** First 12 usable samples build the baseline only. State
  shows "Calibrating" and confidence is capped at 40 percent.
- **Median and MAD.** Centre is the median RTT. Spread is MAD (median
  absolute deviation) converted to a sigma estimate, with a floor so a very
  stable network does not produce hair-trigger thresholds.
- **Outlier rejection.** Samples over 5000 ms, non-finite samples, and
  samples beyond 6 sigma from the median are rejected and counted.
- **EWMA smoothing.** The newest sample carries 35 percent weight, so the
  signal reacts to real changes without chasing single spikes.
- **Hysteresis.** Two thresholds form a band around the median. Readings
  inside the band keep the current state instead of flip-flopping.
- **Confirmation.** A state change needs 3 consecutive samples in agreement.
- **Rolling window.** The last 300 samples per device form the baseline, so
  it adapts slowly when the device changes network.
- **Confidence.** Shown in updates and the UI. It is a heuristic from sample
  count and distance from the median, capped at 95 percent. It is a
  signal-quality score, not measured accuracy, and the docs say so wherever
  it appears.

## Persistence and export

- Measurements append to `data/measurements.jsonl` (override with
  `DATA_FILE`). Each record holds timestamp, platform, masked target, state,
  RTT, and where available confidence and median. Consent events are recorded
  in the same file with the declared basis.
- `GET /api/export` returns the last 1000 records as JSON.
  `GET /api/export?format=csv` returns the last 5000 as CSV.
- When a token is set, export requires the `x-tracker-token` header.
- The data file is plain text and unencrypted. Protect it like any other
  research record and delete it when the test ends.

## Tests

Unit tests in `test/core.test.ts` cover the classifier (calibration,
smoothing, state changes), consent validation, identifier masking, token
matching, the rate limiter, and store append plus CSV export.

```bash
npm test
npm run typecheck
```

## Verification status

Verified:

- Backend TypeScript typecheck passes.
- Unit tests pass.
- Local smoke test: server health endpoint responds, and export returns 401
  without the token when a token is set.

Not verified yet:

- Live WhatsApp or Signal tracking end to end. That needs a linked account
  and a consented target, which this environment does not have.
- Client production build. It was not run.
- Docker Compose runtime. Compose was hardened and reviewed, but not run because this VM has no Docker daemon.
- Real-world accuracy. No labelled test against known device states has been
  run, so no accuracy percentage is claimed anywhere in these docs.

## How to run the verified path

```bash
npm install --ignore-scripts
cd client && npm install --ignore-scripts && cd ..

export TRACKER_AUTH_TOKEN="$(openssl rand -hex 32)"
npm run start:server        # needs Docker for the Signal API setup step
# WhatsApp only, no Docker: npx tsx src/server.ts
```

In a second terminal:

```bash
npm run start:client
```

Open `http://localhost:3000`, paste the token into the token box at the top, link WhatsApp or Signal, complete the consent step, then add
the number. Wait for calibration (12 usable samples) before reading a state.

CLI (WhatsApp only):

```bash
npm start
# answer the consent prompt like: OWN 491701234567
```

## Remaining work, in priority order

1. Live verification with a consented target on both platforms, including a
   labelled accuracy test: phone in hand, phone locked, airplane mode.
2. Verify the hardened Docker Compose stack on an isolated machine.
3. Run and fix the client production build.
4. Consider encrypting the measurement store at rest.
5. Record probe method and network type in each measurement, so exports can
   be compared fairly across sessions.

## Activity timeline, alerts, network change

- **24h activity timeline.** Each contact card shows a colored last-24-hours
  bar: Online green, Standby amber, Offline red, Calibrating/Uncertain grey,
  with legend totals and segment times. It is built from samples received in
  this browser session, so a reload starts a fresh timeline.
- **State change alerts.** Optional browser notification and sound toggles in
  the dashboard, stored on this device only. Alerts fire on estimated state
  changes outside Calibrating, at most once per contact per 30 seconds.
- **Network change guess.** A per-device detector compares recent median RTT
  against the earlier baseline. A sustained shift of about 1.8x or more is
  shown as a possible network change (for example WiFi to mobile data) with a
  confidence score. It is a timing guess only: congestion, VPN, or battery
  saver can look identical.
