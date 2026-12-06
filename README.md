# ChainIt

**ChainIt** connects your **Android phone** and **Windows laptop** as seamless **"Siblings"**—combining **automatic offline/online multi-transport switching**, **zero-touch auto-connection**, a **real Windows `Z:\` virtual drive**, and a **dedicated dual-pane ChainIt File Manager** so you can browse, copy, paste, drag-and-drop, move, and edit phone files just like a local hard disk without ever touching or unlocking your phone.

---

## Ready-to-Install Final Releases (`releases/`)

All three artifacts are compiled, signed and committed — pick the portable exe, the setup program, or the APK:

| Platform | File | Size | Details |
| :--- | :--- | :--- | :--- |
| **Windows 10 / 11 (64-bit)** | [`releases/ChainIt-Windows.exe`](./releases/ChainIt-Windows.exe) | ~1.85 MB | **v3.0.1** — Portable `.exe`, still **fully native** (a Win32 window this process draws itself — no Edge, no WebView, ChainIt’s own taskbar icon). New in 3.0.1: **Bluetooth now dials the devices that could answer.** A PC paired with twenty-five devices used to probe **six** of them, taken in whatever order Windows happened to return the list — so it could report “no handset answered” without ever having dialled the handset. The paired list is now ranked *before* that six-device cap (phones and computers first, earbuds, watches and car kits last, nothing excluded), and the Link tab shows each device’s **name** beside its address, in dialling order, headed “at most 6 per sweep” — which is what lets you see at a glance whether your phone is paired with this PC at all. Windows was already being asked for those names; they were being thrown away. New in 3.0.0: **a Bluetooth link that is already there** — a standby RFCOMM channel is kept warm *beside* whichever transport is carrying traffic, so switching Wi‑Fi off hands over with no discovery, no dial and no wait, and the Link tab counts handovers against how many needed a dial so “no waiting time” is a number you can check rather than a claim. **This PC now reports its own battery** (and says “no battery — runs on mains” on a desktop instead of drawing a gauge for hardware that is not there), **ChainIt can start with Windows** from the Link tab — written to the `HKCU` Run key as `"<exe>" /startup`, re-read after writing so a blocked key is reported as `installed: false` with the reason instead of as a tick, and at logon it comes up in the tray without taking focus. **Search, not just sort**: `Ctrl+F` or *Search all folders* walks every folder under the current one — on this PC’s own filesystem or over the phone’s `/chainit/search` — and every result states how many entries were scanned, how many folders were walked and whether the walk stopped at its cap, because “no matches” and “no matches where I looked” are different answers. A transport that stops answering is retired after two unanswered probes rather than after a twelve-second TTL, which is the other half of the wait that used to be there. New in 2.0.0: **a transfer that is interrupted now continues instead of starting again.** Uploads are cut into pieces the phone confirms one at a time, so a link that drops at 70% resumes at 70% rather than at zero; downloads resume from a hidden `.chainit-part` file plus a sidecar map that is only trusted when the size, the digest and the chunk size all still match; every piece is checked against the SHA-256 the far end published for *that piece*, and the assembled file against the whole-file digest, before it is allowed to replace anything. A **live progress band** on every tab shows the bytes the far end actually confirmed, the rate measured over this transfer’s own clock, the time left, and the retry and resume counts — with a **Cancel** that stops after the piece in flight and *keeps* what already landed, so cancelling costs a chunk and not the file. When the total is genuinely not known yet (a folder still being walked) the band says so and draws no percentage, because a plausible number built on a guessed denominator is worse than none. A file that did not move is reported as not moved — HTTP 502, the real reason, and **no entry in Recent**, since that tab is a record of files that moved — instead of as a completed transfer at a measured speed. `/api/vfs/pc/raw` now serves real byte ranges and streams from disk instead of buffering the whole file into RAM, which is what lets the phone pull a 4 GB video at all, and a range it cannot honour exactly is refused with 416 rather than answered with a body that starts somewhere else. The 5 GHz hotspot boost is now decided from the size *actually measured*, before the bytes move, and never moves you off a Bluetooth link you pinned yourself — it used to promote a 1 KB text file as “a large transfer (512 KB)” and to promote on the strength of a transfer that had just failed. New in 1.9.0: **Bluetooth is equivalent, not merely connected** — the phone’s battery, plug and temperature now reach the PC over the offline link and name it as their carrier (`· over Bluetooth RFCOMM`), an automatic dial gets the same 12-second budget as the manual Connect button when the channel is not yet known, a file that did not land is reported as not landed instead of as a completed transfer at a measured speed, a failed move no longer deletes the source, no percentage or byte count is invented, and the Phone pane can never be a folder on this PC wearing the phone’s name. New in 1.8.0: **Bluetooth actually connects, and says why when it does not** — the RFCOMM channel is remembered per handset so a warm dial skips the SDP lookup entirely, a phone whose service record is not visible is rescued by a *verified* channel sweep, every candidate is probed in parallel with per-device backoff instead of six serial 12-second dials, and a failed dial names its cause (`the phone published no SDP record for ChainIt`, `the phone refused the connection, so its ChainIt listener is not open`) in the Link tab and the log instead of leaving you guessing. From 1.7.0: the **phone’s battery** is drawn natively (gauge + charge/plug/temperature on the **Link** tab and in the status bar), a **Recent** tab lists every file that actually moved with who moved it and where it landed (kept in `%APPDATA%\ChainIt\transfer-history.json`, so it survives a restart), and the PC side is **no longer only `C:`** — press **Up** from the profile folder (or **Drives**) for Explorer’s *This PC* level, and any volume is addressable as `/D:`, `/E:`, including card readers, USB sticks and mapped shares. Dual-pane PC + `Z:\` browser, sortable columns, shell file-type icons, right-click menu, type-ahead filter, cut/copy/paste between devices, Link + Recent + About tabs. Built by **Qmer**. |
| **Windows installer** | [`releases/ChainIt-Setup-3.0.1.exe`](./releases/ChainIt-Setup-3.0.1.exe) | ~2.17 MB | **v3.0.1** — Setup program with **no third-party packaging tool**: the stub carries the very same `ChainIt-Windows.exe` as an appended payload plus a SHA-256 trailer it verifies before touching disk, and it closes a running ChainIt before overwriting the exe (Windows locks a running image). Per-user install into `%LOCALAPPDATA%\Programs\ChainIt` (no UAC prompt), Desktop + Start Menu shortcuts, Apps & features entry with a working uninstaller that also removes the new settings/history files, `/S` silent. In 3.0.1 it packs the Bluetooth-fixed `ChainIt-Windows.exe` — the audit confirms the appended payload is byte-identical to the published exe and that its SHA-256 trailer matches, so what setup installs is what you downloaded; the installer program itself is unchanged apart from its version resource. In 3.0.0 the installer also offers to register ChainIt in the `HKCU` Run key so the link is there before you ask for it, and `/uninstall` removes that key as well as the shortcuts. Built by **Qmer**. |
| **Android 8.0 – 15.0+** | [`releases/ChainIt-Android.apk`](./releases/ChainIt-Android.apk) | ~758 KB | **v3.0.1 (`versionCode 13`)** — **share to the PC without opening ChainIt at all:** every app’s share sheet now lists *Send to PC*, and tapping it hands the file to the background service — the activity that receives the intent is themed `NoDisplay`, creates no window and finishes before the sheet closes, while the daemon does the transfer and reports progress in the ongoing notification. **The PC’s own battery is on the phone**, mirroring what the phone has always reported: the status line names the charge, the plug and whether battery saver is throttling transfers, and a desktop with no battery says so in words instead of showing an invented percentage. **Search reaches the phone’s browser too** — one box with *This folder* / *Whole tree*, the same contract as Windows, symlinks never walked and never reported, an unreadable folder counted as truncation rather than thrown, and a footer that says how much was scanned. **v3.0.1 fixes Bluetooth on a phone that is paired with a lot of devices.** A real handset reported `gave up after 16s across 25 paired device(s): tws, did not accept the bluetooth link within 3s` — a sentence that blamed a pair of earbuds and hid the fact that only **two** of the twenty-five had been dialled, because the per-device ceiling was 12 s of a 16 s walk. Candidates are now ranked by whether they could possibly answer (the remembered PC alone first, then computers, then devices that report no class, then audio/wearable/phone hardware — dialled last, never skipped, because a PC with an unusual driver reports `UNCATEGORIZED`) and are dialled **four at a time** under a 6 s per-device ceiling, so the walk reaches about twelve of twenty-five with the plausible ones first instead of two of twenty-five in arbitrary order. The share-to-PC push path had **no deadline at all** and could block for minutes across fourteen strategies per device; it is bounded the same way. And a failure now says how much of the list it reached — `dialled 12 of 25 paired device(s) in 16s … 9 report as audio/wearable/phone hardware and were dialled last. First refusal: …` — the *first* refusal verbatim rather than the last thing it touched, plus, when nothing paired reports itself as a computer, the one thing that actually helps: *the PC is probably not paired with this phone yet*, with the exact Settings path to fix it. In 3.0.0 **the phone can now take a large file off the PC over Bluetooth at all.** It used to ask for the whole file in one request under a single 180-second deadline, which capped a “successful” save at roughly 50 MB over RFCOMM — and on Wi-Fi a link that dropped mid-file was reported to you as *Saved*, because nothing ever compared the bytes written with the length the PC had promised. The pull is now chunked (256 KiB over Bluetooth, 2 MiB over Wi-Fi), each piece verified against the digest the PC published for it, resumed from a `.chainit-part` file across attempts, and renamed into place only once the whole file matches the PC’s digest; the progress line reports a fraction of a measured total rather than a bare byte count. Uploads the phone *receives* are stored chunk-by-chunk at offsets it confirms, so a dropped push resumes instead of restarting, and a short store is truncated back to the last good offset and reported as out of space. An unsatisfiable range is refused with 416 rather than answered with an empty 206, `bytes=-N` means the last N bytes as the RFC says, and a body that cannot be delivered as promised ends the connection instead of leaving every later response on it mis-framed. The whole file is no longer hashed on every chunk request — a 2 GB download used to hash 2 TB, which made the “faster” pipeline slower than the one it replaced. And the build number the app reports is generated from the manifest at build time instead of being a hand-kept constant, which had drifted to “build 7” while the APK shipped `versionCode 10`. In 1.9.0 Bluetooth stopped paying for Wi-Fi that is not there: every request used to try the remembered LAN address first and burn up to 3.5 s on a socket that cannot exist before Bluetooth was attempted, once per listing, per download and per upload. The link that answered last is now tried first, the LAN attempt is skipped entirely when the phone has no IP network, the walk over paired devices is bounded at 16 s in total rather than 12 s per device, and a failure says which link was never tried and why. In 1.8.0 Bluetooth stopped being the transport that silently failed: the app now asks for **`BLUETOOTH_ADVERTISE`** at first run (without it the RFCOMM listener opens, looks healthy, and publishes no SDP record for the PC to find), names the missing permission verbatim instead of “could not open an RFCOMM channel”, dials the PC through **secure → insecure → explicit-channel** fallbacks, remembers which PC answered so the next push is one connect instead of a walk over every paired device, learns the PC's Bluetooth address from the `X-ChainIt-Pc-Bt` header on any reply, reports its own address and channel in the ping and the UDP beacon, and serves RFCOMM sessions through 64 KiB buffers instead of 8 KiB. From 1.7.0: the native PC browser gained **Drives** and **Recent shared**: *Drives* lists every volume the PC reports with its real free/total space (so `D:`, `E:`, a card reader or a mapped share are one tap away, not just the profile folder), and *Recent shared* reads the PC’s own persisted history — including files the phone pushed **while its screen was off** — and can save one to the phone again or ask the PC to open its folder in Explorer. The phone now also reports **charging state, plug and battery temperature**, and shows its own charge in a **BATTERY** tile. Still zero browsers/WebViews: V2+V3 signed Kotlin APK on the same certificate as every previous build, so it upgrades `com.chainit.android` in place; HTTP/1.1 keep-alive over Wi-Fi **or** Bluetooth RFCOMM; `connectedDevice` foreground service with a 9-minute Doze heartbeat, self-renewing wake lock and recents-swipe restart. Built by **Qmer**. |

**Direct downloads (always the latest build on this branch):**
- Windows (portable): <https://github.com/mubareksam/chainit/raw/main/releases/ChainIt-Windows.exe>
- Windows (installer): <https://github.com/mubareksam/chainit/raw/main/releases/ChainIt-Setup-3.0.1.exe>
- Android: <https://github.com/mubareksam/chainit/raw/main/releases/ChainIt-Android.apk>
- Release manifest (version + SHA-256 of all three artifacts): [`releases/version.txt`](./releases/version.txt)

### What is new in v3.0.1

> **Both platforms.** Windows `3.0.1` (build 14) and Android `3.0.1` (`versionCode 13`) — same signing
> certificate as every previous build, so the APK upgrades `com.chainit.android` in place.
> One thing to get right: **when Bluetooth fails, it should fail on the device that could have answered.**
> v3.0.0 made the link already-there; v3.0.1 makes the *search* for the link reach the whole paired list
> instead of its first two entries, and makes the failure say what it actually did.

**The report that caused this release.** A phone with no IP networking, so only Bluetooth was tried, said:

```
bluetooth: gave up after 16s across 25 paired device(s): tws, did not accept the bluetooth link within 3s
```

Read it as written and it says *everything was tried and the earbuds are to blame*. What happened is
arithmetic: the per-device connect ceiling was **12 s** inside a **16 s** walk, so the first cold device ate
most of the budget and the walk stopped having dialled **two** of the twenty-five. `tws` was named only
because it was the last of those two. Three separate defects, one symptom:

| Defect | Before | After |
| :--- | :--- | :--- |
| Coverage | 2 of 25 dialled, reported as 25 | ~12 of 25, and the count is stated |
| Order | whatever Android/Windows returned | ranked: remembered PC → computers → unknown class → audio/wearable/phone |
| Concurrency | one device at a time | four at a time, 6 s each, under the same walk ceiling |
| Push path | **no deadline at all** (14 strategies × 25 devices) | 6 s per device, 20 s per walk, four at a time |
| The message | blamed the *last* device touched | states dialled-vs-total, elapsed, whether the ceiling bit, and the *first* refusal verbatim |
| PC sweep | truncated to 6 candidates **before** ordering | ordered by plausibility, then capped at 6 |
| PC paired list | 25 bare `bt://AA:BB:…` addresses | device **name** + address, in dialling order |

**Nothing is ever excluded.** Audio, wearable, phone, imaging, health and toy hardware is dialled *last*,
not skipped: class-of-device is whatever the far end’s radio driver chose to publish, and a desktop with an
unusual driver reports `UNCATEGORIZED`. A hard filter would turn a cosmetic metadata quirk into *“Bluetooth
cannot find my PC”* — a worse failure than the slow walk this fixes. On Windows the ranking has to be a
**name** heuristic instead (the Winsock container lookup returns an address and a name, not a class), and
`ARCHITECTURE.md` §13.3 labels it as one rather than leaving it to be discovered.

**Exactly one socket carries a request.** Candidates are dialled in waves; the first to answer is claimed
atomically and every loser closes its own socket, including one that answers after the batch has already
given up. A leaked RFCOMM channel against a headset is precisely the kind of thing that makes the *next*
attempt fail in a way nobody can explain.

**What it says now:**

```
no PC answered ChainIt's Bluetooth service - dialled 12 of 25 paired device(s) in 16s
(hit the 16 s ceiling); 9 report as audio/wearable/phone hardware and were dialled last.
First refusal: tws did not accept the Bluetooth link within 6 s
```

and, when nothing paired could be a PC and no PC has ever been remembered, the one sentence that actually
saves the trip:

```
None of the 25 paired device(s) reports itself as a computer, and this phone has never reached a PC
over Bluetooth - so the PC is probably not paired yet. On the PC: Settings > Bluetooth & devices >
Add device, pair this phone, then keep ChainIt open there.
```

“No PC answered” sends you to check ChainIt on the PC. When the PC is not paired at all, no amount of
checking the PC will help — and the fix is one trip to Windows Bluetooth settings.

**Also fixed on the way:** `publish_release_manifest.py` had a hardcoded default of `--version 1.3.0`, so
`./windows/build.sh` — the documented reproducible build, which calls it with no arguments — printed
`compiled with the wrong version resource: expected 1.3.0.0` against a perfectly correct binary. It now
derives the version from `kChainItAppVersion` and the code from `android:versionCode`, so the check fires
only on a real disagreement. (It was verified to still refuse a stale label: it rejects `3.0.0` against the
3.0.1 binary.) A false error in the build path is worse than no check — it trains everyone to ignore the
line, including when it is right.

**What this release does *not* claim.** There is **no Bluetooth radio in the build environment.** Nothing
here was observed over the air. What was verified: compilation after every edit (`kotlinc` exit 0; `zig c++
-fsyntax-only` clean), a hand enumeration of the socket-handoff interleavings (each closes exactly once),
the wave loops’ progress guarantee (no path can spin without advancing), the ceiling arithmetic above taken
from the constants in the source, `audit_release.py` **AUDIT GREEN** on all three artifacts, and
`npm run test:api` **15/15**.

Two of those checks are new and are the ones worth reading if you doubt the rest. **`npm run test:policy`**
asserts **63 invariants** of the dialling code that need no radio — that a per-device ceiling is at most
half its walk ceiling, that a walk can reach at least eight candidates inside its own ceiling, that *no*
walk ceiling exceeds 30 s (an upper bound: “bounded” means nothing to a person waiting if the bound is ten
minutes), that all four tiers are queued in ascending plausibility order, that the browser client keeps no
second private copy of the ranking, that the Windows enumerator returns its **ranked** list and never the
raw one after ranking has begun, that ordering precedes the six-candidate truncation *as a line-ordering
fact*, and that the failure text still reports dialled-vs-total, the ceiling, the **first** refusal and the
pairing hint. A pattern that stops matching **fails** rather than being skipped — a check that silently
passes because its anchor was renamed is worse than no check. **`npm run test:sabotage`** then undoes the
fix **19** different ways in throwaway copies of the sources and requires each to be refused: the pre-fix
12 s-in-16 s ceiling, wave width 1, skipping tier 3, dialling tier 3 *first*, an unranked enumerator
return, truncating before ordering, discarding the names, blaming the last device instead of the first,
re-dialling a pre-opened socket, and ten more. **19 of 19 are caught** — and two of them were caught only
after the harness itself was fixed, because its first version had no upper bound on a walk ceiling and no
brace-span check on the enumerator (so an early `return` left the ranking as unreachable dead code while
every presence check still passed). Those two holes are written up in `ARCHITECTURE.md` §13.5, because a
harness that was never shown to fail is a harness nobody should trust. What would prove it is a phone paired with a PC running ChainIt with Wi‑Fi
off. Until that exists the honest claim is the narrow one: **the walk now reaches the whole candidate list
in plausibility order, and reports exactly how much of it was reached.** Full detail in `ARCHITECTURE.md`
§13.

---

### What is new in v3.0.0

> **Both platforms.** Windows `3.0.0` (build 13) and Android `3.0.0` (`versionCode 12`).
> One thing to get back: **the link should already be there when you ask for it.** v1.8.0 made Bluetooth come up,
> v1.9.0 made it carry information rather than only bytes, v2.0.0 made it carry large files — and all three still
> began with a wait, because Bluetooth was only ever *selected* once Wi‑Fi had already gone away. v3.0.0 keeps it
> open alongside Wi‑Fi, and fixes the four things that made the wait visible: no phone drive over Bluetooth, no
> phone battery over Bluetooth, no ChainIt at logon, and no way to find a file except by knowing which folder it
> was in. The write-up, with the protocol and the tests that pin it, is [`ARCHITECTURE.md`](./ARCHITECTURE.md) §12.

**1. Bluetooth is a link that is already there, not one that is selected after a failure.**
The engine kept exactly one `activeTransportId`, so Bluetooth went dark whenever Wi‑Fi scored higher — which is
always. Turning Wi‑Fi off then meant: notice the loss, discover the handset, resolve SDP, dial, and only then move a
byte. Seconds, every time. A **standby loop** now holds an RFCOMM channel open beside the active transport, sending a
keep-alive every 4 s and reusing the parked channel instead of dialling again, so the radio link exists whether or not
anything is being carried on it. A handover to Bluetooth from a warm standby costs **zero dials**, and that is not an
assertion — `standby.failovers` and `standby.failoverDials` are published in `/api/state`, drawn on the Link tab and
checked by the test suite. The takeover deliberately *peeks* at the parked channel rather than taking it, because
consuming it would leave the next keep-alive with nothing warm to reuse and put a dial back into the one moment this
exists to make dial-free.

**2. The endpoint is resolved in an order that says where it came from.**
`pinned` (you chose it) → `persisted` (remembered from a previous session) → `learned` (the phone reported itself) →
`paired` (Windows' paired-device list) → `none`. Every state names its `source`, because “armed from a remembered
handset” and “armed after a twelve-second sweep” are different features wearing the same word. A channel-less
endpoint is filled in from the cached RFCOMM channel before it is shown, so the UI reports what will actually be
dialled. `armed` is about intent and `warm` is about proof — a keep-alive that was answered — and the two are never
collapsed into one green tick.

**3. A link that stops answering is retired at once, not after a TTL.**
The snapshot used to drop an endpoint only when `now - lastOkMs` passed its TTL, twelve seconds for an IP link. A
failed probe returned false and left the stale entry in place, so for up to twelve seconds the engine kept naming a
dead Wi‑Fi link as the active transport and every request in that window timed out. That was the other half of the
“waiting time”. Two unanswered probes now retire it; one is tolerated, because a single hiccup must not accumulate
into a retirement across two otherwise-healthy probes, and a success clears the count. The note reports the count —
“the last 2 probes went unanswered” — and never guesses a cause.

**4. The phone’s battery over Bluetooth, and this PC’s battery on the phone.**
Battery telemetry reached the PC from the UDP beacon and the ping reply, but the beacon is IP-only, so over Bluetooth
everything rested on the RFCOMM ping — and the standby keep-alive *is* an RFCOMM ping, so its reply is now folded
through the same path with `transport: bluetooth`. That is what makes the charge stay live with Wi‑Fi off. The reverse
direction did not exist at all: `/api/pc/status` reports this PC’s name, version, uptime, power and standby state, and
the phone’s browser shows it in the status line beside the phone’s own charge. `known: false` is the honest gate on
both sides — a desktop has no battery, and a gauge drawn for hardware that is not there is a lie with a percentage on
it.

**5. ChainIt starts with Windows, and starts in the tray.**
`HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, value `ChainIt`, set to `"<exe>" /startup`. The key is
**re-read after writing**, because a write redirected by group policy can succeed silently and a toggle that disagrees
with the registry while claiming otherwise is how “it did not start this morning” gets reported as a ChainIt bug.
`autostart.enabled` (the choice) and `autostart.installed` (the truth) are separate fields, with a `problem` sentence
when they disagree; a platform with no supported place to put the key answers **501** rather than 200. At logon
`/startup` comes up hidden: the engine runs, the tray icon exists, and nothing steals focus from whatever you were
doing.

**6. Search, not just sort — on Windows and on the phone, in both directions.**
Sort existed everywhere and search nowhere: the Windows File Manager had a type-ahead over the *open* folder, the web
client the same, and the phone had sort only. `Ctrl+F` (or *Search all folders*) now walks the whole tree, on this PC’s
own filesystem or over the phone’s `/chainit/search`, and the phone’s browser has one box with a *This folder* /
*Whole tree* scope. Both sides follow the same rules, because a search that behaves differently on the two ends of one
link is two features: substring match, case-insensitive, folders first, breadth-first, symlinks and reparse points
never walked and never reported, an unreadable folder counted as truncation rather than thrown, and a scan cap of
20,000 entries with the result always stating `matched`, `scanned`, `foldersWalked`, `truncated` and `elapsedMs`.
A search runs on Enter, not per keystroke, because over RFCOMM each query is a whole-tree walk on the same serialized
stream a transfer needs.

**7. Share to the PC without opening ChainIt.**
Every app’s share sheet lists **Send to PC**. The activity that receives the intent is themed `NoDisplay`, creates no
window and finishes before the sheet has closed; the work runs in the `connectedDevice` foreground service, which
outlives the activity by however long a large file takes over Bluetooth. Progress goes to the ongoing notification,
each file is sent and reported separately so one unreadable URI cannot take the batch down with it, and a share with no
PC reachable says so in words rather than dropping the file on the floor without a trace. A text-only share is refused
with an explanation, because a tap that appears to succeed and sends nothing is the worst possible failure for a
feature whose whole promise is that you do not have to look.

**8. Forgetting is a real control.**
`POST /api/settings/bluetooth-standby` with `{ "forget": true }` drops the remembered handset and reports what was
forgotten, what the link resolves to now and from which source. It redirects the standby rather than switching the
feature off — `armed` stays true — because “dial the wrong phone” and “stop keeping any phone warm” are different
requests and only one of them should turn the feature off. Nothing is unpaired: Windows still knows the handset.

### What is new in v2.0.0

> **Both platforms.** Windows `2.0.0` (build 12) and Android `2.0.0` (`versionCode 11`).
> One thing to get back: **a transfer that is interrupted has to continue, not start again** — and nothing may claim a
> file arrived when a truncated one did. v1.8.0 made the offline link come up, v1.9.0 made it carry information rather
> than only bytes, and v2.0.0 makes it carry *large files* in both directions with evidence. The defect-by-defect
> write-up, with the protocol and the tests that pin it, is [`ARCHITECTURE.md`](./ARCHITECTURE.md) §11.

**1. Every direction is chunked, resumable and verified — including the two that were not.**
v1.7.0 chunked PC ← phone. The other three directions were still one request, one deadline, the whole file in RAM: an
upload did `ss << ifs.rdbuf()` and then a single POST under 60 s, so it needed memory equal to the file, could not
report progress because there was only one step, and when the deadline tripped — which any large file over RFCOMM does,
always — every byte already sent was thrown away. The download pipeline skipped chunking entirely whenever it had one
worker, which over Bluetooth is *always*, so the offline link got the slow path and the fragile one at once. All four
directions now move in pieces the far end confirms: 256 KiB over Bluetooth, 2 MiB over IP, one worker on the radio and
four on a network, with a per-chunk deadline derived from the transport instead of a fixed one. A drop at 70 % resumes
at 70 %.

**2. The phone can now take a large file off the PC over Bluetooth at all.**
It asked for the whole file in one request under a single 180-second body deadline, which caps a "successful" save at
roughly 50 MB over RFCOMM. And on Wi‑Fi it was worse than truncated: that path never compared the bytes it wrote with
the `Content-Length` it had been promised, so a link that dropped half-way through a video was reported to you as
**Saved** — a complete-looking file in Downloads that was not. It now pulls ranged pieces, verifies each against the
SHA-256 the PC published for that piece, resumes from a `.chainit-part` file across attempts, and renames it into place
only once the whole file matches the PC's digest. A short body is a failure on both links, and says how much arrived.

**3. Nothing is held whole in memory any more, on either side.**
The PC served its own files by reading them entirely into a `std::string`, so a 4 GB video cost 4 GB of RAM to send —
and it ignored `Range`, which is why the phone had no way to ask for a piece. It streams from disk now and serves byte
ranges properly, which is what makes (2) possible.

**4. A live progress band, with a Cancel that keeps what already landed.**
A transfer used to be a modal gap: the request went away, the UI showed nothing, and the only feedback was a toast
written when it finished. Over Bluetooth a large file is minutes long, so "nothing happened and then it was done" is
not an answer. The band is drawn natively on every tab and in the web client — on all four desktop tabs, the mobile
route and the tray mini-panel, the same component everywhere, because two widgets reading one ledger will eventually
disagree and then neither can be trusted. Every number in it is one the engine measured: the byte count is what the far
end *confirmed*, the rate is that count over this transfer's own clock, the ETA is the remainder divided by that rate
and is left out until a piece has landed. When the total is genuinely unknown the bar is indeterminate and the
percentage is absent. **Cancel** stops after the piece in flight and keeps the confirmed bytes, so cancelling costs a
chunk and not the file — 409 if nothing was in flight, because "cancelled" would otherwise be a claim about work that
was not happening. The client also polls while a transfer is live or while its socket is down: a band frozen at
"42 % · 3 MB/s" after the socket dropped is a claim about the present that nothing is measuring.

**5. Integrity stopped being quadratic.**
v1.9.0 published a whole-file SHA-256 on every file response. Combined with chunking that is catastrophic: a 2 GB file
at 2 MiB chunks hashed **2 TB**, so the pipeline built to make transfers faster would have been far slower than the
single request it replaced. The whole-file digest is now computed for a complete response, or on demand from the one
probe that gates the assembled file. Every byte served still carries its own digest, so the guarantee is unchanged —
only the redundant work went away.

**6. A failure is a failure, at every layer.**
`/api/vfs/transfer` answers `completed` / `partial` / `failed` / `awaiting_approval` with `problems[]`, `movedBytes`
and `itemsLanded`, and a total failure is **502** rather than a 200 with `status:"failed"` in the body — a 200 is how a
client that only checks the status code tells you the copy worked. A failed transfer writes **no history row**, because
the Recent tab is a record of files that moved and a row for one that did not is a lie that outlives the failure. A
`move` deletes its source only after the far end confirms the bytes. And ranges are honoured *exactly* or refused: a
range past the end is **416** with the real size (never an empty 206, which would let the peer believe a piece
landed), `bytes=-N` means the **last** N bytes, a multi-range request is served whole as a 200 rather than answered
with a 206 that quietly drops everything after the first comma, and `Content-Length` is always stated so a client can
tell a complete body from a truncated one.

**7. The hotspot boost is no longer self-justifying, and a link you chose is respected.**
The BLE → 5 GHz promotion was decided *after* a transfer, from `Math.max(totalBytes, 512 KB)` — so a 1 KB text file was
promoted as "a large transfer (512 KB)", a sentence in the log describing a file that does not exist, and a transfer
that had just **failed** still promoted the link on its way out, leaving you on a hotspot the engine had invented for
itself. It also rewrote the simulated environment, so a `bt://` endpoint you pinned by hand was silently overridden and
every later Bluetooth-specific policy stopped applying. The decision is now made before the bytes move, from the size
actually measured, and a Bluetooth endpoint you pinned is treated as a decision: ChainIt offers the boost in the log
and leaves your link alone.

**8. A build number that cannot drift.**
`BuildConfig` was a hand-written Kotlin object whose comment claimed the build injected it. Nothing did, so the
manifest said `versionCode 10` while the app told its own user "build 7" and offered the updater 7 as the installed
code. It is generated from the same manifest `aapt2` stamps into the APK now, and the build refuses to run if the
manifest has no version.

**9. Pinned by tests, and by deliberately broken builds.**
`app/server/selftest.ts` grew two sections — §10 for the chunked, resumable pipeline and §11 for the ranged pull — and
the suite is now 10 sections, all passing. Each new assertion was checked against a build with the corresponding
behaviour removed: a chunk policy that ignored the transport, a cancel that was ignored, a resume that restarted, a
suffix range served from the front, a 416 answered as an empty 206, and a per-piece history row. Every break was caught
by the assertion that names it.

### What is new in v1.9.0

> **Both platforms.** Windows `1.9.0` (build 11) and Android `1.9.0` (`versionCode 10`).
> One thing to get back: **Bluetooth has to be equivalent, not merely connected** — the same battery, both drives in
> both directions, the same speed, and the same honesty when something fails. It is the transport that has to work
> when there is no internet at all. The defect-by-defect write-up, with the line each fix removes, is
> [`ARCHITECTURE.md`](./ARCHITECTURE.md) §7.13.

**1. The phone’s battery now reaches the PC over Bluetooth — and says that it did.**
Battery telemetry had exactly one writer: the ping over an IP transport. The UDP beacon carried the same fields and
Windows discarded all of them except the Bluetooth address, so with no Wi-Fi at all the card sat on *"awaiting the
phone’s first report"* while the handset was paired, listening and answering. Both arrivals now fold into one
function, and the reading records which link carried it: the Link tab row is now labelled `Battery via Bluetooth` and
reads `86% · mains (AC) · 31.5 °C · just now`, and the preview client tags the same reading `over Bluetooth RFCOMM`.
(The old row appended *"charging from mains (AC)"* to a 304 px column, so the temperature and the age were ellipsised
away — the carrier name is in the label because the value was already full.)

**2. No number is invented, anywhere.**
The percentage used to default to a literal **88**, so a phone that answered *without* reporting its battery was
drawn as a healthy 88 % gauge in a healthy colour. The temperature was read with an integer parser, which turned a
real `36.5 °C` into `36`. A phone-to-phone transfer defaulted to `1024` bytes and a local copy to `4096`, and a speed
was then derived from those. An unreported value is now absent, and the UI says *"not reported"* instead of drawing a
number nobody measured.

**3. The automatic dial gets the same budget as the manual one.**
Discovery handed every candidate 3 seconds while the Connect button got 12 — and a cold dial is an SDP lookup, an ACL
page and a connect, all drawn from one shared deadline. So the path that runs on its own, which is the *only* path you
get when there is no internet and you are waiting for it to link up, was the strictest one in the program; its
failures fed a backoff out to 30 s, and the channel cache only fills on success, so a cold radio could fail forever
and never earn the fast path. The budget now comes from whether the channel is known — 3 s warm, 12 s cold — and the
probes run in parallel, so one cold cycle costs 12 s exactly once.

**4. A transfer that moved nothing no longer reports `completed`.**
`/api/vfs/transfer` answered `{"status":"completed"}` whatever happened, logged *"Completed over bluetooth at
N MB/s"*, and wrote a history row for a file that never left the PC — because a failed upload returned *the length of
the buffer it had tried to send* rather than what the phone confirmed. Both directions now report only what the far
end confirmed, the answer is `completed` / `partial` / `failed` with the real causes listed, a total failure is a
**502**, and files that did not land are not recorded in history at all.

**5. A failed move keeps your file.**
A "move" to the phone deleted the PC’s original as soon as the upload call returned — including when it returned
nothing, which over Bluetooth destroyed the only copy. The phone→PC move deleted every phone-side source regardless
of what arrived. Sources are now removed only after a confirmed transfer, the phone-side delete lists only paths that
actually landed, and a delete that then fails is reported as a duplication rather than swallowed.

**6. The Phone pane can never be a folder on your PC wearing the phone’s name.**
With no phone reachable, phone browsing used to fall back to `<profile>\.chainit\sibling-staging` — a folder **on this
PC**, pre-populated with `DCIM\Camera`, `Download` and `Documents` — and serve it as the handset. Browsing it still
works as offline scratch space, but every response is labelled `simulated: true` with a notice naming the folder, and
anything that would change or hand over a file is refused with a **503** and the actual cause, including the last
Bluetooth dial error.

**7. On the phone, Bluetooth stops paying for Wi-Fi that is not there.**
Every operation tried the LAN first, and the LAN address is *remembered* in preferences, so it stayed non-blank long
after Wi-Fi was gone: each listing, download and upload burned up to 3.5 s on a socket that cannot exist before
Bluetooth was attempted. The link that answered last is now tried first, the LAN attempt is skipped entirely when the
phone has no IP network (`ACCESS_NETWORK_STATE` was already granted), the walk over paired devices is bounded at 16 s
in total instead of 12 s per device, and a failure names the link that was never tried and why.

**8. Proven, not asserted.**
`selftest.ts` §9 pins the parity property: with every IP transport switched off, a `bt://` link must come up, must
carry live battery naming Bluetooth as its carrier, must report the percentage the phone actually gave, and must
refuse a phone-targeted transfer **without recording it**. Two negative tests were run to prove the assertions bite —
removing the carrier fails with `actual: 'wifi_lan', expected: 'bluetooth'`, and removing the refusal fails with
`actual: 200`. **There is no Bluetooth radio in this build environment**, so the native changes are verified by
compilation, by review against the line each one names, and by that contract test — never by a real RFCOMM session
with a handset.

### What is new in v1.8.0

> **Both platforms.** Windows `1.8.0` (build 10) and Android `1.8.0` (`versionCode 9`).
> One thing to get back: **the offline Bluetooth link** — it has to connect, it has to be quick about it, and when it
> cannot it has to say why.

**1. The channel the phone answers on is remembered, so a warm dial does no lookup at all.**
Every Bluetooth request used to re-run a full SDP query for `c4a1b170-0001-…` before it could dial: a round trip over the
radio, tens to hundreds of milliseconds when the phone is awake and seconds when it is not. A cache existed and was even
displayed in the Link tab, but it was declared *below* the function that dials, so that function could not read it — the
one place it could have saved anything. The cache is now per handset (address → RFCOMM channel), lives above the dial path,
and is what the dial path consults first. The preview's contract test pins the property rather than the shape: a second
dial to the same handset must report `cached` and must **not** increase `sdpQueries`. Reverting the cache read fails the
build with `'sdp' !== 'cached'`.

**2. A phone that is listening but invisible is rescued instead of being reported unreachable.**
This is the ordinary shape of "it didn't connect": the handset's listener is open, but its SDP record is not visible yet
— it is dozing, it was re-paired, or (very commonly) Android withheld `BLUETOOTH_ADVERTISE`, which is what publishing the
record requires on Android 12+. A UUID dial then finds nothing and, before, that was the end of the story. Now the PC
falls back to a bounded sweep of the low RFCOMM channels and **verifies each candidate** by sending a real request and
requiring an HTTP status line back, so a wrong guess is closed rather than adopted. Guessing is only safe because a wrong
guess is detectable; `guessRecoveredLinks` counts the rescues.

**3. Both ends now tell each other who they are.**
The phone reports its own Bluetooth address and RFCOMM channel in `/chainit/ping` and in the UDP beacon, so a PC that
heard it over Wi-Fi arms the Bluetooth link with **one direct dial** — `bt://AA:BB:CC:DD:EE:FF:7` — instead of enumerating
every paired device and dialling each one. Symmetrically the PC puts its own radio address (read back from the receiver
socket's `getsockname`) in `X-ChainIt-Pc-Bt` on every response and in the state JSON, so the phone dials the right PC
first instead of paying one failed connect per wrong paired device.

**4. Discovery is parallel, bounded and backs off.**
The sweep that found the phone used to dial up to six paired devices one after another, and because the request layer
silently inflated every dial to 12 s the caller's "4 s" was fiction: one cycle could run for over a minute on a 3.5 s
tick, which is what made Bluetooth feel hung rather than absent. Candidates are now dialled concurrently (the cost of a
sweep is the slowest handset, not the sum), the whole resolution shares **one deadline** so strategies never multiply the
caller's timeout, and a handset that keeps refusing is retried on an exponential backoff capped at 30 s while a working
link is re-checked every cycle.

**5. Failures are explained, and a link that is not up is never shown as up.**
Every dial path used to return a bare `INVALID_SOCKET`, so radio-off, nothing-paired, no-SDP-record, refused and timed-out
were indistinguishable — all of them just "not connected". They now carry the stack's own cause in words
(`WSAGetLastError` mapped to a sentence) through `/api/state` (`bluetooth.lastDialError`), the log, the manual-connect
error response and the Link tab's `Last dial failed` row. A failed non-blocking connect is also caught properly now: on
Windows it is reported as *writable*, so `SO_ERROR` has to be read, and without that a dead dial came back looking live
and only failed later inside the first request's read timeout. The preview enforces the same rule — with the listener
closed, `activeLink` must be empty and `connect-ip` must answer `400` with the cause.

**6. The phone's side was fixed too, not just the PC's.**
`BLUETOOTH_ADVERTISE` is requested at first run (it was declared in the manifest but never asked for, so a fresh install
could listen and publish nothing); the permission check reports *which* permission is missing; the push and the native PC
browser share one connect chain (secure → insecure → `createRfcommSocket(channel)` by reflection) instead of one attempt
each; the device that answered is remembered; RFCOMM sessions use 64 KiB stream buffers, because on a latency-bound link
an 8 KiB buffer caps throughput no matter how fast the storage underneath is; and the PC's SDP registration is retried
every 15 s until it takes, since the radio is often not ready 0.9 s after startup when the receiver first binds.

- **API:** `GET /api/state` → `bluetooth` gained `channelCacheEntries`, `channelCacheHits`, `channelCacheMisses`,
  `sdpQueries`, `guessRecoveredLinks`, `dials`, `dialSuccesses`, `pooledReuses`, `lastDialError`, `lastDialStrategy`,
  `learnedPhoneEndpoint` / `learnedEndpoint` and `pcBluetoothAddress`; `POST /api/bluetooth/probe` runs one dial and
  reports what it cost, and `POST /api/bluetooth/learn` accepts the beacon's `btAddress` + `btRfcommChannel`.
- **Contract test:** `npm run test:api` section 8 asserts the cache-first dial, the SDP fallback, the verified sweep,
  the self-reported endpoint, and the honest failure — with two negative tests proving the assertions fail when the
  cache read or the sweep is removed.

### What is new in v1.7.0

> **Both platforms.** Windows `1.7.0` (build 9) and Android `1.7.0` (`versionCode 8`).
> Three things to get back or get properly: **the phone's battery**, **the files you just shared**, and **the rest of
> the PC's drives**.

**1. The phone's battery is drawn natively again — with the detail that actually matters.**
The engine always parsed `batteryPct` out of the phone's `/chainit/ping`, and the web preview showed it, but the
**native** Windows window — the one that runs on a real PC — never drew it. It does now: a battery **gauge** in the Link
tab's headline card, a `Phone battery` row with the percentage, the plug (`mains (AC)` / `USB` / `wireless pad`) and the
pack temperature, a `Phone screen` row (`locked (transfers still run)`), and `phone 86% · charging` in the status bar of
every tab. From v1.7.0 the phone reports `charging`, `chargeSource` and `temperatureC` from `BatteryManager` and the
sticky `ACTION_BATTERY_CHANGED` broadcast (`net/BatteryTelemetry.kt`), and Android grew a **BATTERY** tile next to
LINK / STORAGE / SCREEN. Nothing is invented: the engine stores when a real phone last answered (`phoneSeenMs`), so a
report older than three minutes reads `last reported 12 min ago`, and a PC that has never heard from a phone reads
`awaiting the phone's first report` instead of a plausible-looking 88%.

**2. Recent shared files — a history, not a session log.**
Every file that actually moves is recorded per file (not one aggregate row per batch) with its direction, the transport
that carried it, a **measured** rate instead of the old hard-coded `88.5 MB/s` and `durationMs: 8`, the PC-side path it
landed on, its VFS path, and **who started it**. "Measured" is enforced, not intended: every recording path derives the
rate from the bytes and elapsed time it reports, and the contract test fails the build if an entry's rate is not
reproducible from its own fields — which caught two paths that were quoting the transport's *nominal* speed (a 44-byte
upload claiming 94.5 MB/s) and one that recorded `0.0`, leaving the Recent tab with no rate and no duration at all: `ui` (File Manager), `api` (a client call), `phone-upload` or
`phone-download` (the phone itself — which is how a share made with the screen off shows up later). The list is capped at
60 entries, written to `%APPDATA%\ChainIt\transfer-history.json` and loaded at startup, so it survives a restart and an
in-place update; the uninstaller already removes that directory.

- **Windows:** a fourth tab, **Recent** (keyboard `3`), newest first, two lines per row — the file, then
  `Received · Phone → PC · Bluetooth · pushed by the phone · at 2026-11-17 16:04`. Double-click opens the file
  (Shift+double-click its folder), right-click offers *Open*, *Open containing folder*, *Copy PC path* and
  *Clear history…*, and a row whose file has since moved or been deleted says so instead of failing silently.
- **Android:** **Recent shared** in the PC browser reads the same history over Wi-Fi or Bluetooth; an entry can be
  **saved to the phone again** (fetched by its VFS path — the phone never interprets a Windows path) or **shown on the
  PC**, which selects it in Explorer through `POST /api/pc/reveal`.
- **API:** `GET /api/history?limit=25`, `POST /api/history/clear`, `POST /api/pc/reveal`; the snapshot's `transfers[]`
  now carries `localPath`, `virtualPath` and `source`.

**3. The PC is not only `C:` — and widening that is the user's decision, not a default nobody asked for.**
Until now the VFS router mapped `/` onto `%USERPROFILE%` and `resolveLocalSafe()` confined every path inside it, so
neither the File Manager nor the phone could reach a second partition, a card reader, a USB stick or a mapped share.
`/` still means the profile folder — every existing client keeps working — but a virtual path may now **name a volume**:
`/D:`, `/E:/Games`. `resolveLocalSafe()` confines such a path to *that* volume (a `..` escape lands on the volume root,
and a path naming an absent drive falls back instead of throwing). Volumes are enumerated with `GetLogicalDrives` +
`GetDriveTypeW` + `GetVolumeInformationW` + `GetDiskFreeSpaceExW`; a **mapped network drive is listed but never probed**,
because that call can block for seconds on a share whose server is gone, and a drive with no media reports
`ready: false` with zero sizes rather than a fabricated capacity.

- **Windows:** press **Up** from the profile folder (or click the new **Drives** toolbar button) for Explorer's
  *This PC* level — one row per volume with its label and `412 GB free of 931 GB`; double-click enters it and the
  breadcrumb reads `This PC › D: › Games`. File operations are dimmed at that level: they apply to files, not drives.
  The **Link** tab's last button reports and flips the reach switch (`Other drives: reachable (4)` /
  `Other drives: blocked (C: only)`), persisted in `%APPDATA%\ChainIt\settings.json`.
- **Android:** the **Drives** sheet lists the same volumes with the same real capacities, marks the one you are in,
  greys out a drive the PC has blocked, and can flip the PC's switch remotely (`POST /api/drives/scope`) — the decision
  is still the PC's, persisted there and shown there.
- **API:** every listing now carries `drives[]`, `allowOtherDrives` and `pcRoot` inline, so a client can offer the
  choice without a second round trip (over Bluetooth that round trip is the expensive part), plus `GET /api/drives` and
  `POST /api/drives/scope`. A refused volume answers `200` with `items: []` and the PC's own sentence in `error` —
  “Drive Q: is not present.” or “Access to drives other than C: is switched off on the PC (Link tab).” — because an
  empty list with no explanation reads as a bug.

### What is new in v1.6.0

> **Both platforms.** Windows `1.6.0` (build 8) and Android `1.6.0` (`versionCode 7`).

**The phone stopped borrowing a browser to show your PC’s files.** “Browse PC files (C:\)” fired
`Intent(ACTION_VIEW, http://<pc>:4173/mobile)` — the exact mistake Windows made before v1.5.0. Consequences on a
phone are worse than on a desktop: the files were drawn by Edge/Chrome, the recent-apps tile said *Chrome*, the UI
needed Wi-Fi even when Bluetooth was paired and working, and nothing about the experience said ChainIt.

1. **`PcBrowserActivity` — a native PC file browser drawn with the same `Ds` tokens as the rest of the app.**
   Header with the live transport pill (WI-FI / BLUETOOTH / NO LINK), a path bar with **Up** and **Refresh**,
   **New folder / Send file here / Sort**, tappable **Name · Size · Modified** column headers (folders first, four
   sort modes, direction toggles), type badges instead of icon fonts, single- and multi-select, and a bottom action
   sheet per item. Text and images open **inside ChainIt** (native `TextView` / `ImageView`); anything else can be
   saved to Downloads and handed to another app through a `content://` URI from `ChainItFileProvider` — a file
   viewer, never a browser hosting ChainIt’s own interface.
2. **`PcVfsClient` — one client, two real transports.** It speaks the PC’s existing HTTP/1.1 API
   (`/api/vfs/pc/list|raw|text|mkdir|rename|delete|upload`) over TCP to `<pcIp>:4173`, and when that link is gone it
   dials the PC’s RFCOMM service `c4a1b170-0002-4000-8000-00805f9b34fb`, where the same API is served
   (`bluetoothServerLoop()` hands every accepted socket to the HTTP handler). **Bluetooth is a full link here, not a
   degraded fallback: browsing `C:\`-side folders works with Wi-Fi, hotspot and USB all switched off.** Bodies
   stream — a download goes straight to disk and an upload straight from the content resolver — so a 2 GB video
   never passes through the heap, and each transport attempt re-opens its own output file so a half-written Wi-Fi
   download can never end up in front of the Bluetooth one.
3. **Refusals stay honest.** No link, radio off, nothing paired, a 12 s dial timeout, a wrong Pairing Key (401),
   Sibling Mode off on the PC (403), the 30 s lockout (429), a file that vanished (404), a truncated body — each
   becomes one sentence that says what to do next, shown in the status line and on the empty-state card, which also
   offers **Try again**, **Bluetooth settings** and **Wi-Fi settings**.
4. **Windows: the Modified column now tells the truth.** `buildVfsItemJson()` emitted `"modifiedMs": nowMs()`, so
   every one of up to 400 rows claimed to have been modified *this instant*: the column showed the current time
   everywhere and “sort by date” shuffled arbitrarily. It now reads the real last-write time with `GetFileTime`
   (`FILE_FLAG_BACKUP_SEMANTICS` so directories open too) and converts FILETIME’s 1601 epoch to Unix milliseconds.
   The phone’s new date sort inherits the fix over the same API. `app/server/selftest.ts` gained a contract test for
   exactly the calls the phone makes, so this shape cannot silently change again.
5. **A build guard against regressing into a browser.** `android/build-apk.sh` now fails the build if any Android
   source opens `http://…:4173` with `ACTION_VIEW`, and asserts `PcBrowserActivity`, `PcVfsClient` and
   `ChainItFileProvider` are present in the final `classes.dex` (211 first-party classes, still
   invokedynamic-free).

**How to tell which build you are actually running:** on Windows open the **About** tab — v2.0.0 reads
`Version 2.0.0 (build 12) · native Win32 · no browser, no runtime`, has **four** tabs (`Files`, `Link`, `Recent`, `About`),
a **Drives** button in the Files toolbar, a **Bluetooth RFCOMM link** card on the Link tab whose last row is either
`Phone reports itself as bt://…` or `Last dial failed — <the actual cause>`, and a battery row whose label names the
link that carried the reading — `Battery via Bluetooth` when the offline link did; v1.8.0 reads `1.8.0 (build 10)`,
says only `Phone battery`, and has no carrier clause, and v1.7.0 reads `1.7.0 (build 9)` and has no such row at all. On the phone, the Bluetooth line reads `Bluetooth RFCOMM: LIVE (secure channel 7)` plus `PC dials: bt://…:7`
when the listener is published, and names the missing permission when it is not; v1.7.0 and older could only say
`re-arming — Could not open an RFCOMM channel`. On the phone,
**Browse PC files** must open a dark ChainIt screen whose header says **PC FILES** with **Drives** and **Recent shared**
under the path bar, and the main screen shows a **BATTERY** tile; if a browser opens instead you are on `versionCode 6`
or older — install the new APK (it upgrades in place) and quit the old app from recents first.

### What is new in v1.5.1

> **A Windows-only patch, since superseded by v1.6.0 on both platforms.**

v1.5.0 removed every browser launch from the source, but a machine that already had ChainIt running could still end
up looking at Edge. Two separate bugs, both of which let the **old** build stay in charge:

1. **Setup could not replace a running ChainIt, so the old exe survived the install.**
   Windows locks the image file of a running executable, so writing the payload over an active install fails. The
   installer’s fallback posted `WM_CLOSE` to the hub window — but ChainIt is a resident service and its windows
   *hide* on `WM_CLOSE` rather than quitting, so the engine kept running, kept the file locked, and every retry
   failed. Setup aborted while the **previous build stayed installed** and kept launching a browser.
   - The window that actually stops the engine is the **tray window**, and because it is created with `HWND_MESSAGE`
     it is *message-only*: plain `FindWindow` cannot see it at all, only `FindWindowEx(HWND_MESSAGE, …)` can.
     Setup now finds it that way, closes it, and waits on the single-instance mutex until the process has really
     gone — **before** it writes a single byte. If something still refuses to leave, it says so plainly instead of
     failing with a locked file.
   - `/uninstall` closes the resident engine first too, so the delayed self-delete of `ChainIt-Windows.exe` succeeds.
2. **A new launch handed the user back to the old resident process.**
   ChainIt allows only one engine (port 4173 and `Z:\` have a single owner), so a second launch used to find the
   running instance and defer to it. If that instance was an older build, deferring meant the user got the old
   behaviour — including “Open File Manager” launching Edge — no matter how many times they reinstalled.
   - Each build now publishes its number on the File Manager window as the cross-process-readable `ChainItBuild`
     property. A launch compares it with its own: **current or newer → hand off** (restore the window, refresh both
     panes, exit); **older → close it and take over**, so the build you just installed is the one that runs.
   - If an old instance cannot be closed, ChainIt says exactly what to do rather than starting a second engine that
     cannot bind port 4173: *right-click the tray icon → “Unmount `Z:\` && Exit ChainIt”, then start again.*

**How to tell you got it (at the time):** the About tab read `Version 1.5.1 (build 7) · native Win32 · no browser,
no runtime`. If it said 1.5.0 or 1.4.0, the old process was still resident — quit it from the tray and start the new
one. v1.6.0 supersedes this build.

### What is new in v1.5.0

> **ChainIt on Windows is now a genuinely standalone native application.** No browser is involved at any point.

1. **The File Manager is drawn by ChainIt itself — Edge is gone.**
   Until now the desktop UI was opened with `ShellExecuteW(msedge.exe, "--app=http://127.0.0.1:4173")`. That hands the
   window — and therefore the **taskbar button** — to a *browser* process, which is exactly why Windows showed
   Edge’s **globe/internet icon** while ChainIt was running, and why no icon compiled into the `.exe` could change it.
   Both browser launchers (`launchDesktopUiWindow`, `launchMiniPanelWindow`) have been **deleted**. The File Manager is
   now a `WS_OVERLAPPEDWINDOW` window of class `ChainItMainWindowClass`, painted with GDI into an off-screen bitmap:
   tab strip, toolbar, breadcrumb strip, sortable column header, rows with shell file-type icons, a slim scrollbar, a
   status bar and an amber/emerald toast pill. One process, one window, one taskbar button — the chain-link mark.
   - **Nothing to install or enable**: no Edge, no WebView2, no Chromium runtime, no `.NET`, no PWA. The window is
     ordinary Win32 + GDI, so it behaves identically on every Windows 10/11 build.
   - **Icons are loaded at exact sizes** (16 px for the caption and alt-tab, 32 px for the class, 64 px for the About
     tab) from resource `#1` — the same artwork as the Android launcher and the tray — and set with
     `WM_SETICON`/`ICON_SMALL2`, so nothing is stretched or blurred.
   - **The process’s AppUserModelID is `ChainIt.Sibling.Hub`**, so the File Manager, the mini hub and any dialog group
     under a single taskbar button wearing ChainIt’s icon.
   - **Launching ChainIt twice no longer opens a second UI**: the second process finds the live window with
     `FindWindowW`, restores it, posts `WM_UI_REFRESH_ALL` and exits.
2. **Everything the browser UI did, and a few things it could not.**
   - **Dual pane by default**: `This PC` on the left, the phone (`Z:\`) on the right, each with its own breadcrumb,
     sort state, selection and scroll. Collapse to one pane with the *Split view* button or the *PC*/*Phone* buttons.
   - **Sort by Name / Size / Type / Modified** by clicking a column header (click again to reverse), folders first.
   - **Real shell icons per file type**, resolved with `SHGFI_USEFILEATTRIBUTES` so phone-only files get the right
     icon even though they do not exist on this PC.
   - **Right-click menu**: Open, Open in Explorer (PC), Send to phone / Save to PC, Save to Downloads, Cut, Copy,
     Paste, Rename, Delete, New folder, Refresh, Split view.
   - **Explorer key bindings**: `Ctrl+A/C/X/V`, `Del`, `F2`, `Enter`, `Backspace` or `Alt+↑` (up a level), `F5`,
     `Ctrl+Shift+N`, `F6` (switch pane), `Ctrl+T` and `1`/`2`/`3` (switch tab).
   - **Live type-ahead filter**: just start typing and the active pane narrows to matching names, with an emerald
     chip in the breadcrumb strip showing the text and a `12/400` match count. `Backspace` edits it, `Esc` clears
     it, `Ctrl+F` restarts it, and navigating into a folder drops it so a stale filter can never make a new folder
     look empty.
   - **Cut/copy/paste moves files between the two devices**, through the same integrity-gated 2 MiB chunk pipeline as
     `Z:\` — SHA-256 per chunk and per file, partial data in a hidden `.chainit-part` that only replaces the target
     once it verifies. A transfer is never shown as done when it was not.
   - **Double-clicking a phone file downloads it and opens it** with the right Windows app; nothing is opened from a
     half-written file.
   - **Rename and New folder use a native modal dialog built in memory** (`DialogBoxIndirectParamW`) — Win32 has no
     input box and this app will not borrow a browser `prompt()`.
3. **The UI thread never blocks on the link.**
   Listing the phone over Bluetooth can take seconds, so every listing and every transfer runs on a worker thread and
   posts its result back (`WM_UI_LISTDONE`). While it works the pane says *reading…*; a refusal is reported as a
   real reason in an amber panel (HTTP 401/403/429 message, RFCOMM silence, no phone paired) together with the retry
   hint, and a failed phone read forces an immediate transport re-scan.
4. **New Link and About tabs.**
   - **Link** shows the live picture: active transport, phone endpoint, peer device, Sibling Mode, `Z:\` mount state,
     phone storage, discovered endpoints, the RFCOMM channel pool (`n of 3 keep-alive channels open`), cached SDP
     channel, requests served, re-dials, last round-trip, radio/receiver state and the paired Bluetooth devices —
     plus one-click actions: rescan every transport, mount/refresh `Z:\`, open `Z:\` in Explorer, create the desktop
     shortcut, show the mini hub, update in place, copy the pairing key.
   - **About** carries the version, the **Built by Qmer** credit and six tiles explaining what the build guarantees.
5. **Filenames survive every language.** The listings on both sides are UTF-8, and the UI converts through `CP_UTF8`
   explicitly rather than the ANSI code page, so accents, Cyrillic, CJK and emoji render correctly instead of turning
   into question marks.
6. **Closing the window does not kill the service.** The File Manager hides, while the engine, the tray icon and the
   `Z:\` mount keep running; *Unmount `Z:\` && Exit ChainIt* in the tray is still the way out.

### What is new in v1.4.0

> **Built by Qmer** — credited on the Windows About tab, in the native hub window, in the Android app footer,
> and in the `VERSIONINFO` of both exes (`CompanyName` = Qmer, `LegalCopyright` = "Built by Qmer").

1. **Bluetooth now behaves like Wi-Fi/LAN — a real `Z:\` drive, not a status line.**
   The link was up before but effectively did nothing, for three concrete reasons, all fixed:
   - *Windows dialled the radio for every single request.* An RFCOMM connect is an SDP lookup plus a page
     (1–5 s), and a global mutex meant only one request could ever be in flight. Explorer issues dozens of
     requests to draw one folder, so the queue never drained. ChainIt now keeps **three persistent channels**
     open and reuses them as **HTTP/1.1 keep-alive** sessions, each with its own mutex so they run in
     parallel. One dial serves a whole browsing session.
   - *The phone answered exactly one request per connection.* `handleStreamSession` now loops: it parses as
     many requests as the peer pipelines, frames each response by `Content-Length`/chunked instead of EOF,
     drains any body a handler did not consume (so upload bytes can never be mis-read as the next request
     line), and flushes per response.
   - *`Z:\` faked success.* When the phone did not answer, the `/dav` handler served a synthetic empty drive, so
     Explorer showed a mounted disk with nothing in it — the literal "connected but does nothing". It now
     returns **503 with the actual reason**, logs it, forces a transport re-scan, and publishes it as
     `linkProblem` in `/api/state`, which the UI shows in an amber banner and the hub window shows as its
     headline. Before any phone has ever paired, `Z:\` serves one readable `READ ME FIRST` file instead of a void.
   - Also: the SDP-discovered RFCOMM channel number is cached (later dials skip SDP), the Android listener
     falls back from the secure to the **insecure** channel that many desktop stacks require, and a watchdog
     re-arms it forever. Live telemetry (`pooledChannels`, `requestsServed`, `redials`, `lastRttMs`) is in
     `/api/state` and on the About tab, and the Android footer shows its own RFCOMM readout.
2. **A phone locked for hours keeps working.**
   - The service now runs as **`connectedDevice`**, not `dataSync` — Android 14 time-caps `dataSync`
     foreground services at roughly 6 h per 24 h and then stops them, which is exactly the "worked, then died
     overnight" failure.
   - A **Doze heartbeat** (`setExactAndAllowWhileIdle`, 9-minute cadence, the minimum Android allows) runs a
     self-check that restarts the VFS server, the RFCOMM listener or UDP discovery if any of them died, and
     re-takes the Wi-Fi/multicast locks.
   - The partial wake lock **renews itself** 30 minutes before its 12-hour ceiling, so there is never an
     unlocked gap.
   - Swiping ChainIt out of recents (`onTaskRemoved`) schedules an immediate restart.
   - The battery-optimisation exemption is surfaced as a setup row with a tap-to-allow intent.
   - Survived heartbeats are shown in the notification and the UI as proof of life.
3. **A refusal is never silent.** The Pairing Key is still mandatory, but a *correct* key with Sibling Mode
   switched off now answers **403 with the exact remedy** ("enable Sibling Mode on the phone") instead of a
   401 that looks like a dead link. Wrong keys still 401 and still trip the brute-force lockout.
4. **About tab.** New fourth tab in the Windows/browser UI: attribution, version, and live per-transport
   telemetry (RFCOMM channels parked, requests served, dials, cached channel, integrity counters), plus a
   plain-English explanation of what each transport actually does.

### What is new in v1.3.0

1. **The taskbar finally shows the ChainIt chain-link.** The web File Manager runs in Edge app-mode, so the
   button Windows drew on the taskbar belonged to the *browser* process and fell back to its generic globe.
   ChainIt now owns a real top-level Win32 window (`ChainItHubWindowClass`) created from the icon compiled
   into the exe as resource #1, and pins one taskbar identity for the process with
   `SetCurrentProcessExplicitAppUserModelID(L"ChainIt.Sibling.Hub")`. Taskbar, Alt-Tab, the tray tooltip and
   every shortcut now show the same emerald + cyan chain-link mark as the Android launcher icon.
2. **A native mini panel in the app list.** That hub window *is* the mini form of the app: link status, the
   active transport, `Z:" + BS + "` state and the integrity counters, with keycap buttons for *Open File Manager*,
   *Open `Z:" + BS + "`*, *Mount / Refresh `Z:" + BS + "`*, *Create Desktop Icon*, *Check for Updates* and *Quit*. It is one
   click from the tray (first menu entry, and tray double-click), starts with the app, and closing it keeps
   ChainIt resident in the tray. `/mini` in the browser is still available.
3. **Desktop icon that is actually created and verified.** `createDesktopShortcut()` no longer trusts COM: it
   writes the `.lnk` through `IShellLinkW`, then *checks that the file exists*, and if Explorer's shell host
   refused, it writes the documented MS-SHLLINK binary layout itself (`writeShellLinkFile`). It probes several
   Desktop locations (known folder, `%USERPROFILE%" + BS + "Desktop`, OneDrive Desktop), also drops a Start Menu
   entry, flushes the shell notification queue, and reports the exact verified path back to the UI.
4. **`Z:" + BS + "` shows your phone's name, never `127.0.0.1:4173`.** After `net use`, the engine writes
   `_LabelFromReg` on the Explorer `MountPoints2` key for the share so "This PC" reads
   `<Phone name> (ChainIt)`. Explorer only creates that key on first browse, so the label is re-applied on a
   short back-off (2 s, then 6 s x 3) and refreshed whenever the sibling reports a new device name.
5. **Full Windows-Explorer behaviour in the file panes.** A real **Modified** column (sortable, with the full
   locale timestamp on hover), list/grid views, *Name / Size / Type / Date modified* sort with a
   folders-first toggle, live filtering, a status bar with item count, selection size and the active sort
   chip, Explorer keyboard shortcuts (**Enter** open, **F2** rename, **Del** delete, **F5** refresh,
   **Backspace**/**Alt+" + chr(0x2191) + "** up, **Ctrl+A/C/X/V**, **Ctrl+Shift+N** new folder, **Ctrl+E** filter,
   **Esc** clear) and a **Download to this PC** entry in the right-click menu.
6. **Malware isolation between the two devices.** Sensitive data must not let one compromised device poison
   the other, so both ends now enforce integrity instead of trusting the link:
   - *Android:* the Pairing Key is **mandatory** on every VFS/WebDAV request (401 without it), and 5 bad keys
     inside 60 s locks the port for 30 s (429) to stop brute-force guessing.
   - *Both directions:* every served byte range publishes `X-ChainIt-File-Sha256` (whole file) and
     `X-ChainIt-Chunk-Sha256` (that range). Inbound `PUT` / `/chainit/upload` bodies are verified against the
     sender's declared digest and **deleted + rejected with `409 Conflict`** on mismatch.
   - *Windows:* each downloaded chunk is hashed before it is written, the finished file is hashed again as a
     whole, and only then does it replace anything on disk. Failures are counted and surfaced
     (`/api/state` -> `security`, plus the Connectivity "Sibling security & transfer integrity" card).
7. **Skeuomorphic UI.** A depth layer over the existing `.ci-*` design system
   (`app/client/index.css`): brushed-metal header, bevelled cards, recessed insets and tool groups, embossed
   buttons that physically depress on `:active`, glass LED status dots with a real glow, engraved pills, a
   heavily floating modal, and paper-grain hover on file rows. Nothing was renamed, so every existing screen
   and feature is preserved.
8. **Fast, reliable transfers: simultaneous chunks.** Downloads split into **2 MiB chunks fetched by 4
   parallel workers** over an atomic offset cursor, written at exact offsets with `OVERLAPPED` I/O into a
   temporary reassembly buffer. Bluetooth RFCOMM stays single-stream on purpose (the radio serializes one
   link, so extra workers would only add contention). Chunking is **transfer-only**: the buffer carries the
   hidden + temporary attributes so it never appears in Explorer or any listing, it is SHA-256 gated before
   the atomic `MoveFileExW` rename, and it is deleted on any failure - a file is either complete and correct
   or it does not exist.
9. **A real Windows installer.** `installer/build-installer.sh` compiles `windows/src/chainit_installer.cpp`
   and appends the app payload with a 52-byte trailer (`installer/pack_installer.py`): magic, payload size,
   SHA-256 and trailer size. The setup program reads the trailer back out of its own image, verifies the
   digest before touching disk, installs per-user into `%LOCALAPPDATA%" + BS + "Programs" + BS + "ChainIt`, creates the
   shortcuts, registers Apps & features with `ChainIt-Windows.exe /uninstall`, and can launch the app.
   `/S` installs silently; `/uninstall` removes everything. No Inno Setup, no NSIS, no WiX.
10. **Version metadata in the binaries.** Both exes now carry `VERSIONINFO` (FileDescription *ChainIt
    Sibling*, version 1.3.0.0), so Task Manager, Alt-Tab and file properties show the product name instead of
    a bare filename.

### What is new in v1.2.1 / v1.2.0

1. **Android launch crash fixed (was a blocker).** Kotlin 2.x emits `invokedynamic` lambdas by default and
   the `dx` dexer cannot lower them for API 26, so the previous build died inside `attachBaseContext` with
   *"ChainIt Sibling keeps stopping"*. `android/build-apk.sh` now compiles with
   `-Xlambdas=class -Xsam-conversions=class`, and `android/tools/verify_dex_safety.py` proves three things on
   every build: all 68 first-party classes are `invokedynamic`-free, the bundled Kotlin runtime's
   `invokedynamic` users are only the ones `dx` legitimately lowers, and no first-party source calls a stdlib
   method that is itself `invokedynamic`-emulated (`File.copyRecursively`, `compareBy`, `Regex.findAll`, ...).
   Those calls were replaced by `com.chainit.android.vfs.FileOps`. `ChainItApp` also installs an
   uncaught-exception handler that writes `chainit-crash.log` and shows it on the next launch instead of
   failing silently.
   A *second* startup crash (`IllegalArgumentException: Unknown color`) came from a pill building its
   background with `Color.parseColor(alphaHex + fgHex)` at runtime. Every color in the app is now a
   compile-time literal (`0xFFRRGGBB.toInt()`) or `Ds.withAlpha()`, and `verify_dex_safety.py` stage 4
   fails the build if any runtime color parsing ever returns.
2. **One identity for both apps.** The emerald + cyan chain-link launcher icon is unchanged on Android and is
   now the brand mark everywhere else too: browser favicon, desktop UI header, and
   `app/client/components/Brand.tsx`.
3. **Redesigned, icon-led interfaces.** The Windows/browser UI runs on a token-based `.ci-*` design system
   (`app/client/index.css`: cards, navigation pills, buttons, inputs, file rows, breadcrumbs, toasts, modals,
   tool groups, sort menus), and the Android app on `ui/DesignSystem.kt` + a rewritten `MainActivity` — one
   clean, organized visual language on both sides. Toolbars are icon-first with tooltips, so long labels
   disappear where an icon says it better.
4. **Explorer-grade sorting.** Both drive panes sort by *Name, Size, Date modified or Type*, ascending or
   descending, with a *folders-first* toggle; the list column headers are clickable sort toggles and the
   choice is remembered in `localStorage`.
5. **One icon everywhere.** `windows/res/chainit.ico` is generated from the exact Android launcher vector by
   `windows/res/make_icon.py` and compiled into the exe (`windows/res/chainit.rc`), so the file icon, the
   running window, the tray icon and desktop shortcuts all show the chain-link mark. The same artwork is the
   browser favicon and the desktop header logo.
6. **Desktop icon creation.** Tray → *Create desktop icon*, or the header *Desktop icon* button, asks the
   engine for `POST /api/app/desktop-shortcut`, which writes a real `ChainIt.lnk` on the Desktop via
   `IShellLinkW` (icon = the embedded chain-link mark) and notifies Explorer to refresh.
7. **Real in-place updates, never a second copy.**
   - *Windows:* tray menu -> **Update ChainIt in place...**, or the header **Update** button, calls
     `POST /api/app/update`. The engine reads `releases/version.txt`, compares the published SHA-256 with the
     hash of the `.exe` currently running, downloads and hash-verifies the new binary into
     `%TEMP%\ChainIt-Update`, then spawns a detached `ChainIt-Updater.cmd` that overwrites the *same* file
     path and relaunches it. Settings live in `%APPDATA%\ChainIt`, so they survive the swap.
   - *Android:* `UpdateManager` downloads the APK, reads its `versionCode` (it never downgrades and never
     re-installs an identical build) and installs through `UpdateFileProvider`, which upgrades the existing
     `com.chainit.android` package in place — same icon slot, same permissions, same Sibling key.
   - After rebuilding either binary, run `python3 scripts/publish_release_manifest.py` so
     `releases/version.txt` keeps matching what is committed. Since v3.0.1 it needs **no arguments**: the
     version is read from `kChainItAppVersion` in the Windows source and the code from `android:versionCode`
     in the manifest, so bumping the sources and rebuilding is the whole procedure. (`--version` and `--code`
     still override, and the `VERSIONINFO` cross-check still refuses a binary that disagrees.)

> **One-time note for phones that already run the v1.1.0 build:** the release signing key is now committed at
> `android/keystore/chainit-release.p12` (the old key's password was unrecoverable). Android refuses to
> upgrade across different signatures, so uninstall the previous build once. Every update after that is a true
> in-place upgrade.

---

## One-Time Setup Guide (Step-by-Step)

### Part A — On Your Android Phone (2 Minutes, Once Only)
1. Copy or download **`ChainIt-Android.apk`** onto your Android phone and tap it to install *(if prompted by Android Chrome/Files, allow "Install unknown apps" once)*.
2. Open **ChainIt Sibling** on your phone:
   - Tap **`1. Tap to Grant All-Files Access`** and switch **Allow access to manage all files** to **ON**. *(Required once so Windows `Z:\` can read/write all phone folders without popups).*
   - Tap **`2. Tap to Allow Screen-Off Background Standby`** and tap **Allow**. *(Prevents Android from sleeping the connection when you lock your phone screen and put it in your pocket).*
   - Tap **`3. Tap to Allow Bluetooth Connectivity`** *(Android 12+)* and allow **Nearby devices / Bluetooth**. The line turns green — `✓ 3. Bluetooth Sibling Socket Ready (RFCOMM Active)` — when the native Bluetooth server is live. *(Only needed if you want Bluetooth mode.)*
   - **For Bluetooth-only use:** pair the phone with your PC **once** (Android *Settings → Bluetooth* ↔ Windows *Settings → Bluetooth & devices*). ChainIt reuses that pairing to open RFCOMM sockets automatically in the background — no re-pairing and no confirmation prompts.
3. Leave the **Sibling Mode** switch **ON** *(default Sibling Key is `CHAINIT-SIBLING`)*. You can now lock your phone screen and put it away!
4. **Browse your PC's folders from the phone (v1.6.0):** tap **`Browse PC files`** in the *PC files* card. ChainIt draws the listing itself — **no browser opens** — over Wi-Fi, hotspot or USB tethering, and over **Bluetooth RFCOMM with Wi-Fi completely off** once the phone and PC are paired. You can sort by name/size/type/date, open text and images inside ChainIt, save anything to `Downloads/ChainIt`, create folders, rename, delete, and send a phone file straight into the folder you are looking at. The PC shares your Windows **profile** folder as the root (`Desktop`, `Documents`, `Downloads`, `Pictures`, …), which is why the path bar reads `/` at the top rather than `C:\`. **New in v1.7.0:** the **`Drives`** button under the path bar lists every volume the PC reports (`D:`, `E:`, card readers, mapped shares) with real free space — tapping one browses it, and the same sheet can switch the PC between *profile folder only* and *all volumes*; **`Recent shared`** lists the files that actually moved, including ones this phone pushed while its screen was off, and can save one back to the phone or ask the PC to open its folder in Explorer. The main screen also shows a **BATTERY** tile with your own charge, plug and level (`not reported` when Android says so).

### Part B — On Your Windows 10 / 11 Laptop
1. Download **`ChainIt-Windows.exe`** (e.g., onto your Desktop) and double-click it.
   - *If Windows SmartScreen appears (because this is your custom self-signed build)*: click **More info** $\rightarrow$ **Run anyway**.
   - *When Windows Defender Firewall prompts*: check both **Private** and **Public** networks and click **Allow access** *(needed for automatic offline Wi-Fi & Hotspot discovery)*.
2. ChainIt adds an icon to your **Windows System Tray** (bottom-right clock area) and opens the **ChainIt File Manager** window automatically.
   - *(Optional — Start with Windows)*: Press `Win + R`, type `shell:startup`, press Enter, and drop a shortcut to `ChainIt-Windows.exe` there so Sibling Mode is always standing by when you turn on your laptop.

### Part C — Connecting Offline or Online (Automatic & Manual)
ChainIt automatically detects and scores whichever connection is fastest—no "Connect" or "Accept" clicks needed:
- **Same Wi-Fi Router (Wireless LAN)**: Automatically discovers your phone in `< 2 seconds`.
- **100% Offline Anywhere (No Router / No Internet)**: Turn on **Mobile Hotspot** on your Android phone (or **Mobile Hotspot** in Windows 11 Quick Settings) and join it from the other device. Works completely offline at full 5 GHz Wi-Fi speed!
- **Fastest Speed (~420 MB/s Wired)**: Plug in a USB cable and turn on **USB Tethering** in Android Settings. Automatic Mode immediately switches to USB Direct.
- **Native Bluetooth — Zero Wi-Fi, Zero Hotspot, Zero Cable, Zero Mobile Data**: After one pairing, ChainIt opens **real RFCOMM sockets** (not file-push profiles): Windows uses `socket(AF_BTH, SOCK_STREAM, BTHPROTO_RFCOMM)` from `ws2bth.h` against the phone's service UUID `c4a1b170-0001-4000-8000-00805f9b34fb`, and Android uses `BluetoothServerSocket` / `BluetoothSocket`. `Z:\` browsing, copy/paste, cut/move, inline preview and Phone → PC pushes all keep working with **Wi-Fi, Hotspot and USB all OFF** (~0.3–2.4 MB/s). Automatic Mode keeps it as the always-warm last-resort link; Manual Mode can pin it.
  - **Manual Bluetooth link**: in ChainIt File Manager → *Connectivity*, type the phone's Bluetooth address as `bt://AA:BB:CC:DD:EE:FF` (a bare `AA:BB:CC:DD:EE:FF` works too) and press **Connect Link**.
  - **Phone → PC over Bluetooth only**: in the Android app tap **`Send File via Bluetooth Only (Works with Wi-Fi OFF)`** — the file lands in `C:\Users\<you>\Desktop` through the PC's published receiver UUID `c4a1b170-0002-4000-8000-00805f9b34fb` (Windows publishes the SDP record with `WSASetService` on an `AF_BTH` listening socket).
  - **No firewall prompt**: Bluetooth sockets bypass the Windows Firewall entirely, so Bluetooth mode works even on locked-down/public networks where LAN discovery is blocked.
- **What Happens Automatically**:
  1. **Dedicated ChainIt File Manager**: Left pane shows your Windows files (`C:\`), right pane shows your real Android storage (`Z:\`)—drag-and-drop, `Ctrl+C` / `Ctrl+V`, `Ctrl+X` (Move), rename, delete, or double-click to preview/edit files directly on your phone.
  2. **Windows File Explorer (`Z:\` Drive)**: Open `This PC` in Windows Explorer (`Win + E`)—your phone is mounted as **`Z:\`** like a local hard drive! *(If Windows `WebClient` service was disabled on your PC, run `powershell -ExecutionPolicy Bypass -File .\scripts\mount-z-drive.ps1` once as Administrator to set `WebClient` to Automatic and enable 4 GB file support).*

---

## Repository Source Structure

| Path | Description |
| :--- | :--- |
| [`releases/`](./releases) | Compiled final deliverables: `ChainIt-Windows.exe`, `ChainIt-Setup-2.0.0.exe` (installer) & `ChainIt-Android.apk` (v2.0.0 / `versionCode 11`), plus `version.txt` |
| [`installer/`](./installer) | The Windows setup program: `build-installer.sh` compiles `windows/src/chainit_installer.cpp`, `pack_installer.py` appends the payload + 52-byte SHA-256 trailer |
| [`windows/src/chainit_installer.cpp`](./windows/src/chainit_installer.cpp) | Self-contained setup stub: reads its own trailer, verifies SHA-256, installs per-user, writes shortcuts + Apps & features uninstaller, `/S` silent mode |
| [`ARCHITECTURE.md`](./ARCHITECTURE.md) | Complete protocol (`CHNP/1.0`), transport scoring formula, Sibling crypto, and VFS design |
| [`windows/src/chainit_win_main.cpp`](./windows/src/chainit_win_main.cpp) | Native Win32 C++17 single-binary source (**native hub window + AppUserModelID taskbar identity**, System Tray, UDP discovery, **`AF_BTH` RFCOMM client with a per-handset channel cache, SDP fallback and a *verified* blind-channel sweep, published SDP receiver whose registration is retried until it takes, `WSALookupService` paired-device discovery with parallel probing and per-device backoff**, multipath WebDAV `Z:\` mounter with phone-name labelling, **parallel 2 MiB chunked transfers with per-chunk SHA-256**, verified desktop-shortcut writer with an MS-SHLLINK fallback, `/uninstall` mode, embedded UI server, **v1.7.0: multi-volume VFS (`GetLogicalDrives`/`GetDriveTypeW`/`GetVolumeInformationW`/`GetDiskFreeSpaceExW`), `%APPDATA%\ChainIt` settings + shared-file history, `/api/drives`, `/api/history`, `/api/pc/reveal`, 4-tab native UI with the Recent tab and the battery gauge**) |
| [`android/`](./android) | Native Kotlin Android source (`SiblingDaemonService`, **`PhoneHttpAndWebDavServer` with mandatory Pairing Key, brute-force lockout and SHA-256 range/upload verification**, **`BluetoothRfcommTransport` — the RFCOMM listener *and* the shared secure → insecure → reflection connect chain, with `BLUETOOTH_ADVERTISE` checked and named**, `UdpSiblingDiscovery`, `AndroidStorageVfsProvider`, `MainActivity`, **`ui/PcBrowserActivity` + `net/PcVfsClient` + `net/ChainItFileProvider` — the native PC file browser that replaced the old jump into a web browser**, **`net/BatteryTelemetry`** — real charge/plug/temperature readings published in the ping and the UDP beacon, and the drive + recent-history sheets added in v1.7.0) |
| [`crates/`](./crates) | Shared Rust core (`chainit-core`) & Windows library (`chainit-windows`) |
| [`app/`](./app) | ChainIt File Manager React/TypeScript UI + Node live preview server, including `app/server/btLink.ts` — a model of the native RFCOMM dial policy (cache → SDP → verified sweep) so the preview's Bluetooth counters are measured rather than invented, and `selftest.ts` §8 can assert the fix |
| [`scripts/`](./scripts) | PowerShell `Z:\` drive helpers (`mount-z-drive.ps1`, `unmount-z-drive.ps1`), asset embedder (`gen_embedded_assets.py`), release manifest publisher — `publish_release_manifest.py` **derives** the version from `kChainItAppVersion` and the code from `android:versionCode`, reads the compiled `VERSIONINFO` back out of the exe and the installer and **refuses to publish** unless they agree — and `audit_release.py`, which re-proves every claim in the release table from the published bytes with no SDK, no jars and no network (manifest hashes, numeric `VERSIONINFO`, the installer's self-verifying payload trailer, no browser-launch strings, **cryptographic verification of the APK's v2+v3 signatures**, the binary manifest's `versionCode`, and an instruction-level `invoke-custom` scan of the dex). Since v3.0.1 it also holds the two Bluetooth dial-policy scripts: `check_bluetooth_dial_policy.py` (`npm run test:policy`, **63** radio-free source invariants — ceiling ratios, tier ordering, order-before-truncation as a line-ordering fact, the pre-opened-socket guard, the loser/drainer closes, and the exact contents of the failure sentence) and `sabotage_bluetooth_dial_policy.py` (`npm run test:sabotage`, which undoes the fix **19** ways in throwaway copies and requires each to be refused — **19/19 caught**) |
| [`windows/build.sh`](./windows/build.sh) | Reproducible cross-compile of the exe with `zig c++` (no Visual Studio), then republishes `releases/version.txt` |
