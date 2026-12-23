# Device Activity Tracker: Defensive Research Fork

A local, consent-gated research tool that measures messaging delivery-receipt round-trip time (RTT) on WhatsApp and Signal, then estimates whether a device looks like it is in the foreground, screen on, standby, or offline, with a confidence score and an honest Uncertain when the signal cannot separate the states.

This is a hardened fork of [gommzystudio/device-activity-tracker](https://github.com/gommzystudio/device-activity-tracker), built to study the privacy issue described in the paper "Careless Whisper: Exploiting Silent Delivery Receipts to Monitor Users on Mobile Instant Messengers" (Gegenhuber et al., University of Vienna and SBA Research). See [CHANGES.md](CHANGES.md) for exactly what this fork changed and what has not been verified yet.

> **Use rule:** Only measure your own number, or a person who has explicitly agreed to the test. The software enforces a consent confirmation before tracking starts, but that confirmation is a self-declaration, not proof. Tracking someone without consent can break privacy law and platform rules.

## What it does, in plain English

Messaging apps send back a silent delivery receipt when a message reaches a device. That receipt usually returns fastest when the app is open in the foreground, slower when the screen is on but the app is in the background, and slowest when the phone is locked and saving battery. This tool sends small probe messages on a timer, measures how long each receipt takes, and turns that timing signal into a three-state estimate, plus Offline when no receipt comes back at all. Each state is shown with a confidence score.

| State | Meaning | What it does not mean |
| --- | --- | --- |
| Calibrating | Fewer than 12 usable samples so far. No verdict yet. | Nothing. Wait for calibration. |
| Foreground | Receipts are returning at the fastest speed seen for this device, consistent with the app being open in the foreground. | It does not prove a person is reading the chat, or even holding the phone. |
| ScreenOn | Receipts are returning at a middle speed, consistent with the screen being on but the app not in the foreground, for example another app open or the home screen showing. | It does not prove what the person is doing on the phone. This is also the hardest state to separate from the other two. |
| Standby | Receipts are returning slowly for this device, consistent with a locked or dozing phone. | It does not prove the person is asleep or away. |
| Offline | No delivery receipt arrived before the timeout. | It does not prove the phone is switched off. No signal, airplane mode, a dead battery, or an app problem look the same. |
| Uncertain | The timing bands overlap too much, or confidence is too low, to name a state honestly. | It is not a failure to hide. It is the correct answer when the signal cannot separate the states. |

The output is a probability-style signal about device behaviour, not a fact about a person. Treat it that way in any report or demo. Confidence is a signal-quality score from sample count and distance from the baseline. It is not measured accuracy. Real accuracy only comes from a ground-truth labelled test, described below.

## Why this matters

The research point is defensive. If a stranger can infer when your phone is active, idle, or offline just by sending silent probes, that leaks your daily routine without you opening a single message. This fork exists to reproduce that finding safely on consented devices, measure how reliable the signal really is, and test mitigations. It is not built for surveillance, and its defaults are set to make misuse harder: localhost binding, a required consent step, masked identifiers in logs, rate limits, and a mandatory strong access token.

## How it works

1. You link your own WhatsApp account by QR code, or your own Signal account through a local signal-cli REST API container.
2. You add a target number and confirm the consent basis: your own number, or explicit agreement.
3. Every 3.0 to 3.5 seconds the tracker sends a probe. On WhatsApp the probe is either a delete request or a reaction aimed at a message ID that does not exist, so nothing visible appears in the chat. The start time is recorded before the probe is sent.
4. When the delivery receipt (CLIENT ACK) returns, the elapsed time is recorded as one RTT sample.
5. A per-device classifier turns the sample stream into a state plus a confidence score, using the method below.
6. Each measurement is appended to a local data file with the target masked, and can be exported as JSON or CSV.

### Classification method

A single RTT number is noisy, so the classifier works on the pattern, not one sample:

- **Calibration:** The first 12 usable samples only build a baseline. The state stays "Calibrating" and confidence stays at or below 40 percent.
- **Median and MAD:** The baseline centre is the median RTT. Spread is measured with MAD (median absolute deviation), converted to a sigma estimate. Median and MAD resist one-off spikes far better than a plain average.
- **Outlier rejection:** Samples over 5000 ms, non-finite samples, and samples more than 6 sigma from the median are rejected and counted, not classified.
- **Smoothing:** An EWMA (exponentially weighted moving average) gives the newest sample 35 percent weight, so the signal reacts without jumping on every spike.
- **Hysteresis band:** There are two thresholds, one below and one above the median, instead of a single cut-off line. Readings inside the band keep the current state. This stops the display flipping back and forth near the boundary.
- **Confirmation:** A state change needs 3 samples in a row pointing the same way before it is shown.
- **Rolling window:** Only the last 300 samples per device count, so the baseline slowly adapts when the device moves from Wi-Fi to mobile data.
- **Confidence:** A heuristic score from sample count and distance from the median, capped at 95 percent, shown with the Foreground, ScreenOn, Standby, or Offline state. It is a signal-quality score invented by this codebase, not a measured probability. Never quote it as accuracy. When confidence is low or the bands overlap, the honest output is Uncertain.

## Consent-gated research features

These features exist to measure the leak properly on your own device, or on a device whose owner explicitly agreed to the test. They make the measurement more honest. They do not make it a surveillance tool, and the consent gate still applies before any of them run.

### Per-device receipt separation and device count

One account can be signed in on several devices at once: a phone, a tablet, a linked desktop or web session. Each device returns its own delivery receipt at its own speed. If those receipts are merged into one stream, a fast desktop receipt can make a locked phone look active, and the baseline becomes meaningless.

So receipts are separated per device. Each device keeps its own sample stream, its own baseline, and its own state estimate, and the dashboard shows how many devices are answering. Read the count plainly: it is the number of devices that returned receipts during the test, not proof of how many devices exist on the account. A device that is off, offline, or not returning receipts will not be counted.

### Samsung slow-probe mode (30 seconds)

Some Samsung phones handle frequent probes badly. Aggressive battery management can batch, delay, or drop the responses, which flattens the timing difference the test depends on, and frequent probing is also needless load on the target device.

The Samsung slow-probe profile sends one probe every 30 seconds instead of every 3.0 to 3.5 seconds. The trade-off is honest and unavoidable: less load and cleaner samples, but slower detection, slower calibration (12 usable samples take about 6 minutes), and state changes are noticed later. Use it when the target is a Samsung device, or whenever the normal rate produces flat or erratic samples. A slower, cleaner signal beats a fast, noisy one.

### Ground-truth labelling, accuracy, and confusion

Confidence is a guess about signal quality. Ground truth is how you replace guessing with a measurement.

During a consented test, the operator labels the true state by hand as it happens: app open in the foreground, screen on with the app in the background, phone locked in standby, phone in airplane mode for offline. The tool then compares its predicted state against the labelled state for the same moments and reports:

- **Accuracy:** the share of labelled moments the tool classified correctly.
- **Confusion:** which states get mixed up with which. For example, ScreenOn predicted as Foreground, or Standby predicted as ScreenOn. The confusion breakdown matters more than the headline accuracy, because it shows exactly where the signal is weak.

Limits: accuracy measured this way is only valid for that device, that app version, and that network, during that session. It does not transfer to another phone or from Wi-Fi to mobile data. Labels are also only as good as the operator: a label entered late, or a state changed without labelling it, corrupts the result. Label carefully, and say in any write-up exactly what was tested.

### Separability verdict

Before trusting any state estimate, the tool checks whether the timing bands for Foreground, ScreenOn, and Standby actually separate on this device and network. If the bands sit apart, the verdict says the states are separable and classification is meaningful. If the bands overlap heavily, the verdict says so, and the correct output is Uncertain rather than a forced label.

This is the most important honesty feature in the fork. Some phones, app versions, and networks leak no usable timing difference at all. A "not separable" verdict is a valid research result, not a bug to tune away. Do not adjust thresholds until the answer looks good. That manufactures a finding.

### Own-connection health

The tool also watches its own side of the connection: the linked WhatsApp session, or the local Signal API connection. If your own session drops, your network fails, or the local API stops answering, receipts stop arriving for reasons that have nothing to do with the target device.

Own-connection health exists so that failure is reported as your problem, not misread as the target going Offline. If the health check is bad, discard the samples from that period. They say nothing about the target.

### Explicitly not included

The following are deliberately not in this fork, and will not be added:

- **No battery or data drain.** No feature whose purpose is to wear down the target device's battery or consume its mobile data. Probing is rate limited, and the Samsung profile probes slower still.
- **No prekey drain.** No exhausting of Signal prekeys or similar key material to force fallback behaviour or degrade the target's security.
- **No stealth or rate-limit evasion.** No hiding probe traffic, rotating identities, or working around WhatsApp or Signal rate limits and abuse controls. If the platform slows or blocks probing, that limit stands.

If a technique only works by harming the target device, weakening its security, or evading the platform's protections, it is out of scope for this project.

## Architecture

```text
Browser (React client, port 3000)
    |  Socket.IO, single allowed origin, mandatory token
    v
Backend (Express + Socket.IO, 127.0.0.1:3001 by default)
    |-- WhatsApp tracker  -> Baileys linked-device session -> WhatsApp servers
    |-- Signal tracker    -> local signal-cli REST API (port 8080) -> Signal servers
    |-- Classifier        -> median / MAD / EWMA state estimate per device
    |-- Store             -> data/measurements.jsonl (masked target, append only)
    `-- Export API        -> GET /api/export (JSON) and ?format=csv (CSV)
```

| Path | Role |
| --- | --- |
| `src/server.ts` | HTTP and Socket.IO server, consent check, rate limit, export endpoint |
| `src/tracker.ts` | WhatsApp probing and receipt timing through Baileys |
| `src/signal-tracker.ts` | Signal probing through the local signal-cli REST API |
| `src/stats.ts` | RTT classifier: calibration, median, MAD, EWMA, hysteresis, confidence |
| `src/privacy.ts` | Consent validation and identifier masking |
| `src/auth.ts` | Timing-safe token comparison and the rate limiter |
| `src/store.ts` | Append-only JSONL measurement store and CSV rendering |
| `src/index.ts` | WhatsApp-only command line interface |
| `client/` | React dashboard |
| `test/core.test.ts` | Unit tests for stats, consent, masking, auth, rate limit, and export |

## Security model

What this fork protects, and how:

- **Localhost by default.** The backend binds to `127.0.0.1`. The server refuses to start without a strong `TRACKER_AUTH_TOKEN` of at least 32 characters, even on localhost.
- **Access token.** Socket.IO connections and the export endpoint require it. Comparison is timing-safe and fail-closed.
- **Single CORS origin.** Only `CLIENT_ORIGIN` (default `http://localhost:3000`) may call the backend from a browser.
- **Consent gate.** The web UI requires the consent checkbox plus a basis choice (own number or explicit agreement). The CLI requires the input to start with `OWN` or `AGREED`. The basis is recorded with the masked target.
- **Masked identifiers.** Logs and stored records show only `***` plus the last two digits of a number. Full numbers and JIDs are not written to the measurement store.
- **Rate limits.** Adding contacts is limited to 30 attempts per minute per socket, and probes run every 3.0 to 3.5 seconds rather than continuously.
- **Listener cleanup.** Stopping a tracker removes its message, receipt, and presence listeners, so stopped sessions do not keep processing events in the background.
- **Small request surface.** JSON bodies are capped at 32 KB. The only HTTP routes are `GET /health` and `GET /api/export`.

Known limits of this model. Read these before trusting it:

- **No TLS.** The backend speaks plain HTTP. The token protects against casual access, not against a network attacker who can see traffic. Keep it on localhost. Do not port-forward it, tunnel it, or deploy it to a public server.
- **Token in browser storage.** The dashboard keeps the token in tab-only `sessionStorage`, so any script running in that page could read it. Use a token that protects nothing else, and rotate it if the machine is shared.
- **Consent is self-declared.** The gate records what the operator claimed. It cannot verify that the other person actually agreed. Keep your own record of the agreement.
- **Masking is not anonymisation.** Last two digits plus timestamps and activity patterns can still identify a person in context. Treat exports as personal data.
- **Data file is unencrypted.** `data/measurements.jsonl` is plain text on disk. Protect the machine account, and delete exports you no longer need.
- **Linked-account credentials are sensitive.** The `auth_info_baileys/` folder is a live WhatsApp session. Anyone who copies it can act as that linked device. Never commit it, share it, or back it up to a public place. The Signal container volume deserves the same care.
- **Health endpoint is open.** `GET /health` answers without a token and reveals only that the server is up.

## Accuracy limits

Be honest about these in any demo or write-up:

- RTT mixes device state with network quality, distance to the server, Wi-Fi versus mobile data, VPN use, battery saver, doze mode, app version, and server load. A slow receipt can mean a busy network, not an idle phone.
- The baseline is per device and per network. A threshold learned on home Wi-Fi does not transfer to mobile data. Recalibrate after any network change and compare against known states: phone in hand and unlocked, phone locked on a desk, phone in airplane mode.
- Background activity (backups, updates, other apps waking the radio) can make an idle phone look active.
- Some phones and app versions batch or delay receipts, which flattens the difference between Foreground, ScreenOn, and Standby until the signal is useless. The separability verdict exists to say so plainly. A flat result is a valid research result.
- ScreenOn is the weakest state. Its timing sits between Foreground and Standby, so it is the one most often confused with its neighbours. Expect the confusion breakdown to show this.
- Per-device separation helps, but a second answering device still changes what the account-level picture means. Always say which device a result came from.
- The Samsung 30 second profile trades speed for cleaner samples. Short state changes between probes can be missed entirely.
- If own-connection health is bad, samples from that period are invalid, even if they look plausible.
- Confidence is a heuristic, not measured accuracy. Real accuracy needs a ground-truth labelled test: record the true state by hand for a few hours, then compare, and report the confusion breakdown, not just the headline number. That accuracy belongs to the tested device, app version, network, and session only.
- Live WhatsApp and Signal tracking in this fork has not been verified end to end yet, because that needs a linked account and a consented target. Backend typecheck, unit tests, and local health and export-auth smoke tests passed. The client production build was not run. See CHANGES.md.

## Requirements

- Node.js 20 or newer, and npm.
- Your own WhatsApp account for WhatsApp tests, or your own Signal account plus Docker for Signal tests. The server start script launches the signal-cli REST API container, so Docker must be running even if you only test WhatsApp, unless you start the backend directly as shown below.
- A target that is your own second number, or a person who explicitly agreed.

## Run it (manual, recommended)

The manual path is the supported one. It keeps the backend on localhost with a token.

Install dependencies. The `--ignore-scripts` flag stops install scripts from running automatically; this fork also removed the upstream blind postinstall that installed the client for you.

```bash
npm install --ignore-scripts
cd client && npm install --ignore-scripts && cd ..
```

Generate a token and start the backend:

```bash
export TRACKER_AUTH_TOKEN="$(openssl rand -hex 32)"
echo "$TRACKER_AUTH_TOKEN"   # you will paste this into the dashboard once
npm run start:server
```

Notes:

- `npm run start:server` first runs the Signal API setup script, which needs Docker. For a WhatsApp-only test without Docker, start the backend directly instead: `npx tsx src/server.ts`.
- The backend reads real environment variables. It does not load a `.env` file by itself, so copying `.env.example` to `.env` changes nothing for the manual path. Export the variables in your shell, as above. `.env.example` documents every variable and which path uses it.

Start the client in a second terminal:

```bash
npm run start:client
```

Then:

1. Open `http://localhost:3000`.
2. Paste the token into the dashboard token box and reload the page once. The token applies after reload.
3. Link WhatsApp by scanning the QR code, or link Signal through the local Signal API.
4. Tick the consent box, choose "Own number" or "Explicit agreement", enter the number in international format without a plus sign (for example `491701234567`), and add it.
5. Wait for calibration to finish (12 usable samples, roughly 40 seconds) before reading any state.

### Command line interface (WhatsApp only)

```bash
npm start
```

Scan the QR code, then answer the consent prompt with the basis first, for example `OWN 491701234567` or `AGREED 491701234567`. Input without `OWN` or `AGREED` is rejected and asked again.

### Docker Compose

Compose now requires TRACKER_AUTH_TOKEN, publishes backend and client on 127.0.0.1 only, and does not publish the Signal API port. It has not been run here because this VM has no Docker daemon, so treat the manual path as verified and Compose as configuration-reviewed only.

## Test it

```bash
npm test           # 91 tests: stats, consent, auth, store, server, trackers
npm run typecheck  # TypeScript check, no emit
```

Quick smoke test with the backend running:

```bash
curl http://127.0.0.1:3001/health
# {"ok":true}

curl -i http://127.0.0.1:3001/api/export
# 401 when TRACKER_AUTH_TOKEN is set and no token header is sent
```

## Export data

Measurements append to `data/measurements.jsonl` (override with `DATA_FILE`). Each record holds a timestamp, platform, masked target, state, RTT, and where available confidence and median. Consent events are recorded in the same file with the declared basis.

Export the most recent records over HTTP. JSON returns up to the last 1000 records; CSV returns up to the last 5000.

```bash
# JSON
curl -H "x-tracker-token: $TRACKER_AUTH_TOKEN" http://127.0.0.1:3001/api/export

# CSV
curl -H "x-tracker-token: $TRACKER_AUTH_TOKEN" "http://127.0.0.1:3001/api/export?format=csv" -o measurements.csv
```

Handle exports as personal data even though numbers are masked. Store them where you store other research records, and delete them when the test is done.

## Configuration

See [.env.example](.env.example) for the full annotated list. The short version:

| Variable | Default | Used by |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Backend bind address. Non-localhost requires a token. |
| `PORT` | `3001` | Backend port in the manual path. |
| `TRACKER_AUTH_TOKEN` | required | Strong socket and export access token, at least 32 characters. |
| `CLIENT_ORIGIN` | `http://localhost:3000` | The one browser origin allowed by CORS. |
| `SIGNAL_API_URL` | `http://localhost:8080` | Local signal-cli REST API address. |
| `DATA_FILE` | `data/measurements.jsonl` | Measurement store path. |
| `BACKEND_PORT`, `CLIENT_PORT`, `BACKEND_URL` | see file | Docker Compose path only. |
| `REACT_APP_API_URL` | `http://localhost:3001` | Client build-time backend address. |

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Server exits saying Docker is not running | `npm run start:server` sets up the Signal API container first | Start Docker, or run `npx tsx src/server.ts` directly for WhatsApp-only tests |
| Server refuses to start, token required | Token missing, short, placeholder, or low entropy | Generate one with `openssl rand -hex 32` |
| Dashboard loads but nothing connects | Token not applied, or origin mismatch | Paste the token, reload once, and check `CLIENT_ORIGIN` matches the exact address in your browser bar |
| Export returns 401 | Missing or wrong `x-tracker-token` header | Send the same token the backend was started with |
| Export is empty | No measurements yet, or a different `DATA_FILE` | Add a consented target, wait for samples, and check the backend working directory |
| QR code will not scan or session keeps dropping | Stale linked-device session | Stop the server, delete `auth_info_baileys/`, restart, and scan again. This logs the old session out |
| Stuck on Calibrating | Receipts are not arriving, so samples never reach 12 | Check the target number format, that the target has the app, and that your linked account is connected |
| State flips often or looks wrong | Noisy network, battery saver, or a baseline learned on another network | Test on one stable network, recalibrate, and compare against known phone states before trusting it |
| Always one state, or always Uncertain | This device or app version may not leak a usable timing difference, which the separability verdict should state | Record it as a finding. On a Samsung target, retry with the 30 second slow-probe profile. Do not tune thresholds until it "works"; that manufactures a result |
| Target shows Offline but the phone is in your hand | Your own linked session or local Signal API may have dropped | Check own-connection health first, and discard samples from the bad period |
| Device count looks too high or too low | The count is devices that returned receipts in this test, not devices on the account | A silent device is not counted. Check for linked desktop, web, or tablet sessions before reading the phone state |
| "Rate limit: wait a minute" | More than 30 add-contact attempts in a minute on one socket | Wait 60 seconds. The limit is intentional |
| Consent error when adding a number | Checkbox unticked, basis not chosen, or CLI input missing `OWN` / `AGREED` | Complete the consent step. There is no bypass, by design |
| Port already in use | Another process holds 3000, 3001, or 8080 | Stop that process or change `PORT` and `CLIENT_ORIGIN` together |

## How to protect yourself

- In WhatsApp, enable Settings, then Privacy, then Advanced, then "Block unknown account messages". WhatsApp blocks high-volume messages from unknown accounts, which raises the cost of probe spam. WhatsApp does not publish the volume threshold, so this reduces the risk without removing it.
- Turning off read receipts helps against ordinary message tracking. It does not stop delivery-receipt timing, because delivery receipts are separate from read receipts.
- Be careful who has your number. This class of attack needs the number and nothing else.
- Keep the app updated. Fixes for receipt-timing leaks, if shipped, will arrive as normal updates.

## Pro answers you can repeat

Short, accurate answers for demos, interviews, and questions from other developers.

**What is this project?**
"It is a defensive research fork that reproduces the Careless Whisper finding: WhatsApp and Signal delivery receipts return at different speeds depending on device state, so silent probes can leak activity patterns. My fork adds consent gating, localhost-only defaults, masked logs, and a more honest classifier so the test can be run safely on consented devices."

**How does the detection work?**
"We send a probe every three seconds or so and time the delivery receipt. The first twelve samples calibrate a per-device baseline using the median and MAD. After that, a smoothed reading is compared against the timing bands, and a state change needs three samples in a row. That gives Foreground, ScreenOn, or Standby, plus Offline when no receipt returns, each with a confidence score. Receipts are separated per device, so a linked desktop cannot make a locked phone look active."

**Why median and MAD instead of an average?**
"Network timing has heavy outliers. One five-second spike would drag an average around and flip the state. The median and MAD describe the typical value and typical spread while ignoring rare spikes, and we reject samples beyond six sigma outright."

**How accurate is it?**
"Honestly, it depends on the device, the app version, and the network, and the confidence number is a heuristic, not measured accuracy. The right way to claim accuracy is a ground-truth labelled test: label the true state by hand during a consented session, then report accuracy and the confusion breakdown, meaning which states get mixed up. ScreenOn is usually the weakest. That number only holds for the tested device and network. Until that is done, I present it as a signal, not proof."

**What if the timing bands overlap?**
"Then the separability verdict says the states are not separable on that device and network, and the output is Uncertain. Forcing a label anyway would manufacture a result. A flat signal is a valid finding."

**Why is there a Samsung mode?**
"Samsung battery management can batch or delay responses to frequent probes, which flattens the timing signal. The slow-probe profile sends one probe every 30 seconds. Samples are cleaner and load is lower, but calibration takes about six minutes and state changes are noticed later."

**How do you know an Offline result is real?**
"Two checks. Receipts are separated per device, so we know which device stopped answering. And own-connection health watches our linked session, so if our side drops, that is reported as our failure instead of the target going offline. Offline still does not prove the phone is switched off. No signal or airplane mode look the same."

**Is this a surveillance tool?**
"No. It only runs locally, it requires a consent declaration before tracking, identifiers are masked in logs and storage, and it is rate limited. Battery or data drain, prekey drain, and stealth or rate-limit evasion are explicitly not included. The point is to demonstrate and measure a privacy leak so it can be mitigated."

**What is the security model?**
"Localhost binding by default, a timing-safe access token for sockets and export, a single allowed CORS origin, and a hard refusal to bind to a non-localhost address without a token. The honest limits are no TLS and a token stored in browser local storage, which is why it must stay on localhost."

**What would a real fix from WhatsApp or Signal look like?**
"Receipts would need to stop leaking timing: for example, delaying or batching delivery receipts, adding random jitter, or not sending receipts for probe-style messages from unknown accounts. Any fix trades against the instant delivered tick users expect, which is why it is a product decision, not just a patch."

**What are the biggest limitations?**
"RTT confounds device state with network state, baselines do not transfer between networks, some devices leak no usable difference at all, and live end-to-end tracking in this fork still needs verification with a consented target. The unit tests and typecheck pass; the client production build has not been run yet."

## Ethical and legal notes

- Research and education only. Get explicit consent, keep a record of it, and stop when consent is withdrawn.
- Privacy and computer-misuse law varies by country. Consent and a local-only setup reduce risk; they do not make every use legal everywhere.
- Never commit `auth_info_baileys/`, Signal session data, `.env`, or measurement exports to version control. Check `.gitignore` before your first commit in a fresh clone.
- If you find a new variant of this leak, disclose it to the affected vendor before publishing details.

## Citation

```bibtex
@inproceedings{gegenhuber2024careless,
  title={Careless Whisper: Exploiting Silent Delivery Receipts to Monitor Users on Mobile Instant Messengers},
  author={Gegenhuber, Gabriel K. and G{\"u}nther, Maximilian and Maier, Markus and Judmayer, Aljosha and Holzbauer, Florian and Frenzel, Philipp {\'E}. and Ullrich, Johanna},
  year={2024},
  organization={University of Vienna, SBA Research}
}
```

## License and credits

MIT License. See the LICENSE file.

Upstream project by Gommzy. Built with [@whiskeysockets/baileys](https://github.com/WhiskeySockets/Baileys) for WhatsApp and signal-cli REST API for Signal. The dashboard screenshot in `example.png` is from the upstream project; this fork's interface adds the consent controls and confidence display.
