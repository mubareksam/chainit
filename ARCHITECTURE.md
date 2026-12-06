# ChainIt System Architecture & Protocol Specification

**ChainIt** connects an **Android phone** and a **Windows laptop** as a unified pair ("**Siblings**") with zero-touch background auto-connection, smart offline/online multi-transport switching, instant bidirectional file transfers, a **dedicated dual-pane ChainIt File Manager**, and a **real Windows `Z:\` virtual drive** so phone directories behave like a local hard disk—even while the phone screen is off in your pocket.

---

## 1. High-Level Repository Architecture

ChainIt uses a **Shared Rust Core + Native Platform Adapters + Live Runnable Desktop/WebDAV Prototype** architecture:

```text
chainit/
├── ARCHITECTURE.md                 # Protocol, transport scoring, Sibling & VFS specification
├── Cargo.toml                      # Rust workspace (shared core + Windows native daemon)
├── crates/
│   ├── chainit-core/               # Cross-platform Rust core (CHNP/1.0 protocol, transport scoring,
│   │                               # Sibling crypto & rotating BLE beacons, resumable chunk engine)
│   └── chainit-windows/            # Windows background service, mDNS/BLE watcher & Z:\ drive mounter
│                                   # (WinFsp native kernel driver + Windows WebDAV WNet fallback)
├── android/                        # Native Kotlin Android client & screen-off Sibling Foreground Service
│   └── app/src/main/
│       ├── AndroidManifest.xml     # BLE hardware scan, LocalOnlyHotspot, MANAGE_EXTERNAL_STORAGE
│       └── java/com/chainit/android/
│           ├── service/SiblingDaemonService.kt      # Screen-off VFS server + BLE -> Hotspot bootstrap
│           ├── vfs/AndroidStorageVfsProvider.kt     # Direct POSIX random-access /storage/emulated/0 VFS
│           ├── receiver/BootAndBleWakeReceiver.kt   # Doze-safe BLE ScanFilter PendingIntent wakeup
│           └── ui/MainActivity.kt                   # Jetpack Compose pairing, Sibling & transport UI
├── windows/                        # Shipped Win32 single-binary engine (no Visual Studio needed)
│   ├── src/chainit_win_main.cpp    # Tray + native hub window, UDP discovery, AF_BTH RFCOMM, WebDAV Z:\,
│   │                               # parallel chunked transfers, self-updater, /uninstall
│   ├── src/chainit_installer.cpp   # Self-contained setup stub (reads its own appended payload)
│   ├── res/make_icon.py            # Renders the Android launcher vector -> chainit.ico / PNG icons
│   └── build.sh                    # zig c++ cross-compile + manifest republish
├── installer/                      # Windows setup packaging (no Inno Setup / NSIS / WiX)
│   ├── build-installer.sh          # Compiles the stub, then packs stub + payload + trailer
│   └── pack_installer.py           # 52-byte trailer: magic | payload size | SHA-256 | trailer size
├── releases/                       # Committed deliverables + version.txt (in-place update manifest)
├── scripts/
│   ├── mount-z-drive.ps1           # Mounts ChainIt WebDAV VFS directly as Z:\ in Windows Explorer
│   └── unmount-z-drive.ps1         # Cleanly unmounts Z:\
└── app/                            # Live Runnable Transfer Engine, RFC 4918 WebDAV Server (/dav),
                                    # Dedicated ChainIt File Manager UI (/) & Mobile Companion (/mobile)
```

---

## 2. Multi-Transport Connectivity Engine (Automatic vs. Manual)

ChainIt treats network transports as interchangeable byte-stream pipes beneath a unified session layer (**CHNP/1.0**). Users can switch between **Automatic (Smart Link)** and **Manual (Pinned Transport)** at any time.

### 2.1 Supported Offline Transports (Phase 1 — Implemented) & Pluggable Online (Phase 2)

| Priority | Transport ID | Mode | Typical Speed | Latency | Router Needed? | Primary Role |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **1** | `usb_rndis` | Offline (Wired) | **320–480 MB/s** | `< 0.8 ms` | No | USB Tethering / ADB forward; fastest bulk transfers + charges phone |
| **2** | `wifi_lan` | Offline (LAN) | **45–115 MB/s** | `2–6 ms` | Local Wi-Fi AP | mDNS (`_chainit._tcp.local.`) over shared 5 GHz / 6 GHz Wi-Fi |
| **3** | `local_hotspot` | Offline (Direct) | **35–85 MB/s** | `3–8 ms` | **No (100% Offline)** | Android `LocalOnlyHotspot` / Wi-Fi Direct bootstrapped over BLE |
| **4** | `bluetooth` | Offline (WPAN) | **0.3–2.4 MB/s** | `40–180 ms` | **No (100% Offline)** | **Native RFCOMM sockets** (Windows `AF_BTH` / `ws2bth.h` ↔ Android `BluetoothServerSocket`) carrying the full VFS + WebDAV protocol, plus BLE wakeup beacon |
| **5** | `online_p2p` | Online (Pluggable) | **5–50 MB/s** | `20–90 ms` | Internet | Pluggable `TransportAdapter` trait (QUIC/WebRTC + DERP relay) |

### 2.2 Smart Auto-Selection Scoring Formula

In **Automatic Mode**, `SmartTransportSelector` continuously evaluates every reachable transport $t$ and computes a normalized composite score $S(t) \in [0, 100]$:

$$S(t) = 0.45 \cdot B(t) + 0.25 \cdot L(t) + 0.20 \cdot R(t) - 0.10 \cdot P(t) + H_{\text{active}}(t)$$

Where:
- $B(t) = 100 \cdot \min\left(1, \frac{\log_{10}(\text{BW}_{\text{MBps}} + 1)}{\log_{10}(500)}\right)$ — Logarithmic throughput score
- $L(t) = 100 \cdot \max\left(0, 1 - \frac{\text{RTT}_{\text{ms}}}{150}\right)$ — Low-latency responsiveness score (critical for `Z:\` directory browsing)
- $R(t) = 100 \cdot (1 - \text{PacketLossRatio}) \cdot \text{SignalFactor}$ — Link stability score
- $P(t) \in [0, 100]$ — Battery & metered-data penalty (`0` on USB, `15` on Wi-Fi LAN, `28` on Local Hotspot, `10` on BLE/RFCOMM, `55` on metered cellular Online P2P)
- $H_{\text{active}}(t) = +6.0$ — **Hysteresis bonus** applied to the currently active transport so minor Wi-Fi RSSI fluctuations never cause link flapping.

### 2.3 Dynamic BLE $\rightarrow$ 5 GHz Local Hotspot Promotion (Zero-Router Offline Speed)

When you are away from a Wi-Fi router (on a plane, campus, café without Wi-Fi, or power outage):
1. Laptop and Phone maintain a near-zero-power **native Bluetooth RFCOMM Sibling Link** (`bluetooth`). Small directory listings (`Z:\` `readdir`) work immediately over that socket even with Wi-Fi fully off (see §2.4).
2. As soon as a file read/write $\ge 1\text{ MB}$ starts (or `Z:\` streams media), `SmartTransportSelector` sends an encrypted `PromoteLocalHotspot` command over BLE GATT.
3. Android calls `WifiManager.startLocalOnlyHotspot()` in the background (screen stays off!) and returns the ephemeral 5 GHz `SSID` + `WPA2/WPA3 Passphrase` + local IP over the encrypted BLE channel.
4. Windows connects its Wi-Fi Direct / WLAN virtual adapter to the ephemeral hotspot and **seamlessly migrates the in-flight transfer at the next 1 MB chunk boundary** without restarting or corrupting the copy!

### 2.4 Native Bluetooth RFCOMM Transport (Implemented — Zero Wi-Fi / Zero USB)

Bluetooth is a **first-class transport**, not an OBEX file-push workaround: both ends open real RFCOMM byte streams and speak the identical `CHNP/1.0` HTTP + WebDAV protocol used on TCP, so `Z:\`, the File Manager, previews and transfers behave exactly the same with every radio except Bluetooth switched off.

| Role | UUID | Implementation |
| :--- | :--- | :--- |
| **Phone Server** (serves `Z:\` + File Manager to the PC) | `c4a1b170-0001-4000-8000-00805f9b34fb` | Android `BluetoothAdapter.listenUsingRfcommWithServiceRecord("ChainItSibling", CHAINIT_PHONE_UUID)` → `PhoneHttpAndWebDavServer.handleStreamSession(in, out, viaBluetooth = true)` |
| **PC Receiver** (accepts Phone → PC pushes) | `c4a1b170-0002-4000-8000-00805f9b34fb` | Windows `socket(AF_BTH, SOCK_STREAM, BTHPROTO_RFCOMM)` → `bind(BT_PORT_ANY)` → `listen` → `WSASetServiceW(NS_BTH, RNRSERVICE_REGISTER)` publishes the SDP record → accepted sockets are handed to the regular HTTP engine, so `POST /api/vfs/pc/upload?dir=/Desktop` writes to `C:\Users\<user>\Desktop` |

**Windows client side (`windows/src/chainit_win_main.cpp`)**
- A Bluetooth endpoint is addressed as `bt://AA:BB:CC:DD:EE:FF` (optional `:channel` suffix). `normalizeBtEndpoint()` accepts bare MACs (`AA-BB-CC-DD-EE-FF`, `AABBCCDDEEFF`) from the Manual-Connect box and never mistakes an IPv4 address for a MAC.
- `httpRequestToPhone()` branches on that prefix: `SOCKADDR_BTH{AF_BTH, btAddr, serviceClassId = kChainItPhoneUuid, port = BT_PORT_ANY}` lets the Windows stack run the SDP query and resolve the RFCOMM channel, then a non-blocking `connect` + `select` enforces the timeout (with a blocking retry for stacks that reject non-blocking `AF_BTH` connects).
- Because one RFCOMM link is a single serialized stream, all Bluetooth requests are queued on `gBtRfcommClientMtx`; TCP transports stay fully parallel.

**Discovery & failover**
- `bluetoothDiscoveryLoop()` calls `WSALookupServiceBeginW(NS_BTH, LUP_CONTAINERS | LUP_RETURN_NAME | LUP_RETURN_ADDR)` to read the stack's *remembered/paired* device cache — no 12-second inquiry scan, no user prompt — then probes each device's `bt://` endpoint with `GET /chainit/ping`. Since v3.0.1 the list is **ordered by plausibility before** the six-candidate cap, and the names Windows returns are kept for the Link tab (§13.2, §13.3) — with twenty-five paired devices an *unordered* cap of six can miss the phone entirely.
- The Bluetooth endpoint TTL is **35 s** (vs 12 s for TCP) since page/SDP latency is higher, so the link never flickers out of the scored transport list; Automatic Mode fails over to it the instant USB/Wi-Fi/Hotspot disappear, and Manual Mode can pin `bluetooth` outright.
- Bluetooth needs **no firewall rule** and survives router AP-isolation, captive portals and corporate LAN lockdowns.

---

## 3. Sibling Mode Architecture (Zero-Touch Connect & Screen-Off Access)

Standard file-sharing apps require unlocking both devices, opening two apps, tapping "Send", and tapping "Accept". **Sibling Mode** eliminates both human steps:

### 3.1 Cryptographic Sibling Bond
1. **One-Time Pairing**: Laptop displays a QR code containing its **Ed25519 Static Public Key**, device name, and ephemeral pairing nonce. Phone scans QR (or verifies a 6-digit Short Authentication String) and returns its Ed25519 public key.
2. **Promoting to Sibling**: Enabling **Sibling Mode** signs a mutual `SiblingGrantCertificate` stored in Windows Credential Locker / DPAPI and Android Keystore:
   - Grants **unattended VFS mount permission** (`Z:\` access to `/storage/emulated/0`)
   - Grants **zero-prompt incoming transfer acceptance**
   - Enables **auto-reconnect standby** whenever any transport detects the peer

### 3.2 Privacy-Preserving Rotating BLE Wakeup Beacons
To detect a Sibling device automatically without leaking a static trackable MAC/UUID to strangers:
- Both devices derive a shared 256-bit `SiblingBeaconSecret` via HKDF from their X25519 shared secret.
- Every 15-minute epoch $E = \lfloor \text{unix\_time} / 900 \rfloor$, the expected 8-byte BLE advertisement service data tag is:
  $$\text{Tag}_E = \text{Trunc}_{64}\Big(\text{HMAC-SHA256}(\text{SiblingBeaconSecret}, E \parallel \text{DeviceRole})\Big)$$
- Only your paired Sibling knows `SiblingBeaconSecret` and recognizes $\text{Tag}_E$ (accepting $E \pm 1$ for clock skew).

### 3.3 Keeping Android Reachable With Screen OFF (Doze Mode Solution)
Android aggressively suspends background network sockets when the screen turns off. ChainIt solves this cleanly on Android 11–15 without draining battery:
1. **Hardware-Offloaded BLE `ScanFilter` + `PendingIntent`**: Android's Bluetooth controller chip filters for ChainIt's Service UUID in hardware (`< 0.5%` battery/day) while the main CPU sleeps. When your Windows laptop wakes up and broadcasts its Sibling BLE frame, Android wakes `BootAndBleWakeReceiver` even from deep Doze!
2. **`SiblingDaemonService` (`connectedDevice | dataSync` Foreground Service)**: Acquires a lightweight `PARTIAL_WAKE_LOCK` and `WIFI_MODE_FULL_LOW_LATENCY` lock **only while the Windows Sibling session is actively mounted**, keeping the screen completely black and locked while serving `Z:\` at full 5 GHz speed.
3. **One-Time `MANAGE_EXTERNAL_STORAGE` Grant**: Instead of Android's Storage Access Framework (`DocumentFile`, which requires UI pickers and takes ~400 ms per directory listing), granting *All Files Access* once during Sibling setup lets `AndroidStorageVfsProvider` perform native POSIX `FileChannel` random-access `pread`/`pwrite` across `/storage/emulated/0` (`DCIM`, `Download`, `Documents`, `Music`, etc.) in `< 2 ms`.

---

## 4. Dual Windows Experience: Real `Z:\` Drive + ChainIt File Manager

In Sibling Mode on Windows, phone files are accessible **both ways simultaneously**:

1. **Real Windows `Z:\` Drive in `explorer.exe`**:
   - **Tier 1 — Native WinFsp Volume (`crates/chainit-windows`)**: Mounts `Z:\` (`Galaxy S24 [ChainIt Sibling]`) via `WinFsp` (`FspFileSystem`), translating `ReadDirectory`, `Read` (byte-range streaming), `Write`, `Rename`, and `Cleanup/Delete` directly into CHNP/1.0 VFS RPCs with an LRU metadata cache.
   - **Tier 2 — Zero-Driver Local WebDAV Loopback (`/dav` + `scripts/mount-z-drive.ps1`)**: Runs an RFC 4918 compliant WebDAV server on `127.0.0.1` and maps it to `Z:\` via Windows' built-in `WebClient` redirector (`net use Z: http://127.0.0.1:4173/dav`). Supports `PROPFIND`, HTTP `Range` streaming, `PUT`, `MKCOL`, `MOVE`, `COPY`, and `DELETE` out of the box with zero kernel drivers.
   - **Drive labelling**: Explorer derives a network drive's display name from
     `HKCU" + BS + "Software" + BS + "Microsoft" + BS + "Windows" + BS + "CurrentVersion" + BS + "Explorer" + BS + "MountPoints2" + BS + "<key>" + BS + "_LabelFromReg`,
     so `setZDriveLabelInExplorer()` writes `<phone name> (ChainIt)` there after `net use` and re-applies it on a
     short back-off (Explorer only creates the key on first browse). The `127.0.0.1:4173` loopback URL is never
     shown as the drive name.
3. **Dedicated ChainIt File Manager App** — since v1.5.0 this is a **native Win32 window drawn by
   `ChainIt-Windows.exe` itself** (see §8); the React bundle below is still served at `/` for browsers,
   remote use and the phone's Mobile Companion page, but the desktop app never opens it.
   - Dual-pane (`C:\` PC $\leftrightarrow$ `Z:\` Phone) and Single-Pane Explorer views, list *and* grid.
   - Explorer-grade columns (**Name / Size / Type / Modified**), click-to-sort headers, folders-first toggle,
     live filtering, and a status bar with item count, selection size and the active sort chip. The sort model
     (`app/client/utils/sort.ts`, persisted as `chainit.sort.v1`) is shared by both panes.
   - Native keyboard shortcuts (`Enter` open, `Ctrl+C`, `Ctrl+X`, `Ctrl+V`, `F2`, `Del`, `Ctrl+A`, `F5` refresh,
     `Backspace`/`Alt+ArrowUp` up, `Ctrl+Shift+N` new folder, `Ctrl+E` filter, `Esc` clear), drag-and-drop across
     drives or directly from Windows Desktop, inline file preview/editing, a right-click menu with
     *Download to this PC*, and live chunked transfer speed telemetry.
4. **Native ChainIt hub window (taskbar identity + mini form)**:
   - ChainIt creates a real top-level `ChainItHubWindowClass` window whose class icon is resource #1 of the exe,
     and pins one taskbar identity with
     `SetCurrentProcessExplicitAppUserModelID(L"ChainIt.Sibling.Hub")` - so the taskbar, Alt-Tab and the tray all
     show the chain-link mark rather than a generic globe. Since v1.5.0 the File Manager window shares that same
     identity, so every ChainIt window groups under one button (§8.1).
   - It is created at startup but **stays hidden**: since v1.5.0 the native File Manager is the window that owns
     the taskbar button, so showing both would just stack two ChainIt windows. The hub remains one tray
     double-click away, and the Link tab has a *Show mini hub panel* button.
   - The same window is the app's **mini form**: link state, transport, `Z:\` status and integrity counters with
     keycap buttons for *Open File Manager*, *Open `Z:\`*, *Mount / Refresh `Z:\`*, *Create Desktop Icon*,
     *Check for Updates* and *Quit*. It is the first tray menu entry and the tray double-click action; closing it
     keeps ChainIt resident. The tray's *Mini status panel* entry opens this same native window — the Edge
     app-mode `/mini` launcher was deleted in v1.5.0.

## 5. Building the Shipped Binaries From Source

Both deliverables are produced by deterministic scripts (no IDE, no Gradle, no Visual Studio):

1. **Android** — `./android/build-apk.sh`
   `aapt2` (resources) → generated `R.kt` → `kotlinc -Xlambdas=class -Xsam-conversions=class` (Kotlin 2.x
   must not emit `invokedynamic`: `dx` cannot lower it for API 26) → `android/tools/verify_dex_safety.py`
   (stage 1: 211 first-party classes indy-free; stage 2: runtime jar indy users are `dx`-lowerable;
   stage 3: no source calls an indy-emulated stdlib method; stage 4: no runtime color parsing) →
   `dx --dex` → zipalign-style packer → `apksigner` (v2+v3) with `android/keystore/chainit-release.p12`.
   The script also **fails the build if any Android source opens `http://…:4173` with `ACTION_VIEW`** and asserts
   that `PcBrowserActivity`, `PcVfsClient` and `ChainItFileProvider` are present in the final `classes.dex`, so the
   phone cannot quietly regress into borrowing a browser again (§9.6).
2. **Windows** — `./windows/build.sh`
   `npm run build` (vite) → `scripts/gen_embedded_assets.py` (embeds `app/dist` as a C header) →
   `zig c++ -target x86_64-windows-gnu` over `windows/src/chainit_win_main.cpp` **and**
   `windows/res/chainit.rc`, which embeds `windows/res/chainit.ico` (generated from the Android launcher
   vector by `windows/res/make_icon.py`) as icon resource #1 — used by the exe file icon, the window class,
   the tray icon and desktop shortcuts.
3. **Windows installer** — `./installer/build-installer.sh`
   compiles `windows/src/chainit_installer.cpp` with `zig c++` (icon + `VERSIONINFO` from
   `windows/res/chainit_installer.rc`), then `installer/pack_installer.py` appends the finished
   `ChainIt-Windows.exe` and a **52-byte trailer**: `"CHAINIT1" | payload size (u64) | SHA-256 (32 B) |
   trailer size (u32)`. At run time the stub reads the trailer back out of its own image, recomputes the
   digest, and only then writes the payload - so the distributed setup file is self-verifying with no external
   packaging tool. Install is per-user (`%LOCALAPPDATA%\Programs\ChainIt`, no UAC prompt) and in-place:
   re-running setup overwrites the same file, asking the running instance to exit first if it holds a lock.
   Flags: `/S` silent, `/UNINSTALL` remove.
4. **Release manifest** — `python3 scripts/publish_release_manifest.py --version <v> --code <n>` rewrites
   `releases/version.txt` (version + SHA-256 of all three artifacts). The Windows in-place updater and the
   Android `UpdateManager` both trust this file to decide "up to date" vs "replace in place".

   Before writing anything it **reads the compiled `VERSIONINFO` back out of the binaries** and refuses to
   publish unless every `VS_FIXEDFILEINFO` in the exe and in the installer (the packed setup carries two: its
   own stub resource plus the appended payload's) matches `--version`, and unless the UTF-16 `FileVersion`
   string is present too. `windows/res/*.rc` state the version twice — numeric `FILEVERSION`/`PRODUCTVERSION`
   and the `FileVersion`/`ProductVersion` strings — and a hand bump can update one without the other. Explorer's
   *Details* tab shows the string, so that mistake is invisible in the UI while `GetFileVersionInfo` and anything
   comparing versions numerically still report the previous release; v1.7.0 shipped that way once, and the check
   turns it into a build failure (`exit 1`, manifest left untouched) instead.

5. **Release audit** — `python3 scripts/audit_release.py` re-derives every claim the release
   table makes from the **published bytes**, with no SDK, no jars and no network. It exists because the
   checks that used to cover this all depended on tools provisioned into `/tmp` (`apksigner.jar`, the
   compiled `.class` tree for `verify_dex_safety.py`, a Windows SDK for the version resource), and `/tmp` is
   wiped regularly — which turned "verified" into "silently not verified" rather than into a failure.

   It parses the artifacts instead:

   - `releases/version.txt` agrees with the bytes on disk (size + SHA-256 of all three).
   - the exe and the installer carry the right **numeric** `VERSIONINFO`, the installer's 52-byte trailer
     digest matches its appended payload, and that payload is byte-identical to the published exe (§5.4).
   - the Windows binary contains no browser-launch string (`msedge`, `--app=`, `iexplore`, `chrome.exe`) —
     the native-UI guarantee of §8 checked against the shipped file rather than the source.
   - the APK's v2 **and** v3 signing blocks are *verified*, not just spotted: the signer certificate is the
     pinned release key (what makes an upgrade install in place rather than fail with
     `INSTALL_FAILED_UPDATE_INCOMPATIBLE`), the chunked content digest recomputed from the file — three
     sections, 1 MiB chunks, `0xA5`/`0x5A` prefixes, with the EOCD's central-directory offset hashed as
     though it pointed at the signing block — still matches what the signer committed to, and the
     RSASSA-PKCS1-v1_5 signature over `signedData` verifies against the public key embedded in the block.
     Both "signed by us" and "unchanged since signing" are therefore proved in pure Python.
   - the **binary** `AndroidManifest.xml` really says the published `versionName`/`versionCode` (read out of
     the AXML chunks, not out of the source file).
   - no **first-party** class contains `invoke-custom`/`invoke-polymorphic`, scanned per code item at real
     instruction boundaries. Sites inside prebuilt kotlin-stdlib classes are counted and reported but not
     failed, which is precisely the distinction `verify_dex_safety.py` draws at build time (§5.1).

   An operand word is not an opcode: testing every code unit's low byte reports ~1,100 phantom
   `invoke-custom`s in this very APK, and getting the `move-wide` family's widths wrong (12x/22x/32x, not
   2/3/5) still leaves ~80 — so the walk uses the real instruction-width table and steps over inline
   switch/`fill-array-data` payloads. The checks were then proved to fail when they should: `--releases-dir`
   points the audit at a copy, and a single flipped byte in a ZIP entry, in the central directory, inside
   `signedData`, or inside the certificate is each caught by the corresponding check and no other.

---

## 6. Fast, Reliable Transfers: Parallel Chunking + End-to-End Integrity

Files are the product, so the transport is designed around two rules: **go fast** and **never hand either
device a file that is not byte-identical to the original**.

### 6.1 Parallel chunk pipeline (Windows $\leftarrow$ phone)

```text
downloadPhonePathToLocal(phoneIp, /DCIM/IMG_0001.jpg, C:\Users\me\Downloads)
  1. GET /chainit/raw?path=...   Range: bytes=0-0
        -> 206, Content-Range: bytes 0-0/18_874_368
           X-ChainIt-File-Sha256: <digest of the WHOLE file>
  2. N workers (4 over USB/Wi-Fi/hotspot, 1 over Bluetooth RFCOMM)
        loop: off = atomic cursor.fetch_add(2 MiB)
              GET Range: bytes=off-(off+len-1)
              X-ChainIt-Chunk-Sha256 == SHA256(body) ?  -> keep : abort
              WriteFile(hPart, body, OVERLAPPED{Offset=off})   # no seeking, no interleaving
  3. whole-file gate:  SHA256(<dst>.chainit-part) == X-ChainIt-File-Sha256
  4. MoveFileExW(part, dst, MOVEFILE_REPLACE_EXISTING)          # atomic, in-place
  any failure -> DeleteFileW(part) and fall back to one verified single-stream GET
```

* **Chunk size 2 MiB**, `kTransferChunkBytes`; **4 workers**, `kTransferWorkersLan`. Work is claimed through an
  atomic cursor, so workers never overlap and a slow worker simply takes fewer chunks.
* **Bluetooth stays single-stream on purpose.** RFCOMM serializes one link (`gBtRfcommClientMtx`); extra
  workers over the radio would only queue behind each other and add contention.
* **Writes use `OVERLAPPED` offsets**, so the reassembly buffer needs no shared file pointer and no locking.
* **Chunking is transport-only and invisible.** The buffer is created with
  `FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_TEMPORARY`, so it never appears in Explorer, on the Desktop or in any
  ChainIt listing; it is renamed over the destination only after the whole-file hash matches, and deleted on
  any failure. A file is therefore either complete and correct, or it does not exist - never half-written.
* Counters `gIntegrityChunksOk` / `gIntegrityFailures` are published in `/api/state` under `security` and shown
  on the Connectivity view's *Sibling security & transfer integrity* card.

### 6.2 Cross-device isolation (a compromised device must not poison the other)

| Control | Where | Behaviour |
| :--- | :--- | :--- |
| **Mandatory Pairing Key** | `PhoneHttpAndWebDavServer.checkSiblingAuth` | Every VFS/WebDAV request must carry the shared key; missing or wrong $\rightarrow$ `401`. Previously an absent key was tolerated. |
| **Brute-force brake** | same | 5 failed keys inside 60 s locks the VFS port for 30 s and answers `429 Too Many Requests`. |
| **Published digests** | `streamFileResponse` | Every served range advertises `X-ChainIt-File-Sha256` (whole file) and `X-ChainIt-Chunk-Sha256` (that range), so the receiver can prove what it got. |
| **Inbound verification** | WebDAV `PUT`, `/chainit/upload` | The body is hashed and compared with the sender's `x-chainit-file-sha256`; on mismatch the partial file is **deleted** and the request answered `409 Conflict`. |
| **Receiver-side gate** | `downloadPhonePathToLocal` | Per-chunk hash, then a whole-file hash, then the atomic rename. A tampered or truncated transfer cannot reach the user's disk. |
| **Sender-side gate** | `uploadLocalPathToPhone` | Sends `X-ChainIt-File-Sha256` and treats `409` as a hard failure rather than a silent success. |

The point is not to *scan* for malware on the PC - it is to make the link incapable of silently altering a
file, and to make every refusal visible instead of failing quietly.

### 6.3 Windows identity & shortcut guarantees

* `windows/res/chainit.rc` embeds `windows/res/chainit.ico` (rendered from the Android launcher vector by
  `make_icon.py`: 16/20/24/32/40/48/64/128/256 px) as icon resource **#1**, plus `VERSIONINFO`
  (*ChainIt Sibling*, 1.3.0.0). Nine `RT_ICON` images and one `RT_GROUP_ICON` are verified in the built PE.
* `createDesktopShortcut()` writes `ChainIt.lnk` via `IShellLinkW`, **verifies the file exists**, and if the
  shell refused, writes the documented MS-SHLLINK binary layout itself (`writeShellLinkFile`: 76-byte header,
  `LINKINFO` with `VolumeID` + ANSI `LocalBasePath`, then `NAME`/`WORKING_DIR`/`ICON_LOCATION` string data).
  It probes the known Desktop folder, `%USERPROFILE%\Desktop` and the OneDrive Desktop, also writes a Start
  Menu entry, flushes the shell notification queue, and returns the exact verified path.
* `ChainIt-Windows.exe /uninstall` (registered as the Apps & features uninstaller by the setup program)
  unmaps `Z:\`, removes both shortcuts, deletes the uninstall registry key and the saved settings in
  `%APPDATA%\ChainIt`, then hands its own file and folder to a detached `cmd.exe` - a running exe cannot
  delete itself.

---

## 7. Bluetooth as a First-Class Drive Transport (v1.4.0, rebuilt in v1.8.0, made equivalent in v1.9.0)

Before v1.4.0 the RFCOMM link came up and then appeared to do nothing. Three independent causes, all fixed.

v1.9.0 is the third pass, and it is about **equivalence** rather than connectivity: the offline link has to carry
the same information and refuse as honestly as Wi-Fi does, because it is the transport that has to work when
nothing else does. That pass found eleven defects and is documented in §7.13.

v1.8.0 is the second pass, and it started from a user report rather than a design review: *"improve the bluetooth
connectivity, it still didn't connect — the offline one specifically, it must work smoothly and fast."* Reading the
code against that complaint turned up seven defects, listed in §7.7 and fixed in §7.8–§7.11. Two of them are
worth stating up front because they are the kind of bug that survives review:

- the RFCOMM channel cache **was dead code**. It was written, displayed in the UI and cleared on reset, but the
  function that dials was declared *above* it in this single translation unit and therefore could not read it. In a
  7,200-line single-TU build, declaration order is not style — it decides whether a feature exists.
- the phone's listener **needed a permission nobody requested at runtime**. `listenUsingRfcommWithServiceRecord`
  publishes an SDP record, which on Android 12+ requires `BLUETOOTH_ADVERTISE`; only `BLUETOOTH_CONNECT` was checked
  or asked for on first run. The listener opened, the UI said `LIVE`, and the PC's lookup found nothing at all.

### 7.1 Why it looked dead

| Cause | Symptom | Fix |
| :--- | :--- | :--- |
| Windows dialled the radio **per request** behind one global mutex | An RFCOMM connect is an SDP lookup + page (1-5 s); Explorer issues dozens of requests per folder, so the queue never drained | Three **persistent channels** (`kBtChannelCount`), each with its own mutex, reused as HTTP/1.1 keep-alive sessions |
| The phone served **one request per connection** | Even a reused socket could not carry a second request | `handleStreamSession` loops: parses as many requests as the peer pipelines, frames each response by `Content-Length`/chunked (never by EOF), drains unconsumed bodies, flushes per response |
| `/dav` **faked success** when the phone did not answer | Explorer mounted `Z:\` and showed an empty synthetic drive - "connected but does nothing" | Real **503 + the actual reason**, logged, transport re-scan forced, published as `linkProblem` in `/api/state`; before any phone has paired, `Z:\` serves one readable `READ ME FIRST` file |

v1.8.0 adds the second table, this time for a link that would not *come up* at all (§7.7).

### 7.2 Persistent RFCOMM channel pool (Windows)

```text
httpRequestToPhone("bt://AA:BB:CC:DD:EE:FF[:chan]", ...)
  btAcquireChannel()   -> reuse a parked channel *for this endpoint*, else dial
                          (every BtChannel remembers the endpoint it was dialled for, so a
                           channel to one handset is never handed to another)
  btRfcommConnectWithReason()
      -> btRfcommConnectResolved(endpoint, addr, channel, deadline, &reason)
           1. channel from the endpoint text          (no SDP at all)
           2. channel cached for this handset         (no SDP at all)   <- gBtChannelCache
           3. SDP query for kChainItPhoneUuid         (slow, authoritative)
           4. verified blind sweep of channels 1..12  (btProbeChannel must see "HTTP/")
      one shared deadline: strategies divide the caller's budget, never multiply it
  lock channel.mtx     -> per channel, NOT global: 3 requests run in parallel
  btHttpExchangeOnChannel()
      send request with "Connection: keep-alive"
      read headers byte-at-a-time to CRLFCRLF (never over-reads into the body)
      body from Content-Length, or by de-chunking, or (no framing) to EOF -> drop channel
  btReleaseChannel(ok && keepAliveOk)  -> park for reuse, or close
  on failure: btPoolReset() and re-dial (up to 3 attempts); btSetLastDialError(reason)
```

`btPoolReset()` only closes channels marked `inPool`; a channel mid-request is owned by its caller and closed
by it, so a transport switch can never pull a socket out from under an in-flight transfer. It deliberately
**keeps** the resolved-channel cache: it runs between retry attempts, and re-running SDP on attempt two is
exactly the latency the cache exists to remove. Only `btClearChannelCache()` drops it, and only when the radio
itself disappears.

Telemetry published in `/api/state -> bluetooth`: `pooledChannels`, `maxChannels`, `cachedRfcommChannel`,
`requestsServed`, `redials`, `lastRttMs`, `keepAlive`, and from v1.8.0 `channelCacheEntries`,
`channelCacheHits`, `channelCacheMisses`, `sdpQueries`, `guessRecoveredLinks`, `lastDialError`,
`lastDialErrorAgeMs`, `learnedPhoneEndpoint` and `pcBluetoothAddress`.

### 7.3 Keep-alive session loop (Android)

`PhoneHttpAndWebDavServer.handleStreamSession` wraps the stream in a `CountingInputStream` so that after each
handler returns it can drain `Content-Length - consumed` bytes. Without that, an upload body a handler did not
read would be parsed as the next request line and desynchronise the session permanently. Responses ask
`connectionHeader()` (a `ThreadLocal` set per request) whether to advertise `keep-alive` or `close`. Sessions
are registered so a sweeper can force-close one idle for 10 minutes - Bluetooth streams have no `SO_TIMEOUT`
of their own, and a blocked `read()` on a vanished peer would otherwise pin a thread forever.

### 7.4 Surviving a phone locked for hours

| Mechanism | Detail |
| :--- | :--- |
| Foreground type | `connectedDevice` (not `dataSync`, which Android 14 stops after ~6 h per 24 h) |
| Doze heartbeat | `setExactAndAllowWhileIdle` every 9 minutes -> `selfCheck()` restarts the VFS server, RFCOMM listener or UDP discovery if any died, and re-takes the Wi-Fi/multicast locks |
| Wake lock | `PARTIAL_WAKE_LOCK` renewed 30 minutes before its 12-hour ceiling, so there is never an unlocked gap |
| Recents swipe | `onTaskRemoved` schedules an immediate restart via `AlarmManager` |
| Listener watchdog | Re-arms RFCOMM if `accept()` throws, if the radio is toggled, or if Doze suspends it; secure channel first, then the insecure channel many desktop stacks require |
| Battery exemption | Surfaced as a setup row with an `ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` intent |
| Proof of life | Survived heartbeats are counted and shown in the notification, the Android footer and the Windows About tab |

### 7.5 Refusals are never silent

A correct Pairing Key with Sibling Mode switched off answers **403** with the exact remedy instead of a 401
that is indistinguishable from a dead link. Wrong or missing keys still answer 401 and still trip the
brute-force lockout. Any of these, plus an unreachable phone, is written to `gState.phoneLinkProblem`, shown
in an amber banner in the web UI and as the headline of the native hub window.

### 7.6 What still did not connect (the v1.8.0 diagnosis)

Every row below was found by reading the shipped code, not by guessing at radio behaviour. The Windows line
numbers are from `3856791`, the commit this work branched from.

| # | Defect | Why it produced "did not connect" or "slow" |
| :-- | :--- | :--- |
| W1 | The channel cache was **dead code**: `btRfcommConnect()` sat at line 156, `gBtCachedPort` at line 770 | Every dial re-ran a full SDP query. The pool's own comment claimed the lookup was removed from later dials; it was not. This is the whole of the "slow" complaint |
| W2 | No recovery when SDP resolution failed | A handset whose record was not visible (dozing, re-paired, permission missing, stale stack cache) was simply unreachable, with nothing left to try |
| W3 | A failed non-blocking connect could be **accepted as success** — `SO_ERROR` was never read after `select()` reported writable | A dead dial came back as a live socket and failed later inside the first request's read timeout, burning the entire budget and one of three retries before anything was known |
| W4 | No socket buffer tuning on any `AF_BTH` socket | RFCOMM defaults are small and the link is latency-bound, so the window — not the radio — set throughput |
| W5 | Discovery probed 6 candidates serially, and `httpRequestToPhone` forced `dialTimeout = max(timeoutMs, 12000)` | The caller's "4 s" was fiction: 6 × 12 s = 72 s per cycle on a 3.5 s tick, re-dialling the same dead devices forever, with no backoff. Bluetooth felt hung rather than absent |
| W6 | Every failure returned a bare `INVALID_SOCKET` with no reason | Radio off, nothing paired, no SDP record, refused and timed out were all the same silence — in a codebase that treats an unexplained refusal as a bug (§7.5, §9.5) |
| W7 | The cache was one global `ULONG`, not per device | Even once W1 was fixed, handset A's channel would have been tried against handset B first |
| A1 | `hasBluetoothPermission()` checked only `BLUETOOTH_CONNECT`, and `BLUETOOTH_ADVERTISE` was declared but never requested on first run | `listenUsingRfcommWithServiceRecord` **publishes an SDP record**, which needs `ADVERTISE` on API 31+. The listener opened, the UI said `LIVE`, and the PC's lookup could never resolve it. On its own this reproduces "it didn't connect" |
| A2 | The phone→PC push had exactly one connect strategy (secure service record) | No recovery from the classic `read failed, socket might closed or timeout, read ret: -1` that a desktop-published record produces on many handsets |
| A3 | `handleStreamSession` wrapped RFCOMM streams in 8 KiB `Buffered*` defaults | On a latency-bound link every flush is a round trip; the file paths already used 64 KiB arrays |
| A4 | Nothing told the PC which paired device was the phone | The PC had to enumerate and dial every paired device (W5) to find the one running ChainIt |

### 7.7 The dial path: cached channel, then SDP, then a *verified* sweep

`btRfcommConnectResolved()` runs the strategies cheapest-and-most-likely first, under **one shared deadline**
so the strategies divide the caller's budget instead of multiplying it:

1. the channel in the endpoint text, if the caller supplied one;
2. the channel remembered for this handset (`gBtChannelCache`, keyed by the 48-bit address alone — never by an
   endpoint spelling, so one handset's channel is never tried against another);
3. an SDP query for `kChainItPhoneUuid` — authoritative and slow; the resolved channel is cached on success;
4. a bounded sweep of RFCOMM channels 1–12, each candidate **verified** before it is trusted.

Step 4 is the recovery for step 3 failing, which is the ordinary shape of the field report. Guessing is only
safe because a wrong guess is detectable: `btProbeChannel()` sends the first bytes of a real request and
requires an HTTP status line back, so a channel belonging to some other service on the handset is closed
rather than adopted. A link that looks open and answers nothing is worse than an honest failure — it is the
"connected but dead" failure mode §7.1 was written about. The sweep stops at 12 because Android RFCOMM
services sit on low channels almost without exception, and a 1–30 sweep would spend the budget guessing.

A cached channel that now **refuses** is forgotten (`btForgetChannel`), because that means the listener moved;
the next dial goes straight to SDP instead of retrying a dead number first.

`btDialChannel()` reads `SO_ERROR` after `select()` reports writable, fixing W3, and every socket — client,
server and accepted — goes through `btTuneSocket()` (256 KiB `SO_RCVBUF`/`SO_SNDBUF`), fixing W4.

### 7.8 Discovery: parallel, bounded, and backing off

`bluetoothDiscoveryLoop()` still ticks every 3.5 s, but a cycle now costs the *slowest* handset rather than
the sum of all of them:

- candidates are dialled **concurrently** (one thread each, capped at 6, first answer wins);
- the dial budget is the caller's own (3 s) plus a 6 s floor for a genuinely cold first link, instead of a flat
  12 s per candidate;
- a handset that keeps refusing is retried on an exponential backoff — 1 s, 2 s, 4 s … capped at 30 s — so a
  paired-but-absent phone stops being re-dialled forever, while the live endpoint is re-checked every cycle
  and a working link is never starved by a dead one;
- when the radio disappears the channel cache is cleared, because no channel number survives an adapter
  re-initialisation.

On the server side, `WSASetServiceW(RNRSERVICE_REGISTER)` is **retried every 15 s until it succeeds**. The
receiver binds 0.9 s after startup, when the radio is often not ready; before this, a failed registration left
the PC listening but unpublished until the process was restarted — invisible to the phone, with the log line
"SDP publish blocked" as the only hint. A bind failure now logs its own `WSAGetLastError` translation too.

### 7.9 Both ends say who they are

Discovery in both directions used to be a sweep, because neither side published its own address.

| Direction | Published | Consumed |
| :--- | :--- | :--- |
| phone → PC | `btAddress` + `btRfcommChannel` in `/chainit/ping` and in the UDP beacon | `btLearnFromPayload()` caches the channel and stores `bt://AA:…:FF:7` as the learned endpoint; the discovery loop dials **that first**, and the UDP loop arms Bluetooth from a beacon heard over Wi-Fi (rate-limited to one attempt per 10 s, skipped while a BT endpoint is live) |
| PC → phone | `X-ChainIt-Pc-Bt` on **every** HTTP response, plus `pcBluetoothAddress` in `/api/state`; the address comes from the receiver socket's own `getsockname` | `PcVfsClient` persists it and orders the paired list around it; `sendUriOverBluetoothToPairedPc` remembers whichever device answered |

So a PC that has spoken to the phone over Wi-Fi once can arm the Bluetooth link with a single direct dial
before Wi-Fi goes away — and a phone that has spoken to the PC once pushes to it in one connect instead of one
failed connect per wrong paired device.

### 7.10 Android: the permission that was never asked for

`bluetoothPermissionProblem()` names the missing permission verbatim — *"Android withheld the Bluetooth
permission to advertise to nearby devices (BLUETOOTH_ADVERTISE). Grant it in Settings > Apps > ChainIt >
Permissions, then reopen ChainIt."* — and is checked by the listener before it tries to open one. The setup
row now requires **both** `CONNECT` and `ADVERTISE`, and `requestInitialRuntimePermissions()` asks for
`ADVERTISE` on first run, so a fresh install cannot end up listening-but-unpublished. When a `listen*` call
still throws, the message distinguishes a permission failure from a channel already held by an older instance.

The push and the native PC browser now share one connect chain —
`BluetoothRfcommTransport.rfcommStrategies(device)`: secure service record, insecure service record, then
`createRfcommSocket(channel)` by reflection for channels 1–12 — with each attempt labelled, so a failure
reports *which* strategy failed rather than "no RFCOMM channel could be opened". `PcVfsClient` runs that chain
inside its existing deadline-bounded dial worker, so it keeps its guarantee of an answer rather than a hang.
A push verdict now reads the HTTP status line properly (looping until the header terminator, matching on
`" 200 "`/`" 201 "`) instead of one 512-byte read searched for the substring `"200"`, and a 401/403 is
reported as a key mismatch with the remedy rather than as a dead link.

`handleStreamSession` wraps RFCOMM streams in 64 KiB buffers, matching the arrays its own file paths use.

### 7.11 Contract test: the property, plus two negative tests

The preview cannot reach a radio, so it does the next best thing: `app/server/btLink.ts` runs the **same
resolution policy** against a described handset, and the counters in `/api/state -> bluetooth` are results of
real dials through it. (They used to be constants — `requestsServed: 1284`, `redials: 6`, `lastRttMs: 42` —
which is the same defect as quoting a nominal transfer speed: a number nobody measured. `requestsServed` now
only moves when a phone-volume request is actually served while the link is up.)

`selftest.ts` §8 asserts:

- a cold dial resolves by `sdp` and caches the channel; the **next dial reports `cached` and does not increase
  `sdpQueries`** — the property the whole fix exists for;
- a handset whose listener moved is re-resolved and the cache follows it;
- a handset that is `listening` but not `sdpVisible` is rescued by the sweep (`strategy: 'guess'`, counted in
  `guessRecoveredLinks`), and the engine re-dials **on its own** when radio conditions change under a live link;
- an endpoint learned from a beacon dials directly with no extra SDP query;
- with the listener closed the dial fails, `lastDialError` states a specific cause, `activeLink` is empty,
  `pooledChannels` is 0, and `POST /api/transport/connect-ip` answers **400** with that cause — never a link
  that looks connected and serves nothing.

Two negative tests prove the assertions bite: deleting the cache read fails with `'sdp' !== 'cached'`, and
disabling the sweep fails on the rescue assertion. Both were run; both were reverted.

### 7.13 Parity: the offline link must carry information, not just bytes (v1.9.0)

v1.8.0 made the link come up. v1.9.0 started from the next two user reports: *"the battery status isn't in android
phone i want it to be display on the windows app"*, and then *"it must work same smooth fast and functionality as
the system works under wifi … the main concern is to access both drives like the pc in my phone and phone in my
pc."*

Reading the code against that complaint found the wire protocol was already symmetric: `BluetoothRfcommTransport`
hands every accepted RFCOMM socket to `handleStreamSession(viaBluetooth = true)`, and that flag does nothing but
tag a log string, so `/chainit/ping` answers over Bluetooth with exactly the payload it answers with over Wi-Fi —
battery percentage, plug, temperature, capacity and all. Every phone$\rightarrow$PC operation likewise funnels
through one `PcVfsClient.request()` that falls back to Bluetooth.

What was broken was the layer above, and it was the same shape as v1.8.0's dead cache: **the offline path was
allowed to claim success it had no evidence for.** A user with no internet saw a working-looking link, no battery,
and files that never arrived.

| # | Defect | Where | Fix |
| :-- | :-- | :-- | :-- |
| **W1** | The *automatic* dial got 3 s while the *manual* Connect button got 12 s. A cold dial is SDP + ACL page + connect drawn from one shared deadline, so 3 s does not make it faster — it makes it fail, and the failure feeds a backoff out to 30 s. The channel cache only fills on success, so the cold path could fail forever. | `bluetoothDiscoveryLoop`, the beacon arm | `btProbeBudgetMs(endpoint)`: 3 s when the channel is known (endpoint spells it, or a dial cached it), 12 s when cold. Probers run concurrently, so one cold cycle costs 12 s *once*. |
| **W2** | Battery telemetry had **exactly one writer** — the IP ping. The UDP beacon carries the same fields and Windows discarded all but the Bluetooth address, so freshness was hostage to one probe path: the one with the tightest budget. | `probePhoneIp` | One fold, `applyPhoneTelemetry(payload, transport)`, called by both the ping and the beacon, and it records *which link carried the reading*. |
| **W3** | `jsonExtractInt(rep.body, "batteryPct", 88)` — a handset that answered *without* the field was drawn as a healthy 88 % gauge. The comment three lines below said inventing telemetry "would be a lie about hardware we cannot see". | `probePhoneIp` | `phoneBatteryPct` defaults to 0 with a `phoneBatteryKnown` gate; the UI distinguishes "awaiting the first report" from "this build reports no battery detail — update the APK". |
| **W4** | A **failed** PC$\rightarrow$phone upload returned the length of the buffer it had tried to send. Only 409 was treated as failure; status 0 (dial failed), 401 and 500 all counted as success. The download half was honest, so the two directions disagreed about what success means. | `uploadLocalPathToPhone` | Both helpers now return `PhoneXfer { bytes, ok, verified, problem }`, where `bytes` is only ever what the far end confirmed — preferring the phone's own reported count over the length sent. |
| **W5** | `/api/vfs/transfer` **always** answered `{"status":"completed"}` and logged "Completed over bluetooth at N MB/s", even when every file returned 0 bytes. | transfer handler | `completed` / `partial` / `failed` with `problems[]`, `movedBytes` and `itemsLanded`; a total failure is a **502**. Failed files are no longer recorded in history (they had a destination path, so the old `bytes <= 0 && localPath.empty()` test let them in as 0-byte rows). |
| **W6** | With no live phone, the Phone pane served `<profile>\.chainit\sibling-staging` — a folder **on this PC**, pre-populated with `DCIM\Camera`, `Download` and `Documents` — as though it were the handset. Combined with W5, a "copy to phone" with the radio off landed locally and was reported as a completed Bluetooth transfer. | VFS handler, transfer handler | Browsing it still works but every response carries `simulated: true`, `phoneReachable: false` and a `notice` naming the folder. Anything that would change or hand over a file is refused with **503** and the real cause, including the last Bluetooth dial error. |
| **W7** | Two more invented numbers: `totalBytes` defaulted to a literal 1024 for phone$\rightarrow$phone, and the local branch used 4096 for anything that was not a regular file. | transfer handler | An unreported size is absent, not 1 KiB. A folder is the sum of its files. |
| **W8** | A **move** deleted the source unconditionally after an upload the phone never confirmed — so a failed Bluetooth move destroyed the only copy of the file. The API's phone$\rightarrow$PC move also deleted every phone-side source regardless of what arrived. | transfer handler, clipboard paste | The source is removed only on a confirmed transfer; the phone-side delete lists only paths that actually landed, and a delete that then fails is reported as a duplication rather than swallowed. |
| **W9** | The battery temperature arrived as a flat `36` for a real `36.5`: `jsonExtractInt` uses `strtoll`, which stops at the decimal point, and Android reports tenths of a degree. | `probePhoneIp` | `jsonExtractDouble`, used for the one field that carries a fraction — the number a user reads to judge whether the handset is getting too hot during a long transfer. |
| **W10** | `sendJsonStr` answered every non-200 as "Bad Request", so the new honest refusals went out as `HTTP/1.1 503 Bad Request` — a code and a phrase contradicting each other in the response whose job is to explain what went wrong. | `sendJsonStr` | `httpReasonPhrase(status)`. |
| **A1** | Every phone$\rightarrow$PC operation paid a **dead LAN connect first**. `request()` always tried the LAN when `target.ip` was non-blank, and `resolveTarget` returns a *remembered* IP from preferences that outlives the network — so offline, each listing, download and upload burned up to `LAN_CONNECT_MS = 3500` before Bluetooth was attempted. | `PcVfsClient.request` | Transport affinity: the link that answered last is tried first, and the LAN attempt is skipped entirely when `ConnectivityManager` says there is no IP network (`ACCESS_NETWORK_STATE` was already granted). The refusal message says which link was never tried, and why. |
| **A2** | The paired-device walk was unbounded: `BT_CONNECT_MS` per handset, so three paired devices and a sleeping PC cost 36 s before an honest answer. | `PcVfsClient.btCall` | `BT_WALK_BUDGET_MS = 16000` bounds the whole walk; the remaining budget is passed into `btCallDevice` as `connectBudgetMs`. The remembered PC still goes first, so when it is awake the ceiling never bites. **Superseded in v3.0.1 (§13.2):** the 16 s ceiling stayed, but a 12 s per-device budget *inside* it reached only 2 of 25 paired devices and the give-up sentence still said 25 — candidates are now tiered by plausibility and dialled four at a time under a 6 s per-device ceiling. |

#### The battery card now says where the reading came from

`uiBatteryKey` names the carrier in the row's **label** — `Battery via Bluetooth` — and `uiBatteryText` carries the
reading: `86% · mains (AC) · 31.5°C · just now`. Over Bluetooth that clause is the whole point of the card: it is the
difference between "the offline link carries real telemetry" and "this is a Wi-Fi report from four minutes ago".

Putting the carrier in the label rather than appending it to the value is what makes both visible. The Link tab's value
column is `colW - 40 - 176` ≈ 304 px at the default window size, and `uiText` draws with `DT_SINGLELINE |
DT_END_ELLIPSIS`; the old row read `86% · charging from mains (AC) · 3…` — the temperature and the age, the two
numbers that answer "is this handset getting too hot" and "is this reading stale", were exactly the part that never
fitted. `uiDrawBattery` already draws a plus sign inside the gauge when the phone is on charge, so the words
"charging from" were redundant: naming the plug directly buys back the width the rest needs, and `uiAgoText`'s
"just now" costs less than "reported 2 s ago". The state JSON gained
`phoneBatteryKnown` and `phoneTelemetryTransport`, and the web client gates the number on the first and renders
the second (`batteryKnown`, `batteryLabel`, `telemetryCarrierLabel` in `app/client/utils/format.ts`), so no surface
draws a percentage nobody measured or colours a gauge it knows nothing about.

#### 7.13.1 Contract test §9, and the two negative tests that prove it bites

`selftest.ts` §9 pins the parity property rather than a shape. With Wi-Fi, hotspot, USB and the relay all off:

- `POST /api/transport/connect-ip` with a `bt://` endpoint is accepted, `activeTransportId` is `bluetooth`, and the
  state carries `phoneTelemetryLive: true`, `phoneBatteryKnown: true` and `phoneTelemetryTransport: 'bluetooth'`;
- the percentage is the one reported (41), never the engine's old literal 88 or the preview's 86;
- with the radio then switched off, a phone-targeted transfer is **not** a 200, states a cause, and adds **no**
  history row — nothing that did not move is recorded as having moved;
- `GET /api/vfs/phone/list` answers **503** with an actionable reason rather than serving a folder on this PC.

Both negative tests were run and reverted: removing `markPhoneTelemetry('bluetooth')` fails with
`actual: 'wifi_lan', expected: 'bluetooth'`, and removing the transfer refusal fails on
*"a transfer to an unreachable phone is not a success"* with `actual: 200`.

**What this environment cannot prove:** there is no Bluetooth radio here. W1, W4–W10, A1 and A2 are verified by
compilation, by review against the line each one names, and by the policy-level contract test above — never by an
RFCOMM session with a real handset.

### 7.14 Attribution

**Built by Qmer** - the Windows About tab, the native hub window header and footer, the Android app footer,
and the `VERSIONINFO` of both exes (`CompanyName = Qmer`, `LegalCopyright = "Built by Qmer"`).

## 8. The Native Win32 File Manager (v1.5.0)

### 8.1 Why the browser had to go

The desktop UI was opened with `ShellExecuteW(msedge.exe, L"--app=http://127.0.0.1:4173")`. App-mode removes
Edge's own chrome, but the **window still belongs to the browser process**, and Windows derives a taskbar
button's icon from the process that owns the window plus its AppUserModelID. Neither is ChainIt's, so the
button showed Edge's **globe**, and no `RT_GROUP_ICON` in this exe could change it. The only correct fix is to
own the window, so both browser launchers (`launchDesktopUiWindow`, `launchMiniPanelWindow`) were deleted and
replaced by `showNativeMainWindow()`.

Consequences that are now guaranteed by construction:

| Property | How |
| :--- | :--- |
| Taskbar/Alt-Tab icon is the chain-link mark | The window is created by this process; class icon + `WM_SETICON` (`ICON_BIG` 32 px, `ICON_SMALL`/`ICON_SMALL2` 16 px) all resolve resource `#1` |
| One taskbar button for the whole app | `SetCurrentProcessExplicitAppUserModelID(L"ChainIt.Sibling.Hub")` is applied to the process, shared with the hub window |
| No runtime dependency | Plain Win32 + GDI: no Edge, WebView2, Chromium, .NET or PWA install |
| No second UI from a double launch | `FindWindowW(kMainClass)` → restore + `PostMessage(WM_UI_REFRESH_ALL)` → exit |
| Closing the window keeps the service | `WM_CLOSE` hides; the engine, tray icon and `Z:\` mount stay up |
| One window on launch | The mini hub is created hidden; the File Manager is the only window shown |
| A new build replaces an old one | `ChainItBuild` window property + `stopResidentChainIt()` (§8.7) |

### 8.2 Drawing model

`ChainItMainWindowClass` (`CS_DBLCLKS`, `WS_OVERLAPPEDWINDOW`, no background brush, `WM_ERASEBKGND` returns 1)
paints into a memory bitmap and blits once, so there is no flicker and no partial frame. Every visual is GDI:

```
tab strip (Files | Link | Recent | About) + brand  kTabH    = 38
toolbar (14 measured buttons, live enabled state)  kToolH   = 42
per pane: breadcrumb strip                         kPathH   = 26
          column header (Name | Size | Type | Mod) kColHeaderH = 27
          rows                                     kRowH    = 28
status bar (counts · transport · version)           kStatusH = 28
toast pill (amber on refusal, emerald on success), drawn above the status bar
```

Two of those strips are v1.7.0 additions: the tab strip grew **Recent** (keys `1`–`4` select the tabs), and the
Recent tab draws its own taller rows (`kRecentRowH = 46`) because each entry is two lines — the file name, then
`Received · Phone → PC · Bluetooth · pushed by the phone · at 2026-11-17 16:04` — with size, measured MB/s and a
relative timestamp on the right (§10.4). The Files pane also has a **This PC** level above the profile folder,
reached with **Up** or the **Drives** toolbar button (§10.1).

Rows are hand-drawn rather than `SysListView32` on purpose: full control of the dark theme, no header/theming
quirks, identical metrics on every build, and only the visible slice of a 400-row listing is drawn. Columns
degrade with width — below 560 px Type and Modified are dropped, below 400 px only Name remains — and
`WM_GETMINMAXINFO` keeps the window at 720×480 or larger. Dual pane needs 900 px and collapses to a single
pane automatically below that. `SetDCBrushColor`/`SetDCPenColor` with the stock `DC_BRUSH`/`DC_PEN` objects
means no GDI brush or pen is allocated per frame.

Each pane also carries a **live type-ahead filter**. `allItems` holds everything the last listing returned and
`items` is the filtered + sorted view, so `WM_CHAR` appends to `UiList::filter`, `uiApplyFilter()` rebuilds the
view, and selection/focus indices stay parallel to what is actually drawn. `Backspace` edits the filter while it
is non-empty and goes up a level otherwise; `Esc` clears the filter before it clears the selection; navigating
into a folder drops the filter so a stale one cannot make a new folder look empty.

`uiComputeLayout()` is the single source of geometry: it returns every rect (tabs, toolbar buttons, pane
blocks, column header, list area, Link-tab action column) and both the painter and the hit tester consume it,
so a click can never land somewhere the pixels say it should not.

### 8.3 Threading contract

The UI thread never waits on the link. `uiLoadPaneAsync()` spawns a worker that lists a directory (locally with
`listLocalDirJson`, or over LAN/Bluetooth with `httpRequestToPhone`) and posts a heap `ListPayload` back as
`WM_UI_LISTDONE`; renames, deletes, folder creation, transfers and downloads do the same and finish with
`WM_UI_REFRESH`. Toasts are posted too (`WM_UI_TOAST` carrying a heap `ToastMsg`), so the toast string is only
ever written on the UI thread and the painter cannot read a half-assigned `std::wstring`. A 1 s timer refreshes
telemetry and notices the moment a phone appears — it reloads `Z:\` and says so, instead of leaving a stale
"No phone linked yet" panel on screen.

### 8.4 Data contract

Both sides emit byte-identical listing JSON, and the native UI parses it directly with `parseVfsListing()`:

```json
{"currentPath":"/DCIM","items":[{"name":"IMG_1.jpg","path":"/DCIM/IMG_1.jpg","kind":"file",
  "sizeBytes":3312,"modifiedMs":1763299200000,"mimeType":"image/jpeg","ext":".jpg"}]}
```

Since v1.7.0 the same reply also carries `drives[]`, `allowOtherDrives` and `pcRoot`, and may carry `error`
instead of items when a named volume cannot be served — see §10.5. `modifiedMs` is the entry's **real last-write
time** in Unix milliseconds. It used to be `nowMs()` — every one of
up to 400 rows claimed to have been modified *this instant*, so the Modified column showed the current time
everywhere and "sort by date" shuffled arbitrarily (v1.6.0 reads `GetFileTime` with
`FILE_FLAG_BACKUP_SEMANTICS` and converts FILETIME's 1601 epoch). Both native UIs sort on that field, and
`app/server/selftest.ts` asserts the contract the phone relies on (§9.7).

Filenames are UTF-8 on the wire (Android JSON, `fs::u8path` on Windows), so the UI converts with `CP_UTF8`
explicitly rather than the ANSI code page — accents, Cyrillic, CJK and emoji survive. `\uXXXX` escapes are
decoded during parsing. File-type icons come from `SHGetFileInfoW` with `SHGFI_USEFILEATTRIBUTES`, which
resolves an icon from the *name* alone, so a phone-only `.heic` gets the right glyph on a PC that has never
seen one. Icons are cached per extension.

### 8.5 Native prompt

Win32 ships no input box, so Rename and New Folder assemble a `DLGTEMPLATE` in memory (header, `DS_SETFONT`,
four `DLGITEMTEMPLATE` children, DWORD-aligned, no resource entry) and run it with `DialogBoxIndirectParamW`.
That keeps the modal behaviour, tab order, Enter/Escape and system menu correct without adding a `.rc` dialog
or borrowing a browser `prompt()`.

### 8.6 What the web bundle is still for

`app/dist` stays embedded and served: `/mobile` remains available for anyone who *wants* the page in a browser,
`/mini` still renders for remote use, and `/dav` is the WebDAV surface Explorer mounts as `Z:\`. The difference is
that **neither app opens them any more** — the desktop experience is entirely the native Win32 window (§8) and, as of
v1.6.0, the phone's PC browsing is entirely `PcBrowserActivity` (§9). Nothing in either binary launches a browser.

### 8.7 Replacing a build that is already running (v1.5.1)

Removing the browser launch from the source is not sufficient on a machine where ChainIt is already resident, and
two independent bugs let an **older** build keep serving the user after an update.

**Bug 1 - setup could not overwrite a running exe.** Windows locks the image file of a running process, so
`CreateFileW(GENERIC_WRITE)` on `ChainIt-Windows.exe` fails while the engine lives. The installer's fallback posted
`WM_CLOSE` to `ChainItHubWindowClass`, but ChainIt is a resident service: the hub window and the File Manager both
*hide* on `WM_CLOSE` and keep the engine alive. Every retry failed, setup aborted, and the previous build stayed
installed - still launching a browser.

The window that actually stops the engine is the **tray window**, whose `WM_DESTROY` sets `gRunning = false`, deletes
the tray icon and posts `WM_QUIT`. It is created with `HWND_MESSAGE`, which makes it *message-only*: `FindWindow()`
does not enumerate those, only `FindWindowEx(HWND_MESSAGE, ...)` does. `stopRunningChainIt()` therefore

1. opens the single-instance mutex and finds the tray window through `HWND_MESSAGE`,
2. posts it `WM_CLOSE` (`DefWindowProc` -> `DestroyWindow` -> `WM_DESTROY` -> clean exit),
3. polls until the window is gone and then `WaitForSingleObject`s the mutex - the window can disappear a beat
   before the process releases its handles, and it is the *mutex*, not the window, that proves the image unlocked,
4. only then writes the payload, with a bounded retry as a backstop, and
5. if the old instance still will not leave, reports exactly that instead of failing on a locked file.

`/uninstall` runs the same shutdown first, so the delayed self-delete of the exe succeeds.

**Bug 2 - a new launch handed the user back to the old process.** Only one engine can own port 4173 and `Z:\`, so a
second launch defers to the resident instance. Deferring to an *older* build reproduced the old behaviour exactly,
however many times the user reinstalled.

Each build now publishes `kChainItBuildNumber` on its File Manager window with `SetPropW(hwnd, L"ChainItBuild", ...)`.
Window properties live in the window object, so another process can read them with `GetPropW`. On startup:

```
CreateMutexW(Local\ChainItSiblingEngineSingleInstance) -> ERROR_ALREADY_EXISTS?
  live  = FindWindowW(ChainItMainWindowClass)
  build = live ? GetPropW(live, L"ChainItBuild") : 0        // 0 for any pre-1.5.0 build
  build >= kChainItBuildNumber -> restore + WM_UI_REFRESH_ALL + exit   (hand off)
  otherwise                    -> stopResidentChainIt() -> re-acquire  (take over)
                                   still held -> explain how to quit it from the tray, and exit
```

Taking over is the correct default precisely because the property is missing on older builds: `GetPropW` returns 0,
which is less than any current build number, so a pre-1.5.0 instance is always replaced rather than deferred to. The
build number mirrors the APK `versionCode` and rises with every release.

The **About tab shows `Version <x.y.z> (build <n>)`** so a user can confirm in one glance which binary is actually
running instead of guessing from behaviour.

**v1.5.1 was a Windows-only patch** (the APK stayed at v1.5.0 / `versionCode 6`). The Android updater compares the
*downloaded APK's own* `versionCode` with the installed one (`archive.second <= installedCode -> UpToDate`) and never
reads the manifest's top-level `version`, so a mixed manifest cannot make the phone chase a no-op update. **v1.6.0
moves both platforms together** — Windows `1.6.0` / build 8 and Android `1.6.0` / `versionCode 7` — because the
phone's browser jump was live code, not a stale process (§9).

---

## 9. The Native Android PC File Browser (v1.6.0)

### 9.1 Why the phone's browser jump had to go

Windows needed §8 because a browser-hosted UI means somebody else owns the window. The phone had the same defect in
**live code**, not in a stale process:

```kotlin
// MainActivity.buildShareCard(), v1.5.0 and earlier
browsePcBtn = Ds.button(this, "Browse PC files (C:\\)", Ds.ButtonVariant.GHOST) {
    startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("http://$ip:4173/mobile")))
}
```

On a phone that costs more than on a desktop: the recent-apps tile and the switcher thumbnail belong to
Edge/Chrome, the page needs Wi-Fi even when Bluetooth is paired and serving, there is no back-stack into ChainIt,
and the label lied — the shared root is the Windows **profile** folder (`%USERPROFILE%`, i.e.
`Desktop / Documents / Downloads / Pictures`), not `C:\`. `grep -rn ACTION_VIEW android/app/src/main/java` now
returns exactly two legitimate uses: the APK-install intent in `UpdateManager`, and "open this *saved file* with
another app" (§9.4). Neither hands ChainIt's own interface to a browser.

### 9.2 One client, two real transports

`net/PcVfsClient.kt` speaks the PC's existing HTTP/1.1 API — no new protocol, no WebView:

| Link | How | Endpoints |
| :--- | :--- | :--- |
| Wi-Fi / hotspot / USB tethering | `HttpURLConnection` to `http://<pcIp>:4173` | `/api/vfs/pc/list`, `raw`, `text`, `mkdir`, `rename`, `delete`, `upload` |
| Bluetooth RFCOMM, zero Wi-Fi | hand-written HTTP/1.1 over `createRfcommSocketToServiceRecord(c4a1b170-0002-…)` | the same paths — `bluetoothServerLoop()` hands every accepted socket to `handleHttpClient` |

Bluetooth is a **full link, not a degraded fallback**: the PC publishes its whole HTTP API on the receiver UUID the
phone already dials for file pushes, so browsing works with Wi-Fi, hotspot and USB all off. Order is Wi-Fi first,
then RFCOMM; a `4xx`/`5xx` counts as an *answer* (never re-asked over Bluetooth) while a transport failure falls
through. `connect()` runs on a worker thread joined with a 12 s deadline, because a paired-but-asleep radio
otherwise blocks the dial for tens of seconds; secure RFCOMM is tried first and insecure second, matching the
phone's own listener.

### 9.3 Streaming, and why the sink is re-opened per attempt

Downloads write straight to `FileOutputStream` and uploads read straight from the content resolver, so a 2 GB video
never enters the heap (in-memory answers are capped at 24 MB and are only listings, JSON and text). `BodySink` is a
*factory*, not a stream: each transport attempt opens its own file, so a Wi-Fi download that dies half-way cannot
leave its bytes in front of the Bluetooth attempt's. Response framing is done by a small `ByteSource` that buffers
one read at a time and handles fixed `Content-Length`, `Transfer-Encoding: chunked`, and read-to-close — the same
three cases the Windows RFCOMM pool handles. Uploads must know their length before dialling (the PC reads a fixed
`Content-Length`), so a file whose size Android will not report is buffered, and refused with an explanation when it
is too large to buffer.

### 9.4 The screen itself

`ui/PcBrowserActivity.kt` is built from the same `Ds` tokens as the rest of the app (no XML, no androidx):

- header with logo, target label and a live transport pill (`WI-FI` / `BLUETOOTH` / `NO LINK`);
- path bar with **Up** (dimmed at the root) and **Refresh**, plus a tappable path offering the root and
  `Desktop / Documents / Downloads / Pictures / Music / Videos`;
- **New folder**, **Send file here** (upload into the folder being viewed) and **Sort**;
- tappable `NAME · SIZE · MODIFIED` column headers — four sort modes, direction toggles on a second tap, folders
  first, and an explicit `Comparator` (never `compareBy { }`, which is `invokedynamic` in the published stdlib);
- type badges (`DIR`, `PDF`, `JPG`, …) tinted by category instead of icon fonts, so nothing depends on a glyph a
  device may not ship;
- tap a file for an action sheet, long-press for multi-select with a **Save / Delete / Clear** bar;
- text opens in a native selectable `TextView` via `/api/vfs/pc/text`; images are downloaded to cache and decoded
  with `inSampleSize` into an `ImageView`; anything else can be saved to Downloads and handed to another app as
  `content://` through `net/ChainItFileProvider.kt`, which resolves and then confines every path to ChainIt's own
  directories;
- saves land in `Downloads/ChainIt` when the app may write public storage, otherwise in app-private storage, and the
  toast says which — followed by `MediaScannerConnection.scanFile` so the file shows up in Files/Gallery at once.

### 9.5 Refusals are sentences

The empty state is a card, not a blank list: it repeats the transport's own explanation and offers **Try again**
(with an IP field), **Bluetooth settings** and **Wi-Fi settings**. Distinct wording exists for no radio, radio off,
nothing paired, a 12 s dial timeout, a refused service, 401 (Pairing Key mismatch), 403 (Sibling Mode off on the
PC), 429 (30 s lockout), 404 (file vanished), 503, a truncated body ("sent N of M bytes"), and a phone that cannot
write its own storage. The status line always shows item count, folder count, total bytes, transport and round-trip
milliseconds, so "it worked" is observable rather than assumed.

### 9.6 The guard that keeps it that way

`android/build-apk.sh` fails the build if any Android source opens `http://…:4173` with `ACTION_VIEW`, and the
final `classes.dex` is asserted to contain `PcBrowserActivity`, `PcVfsClient` and `ChainItFileProvider` alongside
the classes already guarded. `verify_dex_safety.py` still proves all 211 first-party classes (183 at v1.6.0, +25 in
v1.7.0, +3 in v1.8.0 from the shared RFCOMM connect chain) are
`invokedynamic`-free and that no source touches an indy-emulated stdlib method or parses a colour at runtime.

### 9.7 Contract test

`app/server/selftest.ts` §6 exercises exactly what the phone calls: the listing shape (all seven item fields,
virtual paths inside the root, folders before files, `modifiedMs` finite and never in the future), then
`mkdir → upload → list → raw?download=1` (with `Content-Disposition: attachment`) `→ text → rename →` a **404** for
the renamed-away file `→ delete`. If that shape changes, the phone's native browser breaks on a device nobody can
debug from a PC — so the test fails first.


---

## 10. Volumes, Provenance and Battery Telemetry (v1.7.0)

Three separate gaps closed in one release, all of them "the feature looked done in the web preview but the native
apps did not have it":

| Ask | What was true before | What is true now |
| :--- | :--- | :--- |
| "Show my phone's battery again" | Engine parsed `batteryPct` from `/chainit/ping`; only the **web** UI drew it. The native Win32 window had no battery anywhere. | Native gauge + rows on the Link tab, status-bar text on every tab, an Android BATTERY tile, plus charge/plug/temperature — and an explicit *not live* state when no real phone has answered. |
| "Recent shared files" | `gState.transfers` held one aggregate row per batch, was cleared at exit, and reported a hard-coded `88.5 MB/s` / `durationMs: 8`. | One row **per file** with direction, transport, measured MB/s, `localPath`, `virtualPath` and `source` (who moved the bytes), capped at 60, persisted in `%APPDATA%\ChainIt\transfer-history.json` and reloaded at startup. |
| "Access other drives, not only C:" | `/` mapped to `%USERPROFILE%` and `resolveLocalSafe()` confined everything inside it — no second partition, card reader, USB stick or mapped share was reachable. | `/` still means the profile folder; a virtual path may name a volume (`/D:/Games`), confined to *that* volume. Volumes are enumerated and published inline with every listing. |

### 10.1 Addressing a volume without breaking any existing client

The VFS root has always been `%USERPROFILE%`, not `C:\`. Every client — the native pane, `Z:\`, the phone's
`PcVfsClient` — sends `/`, `/Documents`, `/DCIM/Camera`. So the change had to be **additive at the parser level**:

```
resolveLocalSafe("/D:/Games/x.txt")  →  D:\Games\x.txt      (canonical, confined to D:\)
resolveLocalSafe("/Documents/a.txt") →  %USERPROFILE%\Documents\a.txt   (unchanged)
resolveLocalSafe("D:\Games")        →  D:\Games\x.txt      (a Windows path is accepted too)
```

`virtualDrivePrefix()` detects a leading `<letter>:` (with or without the slash) and hands back the volume root plus
the remainder; the remainder is then canonicalised **inside that volume** and rejected if the canonical path escapes
it — a `..` walk lands on the volume root rather than on the profile folder or another drive. `toVirtualPosix()` is the
inverse and is volume-aware, so a listing under `D:\Games` reports `virtualPath: "/D:/Games"` and the phone can feed
that string straight back.

One path is deliberately **not** real: the native UI's *This PC* level uses the synthetic `kPcThisPc = L"@thispc"`.
It cannot collide with anything because real virtual paths start with `/`, and it keeps Explorer's navigation model
(**Up** from the profile folder → the drive list → double-click a drive → back into files) without inventing a
second root in the wire protocol. Every `uiOp*` action is guarded by `uiBlockAtThisPc()` so a file operation at that
level is dimmed instead of acting on "no file".

### 10.2 Enumeration must never block the thread that draws

`enumerateDrives()` is `GetLogicalDrives` → per bit `GetDriveTypeW` → for local types only, `GetVolumeInformationW`
(label, filesystem) and `GetDiskFreeSpaceExW` (capacity). Two rules came out of testing against a dead mapped share:

1. **`DRIVE_REMOTE` is listed from `GetDriveTypeW` alone** with `ready: false` and zero sizes. Probing a network
   volume whose server is gone blocks the caller for seconds — and this runs on the UI thread, so the window freezes.
2. **No capacity is invented.** An empty card reader reports `ready: false` and `0` bytes; the UI prints
   `(no media)` instead of a plausible total.

The result is cached for 3 s (`pcVolumesJson()`), because the Files pane repaints on hover and a repaint must not
re-walk the volume table.

### 10.3 Widening reach is a decision, so it is a switch that lives on the PC

Exposing every volume to a phone over Bluetooth is a real privacy change, so it is not a silent default and it is not
a client-side preference either:

- `%APPDATA%\ChainIt\settings.json` stores `allowOtherDrives` (default **on** for a PC that has never been asked,
  because the user's own machine and their own phone are the only parties).
- `POST /api/drives/scope {"allowOtherDrives":bool}` flips it, persists it, logs it, toasts it and returns the new
  volume table. The native Link tab's 8th button and the phone's Drives sheet both call it — the phone can ask, but
  the state and the UI that shows it belong to the PC.
- When it is off, `/D:/…` is refused with the PC's own sentence rather than a bare `400` or a silent fallback to the
  profile folder (§10.5).

### 10.4 Shared-file history: per file, measured, attributed, persisted

`recordTransfer()` is called **once per file** at the point the bytes were verified, with the real elapsed time, so
`effectiveSpeedMBps` is measured rather than a constant. Each entry carries:

```
{ id, label, op, direction, transportUsed, localPath, virtualPath, source,
  promotedHotspot, bytes, durationMs, effectiveSpeedMBps, status, timestampMs }
```

`source` is the part that makes an entry honest about *who* moved the bytes — the user asked specifically for
"plus some other unique features like" that:

| `source` | Meaning | Recorded by |
| :--- | :--- | :--- |
| `ui` | Started in the native Windows File Manager | `uiOpCopyMove` / the pane's upload + save paths |
| `api` | Started by a client call (`POST /api/vfs/transfer`, WebDAV) | the transfer route |
| `phone-upload` | The phone pushed the file — possibly with its screen off | `POST /api/vfs/pc/upload` |
| `phone-download` | The phone saved a file from the PC | `GET …/raw?download=1` |

An image **preview** (`/raw` without `download=1`) is deliberately not recorded: opening a thumbnail is not sharing a
file, and a history full of previews would bury the real transfers.

**Every recording path measures.** That took a second pass, because "not hard-coded" is not the same as "measured":

- the Windows `/raw?download=1` path recorded `0.0` MB/s. Since `TransferItem` stores a *rate* and
  `historyJsonLocked()` derives `durationMs` from it (`bytes / rate`), a zero rate produced `durationMs: 0` too, so a
  saved file reached the Recent tab with no rate **and** no duration. It is now timed across the read *and* the send -
  the interval the phone actually waited through - and recorded after the response goes out.
- the node preview's upload route quoted the transport's nominal `speedMBps` (94.5), so a 44-byte upload claimed
  94.5 MB/s while the download of the same file correctly measured 0.02 MB/s. Its transfer path did the same with
  `linkSpeed || 85`. Both now derive the rate from the bytes and elapsed time they already had.

A nominal speed is the same lie as the old constant, just wearing the transport's number. The contract test therefore
asserts the rate is **reproducible from the entry's own fields** - `|effectiveSpeedMBps - bytes/durationMs|` within
tolerance, and `durationMs >= 1` - for both a phone upload and an explicit save, so a nominal rate fails the build
instead of reaching a user. (Checked by reverting one line: the assertion reports
`effectiveSpeedMBps 72.4 is not what 21 B in 1 ms implies (0.02)`.)

Persistence is plain JSON with a schema number (`{"schema":2,"transfers":[…]}`), loaded at startup before the first
snapshot, bounded at 60 entries, and written on every append. The uninstaller already removes `%APPDATA%\ChainIt`,
so a clean uninstall leaves no history behind.

Endpoints: `GET /api/history?limit=25` (returns `items[]` + the `historyFile` path, because "where is this stored"
should be answerable), `POST /api/history/clear`, and `POST /api/pc/reveal {"path"}` which runs
`explorer /select,<local>` after checking the file exists (404 otherwise).

### 10.5 Refusals carry the runtime's own sentence

A listing of a volume that cannot be served answers **200** with `items: []` and an `error` string, never a 400 and
never an empty list with no explanation — the phone shows that sentence verbatim, and the native pane paints it in
the row area:

- `Drive Q: is not present.` (volume letter absent)
- `Access to drives other than C: is switched off on the PC (Link tab).` (reach off)

Every listing also carries `drives[]`, `allowOtherDrives` and `pcRoot` **inline**. Over Bluetooth a second round trip
is the expensive part of the interaction, so a client must be able to offer the drive picker and report the reach
state from the reply it already has.

### 10.6 Battery telemetry: real values, or an explicit "not live"

The phone reads `BatteryManager` plus the sticky `ACTION_BATTERY_CHANGED` broadcast in `net/BatteryTelemetry.kt` and
publishes `batteryPct`, `charging`, `chargeSource` (`ac|usb|wireless|none`) and `temperatureC` in **both** the
`/chainit/ping` reply and the UDP sibling beacon. The engine stores `phoneSeenMs` when a real phone answers, and the
snapshot derives:

- `phoneTelemetryAgeMs = now - phoneSeenMs`
- `phoneTelemetryLive = age < 180 s`

`phoneSeenMs == 0` means no phone has ever answered, and the UI says so — `awaiting the phone's first report` —
instead of drawing a gauge at a simulated 88%. A stale report still shows the last known number, but greyed and
labelled `last reported 12 min ago`. That distinction is the whole point: a plausible number with no phone attached
is worse than no number.

### 10.7 The node preview mirrors the contract, honestly

`app/` is a preview runtime, not the product, but it is what the contract test exercises — so it implements the same
wire shapes with the same semantics and its own limits stated rather than faked:

- `vfsService.listVolumes()` uses `fs.statfsSync` (guarded; reports `0` rather than guessing) and serves exactly
  **one** volume, the seeded `.runtime/pc-drive`, marked `isPcRoot: true`. It never invents `D:`/`E:`.
- A request for an unserved letter is refused with `Drive Q: is not present on this PC (the node preview serves C:
  only).` — the preview's own sentence about the preview.
- `POST /api/pc/reveal` returns **501** `{ok:false}` with `path` and `localPath` and says the node preview cannot open
  Explorer, instead of pretending.
- History and settings persist to `.runtime/transfer-history.json` and `.runtime/settings.json` (label surfaced as
  `historyFile`), and `engineState` recomputes `phoneSeenMs` / `phoneTelemetryLive` per snapshot on the same 3-minute
  window.

### 10.8 Contract test

`app/server/selftest.ts` §7 pins all of it: a listing carries `drives[]` with exactly one `isPcRoot` whose
`virtualPath` is `/`; `/api/drives` names the root letter; an absent volume answers with `items: []`, a non-empty
`error` **and** the volume list; flipping the reach switch off changes the refusal sentence and back on restores it;
an upload then appears in `/api/history` with `source: "phone-upload"`, `direction: "phone_to_pc"` and a `virtualPath`
that ends with the filename, and a rate consistent with its own `bytes`/`durationMs`; an explicit `raw?download=1` adds
a `phone-download` entry whose duration is real and non-zero; `/api/pc/reveal` resolves a
real path and 404s on a missing one; `history/clear` reports how many entries went and leaves the list empty; and the
snapshot carries the five battery fields, `pcVolumes[]` and `allowOtherDrives`.

---

## 11. Transfers That Survive the Link: Chunked, Resumable, Verified (v2.0.0)

§6 made the **PC←phone** direction fast. v2.0.0 is about the other three directions, and about a
property none of them had: a transfer that is interrupted is a transfer that *continues*, not one
that starts again.

The defects it replaces were all the same shape — one request, one deadline, the whole file in RAM:

| Direction | Before v2.0.0 | Consequence |
| --- | --- | --- |
| PC → phone (upload) | `ss << ifs.rdbuf()` then one POST under a 60 s deadline | Needs RAM equal to the file; no progress is possible because there is one step; when the deadline trips — which any large file over RFCOMM does, always — every byte already sent is thrown away |
| phone → PC (download) | The chunk pipeline was skipped whenever `workers == 1`, i.e. **always over Bluetooth**, and buffered under 120 s | The offline link got the slow path *and* the fragile one |
| phone pulls a PC file | One request under a single 180 s body deadline | RFCOMM caps a "successful" save at roughly 50 MB. Worse, the Wi‑Fi path never compared the bytes it wrote with the `Content-Length` it was promised, so a link that dropped half-way through a video was reported to the user as **Saved** |
| PC serves its own file | `ss << ifs.rdbuf()`, `Range` ignored | A 4 GB video cost 4 GB of RAM to send, and the phone had no way to ask for a piece |

### 11.1 Chunk policy: the transport decides, not the file

```text
chunkBytesFor(endpoint)  = 256 KiB over bt://   |  2 MiB over IP
workersFor(endpoint)     = 1     over bt://     |  4     over IP
```

An RFCOMM link is latency-bound and drops without warning, so it gets a small piece: losing one costs
a quarter of a megabyte rather than the file. It also gets one worker, because a single serialized
stream is what the radio actually does — four threads would interleave four round trips and measure
nothing but contention. IP gets big pieces and parallelism, where the cost of a request is negligible
and the cost of holding it is not.

A chunk deadline is derived from the same fact rather than fixed: `transferChunkTimeoutMs` allows a
32 KiB/s floor over Bluetooth and 256 KiB/s over IP, plus 8 s, capped at 180 s. A deadline that does
not scale with the piece is either a false failure on a slow link or an unusable hang on a dead one.

### 11.2 Upload: the phone is the authority on what it holds

```text
POST /chainit/upload?dir=&filename=&resume=1        (no body)
  -> 200 {ok, haveBytes, alreadyComplete}            the phone's own part file
  -> anything else                                   an APK too old to speak v2: single-shot path

POST /chainit/upload?dir=&filename=
  X-ChainIt-Chunk: 1
  X-ChainIt-Offset / -Total / -Chunk-Sha256 / -Complete / -File-Sha256
```

The phone writes each chunk with `RandomAccessFile.seek/write` into `.chainit-part-<name>` — dot-prefixed,
so it is filtered from every listing and can never be opened as though it were the file. It answers
`409 + haveBytes` when the offset does not match what it holds, which is how the PC re-anchors after a
drop instead of guessing; `400` when the offset is past the end; `413` over 2 GiB; `400` on a truncated
body (nothing is written); `409` on a chunk-digest mismatch; `507` after truncating back to the last
good offset when a short store runs out of space. Finalising checks the total, hashes the whole file,
deletes the part on mismatch, and only then renames and asks `MediaScannerConnection` to index it.

The PC keeps its own accounting of **confirmed** bytes — what the phone acknowledged, not what the
socket accepted — re-anchors on `409`/`400` up to six times, and treats a status-0 reply as a dropped
link to resume rather than a failed file. `verified` in the result comes only from the phone's own flag.

### 11.3 Download: resumable on both sides of the link

**PC ← phone** (§6's pipeline, now resumable): pieces land in `<dst>.chainit-part` with a sidecar
`.map` of four lines — `total`, `fileSha` (or `-`), `chunkBytes`, and a `0`/`1` bitmap. The map is
reused only when every field matches what the phone offers *now*, because a different size or digest
means a different file and resuming into it would build a corrupt mix that no gate would catch. The
map is rewritten every 16 chunks and after the worker pool joins, so a crash loses at most 16 chunks
of bookkeeping and none of the data.

**phone ← PC** (new): `PcVfsClient.download` asks for one byte first, with
`X-ChainIt-Want-File-Sha: 1`, and learns the size from `Content-Range` and the digest from the reply.
It then pulls `PULL_CHUNK_BT`/`PULL_CHUNK_LAN` pieces into `dest.chainit-part`, verifies each against
`X-ChainIt-Chunk-Sha256`, and appends sequentially — so the part file's *length* is the resume point
and a sidecar of two lines (`total`, digest) is enough to know whether it still belongs to this file.
Only after the whole-file digest matches does the part file become `dest`.

Capability is gated on `GET /api/app/version` rather than discovered by sending a ranged request,
because discovering it that way is not safe: a pre-2.0.0 PC ignores `Range` and answers with the
*entire* file, which the phone would have to read and discard before it knew the answer. For a 4 GB
video that is 4 GB of radio traffic to learn one fact. An old PC still works — it takes the
single-request path, which now fails honestly instead of saving a truncated file.

### 11.4 Ranges are honoured exactly, or refused

Both servers implement the same rule, because a 206 whose body starts somewhere other than where its
`Content-Range` says is silent corruption that the peer can only catch by failing a hash, after
burning every retry it has:

- `bytes=A-B`, `bytes=A-` → 206 with `Content-Range: bytes A-B/size`
- `bytes=-N` → the **last** N bytes (the suffix form is not `bytes=0-N`)
- `bytes=A-B` with `A ≥ size` → **416** with `Content-Range: bytes */size`. Never an empty 206: that
  is what a stale resume looks like, and an empty 206 lets the peer believe a piece landed
- `bytes=0-1,4-5` (multi-range) → served **whole as a 200**, never a 206 that quietly drops every
  range after the first comma
- `Content-Length` is always stated, even when streaming. Node would otherwise fall back to chunked
  encoding, and a client that cannot see a promised length cannot tell a complete body from a
  truncated one — which is precisely the check whose absence let a dropped Wi‑Fi link be reported as
  a saved file

The phone's file server also `seek`s with `RandomAccessFile` rather than calling `InputStream.skip`,
which is *permitted* to move fewer bytes than asked and merely returns how many it moved; trusting one
call starts the body at the wrong offset while the headers promise another. And when a body cannot be
delivered as promised — the file shrank mid-read — the connection is ended rather than reused, because
from that byte onwards the framing is wrong and every response after it would be read from the wrong
place. One shrinking file should not become "Bluetooth is broken".

### 11.5 Hashing is paid for once

v1.9.0 published `X-ChainIt-File-Sha256` on every file response. Combined with chunking that becomes
quadratic: a 2 GB file at 2 MiB chunks hashes **2 TB**, so the pipeline built to make transfers faster
would have been far slower than the single request it replaced. Since v2.0.0 the whole-file digest is
computed for a complete response, or on demand via `X-ChainIt-Want-File-Sha: 1` — sent by the one probe
that gates the assembled file. Every byte served still carries its own `X-ChainIt-Chunk-Sha256`, so the
documented guarantee ("every served range carries its SHA-256") is unchanged; only the redundant work
went away.

### 11.6 The progress ledger

One struct, one mutex, and a rule: **every field is a measured number or it is absent.**

```text
TransferProgress { active, label, direction, stage, transport, endpoint,
                   bytesConfirmed, totalBytes, elapsedMs, rateMBps, percent, etaMs,
                   chunks, chunkBytes, retries, resumes, cancelRequested, note }
```

`bytesConfirmed` is what the far end acknowledged. `rateMBps` is that count over *this* transfer's own
clock. `etaMs` is the remainder divided by that rate, and is `null` until a chunk has landed — a rate
computed from zero bytes is not a slow rate, it is no rate. `percent` is omitted when `totalBytes` is
not known yet (a folder whose children have not all been walked), and the UI draws a travelling
highlight instead of a bar: a plausible-looking percentage built on a guessed denominator is worse
than no percentage.

Chunk progress is broadcast at most every 120 ms — a chunk can land every few milliseconds and no
client needs each one — but a **stage** change is pushed immediately, because "verifying", a resume and
a cancel are exactly what the person watching needs to see now, and holding one back until the next
chunk lands can mean never showing it at all.

The ledger is rendered natively (`uiPaintProgress`, a 48 px band reserved on every tab while a transfer
is live, with a Cancel button hit-tested before the rest of the UI) and in the web client
(`TransferBand.tsx`, in real layout space above the footer rather than floating over rows the user is
reading, and present on all four desktop tabs, the mobile route and the tray mini-panel — the same
component everywhere, because two widgets reading one ledger will eventually disagree and then neither
can be trusted). The client also polls while a transfer is in flight or while its WebSocket is down: a
band frozen at "42% · 3 MB/s" after the socket dropped is a claim about the present that nothing is
measuring.

### 11.6b A request that did not finish arriving is refused, not stored

The fourth direction had the same hole. The PC read a request body with
`while (body.size() < contentLen) { r = recv(...); if (r <= 0) break; }` and **nothing ever compared
the two**: a phone push whose link dropped mid-body was written to disk short, recorded in Recent as
though it had moved, and answered **200** — so the phone reported an upload that was missing its tail,
and nothing ever retried it. The body is now checked against its own declared length before any
handler runs, and refused with 400 naming both counts.

The preview engine needs two guards for the same property, because Node's parser rejects an incomplete
body before any route runs: a `clientError` handler answers it with a sentence rather than Node's bare
`400 Bad Request` and empty body — the one response whose whole job is to say what went wrong, saying
nothing — and passes the parser's own code through instead of paraphrasing a cause nobody observed. The
in-handler length check is kept as a second line of defence and is documented as one: it does not
normally run under HTTP/1.1, so §12 of the self-test asserts the `clientError` path and not it. A check
that cannot be reached cannot be tested, and claiming coverage for it would be the same mistake as the
truncated upload.

### 11.7 Cancel

`POST /api/transfer/cancel` sets a flag the chunk loop checks before each piece; the engine stops after
the chunk in flight, **keeps what the far end confirmed**, and reports `failed` with a sentence that
says a person stopped it and how much is held for the resume. 200 when something was cancelled, 409
when nothing was in flight — "cancelled" would otherwise be a claim about work that was not happening.
Over Bluetooth a cancel costs the chunk in flight, not the file.

### 11.8 Verdicts, not statuses

`/api/vfs/transfer` answers with one of `completed` / `partial` / `failed` / `awaiting_approval`, plus
`problems[]`, `movedBytes` and `itemsLanded`. A total failure is **502**, not a 200 with
`status:"failed"` in the body — a 200 is how a client that only checks the status code tells the user
the copy worked. The body still carries the verdict, the confirmed byte count and the reason, so the
non-200 hides nothing. `partial` stays 200, because part of the work did land and the caller needs to
know which part.

A failed transfer writes **no history row**. The Recent tab is a record of files that moved; a row for
a file that did not is a lie that survives the failure it describes. A `move` deletes its source only
after the far end confirms the bytes.

### 11.9 A promotion must not be self-justifying

The BLE → 5 GHz Local Hotspot boost used to be decided *after* a transfer, from
`Math.max(totalBytes, 512 KiB)`. Two consequences: a 1 KB text file was promoted as "a large transfer
(512 KB)" — a log sentence describing a file that does not exist — and a transfer that had just
**failed** still promoted the link on its way out, leaving the user on a hotspot the engine had
invented for itself. Worse, it rewrote the simulated environment, so an explicitly pinned `bt://`
endpoint was silently overridden and every later Bluetooth-specific policy stopped applying.

Since v2.0.0 the decision is made **before** the bytes move, from the size that was actually measured,
and is cleared when nothing is in flight. A Bluetooth endpoint the user pinned by hand is a decision,
not a suggestion: it is the one link that still works with no internet behind it, so ChainIt does not
move the user off it. It offers the boost in the log and leaves the link alone.

### 11.10 A build number that cannot drift

`BuildConfig` was a hand-written Kotlin object whose comment claimed `android/build-apk.sh` injected
it. Nothing did, so it drifted: the manifest said `versionCode 10` while the app told its own user
"build 7" and offered the updater 7 as the installed code. It is now generated from the same manifest
`aapt2` stamps into the APK, into the same package, and refuses to build if the manifest has no
version. A constant that has to be remembered cannot be trusted; this one is derived.

### 11.11 Contract tests

`app/server/selftest.ts` grew three sections and is now eleven, all passing. §10 pins the pipeline: the snapshot reports 2 MiB / 4 workers over IP and
256 KiB / 1 over RFCOMM; a 1.5 MiB probe with the link dropping after 600 KB completes as six chunks
with `resumes >= 1` and `bytesConfirmed == totalBytes == 1.5 MiB`, and its one history row's
`effectiveSpeedMBps` is reproducible from its own bytes and duration; a drop that cannot be recovered
answers **502** with `problems[0]` naming the drop, `movedBytes == 0` and **no** history row; and a
cancel mid-flight answers 200 on the cancel, 502/`failed` on the transfer, leaves `bytesConfirmed` on
a chunk boundary, writes no history row, and leaves the source file on the PC.

§11 pins the ranged pull: 206 pieces whose published digest matches the bytes that arrived and which
reassemble byte-for-byte into the file the PC has; a range past the end refused with 416 and the real
size; `bytes=-100` returning the **last** 100 bytes; a multi-range request served whole as a 200 with
no `Content-Range`; `Content-Length` present even on the whole-file reply; and one history row per
finished pull, carrying the byte count and wall time the phone measured, while the pieces themselves
record nothing.

§12 pins the refusal of a request that did not finish arriving: a raw socket declares
`Content-Length: 4000`, sends 1200 bytes and half-closes, and the answer must be 400 with a body that
explains itself, no file left on disk wearing the upload's name, and no row in Recent. It is asserted
against the **body only** — matching the whole reply passed on the response's own `Content-Length:`
header while the body said nothing, and a test that cannot fail is worse than no test because it looks
like the behaviour is covered.

Every section was verified against a deliberately broken build — a chunk policy that ignored the
transport, a cancel that was ignored, a resume that restarted, a suffix range served from the front, a
416 answered as an empty 206, a per-piece history row, and a 400 sent with no explanation — and each
break was caught by the assertion that names it. One negative run was itself wrong and is recorded as
such: disabling the in-handler body-length check changed nothing, because Node's parser rejects an
incomplete body first. That is why §11.6b documents the check as a second line of defence and §12
asserts the `clientError` path instead.

---

## 12. A Link That Is Already There: Standby Bluetooth, Two-Way Power, Autostart and Search (v3.0.0)

§11 made Bluetooth carry large files. It did not make Bluetooth *present*: the engine still selected exactly one
`activeTransportId`, and Bluetooth lost that selection to Wi‑Fi every single time — so the offline link only ever came
up **after** the online one had already failed. Everything users experienced as “it does not connect fastly”, “it was
not smooth”, “remove the waiting time” traced back to that one ordering: notice the loss, discover the handset, resolve
SDP, dial, and only then move a byte.

v3.0.0 inverts it. The link is held open on purpose, whether or not anything is being carried on it.

*(Where this document says “§13 of the self-test” it means `app/server/selftest.ts`; the numbered sections of this
file are §1–§12.)*

### 12.1 Standby is a loop, not a preference

`btStandbyLoop` (Windows) / `standbyTick` (node preview) runs beside the discovery loop and does four things on a
4-second cadence:

1. resolve the endpoint it should be holding (§12.2);
2. send one keep-alive over it, **reusing a parked channel when the link is warm**;
3. on an answer, persist the endpoint, mark the link warm, and fold the phone's telemetry (§12.5);
4. on a failure, drop the channel and back off 1/2/4/8 s — **capped, never reaching 30 s** for a remembered handset.

That cap is the point. The general Bluetooth sweep backs off to 30 s because re-scanning the radio is expensive and
mostly futile; a handset this PC has already spoken to is neither, and a 30-second backoff on a remembered phone is
indistinguishable from “Bluetooth stopped working”.

A parked channel is still keep-alived. An idle RFCOMM socket is not evidence that anything is alive — the handset can
have gone to sleep, moved out of range, or been switched off — so “warm” always means a request was answered, never
that a socket exists.

### 12.2 Resolution order, and why the source is part of the answer

```
pinned  →  persisted  →  learned  →  paired  →  none
```

| source | where it came from | what it costs to arm |
| :--- | :--- | :--- |
| `pinned` | the user pressed Connect on a `bt://` endpoint | nothing — one direct dial |
| `persisted` | `settings.json` schema 3, from a previous session | nothing — one direct dial |
| `learned` | the phone reported its own address + channel in a ping or beacon | nothing — one direct dial |
| `paired` | Windows' paired-device list (`LUP_CONTAINERS`, no inquiry scan, no prompt) | a channel sweep, up to 12 s |
| `none` | nothing known | — |

Every published state names its `source`, because **“armed from a remembered handset” and “armed after a
twelve-second sweep” are different features wearing the same word.** A UI that showed both as one green tick would be
reporting the intention rather than the cost.

A channel-less endpoint (`bt://AA:BB:…` with no `:n`) is passed through `withKnownChannel()` /
`btEndpointWithKnownChannel()` before it is displayed, so the UI shows what will actually be dialled rather than a
string that is about to be rewritten. Endpoints read from persistence are validated with `parseBtEndpoint` before they
are trusted — a hand-edited `settings.json` must not be able to point the standby loop at garbage.

The first time a `paired` handset answers, it is promoted to `persisted`. That promotion is what makes the *second*
session start warm instead of sweeping.

### 12.3 `armed` is intent, `warm` is proof

Two fields, deliberately never collapsed:

- `armed` — the loop believes it should be holding a link open;
- `warm` — a keep-alive was actually answered.

A standby that is armed and not warm is the common state for the first few seconds, and it is also the state a dead
radio sits in forever. Collapsing them would report the second as the first.

### 12.4 Handovers are counted, and the counting is the evidence

`standby.failovers` increments when the active transport becomes `bluetooth` after having been something else.
`standby.failoverDials` increments **only when the handover had to dial** — that is, when the standby was released,
never armed, or not yet warm.

> “Remove the waiting time” is only a claim until `failoverDials` stays at zero across handovers from a warm standby.

The takeover therefore **peeks** at the parked channel (`hasParkedChannel`) instead of taking it. Consuming the
standby's channel would leave its next keep-alive with nothing warm to reuse — putting a dial back into the one moment
this mechanism exists to make dial-free. A handover is a change of which link carries traffic, not a request served.

From a *released* standby a handover must add a dial, and does. That dial is exactly the wait the standby removes, so
hiding it would hide the thing being measured.

### 12.5 Telemetry over the standby link

Battery telemetry reached the PC from two places: the UDP beacon and the ping reply. The beacon is IP-only, so over
Bluetooth everything rested on the RFCOMM ping. The standby keep-alive **is** an RFCOMM ping, so its reply is folded
through the same path and tagged `transport: bluetooth` — which is what makes the phone's charge, plug and temperature
stay live with Wi‑Fi switched off, and what §13 of the self-test asserts by switching the simulated telemetry carrier
to Bluetooth alone and requiring the percentage to survive.

### 12.6 Two unanswered probes retire a link

The snapshot used to drop an endpoint only when `now - lastOkMs` passed its TTL — 12 s for an IP link, 35 s for
Bluetooth. A failed probe returned `false` and left the stale entry in place, so for up to twelve seconds the engine
kept naming a dead Wi‑Fi link as the active transport and **every request in that window timed out**. That was the
other half of the wait, and it was invisible: the UI said “Wi‑Fi LAN, active” while nothing answered.

`PROBE_FAILURE_LIMIT = 2`. One failure is tolerated, because a single hiccup must not accumulate into a retirement
across two otherwise-healthy probes; a success clears the count. The note reports the count — “the last 2 probes went
unanswered” — and never guesses a cause, because a confident wrong diagnosis is worse than an honest observation.

### 12.7 This PC's power, and the mirror image on the phone

`GetSystemPowerStatus` on Windows, `/api/pc/status` over the wire, read at most every 5 s and refreshed on demand.

Three traps, all handled explicitly:

- `BatteryFlag == 128` means **no battery** — a desktop. `pcPower.known` is false and the UI says “no battery — runs
  on mains” in words. It never draws a gauge.
- `BatteryLifePercent == 255` means **unknown**, not 255 %. Publishing that as a percentage is how an invented number
  reaches a screen.
- The reading is taken **outside** `gState.mtx` in the snapshot builder, because it takes the lock itself.

The phone's browser shows `powerLine` and `standbyLine` from the same reply. `known: false` produces a sentence, never
a zero. The point of the reverse direction is that the phone is the screen in your hand when the PC's lid is shut — a
laptop at 9 % is worth knowing before a two-hour transfer, not after it.

### 12.8 Autostart: the choice and the registry are different facts

```
HKCU\Software\Microsoft\Windows\CurrentVersion\Run
  value: ChainIt
  data:  "<full path to ChainIt-Windows.exe>" /startup
```

- `autostart.enabled` — what the user asked for.
- `autostart.installed` — what the Run key actually says, **re-read after writing**.
- `autostart.problem` — a sentence, when they disagree.

Re-reading is not paranoia: a write redirected by group policy or a roaming profile can return success and change
nothing. A toggle that disagrees with the registry while claiming otherwise is how “it did not start this morning”
gets reported as a ChainIt bug rather than as a policy that blocked it. §15 of the self-test pins this by asserting the
node preview refuses with **501** — an unsupported install must not report `installed: true`.

At logon `/startup` creates the window **hidden**: the engine runs, the tray icon exists, the WebSocket and HTTP
listeners are up, and nothing takes focus from whatever the user was doing. A program that opens a 1380×860 window
every time anybody logs in is a program people uninstall; “always active” has to mean *present*, not *in the way*.

### 12.9 Search: one contract, four implementations

`GET /api/vfs/{pc|phone}/search?q=&path=&recursive=1&limit=` and `GET /chainit/search` on the phone. The same rules
everywhere, because a search that behaves differently on the two ends of one link is two features:

- substring match, case-insensitive, on the **name**;
- breadth-first and iterative — a recursive walk over a deep tree can exhaust the stack, and BFS reports the matches
  nearest the starting folder first;
- **folders first, then case-insensitive name order**, matching every listing in the product;
- symlinks and reparse points are never walked and never reported. A junction can point at an ancestor (an infinite
  walk) or outside the root (an escape), and both occur on real Windows trees;
- a folder that cannot be read is counted as truncation and skipped, not thrown. On Android that is ordinary —
  another app's private directory, a USB volume pulled mid-walk;
- dotfiles are skipped, as in every listing;
- scan cap 20 000 entries, default result cap 200.

The reply always states `matched`, `scanned`, `foldersWalked`, `truncated` and `elapsedMs ≥ 1`:

> **“No matches” and “no matches where I looked” are different answers, and a screen that cannot tell them apart sends
> the user hunting for a file that is there.**

`matched` reports the truth even when `items` is capped, so “showing 200 of 1 412 matches” stays legible.

An empty `q` is refused with **400 at both the route and the service** — an empty query matching every file is a
directory listing wearing a search's clothes, and answering 200 with 40 000 matches would look like success.

A search runs on **Enter**, not per keystroke. Over RFCOMM each query is a whole-tree walk on the same serialized
stream a transfer uses; a walk per character typed would be both slow and rude.

### 12.10 Forgetting is a control, not a reset

`POST /api/settings/bluetooth-standby` with `{ "forget": true }` drops the remembered handset and reports `forgot`,
`resolvesTo` and `parkedAfterForget`. It **redirects** the standby rather than switching the feature off — `armed`
stays true — because “dial the wrong phone” and “stop keeping any phone warm” are different requests and only one of
them should turn the feature off. Nothing is unpaired; Windows still knows the handset.

`parkedAfterForget` is measured **inside** the mutating method, before `persistSettings()` and `broadcast()`. The
broadcast builds a snapshot, and building a snapshot runs `maybeStandbyTick`, which can re-park a channel — so reading
the pool afterwards measures the wrong thing.

### 12.11 Sharing without opening anything

`ShareToPcActivity` is themed `@android:style/Theme.NoDisplay`, `excludeFromRecents`, with an empty `taskAffinity`. It
creates no window, resolves the shared URI(s), hands them to `SiblingDaemonService` as `ACTION_SHARE_SEND`, and
finishes before the share sheet has closed.

The daemon does the work because it outlives the activity by however long a large file takes over Bluetooth. Progress
goes to the **ongoing notification** rather than a dialog, because the user is back in the app they shared from and a
modal is an interruption they did not ask for. Each file is sent and reported separately, so one unreadable URI cannot
take the batch down with it. A share grant is re-taken as a persistable permission, since the activity that held the
original grant is already gone.

Refusals are sentences: no PC reachable says so and reports how many files were *not* sent; a text-only share says
ChainIt sends files, not text. A tap that appears to succeed and sends nothing is the worst possible failure for a
feature whose whole promise is that you do not have to look.

### 12.12 The endpoints v3.0.0 adds

| Method | Path | Answers | Refuses |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/settings/bluetooth-standby` | `{armed}` → the standby block; `{forget:true}` → `forgot`, `resolvesTo`, `parkedAfterForget` | **400** when `armed` is not a boolean, with a hint naming what `true` and `false` each cost |
| `GET` | `/api/pc/status` | `pcName`, `version`, `build`, `uptimeSec`, `power{known,pct,onAc,charging,saving,formFactor,ageMs}`, `powerNote`, `standby{...}`, `activeTransportId` | — |
| `GET` | `/api/app/autostart` | `enabled` (the choice), `installed` (the registry, re-read), `command`, `problem`, `supported` | — |
| `POST` | `/api/app/autostart` | writes the Run key, re-reads it, reports both | **400** with no `enabled` field; **501** where no supported place to put the key exists |
| `GET` | `/api/vfs/{pc,phone}/search` | `query`, `root`, `recursive`, `items[]`, `matched`, `scanned`, `foldersWalked`, `truncated`, `elapsedMs` | **400** on an empty `q`; **404** when the folder is not there |
| `GET` | `/chainit/search` (phone) | the same shape, from the handset's own storage | **400** on an empty `q`; **404** outside shared storage |

`/api/state` gained `btAlwaysArmed`, `standby`, `pcPower` and `autostart`. `settings.json` is **schema 3** on both
runtimes; a schema-2 file is migrated, and endpoints read from it are validated with `parseBtEndpoint` before they are
trusted.

New simulation knobs, so the preview can stand in for a radio it does not have: `btPairedAddress`,
`standbyKeepaliveMs` (0 = tick on every recompute), `probeFailures`, `btListenerOpen`, `btSdpVisible`,
`btRfcommChannel`, `phoneTelemetryTransport`.

### 12.13 Contract tests

§13–§16 of `app/server/selftest.ts`, all asserting **deltas** rather than absolutes because the counters are cumulative
across sections and runs:

- **§13 standby** — arming under Wi‑Fi costs one dial for many keep-alives; the endpoint reports its source; a pinned
  channel-less endpoint is shown with its cached channel; forgetting redirects without disarming; battery telemetry
  survives on Bluetooth alone.
- **§14 immediate failover** — one dropped probe is tolerated, two retire the link at once, and a takeover from a warm
  standby adds **zero** `failoverDials`.
- **§15 PC power + autostart** — no invented percentage when `known` is false, choice and registry reported
  separately, and an unsupported install refused with 501.
- **§16 search** — one folder versus whole tree, case-insensitivity, folders-first ordering, and a capped result that
  admits it stopped early.

Sixteen deliberate breaks were caught by these assertions — including “never park the channel”, “take the parked
channel on failover”, “dial anyway on takeover”, “drop the telemetry fold”, “ignore probe failures”, “condemn a link
after one probe”, “invent an 88 % PC battery”, “claim the Run key was written”, “empty query matches everything”,
“capped search stays quiet”, “shallow search walks the tree”, and three separate ordering breaks.

Two negative results are recorded rather than dressed up as coverage: the **service-level** empty-query guard is
unreachable behind the route's own 400 (so the sabotage proved nothing about what a client actually hits), and the
**symlink skip** has no symlink in the seeded tree for a test to catch. Both are documented as unproven.

One fixture defect was found and fixed while writing §16: the ordering assertion `items[0].kind === 'directory'`
passed with the comparator deleted entirely, because the seeded tree was one level deep and walk order already put the
folder first. The fixture now seeds `Projects/sibling_archive/sibling_policy_2025.json` — a folder **and** its children
matching one query — and the assertion is within-kind `localeCompare(…, { sensitivity: 'base' }) <= 0` plus membership.
With that fixture, deleting the comparator is caught, and reversing folders-after-files is caught.

> An assertion that cannot fail is worse than no assertion, because it looks like the behaviour is covered.

---

## 13. Reaching the PC When Twenty-Five Devices Are Paired (v3.0.1)

v3.0.0 shipped, and a real phone reported this:

> `bluetooth: gave up after 16s across 25 paired device(s): tws, did not accept the bluetooth link within 3s`

That sentence is the bug. It reads as *"I tried everything and nothing worked"*, and it names a culprit —
`tws` — so everybody goes looking at the earbuds. What actually happened is arithmetic: the phone dialled
**two** of the twenty-five, and `tws` was simply the last of the two.

### 13.1 Three defects, one symptom

**A per-device ceiling that is most of the whole-walk ceiling.** `BT_CONNECT_MS` was 12 000 ms and
`BT_WALK_BUDGET_MS` was 16 000 ms; the loop broke when less than 1 500 ms remained and gave each device
`min(left, BT_CONNECT_MS)`. So one cold device could eat 12 s of a 16 s budget and the walk was over.
Twenty-five paired devices were *reported* and two were *dialled*.

**An unranked candidate set.** A phone paired with twenty-five devices is paired with earbuds, a watch, a
car kit and a printer before it is paired with a PC — and not one of those can ever answer ChainIt's
RFCOMM service. They were dialled in whatever order Android returned them, so the budget went to hardware
that could not possibly succeed, and the PC could be at position 19 of 25.

**A message that blamed the last thing it touched.** `$lastProblem` was interpolated into the give-up
sentence. With a serial walk over a mixed paired list, the last problem is nearly always a peripheral, so
the diagnostic pointed away from the real cause every time.

The push path (`sendUriOverBluetoothToPairedPc`) had the same unranked walk with **no deadline at all**:
fourteen strategies per device — secure record, insecure record, then channels 1…12 — against a paired
device that is asleep blocks for as long as the radio likes. A share-to-PC with no PC paired could block
for minutes while the share sheet showed nothing.

The PC had the mirror image of the defect. `enumeratePairedBluetoothDevices()` returned every paired
address and the discovery loop truncated to **six** candidates *before* any ordering, so on a PC paired
with twenty-five devices it probed six arbitrary ones and could report "no handset answered" without ever
dialling the handset. It also asked Windows for `LUP_RETURN_NAME` and threw the names away, leaving the
Link tab to list twenty-five bare `bt://AA:BB:…` addresses — no way for a user to answer the only question
that matters when Bluetooth will not connect: *is my phone paired with this PC at all?*

### 13.2 Ordering, concurrency, and one winner

Candidates are ranked into four tiers by **whether they could plausibly answer**, in
`BluetoothRfcommTransport.deviceTier` — one implementation, shared by both dialling paths on the phone,
because two copies of an ordering drift and the drift presents as *"Bluetooth works from one screen and
not the other"*:

| Tier | Device | Why |
| :--- | :--- | :--- |
| 0 | the remembered PC (`rememberedPcAddress`) | it answered before; it is the overwhelmingly likely answer |
| 1 | major class `COMPUTER` | a PC publishes this |
| 2 | no class reported, `NETWORK`, or anything unrecognised | unknown means *maybe*, not *no* |
| 3 | `AUDIO_VIDEO`, `WEARABLE`, `PHONE`, `IMAGING`, `HEALTH`, `TOY` | can never serve ChainIt's RFCOMM record |

Tier 0 is dialled **alone** with the full 12 s budget: racing the remembered PC against two dozen headsets
would only cost it radio time. Tiers 1–3 are dialled by `btProbeBatch` in **waves of four**
(`BT_PROBE_CONCURRENCY`) with 6 s per device (`BT_PROBE_CONNECT_MS`), under the same 16 s walk ceiling; a
wave is not started when fewer than 800 ms remain. Concurrency is the point — the waits are the cost, not
the CPU, so four blocked `connect()` calls finish in roughly the time one does — and four is the bound
because a radio only pages so many devices at once, and twenty-five simultaneous ACL attempts slow each
other down past the point where any succeed.

**Tier 3 is dialled last, never skipped.** Class of device is whatever the far end's radio driver chose to
publish, and a desktop with an unusual driver reports `UNCATEGORIZED`. A hard filter would turn a cosmetic
metadata quirk into *"Bluetooth cannot find my PC"* — a worse failure than the slow walk this exists to fix.

Exactly one socket may carry a request, so the winner is claimed with `AtomicReference.getAndSet` and a
loser closes its own socket immediately. A worker still dialling when the batch has already given up is
told so by an `abandoned` flag, and the batch drains with `getAndSet(null)` and closes whatever arrives
late — every interleaving closes each socket exactly once, because a leaked RFCOMM channel against a
headset is precisely the kind of thing that makes the *next* attempt fail in a way nobody can explain.
The winner is handed to `btCallDevice(…, preopened = socket)`, which skips its own dial block rather than
dialling a second time.

Coverage, stated as numbers rather than as "better": **2 of 25 before, up to ~12 of 25 now** — two full
waves of four plus a third wave on the remaining time — and the plausible candidates are in the first wave
instead of at position 19.

The push path is bounded the same way (`PUSH_CONNECT_MS` 6 000 per device, `PUSH_WALK_BUDGET_MS` 20 000
per walk, `PUSH_PROBE_CONCURRENCY` 4, `connectToPc` breaking out of the fourteen-strategy chain once its
deadline passes). It still tries connected devices **one after another** rather than uploading to the
first that answers: a headset will happily accept RFCOMM on some channel and then fail the HTTP exchange,
and moving on to the next candidate is worth keeping.

On Windows the paired list is now ordered *before* the six-candidate truncation, and the Link tab shows
each device's name with the address under it, headed *"In dialling order — phones and computers first,
audio and wearables last. At most 6 per sweep."*

### 13.3 A name heuristic, labelled as one

The phone ranks by **class of device**; Windows has no class in this API — the Winsock container lookup
returns an address and a name — so `btCandidateRank` ranks by **name substring**: `galaxy s`, `pixel`,
`iphone`, `desktop`, `thinkpad` and friends as tier 0; `tws`, `buds`, `headset`, `watch`, `car`,
`keyboard`, `printer` as tier 2. That is a heuristic and is documented as one here rather than left to be
discovered. It is used to **order** the sweep and never to exclude from it, and the ordering is stable
within a rank so it is reproducible run to run. A headset whose name happens to contain "phone" costs one
probe; a handset excluded by a clever rule costs the whole link.

### 13.4 What the failure says now

> `no PC answered ChainIt's Bluetooth service - dialled 12 of 25 paired device(s) in 16s (hit the 16 s ceiling); 9 report as audio/wearable/phone hardware and were dialled last. First refusal: tws did not accept the Bluetooth link within 6 s`

Dialled-versus-total, elapsed seconds, whether the ceiling bit, how many were implausible hardware, and
the **first** refusal verbatim rather than the last. And when nothing paired could be a PC and no PC has
ever been remembered, the sentence says the thing that actually helps:

> `None of the 25 paired device(s) reports itself as a computer, and this phone has never reached a PC over Bluetooth - so the PC is probably not paired yet. On the PC: Settings > Bluetooth & devices > Add device, pair this phone, then keep ChainIt open there.`

"No PC answered" sends a user to check ChainIt on the PC. When the PC is not paired at all, no amount of
checking the PC will help, and the fix is one trip to Windows Bluetooth settings. Saying that is the
difference between a diagnostic and a shrug.

### 13.5 What this section does **not** prove

There is **no Bluetooth radio in the build environment.** Nothing here was observed over the air, and it
is not claimed as such. What was verified:

- **Compilation** — `kotlinc` over the Android sources (exit 0) and `zig c++ -fsyntax-only` over
  `chainit_win_main.cpp` (no diagnostics), after every edit round.
- **Line review of the concurrency** — the winner/abandoned/drain interleavings in `btProbeBatch` were
  enumerated by hand and each closes its socket exactly once; the wave loops were checked for progress
  (every path advances `index`, so a fully deduplicated wave cannot spin).
- **The arithmetic** — the ceilings and wave widths above are the constants in the source, and the 2-of-25
  figure is what the old constants produced on the reported device.
- **A policy harness over the source invariants** — `npm run test:policy`
  (`scripts/check_bluetooth_dial_policy.py`) asserts **63** invariants that do not need a radio: that a
  per-device ceiling is at most half its walk ceiling, that a walk can reach at least eight candidates
  inside its own ceiling, that no walk ceiling exceeds 30 s (an upper bound, because "bounded" is
  meaningless to a person waiting if the bound is ten minutes), that all four tiers are queued in
  ascending plausibility order, that `PcVfsClient` keeps no second private copy of the ranking, that the
  Windows enumerator returns its *ranked* list and never returns the raw one after ranking has begun, that
  ordering precedes the six-candidate truncation **as a line-ordering fact**, that the pre-opened socket
  path is really guarded by `if (sock == null)`, that the loser/drainer closes are present, and that the
  failure text reports dialled-vs-total, the ceiling, the *first* refusal and the pairing hint. A pattern
  that stops matching is a **failure**, not a skip — a check that silently passes because its anchor was
  renamed is worse than no check.
- **That harness fails when the fix is undone** — `npm run test:sabotage`
  (`scripts/sabotage_bluetooth_dial_policy.py`) applies **19** sabotages, one at a time, to throwaway
  copies of the three sources and requires a non-zero exit for each: the pre-fix 12 s-in-16 s ceiling, wave
  width 1, skipping tier 3, dialling tier 3 *first*, the remembered PC losing its longer solo ceiling, a
  second private class ranking, blaming the last device instead of the first, un-guarding the pre-opened
  socket (re-dial and leak), deleting the late-winner drain, dropping dialled-vs-total, deleting the
  pairing hint, removing the push deadline, a 600 000 ms push ceiling, a serial push, an dishonest push
  sentence, truncating before ordering, an unranked enumerator return, discarding the names again, and
  hiding the names in the UI. **19 of 19 are caught.** Two of them were caught only after the harness
  itself was fixed: the first version had no upper bound on a walk ceiling (so a ten-minute ceiling passed
  as "bounded") and no brace-span check on the enumerator (so an early `return found;` left the ranking as
  unreachable dead code while every presence check still passed). Both holes are recorded here because a
  harness that was never shown to fail is a harness nobody should trust.
- **The version-resource check is live, not decorative** — `check_pe_version` still refuses a stale label
  (it rejects `3.0.0` against the 3.0.1 binary), which matters because its *default* was the thing that
  had gone stale.

What would prove it is a phone paired with a PC running ChainIt, with Wi‑Fi off. Until that exists, the
honest claim is: **the walk now reaches the whole candidate list in plausibility order instead of its
first two entries, and says exactly how much of the list it reached.** The 63 invariants and 19 sabotages
make that claim *checkable* — they do not make it *observed*, and the difference is the reason this
subsection exists.

> A diagnostic that names the last thing it touched is worse than no diagnostic, because it is believed.
