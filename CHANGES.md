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
problems. Later additions are consent-gated research measurement features
only: a three-state estimate with confidence, per-device receipt separation,
a slower Samsung probe profile, ground-truth labelling with accuracy and
confusion reporting, a separability verdict, and own-connection health.
Battery or data drain, prekey drain, and stealth or rate-limit evasion are
explicitly not included.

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

## Consent-gated research features

These features measure the Careless Whisper leak more honestly on the
operator's own device, or on a device whose owner explicitly agreed to the
test. The consent gate above applies before any of them run. None of them
removes a safeguard.

- **Three-state estimate with confidence.** The classifier now reports
  Foreground (fastest receipts, consistent with the app open), ScreenOn
  (middle band, screen on but app not in the foreground), and Standby (slow
  receipts, locked or dozing), plus Offline when no receipt returns before
  the timeout. Each state carries a confidence score. Confidence stays a
  heuristic signal-quality score, capped as before, and is never measured
  accuracy. When bands overlap or confidence is low, the output is Uncertain
  instead of a forced label. ScreenOn is expected to be the weakest state
  because its timing sits between the other two.
- **Per-device receipt separation and count.** Receipts from different
  devices on the same account (phone, tablet, linked desktop or web) are
  kept in separate sample streams with separate baselines, instead of being
  merged into one misleading stream. The dashboard shows how many devices
  returned receipts during the test. Limit: that count is answering devices
  only. A device that is off or silent is not counted, so the count is not
  proof of how many devices the account has.
- **Samsung slow-probe profile, 30 seconds.** Samsung battery management can
  batch, delay, or drop responses to frequent probes, flattening the timing
  signal. This profile probes once every 30 seconds instead of every 3.0 to
  3.5 seconds. Limit: calibration takes about 6 minutes for 12 usable
  samples, state changes are noticed later, and short state changes between
  probes can be missed. The gain is cleaner samples and less load on the
  target device.
- **Ground-truth labelling, accuracy, and confusion.** During a consented
  session the operator labels the true state by hand (foreground, screen on,
  standby, offline). Predictions are compared against those labels to report
  accuracy and a confusion breakdown: which states get mixed up with which.
  The confusion breakdown is the useful part, because it shows where the
  signal fails. Limits: the result holds only for that device, app version,
  network, and session, and late or missing labels corrupt it. No accuracy
  number from one session may be quoted as a general claim.
- **Separability verdict.** The tool states whether the Foreground,
  ScreenOn, and Standby timing bands actually separate on this device and
  network. If they overlap heavily, the verdict says not separable and the
  honest state output is Uncertain. A not-separable verdict is a valid
  research result. Thresholds must not be tuned until it looks separable;
  that manufactures a finding.
- **Own-connection health.** The linked WhatsApp session, or the local
  Signal API connection, is monitored on the operator's side. If the
  operator's own connection drops, that is reported as an operator-side
  failure instead of being misread as the target going Offline. Samples from
  a period with bad own-connection health are invalid and must be discarded.

### Explicitly not included

- **No battery or data drain.** Nothing designed to wear down the target
  device's battery or consume its mobile data. Probing stays rate limited,
  and the Samsung profile probes slower, not faster.
- **No prekey drain.** No exhausting Signal prekeys or similar key material
  to force fallback behaviour or weaken the target's security.
- **No stealth or rate-limit evasion.** No hiding probe traffic, rotating
  identities, or bypassing WhatsApp or Signal rate limits and abuse
  controls. Platform limits stand.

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
- Real-world accuracy. No ground-truth labelled test against known device
  states has been run yet, so no accuracy percentage is claimed anywhere in
  these docs. The labelling, accuracy, and confusion reporting exists so
  that test can be run and reported honestly, per device and network.
- The three-state Foreground, ScreenOn, and Standby separation, per-device
  receipt separation and count, the Samsung 30 second slow-probe profile,
  the separability verdict, and own-connection health against live
  WhatsApp and Signal sessions with consented devices, including a Samsung
  target. Until that run happens, these are documented behaviour, not
  live-verified behaviour.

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
   ground-truth labelled accuracy and confusion test (app in foreground,
   screen on with app in background, phone locked, airplane mode), a
   multi-device account for per-device separation, and a Samsung target on
   the 30 second slow-probe profile. Record the separability verdict for
   each device and network tested.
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
