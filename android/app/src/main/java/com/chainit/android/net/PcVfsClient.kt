package com.chainit.android.net

import android.annotation.SuppressLint
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothSocket
import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import com.chainit.android.service.SiblingDaemonService
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.io.RandomAccessFile
import java.security.MessageDigest
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.net.URLEncoder
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * Native client for the file API that ChainIt-Windows.exe serves on the PC.
 *
 * Why this file exists
 * --------------------
 * "Browse PC files" used to fire `Intent(ACTION_VIEW, http://<pc>:4173/mobile)` — it handed the user
 * to whatever browser happened to be installed. That broke the product promise twice: the interface
 * was drawn by Edge/Chrome (so the recent-apps tile and the identity belonged to the browser, not to
 * ChainIt), and the feature died the moment Wi-Fi did. Windows got a native file manager for exactly
 * this reason; this is the phone's half of the same fix.
 *
 * No new protocol was needed, because the PC already speaks plain HTTP/1.1 on both of its links:
 *   1. Wi-Fi / hotspot / USB tethering — TCP to `http://<pcIp>:4173/api/vfs/pc/<action>`.
 *   2. Bluetooth RFCOMM, zero Wi-Fi — the PC publishes the *same* HTTP API on service UUID
 *      `c4a1b170-0002-4000-8000-00805f9b34fb` (`bluetoothServerLoop()` hands every accepted socket
 *      to its HTTP handler), so a hand-written request over an RFCOMM socket is enough. That is also
 *      how the phone already pushes a file to the PC's Desktop.
 *
 * Bodies stream: a download goes straight to disk and an upload straight from the content resolver,
 * so a 2 GB video never passes through the heap. Every failure returns a sentence that says what to
 * do next — an unreachable PC is reported as unreachable, a wrong Pairing Key as a wrong key, a
 * rate-limited PC as "wait 30 s". Nothing is faked, and nothing opens a browser.
 */
object PcVfsClient {

    const val PC_HTTP_PORT = 4173
    private const val PREFS = "chainit_prefs"

    private const val LAN_CONNECT_MS = 3500
    private const val LAN_READ_MS = 20000
    private const val LAN_BODY_READ_MS = 180000
    private const val BT_CONNECT_MS = 12000
    private const val BT_READ_MS = 60000
    private const val BT_BODY_READ_MS = 180000

    /**
     * Ceiling for one whole walk over the paired devices (A2).
     *
     * BT_CONNECT_MS bounds a single handset; nothing bounded the loop, so three paired devices and a
     * PC that is asleep cost 36 s before the honest "no link" answer arrived. The remembered PC is
     * tried first, so when it is awake this ceiling is never reached - it exists for the case where
     * it is not.
     */
    private const val BT_WALK_BUDGET_MS = 16000

    /**
     * How many paired devices are dialled at once, and how long each gets (v3.0.1).
     *
     * The walk used to be serial with a 12 s per-device budget against a 16 s ceiling, which is
     * arithmetic that cannot work: the first device consumed the whole budget and the second got the
     * three seconds left over. On a phone paired with 25 devices - earbuds, a watch, a car kit, two
     * laptops - the PC was almost never reached at all, and the failure named whichever headset
     * happened to be second in the list. Probing several devices at once means the wall clock covers
     * the whole candidate set instead of the first two, and a radio serializes ACL page attempts
     * anyway, so concurrency buys coverage rather than speed.
     */
    private const val BT_PROBE_CONCURRENCY = 4
    private const val BT_PROBE_CONNECT_MS = 6000

    /** Largest response held in memory (list / text / JSON answers are all far smaller). */
    private const val MAX_MEMORY_BODY = 24L * 1024 * 1024

    /**
     * How much of a PC file this phone asks for at once, and how many times it asks.
     *
     * These mirror the PC's own policy for the other direction. An RFCOMM link is latency-bound and
     * drops without warning, so it gets a small piece - small enough that losing one costs a quarter
     * of a megabyte rather than the file. Wi-Fi gets a big piece, because there the cost of a request
     * is negligible and the cost of holding it is not.
     */
    private const val PULL_CHUNK_LAN = 2L * 1024 * 1024
    private const val PULL_CHUNK_BT = 256L * 1024
    private const val PULL_ATTEMPTS = 3

    private const val USER_AGENT = "ChainIt-Android/3.0"

    enum class Transport(val label: String) {
        LAN("Wi-Fi"),
        BLUETOOTH("Bluetooth"),
        NONE("no link")
    }

    /** Where to dial. A blank `ip` means "Bluetooth only", which is a full link, not a fallback. */
    data class Target(val ip: String, val port: Int, val pcName: String) {
        val label: String
            get() = if (ip.isBlank()) "paired Bluetooth PC" else "${pcName.ifBlank { "PC" }} ($ip:$port)"
    }

    class Reply(
        val status: Int,
        val bytes: ByteArray,
        val transport: Transport,
        val rttMs: Long,
        val problem: String?,
        /**
         * Response headers, lower-cased. A ranged download cannot work without them: Content-Range is
         * the only place the PC states the file's real size, and X-ChainIt-Chunk-Sha256 is the only
         * evidence that the bytes that arrived are the bytes that were asked for.
         */
        val headers: Map<String, String> = emptyMap()
    ) {
        val ok: Boolean get() = status in 200..299
        val text: String get() = String(bytes, Charsets.UTF_8)

        /** One honest sentence for the status bar / toast — never a blank failure. */
        val message: String get() = problem ?: describe(status, transport)
    }

    data class Item(
        val name: String,
        val path: String,
        val isDirectory: Boolean,
        val sizeBytes: Long,
        val modifiedMs: Long,
        val mimeType: String,
        val ext: String
    ) {
        /** Type badge: the phone's equivalent of the Windows list's shell icon + Type column. */
        val badge: String
            get() {
                if (isDirectory) return "DIR"
                val raw = ext.removePrefix(".").uppercase()
                return if (raw.isBlank()) "FILE" else raw.take(4)
            }
    }

    /**
     * One volume on the PC (v1.7.0).
     *
     * The PC's "/" is its profile folder, which is not the whole machine: a second partition, a card
     * reader or a mapped share is addressed as "/D:", "/E:" ... exactly like the Windows File Manager
     * addresses it. `ready == false` means the volume is listed but has no media (or is a remote share
     * the PC deliberately did not probe), so the sizes are zero rather than invented.
     */
    class Drive(
        val letter: String,
        val virtualPath: String,
        val label: String,
        val rootPath: String,
        val kind: String,
        val isPcRoot: Boolean,
        val ready: Boolean,
        val totalBytes: Long,
        val freeBytes: Long
    ) {
        /** "D:  Data" plus an honest capacity or media note. */
        val caption: String
            get() {
                val head = if (label.isBlank()) "$letter:" else "$letter:  $label"
                if (isPcRoot) return "$head  (profile folder)"
                if (!ready) return if (kind == "network") "$head  (remote, not probed)" else "$head  (no media)"
                if (totalBytes <= 0L) return head
                return "$head  ${humanSize(freeBytes)} free of ${humanSize(totalBytes)}"
            }

        val kindLabel: String
            get() = when (kind) {
                "fixed" -> "Local disk"
                "removable" -> "Removable"
                "cdrom" -> "DVD drive"
                "network" -> "Network share"
                "ramdisk" -> "RAM disk"
                "profile" -> "Profile folder"
                else -> "Drive"
            }
    }

    class Listing(
        val currentPath: String,
        val items: List<Item>,
        val transport: Transport,
        val rttMs: Long,
        val problem: String?,
        val drives: List<Drive> = emptyList(),
        val allowOtherDrives: Boolean = true
    ) {
        val ok: Boolean get() = problem == null
        val message: String get() = problem ?: describe(200, transport)
    }

    /**
     * One search of the PC's drive (v3.0.0).
     *
     * `matched` can exceed `items.size` when the result cap was reached, and `truncated` says so. The
     * two together are what let the phone show "showing 200 of 1,412 matches" instead of implying the
     * list is complete - a search that silently stops early sends the user hunting for a file that is
     * there, which is worse than a search that admits it gave up.
     */
    class SearchResult(
        val query: String,
        val root: String,
        val recursive: Boolean,
        val items: List<Item>,
        val matched: Int,
        val scanned: Long,
        val foldersWalked: Int,
        val truncated: Boolean,
        val elapsedMs: Long,
        val transport: Transport,
        val problem: String?
    ) {
        val ok: Boolean get() = problem == null

        /** One honest line for the header: what was found, out of what was looked at. */
        val summary: String
            get() {
                if (problem != null) return problem
                val where = if (recursive) "the whole tree under $root" else root
                val shown = if (items.size == matched) {
                    "$matched match${if (matched == 1) "" else "es"} in $where"
                } else {
                    "showing ${items.size} of $matched matches in $where"
                }
                val walked = if (recursive) " \u00B7 $foldersWalked folders" else ""
                val gave = if (truncated) " \u00B7 stopped early" else ""
                return "$shown$walked$gave \u00B7 ${elapsedMs}ms"
            }
    }

    /**
     * This PC's own power state, read from `/api/pc/status` (v3.0.0).
     *
     * The mirror image of the battery the phone has always reported: the PC could see the handset's
     * charge, plug and temperature and judge whether a long session would survive, while the phone had
     * no idea at all whether the PC it was talking to was a desktop on mains or a laptop at 9 %. The
     * phone is the screen in your hand when the PC's lid is shut, so it is the one place that needs to
     * say so.
     *
     * `known == false` is the honest gate, exactly as it is for the phone's own telemetry: a desktop
     * has no battery, and a gauge drawn for hardware that is not there is a lie with a percentage on
     * it. `note` is the PC's own sentence, so the phone shows what the PC meant rather than assembling
     * a guess out of fields it might misread.
     */
    class PcStatus(
        val pcName: String,
        val version: String,
        val known: Boolean,
        val pct: Int,
        val onAc: Boolean,
        val charging: Boolean,
        val saving: Boolean,
        val formFactor: String,
        val note: String,
        val standbyArmed: Boolean,
        val standbyWarm: Boolean,
        val standbyEndpoint: String,
        val standbyReason: String,
        val activeTransport: String,
        val uptimeSec: Long,
        val transport: Transport,
        val problem: String?
    ) {
        val ok: Boolean get() = problem == null

        /** The battery line for the phone's UI, or the reason there is not one. */
        val powerLine: String
            get() {
                if (problem != null) return problem
                if (!known) return note.ifBlank { "this PC reports no battery" }
                val base = "$pct%"
                val plug = if (onAc) "on mains" else "on battery"
                val extra = when {
                    saving -> " \u00B7 battery saver on"
                    charging -> " \u00B7 charging"
                    else -> ""
                }
                return "$base $plug$extra"
            }

        /** One line about the PC's standby link, so the phone can say whether a switch would be free. */
        val standbyLine: String
            get() {
                if (problem != null) return ""
                if (!standbyArmed) {
                    return if (standbyReason.isBlank()) "no Bluetooth standby" else standbyReason
                }
                return if (standbyWarm) "Bluetooth standby warm" else "Bluetooth standby arming"
            }
    }

    /** One entry of the PC's shared-file history: what moved, which way, and where it landed. */
    class HistoryEntry(
        val label: String,
        val op: String,
        val direction: String,
        val transportUsed: String,
        val localPath: String,
        val virtualPath: String,
        val source: String,
        val bytes: Long,
        val timestampMs: Long
    ) {
        val toPhone: Boolean get() = direction == "pc_to_phone"

        val verb: String
            get() = when (op) {
                "move" -> "Moved"
                "copy" -> "Copied"
                "upload" -> "Received"
                "download" -> "Sent"
                else -> "Transferred"
            }

        val who: String
            get() = when (source) {
                "ui" -> "started in the PC File Manager"
                "api" -> "started by a client call"
                "phone-upload" -> "pushed by this phone"
                "phone-download" -> "pulled by this phone"
                else -> ""
            }

        /**
         * A file this phone can ask for again. Only `virtualPath` is usable from here: it is the
         * address the PC's own file API understands ("/Downloads/x.pdf", "/D:/Games/x.zip"), while
         * `localPath` is a Windows path this phone has no business interpreting.
         */
        val fetchable: Boolean get() = virtualPath.isNotBlank()
    }

    class HistoryResult(
        val ok: Boolean,
        val entries: List<HistoryEntry>,
        val transport: Transport,
        val message: String
    )

    class DownloadResult(val ok: Boolean, val bytes: Long, val transport: Transport, val message: String)

    /** Where a request body comes from. Re-openable, so a Bluetooth retry can resend it. */
    private interface BodySource {
        fun open(): InputStream?
        fun length(): Long
        fun contentType(): String
    }

    /**
     * Where a response body goes. Re-opened per transport attempt, so a Wi-Fi download that dies
     * half-way can never leave its bytes in front of the Bluetooth attempt's.
     */
    private interface BodySink {
        fun open(): OutputStream?
    }

    // ---------------------------------------------------------------------------------------------
    // Target resolution
    // ---------------------------------------------------------------------------------------------

    fun siblingKey(context: Context): String =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getString("sibling_key", "CHAINIT-SIBLING") ?: "CHAINIT-SIBLING"

    /**
     * Manual IP wins (that is what the field on the main screen is for), then the remembered one,
     * then UDP discovery. A blank result is not an error: Bluetooth can still reach a paired PC.
     */
    fun resolveTarget(context: Context, manualIp: String?): Target {
        val manual = (manualIp ?: "").trim()
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        if (manual.isNotEmpty()) {
            prefs.edit().putString("last_pc_ip", manual).apply()
            return Target(manual, PC_HTTP_PORT, discoveredName(manual))
        }
        val remembered = (prefs.getString("last_pc_ip", "") ?: "").trim()
        if (remembered.isNotEmpty()) return Target(remembered, PC_HTTP_PORT, discoveredName(remembered))
        val pc = SiblingDaemonService.getDiscoveredPc()
        return if (pc != null) Target(pc.ip, pc.httpPort, pc.pcName) else Target("", PC_HTTP_PORT, "")
    }

    private fun discoveredName(ip: String): String {
        val pc = SiblingDaemonService.getDiscoveredPc() ?: return ""
        return if (pc.ip == ip) pc.pcName else ""
    }

    fun bluetoothReady(context: Context): Boolean {
        if (!BluetoothRfcommTransport.hasBluetoothPermission(context)) return false
        val adapter = runCatching { BluetoothRfcommTransport.getLocalAdapter(context) }.getOrNull() ?: return false
        if (!adapter.isEnabled) return false
        val bonded = runCatching { adapter.bondedDevices }.getOrNull() ?: return false
        return bonded.isNotEmpty()
    }

    // ---------------------------------------------------------------------------------------------
    // Transport affinity (A1)
    // ---------------------------------------------------------------------------------------------

    /** Records which link answered, so the next request starts with it instead of rediscovering. */
    private fun rememberTransport(context: Context, transport: Transport) {
        runCatching {
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                .edit().putString("last_good_transport", transport.name).apply()
        }
    }

    private fun rememberedTransport(context: Context): Transport? {
        val raw = runCatching {
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("last_good_transport", null)
        }.getOrNull() ?: return null
        if (raw == Transport.BLUETOOTH.name) return Transport.BLUETOOTH
        if (raw == Transport.LAN.name) return Transport.LAN
        return null
    }

    /**
     * Whether an IP network exists that could possibly reach the PC.
     *
     * `resolveTarget` returns a *remembered* IP from preferences, so it stays non-blank long after
     * Wi-Fi is gone - and `request` used to dial that address first on every single operation,
     * burning up to LAN_CONNECT_MS (3.5 s) on a socket that cannot exist before Bluetooth was even
     * attempted. Offline, that toll was paid per listing, per download and per upload, which is most
     * of what made Bluetooth feel slow when it is the only link. ACCESS_NETWORK_STATE is already
     * granted, so this costs no new permission.
     *
     * Cellular and VPN count: the PC may be reachable through an online_p2p relay rather than a LAN.
     * When the state cannot be read at all the answer is "yes", which is the old behaviour.
     */
    private fun hasIpNetwork(context: Context): Boolean {
        val cm = runCatching {
            context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        }.getOrNull() ?: return true
        return runCatching {
            val active = cm.activeNetwork ?: return@runCatching false
            val caps = cm.getNetworkCapabilities(active) ?: return@runCatching false
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) ||
                caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) ||
                caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
        }.getOrDefault(true)
    }

    // ---------------------------------------------------------------------------------------------
    // Operations
    // ---------------------------------------------------------------------------------------------

    fun list(context: Context, target: Target, dir: String): Listing {
        val reply = request(context, target, "GET", "/api/vfs/pc/list?path=${enc(dir)}", null, null, LAN_READ_MS, BT_READ_MS, null, null, null)
        if (!reply.ok) return Listing(dir, emptyList(), reply.transport, reply.rttMs, reply.message)
        return try {
            val json = JSONObject(reply.text)
            val current = json.optString("currentPath", dir)
            val drives = parseDrives(json.optJSONArray("drives"))
            val allow = json.optBoolean("allowOtherDrives", true)
            // A volume with no media, an offline share or a switched-off reach all come back as an
            // empty list plus the PC's own sentence - showing that beats showing "0 files".
            val refused = json.optString("error", "")
            if (refused.isNotBlank()) {
                return Listing(current, emptyList(), reply.transport, reply.rttMs, refused, drives, allow)
            }
            val arr = json.optJSONArray("items") ?: JSONArray()
            val out = ArrayList<Item>(arr.length())
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                out.add(
                    Item(
                        name = o.optString("name", ""),
                        path = o.optString("path", current),
                        isDirectory = o.optString("kind", "file") == "directory",
                        sizeBytes = o.optLong("sizeBytes", 0L),
                        modifiedMs = o.optLong("modifiedMs", 0L),
                        mimeType = o.optString("mimeType", ""),
                        ext = o.optString("ext", "")
                    )
                )
            }
            Listing(current, out, reply.transport, reply.rttMs, null, drives, allow)
        } catch (t: Throwable) {
            Listing(dir, emptyList(), reply.transport, reply.rttMs,
                "The PC answered but its listing could not be read (${t.javaClass.simpleName}).",
                emptyList(), true)
        }
    }

    /**
     * Searches the PC's drive by name (v3.0.0).
     *
     * One folder by default, the whole tree with [recursive]. The read budget is the listing's, not a
     * transfer's: a bounded walk answers in well under a second, and over RFCOMM a longer budget would
     * hold the serialized stream that a transfer needs.
     */
    fun search(context: Context, target: Target, dir: String, query: String, recursive: Boolean): SearchResult {
        val flags = if (recursive) "&recursive=1" else ""
        val reply = request(
            context, target, "GET",
            "/api/vfs/pc/search?path=${enc(dir)}&q=${enc(query)}$flags",
            null, null, LAN_READ_MS, BT_READ_MS, null, null, null
        )
        val empty = SearchResult(query, dir, recursive, emptyList(), 0, 0L, 0, false, 0L, reply.transport, null)
        if (!reply.ok) {
            return SearchResult(query, dir, recursive, emptyList(), 0, 0L, 0, false, 0L,
                reply.transport, reply.message)
        }
        return try {
            val json = JSONObject(reply.text)
            val refused = json.optString("error", "")
            if (refused.isNotBlank()) {
                return SearchResult(
                    query, json.optString("root", dir), recursive, emptyList(), 0, 0L, 0,
                    json.optBoolean("truncated", false), json.optLong("elapsedMs", 0L),
                    reply.transport, refused
                )
            }
            val arr = json.optJSONArray("items") ?: JSONArray()
            val out = ArrayList<Item>(arr.length())
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                out.add(
                    Item(
                        name = o.optString("name", ""),
                        path = o.optString("path", ""),
                        isDirectory = o.optString("kind", "file") == "directory",
                        sizeBytes = o.optLong("sizeBytes", 0L),
                        modifiedMs = o.optLong("modifiedMs", 0L),
                        mimeType = o.optString("mimeType", ""),
                        ext = o.optString("ext", "")
                    )
                )
            }
            SearchResult(
                query = query,
                root = json.optString("root", dir),
                recursive = json.optBoolean("recursive", recursive),
                items = out,
                matched = json.optInt("matched", out.size),
                scanned = json.optLong("scanned", 0L),
                foldersWalked = json.optInt("foldersWalked", 0),
                truncated = json.optBoolean("truncated", false),
                elapsedMs = json.optLong("elapsedMs", 0L),
                transport = reply.transport,
                problem = null
            )
        } catch (t: Throwable) {
            SearchResult(query, dir, recursive, emptyList(), 0, 0L, 0, false, 0L, reply.transport,
                "The PC answered but its search result could not be read (${t.javaClass.simpleName}).")
        }
    }

    /**
     * Reads this PC's own status, including its battery (v3.0.0).
     *
     * A PC too old to serve `/api/pc/status` answers 404, and that is reported as "this PC does not
     * report its own battery" rather than as a broken link - the version probe already exists for
     * capability, and inventing a percentage for an old PC is exactly the failure the phone's own
     * telemetry rules were written to prevent.
     */
    fun pcStatus(context: Context, target: Target): PcStatus {
        val reply = request(
            context, target, "GET", "/api/pc/status",
            null, null, LAN_READ_MS, BT_READ_MS, null, null, null
        )
        val blank = PcStatus("", "", false, 0, true, false, false, "unknown", "",
            false, false, "", "", "", 0L, reply.transport, null)
        if (!reply.ok) {
            val why = if (reply.status == 404) {
                "this PC does not report its own battery (ChainIt 3.0 or newer on the PC does)"
            } else {
                reply.message
            }
            return PcStatus("", "", false, 0, true, false, false, "unknown", "",
                false, false, "", "", "", 0L, reply.transport, why)
        }
        return try {
            val json = JSONObject(reply.text)
            val power = json.optJSONObject("power") ?: JSONObject()
            val standby = json.optJSONObject("standby") ?: JSONObject()
            val known = power.optBoolean("known", false)
            val note = json.optString("powerNote", "")
            PcStatus(
                pcName = json.optString("pcName", ""),
                version = json.optString("version", ""),
                known = known,
                pct = if (known) power.optInt("pct", 0) else 0,
                onAc = power.optBoolean("onAc", true),
                charging = power.optBoolean("charging", false),
                saving = power.optBoolean("saving", false),
                formFactor = power.optString("formFactor", "unknown"),
                note = note,
                standbyArmed = standby.optBoolean("armed", false),
                standbyWarm = standby.optBoolean("warm", false),
                standbyEndpoint = standby.optString("endpoint", ""),
                standbyReason = standby.optString("reason", ""),
                activeTransport = json.optString("activeTransportId", ""),
                uptimeSec = json.optLong("uptimeSec", 0L),
                transport = reply.transport,
                problem = null
            )
        } catch (t: Throwable) {
            PcStatus("", "", false, 0, true, false, false, "unknown", "",
                false, false, "", "", "", 0L, reply.transport,
                "The PC answered but its status could not be read (${t.javaClass.simpleName}).")
        }
    }

    private fun parseDrives(arr: JSONArray?): List<Drive> {
        if (arr == null) return emptyList()
        val out = ArrayList<Drive>(arr.length())
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val letter = o.optString("letter", "")
            if (letter.isBlank()) continue
            out.add(
                Drive(
                    letter = letter,
                    virtualPath = o.optString("virtualPath", "/"),
                    label = o.optString("label", ""),
                    rootPath = o.optString("rootPath", ""),
                    kind = o.optString("kind", "fixed"),
                    isPcRoot = o.optBoolean("isPcRoot", false),
                    ready = o.optBoolean("ready", true),
                    totalBytes = o.optLong("totalBytes", 0L),
                    freeBytes = o.optLong("freeBytes", 0L)
                )
            )
        }
        return out
    }

    /**
     * The PC's volume list and its reach switch, on demand.
     * Every listing already carries the same array, so this is for the drive sheet's refresh button
     * and for a PC that has just had a card inserted.
     */
    fun drives(context: Context, target: Target): Pair<List<Drive>, Boolean> {
        val reply = request(context, target, "GET", "/api/drives", null, null, LAN_READ_MS, BT_READ_MS, null, null, null)
        if (!reply.ok) return Pair(emptyList(), true)
        return try {
            val json = JSONObject(reply.text)
            Pair(parseDrives(json.optJSONArray("drives")), json.optBoolean("allowOtherDrives", true))
        } catch (_: Throwable) {
            Pair(emptyList(), true)
        }
    }

    /**
     * Asks the PC to widen (or narrow) what "/" may name. This is the phone's handle on the same
     * switch the Windows Link tab shows - the decision is the PC user's, and it is persisted there.
     */
    fun setDriveScope(context: Context, target: Target, allow: Boolean): Reply {
        val body = JSONObject().put("allowOtherDrives", allow).toString().toByteArray(Charsets.UTF_8)
        return request(context, target, "POST", "/api/drives/scope", body, null, LAN_READ_MS, BT_READ_MS, null, null, null)
    }

    /** The PC's recent shared files, newest first. */
    fun history(context: Context, target: Target, limit: Int): HistoryResult {
        val reply = request(context, target, "GET", "/api/history?limit=$limit", null, null, LAN_READ_MS, BT_READ_MS, null, null, null)
        if (!reply.ok) return HistoryResult(false, emptyList(), reply.transport, reply.message)
        return try {
            val json = JSONObject(reply.text)
            val arr = json.optJSONArray("items") ?: JSONArray()
            val out = ArrayList<HistoryEntry>(arr.length())
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                out.add(
                    HistoryEntry(
                        label = o.optString("label", ""),
                        op = o.optString("op", "transfer"),
                        direction = o.optString("direction", ""),
                        transportUsed = o.optString("transportUsed", ""),
                        localPath = o.optString("localPath", ""),
                        virtualPath = o.optString("virtualPath", ""),
                        source = o.optString("source", ""),
                        bytes = o.optLong("bytes", 0L),
                        timestampMs = o.optLong("timestampMs", 0L)
                    )
                )
            }
            HistoryResult(true, out, reply.transport, describe(200, reply.transport))
        } catch (t: Throwable) {
            HistoryResult(false, emptyList(), reply.transport,
                "The PC answered but its history could not be read (${t.javaClass.simpleName}).")
        }
    }

    /** Asks the PC to select a path in Explorer - "show me where that landed on the PC". */
    fun reveal(context: Context, target: Target, path: String): Reply {
        val body = JSONObject().put("path", path).toString().toByteArray(Charsets.UTF_8)
        return request(context, target, "POST", "/api/pc/reveal", body, null, LAN_READ_MS, BT_READ_MS, null, null, null)
    }

    /** Inline text preview — the PC serves editable text up to 2 MB and says so when it will not. */
    fun readText(context: Context, target: Target, path: String): Reply =
        request(context, target, "GET", "/api/vfs/pc/text?path=${enc(path)}", null, null, LAN_READ_MS, BT_READ_MS, null, null, null)

    fun mkdir(context: Context, target: Target, parentDir: String, name: String): Reply {
        val body = JSONObject().put("parentDir", parentDir).put("name", name).toString().toByteArray(Charsets.UTF_8)
        return request(context, target, "POST", "/api/vfs/pc/mkdir", body, null, LAN_READ_MS, BT_READ_MS, null, null, null)
    }

    fun rename(context: Context, target: Target, path: String, newName: String): Reply {
        val body = JSONObject().put("path", path).put("newName", newName).toString().toByteArray(Charsets.UTF_8)
        return request(context, target, "POST", "/api/vfs/pc/rename", body, null, LAN_READ_MS, BT_READ_MS, null, null, null)
    }

    fun delete(context: Context, target: Target, paths: List<String>): Reply {
        val arr = JSONArray()
        for (p in paths) arr.put(p)
        val body = JSONObject().put("paths", arr).toString().toByteArray(Charsets.UTF_8)
        return request(context, target, "POST", "/api/vfs/pc/delete", body, null, LAN_READ_MS, BT_READ_MS, null, null, null)
    }

    /**
     * One PC file → phone storage.
     *
     * v2.0.0: pulled in pieces, resumed across attempts, and verified before it is allowed to become
     * the real file.
     *
     * What this replaces was one request for the whole file under a single 180 s deadline. Over
     * Bluetooth RFCOMM that deadline is the whole story: at a few hundred KB/s it caps a "successful"
     * download at roughly 50 MB, and anything larger arrived truncated. On Wi-Fi it was worse than
     * truncated - that path never compared the bytes it wrote with the Content-Length it was promised,
     * so a link that dropped half-way through a video was reported to the user as *Saved*. Both ends
     * now say what they actually got.
     *
     * The pieces land in `dest.chainit-part` and only replace `dest` once the whole file matches the
     * SHA-256 the PC published for it, so a half-finished pull can never be mistaken for the file.
     */
    fun download(
        context: Context,
        target: Target,
        path: String,
        dest: File,
        onProgress: (Long) -> Unit
    ): DownloadResult {
        val baseQuery = "/api/vfs/pc/raw?path=${enc(path)}&download=1"
        val started = System.currentTimeMillis()
        if (pcSpeaksRanges(context, target)) {
            val ranged = downloadRanged(context, target, dest, baseQuery, started, onProgress)
            if (ranged != null) return ranged
            // null: the PC claimed a version that should serve ranges and then did not. Fall through
            // to one request for the whole file rather than failing a download that can still work.
        }
        return downloadWhole(context, target, dest, baseQuery, onProgress)
    }

    /**
     * Whether the PC on the other end can serve a piece of a file.
     *
     * This is asked as one tiny JSON reply rather than discovered by sending a ranged GET, because
     * discovering it that way is not safe: a PC from before v2.0.0 ignores Range and answers with the
     * *entire* file, which this phone would have to read and discard before it knew the answer. For a
     * 4 GB video that is 4 GB of radio traffic to learn one fact.
     */
    private fun pcSpeaksRanges(context: Context, target: Target): Boolean {
        val rep = request(
            context, target, "GET", "/api/app/version",
            null, null, LAN_READ_MS, BT_READ_MS, null, null, null
        )
        if (!rep.ok) return false
        val version = runCatching { JSONObject(rep.text).optString("version", "") }.getOrDefault("")
        val dot = version.indexOf('.')
        val major = (if (dot > 0) version.substring(0, dot) else version).toIntOrNull() ?: 0
        return major >= 2
    }

    /** The single-request path, kept for a PC too old to serve ranges. */
    private fun downloadWhole(
        context: Context,
        target: Target,
        dest: File,
        baseQuery: String,
        onProgress: (Long) -> Unit
    ): DownloadResult {
        val seen = AtomicLong(0L)
        val sink = object : BodySink {
            override fun open(): OutputStream? {
                dest.parentFile?.mkdirs()
                seen.set(0L)
                return try {
                    FileOutputStream(dest)
                } catch (t: Throwable) {
                    null
                }
            }
        }
        val reply = request(
            context, target, "GET", baseQuery,
            null, null, LAN_BODY_READ_MS, BT_BODY_READ_MS, sink, null,
            { bytes ->
                seen.set(bytes)
                onProgress(bytes)
            }
        )
        val written = seen.get()
        if (!reply.ok) {
            runCatching { dest.delete() }
            return DownloadResult(false, written, reply.transport, reply.message)
        }
        return DownloadResult(true, written, reply.transport, "Saved ${humanSize(written)} over ${reply.transport.label}")
    }

    /**
     * The chunked path. Returns null only when the PC will not serve ranges after all, so the caller
     * can fall back; every other outcome - including failure - is a real [DownloadResult].
     */
    private fun downloadRanged(
        context: Context,
        target: Target,
        dest: File,
        baseQuery: String,
        started: Long,
        onProgress: (Long) -> Unit
    ): DownloadResult? {
        // One byte, to learn the size and - because we ask - the digest of the whole file.
        val probe = request(
            context, target, "GET", baseQuery, null, null, LAN_READ_MS, BT_READ_MS, null, null, null,
            mapOf("Range" to "bytes=0-0", "X-ChainIt-Want-File-Sha" to "1")
        )
        if (probe.status != 206) return null
        val contentRange = probe.headers["content-range"] ?: return null
        val slash = contentRange.indexOf('/')
        if (slash < 0) return null
        val total = contentRange.substring(slash + 1).trim().toLongOrNull() ?: return null
        if (total <= 0L) return null // nothing to chunk; let the simple path handle it
        val fileSha = probe.headers["x-chainit-file-sha256"].orEmpty()

        if (dest.parentFile?.mkdirs() == false && dest.parentFile?.exists() != true) {
            return DownloadResult(
                false, 0L, probe.transport,
                "this phone cannot write into ${dest.parent ?: "that folder"}. Grant All-files access in ChainIt's setup list, then try again."
            )
        }

        val part = File(dest.absolutePath + ".chainit-part")
        val sidecar = File(part.absolutePath + ".map")
        var have = resumePoint(part, sidecar, total, fileSha)
        if (have > 0L) onProgress(have)

        val viaBt = rememberedTransport(context) == Transport.BLUETOOTH
        val chunkBytes = if (viaBt) PULL_CHUNK_BT else PULL_CHUNK_LAN
        var transportUsed = probe.transport
        var why = "the link stopped answering"

        try {
            RandomAccessFile(part, "rw").use { raf ->
                raf.seek(have)
                while (have < total) {
                    val len = minOf(chunkBytes, total - have)
                    val range = "bytes=$have-${have + len - 1}"
                    var piece: ByteArray? = null
                    for (attempt in 1..PULL_ATTEMPTS) {
                        val rep = request(
                            context, target, "GET", baseQuery, null, null,
                            LAN_BODY_READ_MS, BT_BODY_READ_MS, null, null, null,
                            mapOf("Range" to range)
                        )
                        transportUsed = rep.transport
                        // 206 and exactly the length asked for, or the piece did not arrive. A 200
                        // here means the PC ignored the range and sent the whole file: accepting it
                        // would append a copy of everything to the middle of the part file.
                        if (rep.status != 206 || rep.bytes.size.toLong() != len) {
                            why = rep.message
                            if (attempt == PULL_ATTEMPTS) break
                            continue
                        }
                        val published = rep.headers["x-chainit-chunk-sha256"].orEmpty()
                        if (published.isNotBlank() && sha256Hex(rep.bytes) != published) {
                            why = "a piece of ${dest.name} did not match the SHA-256 the PC published for it"
                            piece = null
                            break
                        }
                        piece = rep.bytes
                        break
                    }
                    if (piece == null) {
                        // Keep what arrived. It is real, it was verified, and the next attempt picks up
                        // here instead of starting again - which is the entire point of the part file.
                        writeSidecar(sidecar, total, fileSha)
                        return DownloadResult(
                            false, have, transportUsed,
                            "${dest.name}: stopped after ${humanSize(have)} of ${humanSize(total)} - $why. " +
                                "What arrived is kept, so trying again resumes."
                        )
                    }
                    raf.write(piece)
                    have += len
                    onProgress(have)
                    writeSidecar(sidecar, total, fileSha)
                }
            }
        } catch (t: Throwable) {
            writeSidecar(sidecar, total, fileSha)
            return DownloadResult(
                false, have, transportUsed,
                "${dest.name}: this phone could not write the file to its own storage after " +
                    "${humanSize(have)} (${t.javaClass.simpleName})"
            )
        }

        // The whole-file gate: every piece matched its own digest, but only this proves the file they
        // add up to is the file the PC has. Without a published digest there is nothing to compare
        // against, and saying so beats pretending the check ran.
        if (fileSha.isNotBlank()) {
            val got = sha256FileWholeLocal(part)
            if (got != fileSha) {
                runCatching { part.delete() }
                runCatching { sidecar.delete() }
                return DownloadResult(
                    false, 0L, transportUsed,
                    "${dest.name} arrived complete but did not match the SHA-256 the PC published for " +
                        "the whole file, so it was discarded instead of saved"
                )
            }
        }

        if (dest.exists()) runCatching { dest.delete() }
        val moved = runCatching { part.renameTo(dest) }.getOrDefault(false)
        runCatching { sidecar.delete() }
        if (!moved) {
            return DownloadResult(
                false, have, transportUsed,
                "${dest.name} was received and verified but could not be moved into place - " +
                    "it is kept as ${part.name}"
            )
        }

        // One row in the PC's Recent tab, with the numbers this phone measured. Sent only now, after
        // the digest passed: a report sent with the last piece would have recorded a transfer that
        // the verification was still free to reject.
        val elapsed = maxOf(1L, System.currentTimeMillis() - started)
        request(
            context, target, "GET", "$baseQuery&complete=$total&ms=$elapsed",
            null, null, LAN_READ_MS, BT_READ_MS, null, null, null,
            mapOf("Range" to "bytes=0-0")
        )
        val how = if (fileSha.isNotBlank()) "verified against the PC's SHA-256" else "size-checked (the PC published no digest)"
        return DownloadResult(
            true, total, transportUsed,
            "Saved ${humanSize(total)} over ${transportUsed.label}, $how"
        )
    }

    /**
     * How many bytes of a previous attempt are still good.
     *
     * A part file is only reusable when the sidecar says it belongs to this file at this size with
     * this digest. Anything else - no sidecar, a different size, a different digest - means the file
     * on the PC changed, and appending to the old bytes would build something that is neither version.
     */
    private fun resumePoint(part: File, sidecar: File, total: Long, fileSha: String): Long {
        if (!part.exists() || !sidecar.exists()) {
            runCatching { part.delete() }
            return 0L
        }
        val raw = ByteArrayOutputStream()
        runCatching {
            FileInputStream(sidecar).use { fis ->
                val buf = ByteArray(256)
                while (true) {
                    val r = fis.read(buf)
                    if (r <= 0) break
                    raw.write(buf, 0, r)
                }
            }
        }
        val fields = String(raw.toByteArray(), Charsets.UTF_8).split('\n')
        val wantSha = if (fileSha.isBlank()) "-" else fileSha
        if (fields.size < 2 || fields[0].trim() != total.toString() || fields[1].trim() != wantSha) {
            runCatching { part.delete() }
            runCatching { sidecar.delete() }
            return 0L
        }
        val len = part.length()
        if (len <= 0L || len > total) {
            runCatching { part.delete() }
            return 0L
        }
        return len
    }

    private fun writeSidecar(sidecar: File, total: Long, fileSha: String) {
        runCatching {
            FileOutputStream(sidecar).use { fos ->
                fos.write(("$total\n" + (if (fileSha.isBlank()) "-" else fileSha) + "\n").toByteArray(Charsets.UTF_8))
            }
        }
    }

    private fun sha256Hex(data: ByteArray): String {
        val digest = runCatching { MessageDigest.getInstance("SHA-256").digest(data) }.getOrNull()
            ?: return ""
        val hex = "0123456789abcdef"
        val out = StringBuilder(digest.size * 2)
        for (b in digest) {
            out.append(hex[(b.toInt() shr 4) and 0x0F])
            out.append(hex[b.toInt() and 0x0F])
        }
        return out.toString()
    }

    /** Streams the file through the digest; it is never held in memory to be hashed. */
    private fun sha256FileWholeLocal(file: File): String {
        val md = runCatching { MessageDigest.getInstance("SHA-256") }.getOrNull() ?: return ""
        val read = runCatching {
            FileInputStream(file).use { fis ->
                val buf = ByteArray(256 * 1024)
                while (true) {
                    val r = fis.read(buf)
                    if (r <= 0) break
                    md.update(buf, 0, r)
                }
            }
        }
        // An unreadable file has no digest. Returning "" makes the comparison fail loudly rather than
        // passing a hash nobody computed.
        if (read.isFailure) return ""
        val digest = md.digest()
        val hex = "0123456789abcdef"
        val out = StringBuilder(digest.size * 2)
        for (b in digest) {
            out.append(hex[(b.toInt() shr 4) and 0x0F])
            out.append(hex[b.toInt() and 0x0F])
        }
        return out.toString()
    }

    /**
     * Phone file (content:// Uri) → a folder on the PC, streamed in both directions.
     * The PC's handler reads a fixed Content-Length, so an upload whose size Android will not report
     * is buffered first — and refused with an explanation if it is too big to buffer.
     */
    fun uploadUri(
        context: Context,
        target: Target,
        uri: Uri,
        fileName: String,
        dir: String,
        onProgress: (Long, Long) -> Unit
    ): Reply {
        val reported = uriSize(context, uri)
        val query = "/api/vfs/pc/upload?dir=${enc(dir)}&filename=${enc(fileName)}"

        if (reported >= 0) {
            val streaming = object : BodySource {
                override fun open(): InputStream? = runCatching { context.contentResolver.openInputStream(uri) }.getOrNull()
                override fun length(): Long = reported
                override fun contentType(): String = "application/octet-stream"
            }
            return request(context, target, "POST", query, null, streaming, LAN_BODY_READ_MS, BT_BODY_READ_MS, null, onProgress, null)
        }

        val buffered = ByteArrayOutputStream()
        runCatching {
            context.contentResolver.openInputStream(uri)?.use { input ->
                val buf = ByteArray(64 * 1024)
                var total = 0L
                while (true) {
                    val r = input.read(buf)
                    if (r <= 0) break
                    total += r
                    if (total > MAX_MEMORY_BODY) return Reply(
                        0, ByteArray(0), Transport.NONE, 0L,
                        "Android will not report this file's size and it is larger than ${humanSize(MAX_MEMORY_BODY)}, so it cannot be sent. Copy it to the phone's storage first and send it from there."
                    )
                    buffered.write(buf, 0, r)
                    onProgress(total, -1L)
                }
            }
        }
        val payload = buffered.toByteArray()
        return request(context, target, "POST", query, payload, null, LAN_BODY_READ_MS, BT_BODY_READ_MS, null, onProgress, null)
    }

    private fun uriSize(context: Context, uri: Uri): Long {
        var size = -1L
        runCatching {
            context.contentResolver.query(uri, null, null, null, null)?.use { c ->
                val idx = c.getColumnIndex(android.provider.OpenableColumns.SIZE)
                if (idx >= 0 && c.moveToFirst() && !c.isNull(idx)) size = c.getLong(idx)
            }
        }
        return size
    }

    // ---------------------------------------------------------------------------------------------
    // Transport core: Wi-Fi first, Bluetooth RFCOMM as a full second link (not a degraded mode)
    // ---------------------------------------------------------------------------------------------

    private fun request(
        context: Context,
        target: Target,
        method: String,
        pathAndQuery: String,
        body: ByteArray?,
        bodySource: BodySource?,
        lanReadMs: Int,
        btReadMs: Int,
        sink: BodySink?,
        onUploadProgress: ((Long, Long) -> Unit)?,
        onDownloadProgress: ((Long) -> Unit)?,
        extraHeaders: Map<String, String> = emptyMap()
    ): Reply {
        val key = siblingKey(context)
        var lanProblem: String? = null
        var btProblem: String? = null

        // A1: Wi-Fi stays first by default because it is the faster link *when it is there* - but
        // `target.ip` is a remembered address that outlives the network behind it, so dialling it
        // offline cost up to LAN_CONNECT_MS on every operation before Bluetooth was even attempted.
        // Bluetooth goes first when it was the link that answered last time, and the LAN attempt is
        // skipped entirely when this phone has no IP network at all.
        val lanWorthTrying = target.ip.isNotBlank() && hasIpNetwork(context)
        val btFirst = rememberedTransport(context) == Transport.BLUETOOTH
        val attempts = ArrayList<String>()
        if (btFirst) {
            attempts.add("bt")
            if (lanWorthTrying) attempts.add("lan")
        } else {
            if (lanWorthTrying) attempts.add("lan")
            attempts.add("bt")
        }

        for (which in attempts) {
            if (which == "lan") {
                val out = lanCall(context, target, method, pathAndQuery, body, bodySource, key, lanReadMs, sink, onUploadProgress, onDownloadProgress, extraHeaders)
                // A 4xx/5xx is an answer, not a transport failure — never re-ask over Bluetooth.
                if (out.status > 0) {
                    rememberTransport(context, Transport.LAN)
                    return Reply(out.status, out.body, Transport.LAN, out.rttMs, out.problem, out.headers)
                }
                lanProblem = out.problem
            } else {
                val bt = btCall(context, method, pathAndQuery, body, bodySource, key, btReadMs, sink, onUploadProgress, onDownloadProgress, extraHeaders)
                if (bt.status > 0) {
                    rememberTransport(context, Transport.BLUETOOTH)
                    return Reply(bt.status, bt.body, Transport.BLUETOOTH, bt.rttMs, bt.problem, bt.headers)
                }
                btProblem = bt.problem
            }
        }

        // Saying which link was never tried is part of the answer: an offline user who is told only
        // "Bluetooth: no PC is paired yet" cannot tell that Wi-Fi was skipped for a good reason.
        val lanSkipped = target.ip.isNotBlank() && !lanWorthTrying
        val why = when {
            lanProblem != null && btProblem != null -> "$lanProblem  •  Bluetooth: $btProblem"
            btProblem != null && lanSkipped ->
                "this phone has no IP network, so only Bluetooth was tried  •  Bluetooth: $btProblem"
            btProblem != null -> "Bluetooth: $btProblem"
            lanProblem != null -> lanProblem
            else -> "No link to the PC."
        }
        return Reply(0, ByteArray(0), Transport.NONE, 0L, why)
    }

    private class Outcome(
        var status: Int = 0,
        var body: ByteArray = ByteArray(0),
        var rttMs: Long = 0L,
        var problem: String? = null,
        var headers: Map<String, String> = emptyMap()
    )

    private fun lanCall(
        context: Context,
        target: Target,
        method: String,
        pathAndQuery: String,
        body: ByteArray?,
        bodySource: BodySource?,
        key: String,
        readMs: Int,
        sink: BodySink?,
        onUploadProgress: ((Long, Long) -> Unit)?,
        onDownloadProgress: ((Long) -> Unit)?,
        extraHeaders: Map<String, String> = emptyMap()
    ): Outcome {
        val started = System.currentTimeMillis()
        var conn: HttpURLConnection? = null
        try {
            val url = URL("http://${target.ip}:${target.port}$pathAndQuery")
            conn = (url.openConnection() as HttpURLConnection).apply {
                requestMethod = method
                connectTimeout = LAN_CONNECT_MS
                this.readTimeout = readMs
                instanceFollowRedirects = false
                setRequestProperty("X-ChainIt-Key", key)
                setRequestProperty("Accept", "*/*")
                setRequestProperty("User-Agent", USER_AGENT)
                // Range and X-ChainIt-Want-File-Sha arrive here: a chunked download is just the same
                // request many times, each asking for a different piece of the file.
                extraHeaders.forEach { (k, v) -> setRequestProperty(k, v) }
            }

            val payload = bodySource ?: fixedBody(body, "application/json")
            if (payload != null) {
                val len = payload.length()
                if (len < 0) return Outcome(problem = "This file's size is unknown, so it cannot be sent to the PC.")
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", payload.contentType())
                conn.setFixedLengthStreamingMode(len)
                conn.outputStream.use { out -> copyBody(payload, out, len, onUploadProgress) }
            }

            val status = conn.responseCode
            // The PC publishes its own Bluetooth address on every reply. Learning it here means a
            // later Bluetooth request dials that one device instead of walking the whole paired
            // list - which is what makes the offline path feel as quick as the Wi-Fi one.
            runCatching { conn.getHeaderField("X-ChainIt-Pc-Bt") }.getOrNull()?.let { pcBt ->
                if (pcBt.isNotBlank()) BluetoothRfcommTransport.rememberPcAddress(context, pcBt.trim())
            }
            val out = Outcome()
            out.status = status
            out.rttMs = System.currentTimeMillis() - started
            out.headers = protocolHeaders { name -> runCatching { conn.getHeaderField(name) }.getOrNull() }

            if (status !in 200..299) {
                out.body = readMemory(conn.errorStream)
                out.problem = describe(status, Transport.LAN, String(out.body, Charsets.UTF_8))
                return out
            }
            if (sink != null) {
                val stream = sink.open()
                if (stream == null) {
                    return Outcome(status = 0, problem = "This phone cannot write that file to its own storage. Grant All-files access in ChainIt's setup list, then try again.")
                }
                var wrote = 0L
                try {
                    stream.use {
                        wrote = copyStream(conn.inputStream, it, conn.contentLengthLong) { seen, _ ->
                            onDownloadProgress?.invoke(seen)
                        }
                    }
                } catch (t: Throwable) {
                    return Outcome(status = 0, problem = "The download stopped: ${t.javaClass.simpleName}")
                }
                val promised = conn.contentLengthLong
                if (promised >= 0 && wrote < promised) {
                    // The Wi-Fi path had no such check while the Bluetooth one below always had it, so
                    // a link that dropped mid-file answered 200 with a truncated body and this phone
                    // told the user the file was saved. Status 0 on purpose: that makes request() treat
                    // it as a transport failure and try Bluetooth, which re-opens the sink and starts
                    // clean rather than appending to the half a file already on disk.
                    return Outcome(
                        problem = "the Wi-Fi link closed after ${humanSize(wrote)} of ${humanSize(promised)}"
                    )
                }
                return out
            }
            out.body = readMemory(conn.inputStream)
            return out
        } catch (t: SocketTimeoutException) {
            return Outcome(problem = "The PC at ${target.ip}:${target.port} did not answer within ${readMs / 1000} s. Is ChainIt-Windows.exe running?")
        } catch (t: Throwable) {
            return Outcome(problem = "The Wi-Fi link to ${target.ip}:${target.port} failed (${t.javaClass.simpleName}).")
        } finally {
            runCatching { conn?.disconnect() }
        }
    }

    private fun fixedBody(body: ByteArray?, contentType: String): BodySource? {
        if (body == null) return null
        return object : BodySource {
            override fun open(): InputStream = ByteArrayInputStream(body)
            override fun length(): Long = body.size.toLong()
            override fun contentType(): String = contentType
        }
    }

    private fun copyBody(source: BodySource, out: OutputStream, length: Long, onProgress: ((Long, Long) -> Unit)?) {
        val input = source.open() ?: return
        try {
            copyStream(input, out, length, onProgress)
        } finally {
            runCatching { input.close() }
        }
    }

    /**
     * Copies a body to `out` and returns the number of bytes actually written.
     *
     * It used to return nothing, which is why the Wi-Fi path could not tell a complete file from a
     * truncated one: the stream simply ended, the caller had no count to compare with Content-Length,
     * and a 200 with half a file was reported as a successful save. A copy function that cannot say
     * how much it copied cannot be checked.
     */
    private fun copyStream(input: InputStream?, out: OutputStream, total: Long, onProgress: ((Long, Long) -> Unit)?): Long {
        if (input == null) return 0L
        val buf = ByteArray(64 * 1024)
        var seen = 0L
        while (true) {
            val r = input.read(buf)
            if (r <= 0) break
            out.write(buf, 0, r)
            seen += r
            onProgress?.invoke(seen, total)
        }
        out.flush()
        return seen
    }

    private fun readMemory(stream: InputStream?): ByteArray {
        if (stream == null) return ByteArray(0)
        val out = ByteArrayOutputStream()
        val buf = ByteArray(16 * 1024)
        try {
            while (true) {
                val r = stream.read(buf)
                if (r <= 0) break
                out.write(buf, 0, r)
                if (out.size() > MAX_MEMORY_BODY) break
            }
        } catch (_: Throwable) {
            // Keep whatever arrived; the caller reports a truncation instead of a fake success.
        } finally {
            runCatching { stream.close() }
        }
        return out.toByteArray()
    }

    // ---------------------------------------------------------------------------------------------
    // Bluetooth RFCOMM: the PC serves the same HTTP API on UUID c4a1b170-0002-…, no Wi-Fi needed
    // ---------------------------------------------------------------------------------------------

    @SuppressLint("MissingPermission")
    private fun btCall(
        context: Context,
        method: String,
        pathAndQuery: String,
        body: ByteArray?,
        bodySource: BodySource?,
        key: String,
        readMs: Int,
        sink: BodySink?,
        onUploadProgress: ((Long, Long) -> Unit)?,
        onDownloadProgress: ((Long) -> Unit)?,
        extraHeaders: Map<String, String> = emptyMap()
    ): Outcome {
        if (!BluetoothRfcommTransport.hasBluetoothPermission(context)) {
            return Outcome(problem = "grant Bluetooth permission in ChainIt's setup list first")
        }
        val adapter = runCatching { BluetoothRfcommTransport.getLocalAdapter(context) }.getOrNull()
            ?: return Outcome(problem = "this phone has no Bluetooth radio")
        if (!adapter.isEnabled) return Outcome(problem = "Bluetooth is off")
        val bonded = runCatching { adapter.bondedDevices }.getOrNull()
        if (bonded.isNullOrEmpty()) return Outcome(problem = "no PC is paired yet")

        runCatching { adapter.cancelDiscovery() }

        /* v3.0.1: rank the paired list before dialling any of it.
         *
         * A phone paired with 25 devices is paired with earbuds, a watch, a car kit and a printer
         * before it is paired with a PC, and not one of those can ever answer ChainIt's RFCOMM
         * service. Dialling them was not merely slow - with a serial walk and a wall-clock ceiling it
         * is what stopped the PC from being reached at all. So candidates are ordered by whether they
         * could plausibly answer, and several are dialled at once so the ceiling covers the whole
         * candidate set instead of the first two entries in whatever order Android happened to return.
         */
        val knownPc = BluetoothRfcommTransport.rememberedPcAddress(context)
        val tier0 = ArrayList<BluetoothDevice>()
        val tier1 = ArrayList<BluetoothDevice>()
        val tier2 = ArrayList<BluetoothDevice>()
        val tier3 = ArrayList<BluetoothDevice>()
        for (device in bonded) {
            val ranked = btCandidateTier(device, knownPc)
            if (ranked.first == 0) tier0.add(device)
            else if (ranked.first == 1) tier1.add(device)
            else if (ranked.first == 2) tier2.add(device)
            else tier3.add(device)
        }

        val walkStarted = System.currentTimeMillis()
        val dialled = AtomicInteger(0)
        val failures = ArrayList<String>()

        // The remembered PC goes first and alone, with a full budget: it is the overwhelmingly likely
        // answer, and racing it against two dozen headsets would only cost it radio time.
        if (tier0.isNotEmpty()) {
            val device = tier0[0]
            dialled.incrementAndGet()
            val res = btOpenSocket(device, BT_CONNECT_MS)
            val sock = res.first
            if (sock != null) {
                val outcome = btCallDevice(device, method, pathAndQuery, body, bodySource, key, readMs,
                    sink, onUploadProgress, onDownloadProgress, BT_CONNECT_MS, extraHeaders, sock)
                if (outcome.status > 0) {
                    runCatching { device.address }.getOrNull()
                        ?.let { BluetoothRfcommTransport.rememberPcAddress(context, it) }
                }
                return outcome
            }
            synchronized(failures) { failures.add("${deviceLabel(device)} (the remembered PC) ${res.second}") }
        }

        // Then every plausible computer at once, then the devices whose class is unknown, then - only
        // if nothing else answered - the ones that are almost certainly not a PC.
        val batches = ArrayList<ArrayList<BluetoothDevice>>()
        batches.add(tier1)
        batches.add(tier2)
        batches.add(tier3)
        for (batch in batches) {
            if (batch.isEmpty()) continue
            val wall = BT_WALK_BUDGET_MS - (System.currentTimeMillis() - walkStarted).toInt()
            if (wall < 800) break
            val found = btProbeBatch(batch, wall, BT_PROBE_CONNECT_MS, failures, dialled)
            if (found != null) {
                val device = found.first
                val outcome = btCallDevice(device, method, pathAndQuery, body, bodySource, key, readMs,
                    sink, onUploadProgress, onDownloadProgress, BT_PROBE_CONNECT_MS, extraHeaders, found.second)
                if (outcome.status > 0) {
                    // It answered: dial this one first from now on.
                    runCatching { device.address }.getOrNull()
                        ?.let { BluetoothRfcommTransport.rememberPcAddress(context, it) }
                }
                return outcome
            }
        }

        /* An honest accounting.
         *
         * "Gave up after 16 s across 25 paired device(s)" used to describe a walk that had dialled two
         * of them - which sends everybody, user and maintainer alike, looking for a problem with the
         * 23 that were never touched. What is reported now is what actually happened: how many were
         * dialled, how long it took, whether the ceiling bit, and the first refusal verbatim.
         */
        val dialledCount = dialled.get()
        val seconds = (System.currentTimeMillis() - walkStarted).toInt() / 1000
        val ceiling = if (BT_WALK_BUDGET_MS - (System.currentTimeMillis() - walkStarted).toInt() < 800) {
            " (hit the ${BT_WALK_BUDGET_MS / 1000} s ceiling)"
        } else {
            ""
        }
        val lastResort = if (tier3.isNotEmpty()) {
            "; ${tier3.size} report as audio/wearable/phone hardware and were dialled last"
        } else {
            ""
        }
        /* The single most useful thing this sentence can say.
         *
         * "No PC answered" sends the user to check ChainIt on the PC. But when nothing in the paired
         * list reports as a computer and no PC has ever been remembered, the PC is not paired with this
         * phone at all - no amount of checking the PC will help, and the fix is one trip to Windows
         * Bluetooth settings. Saying that is the difference between a diagnostic and a shrug.
         */
        val nothingPlausible = tier1.isEmpty() && tier0.isEmpty() && knownPc == null
        val pairingHint = if (nothingPlausible) {
            " None of the ${bonded.size} paired device(s) reports itself as a computer, and this phone has " +
                "never reached a PC over Bluetooth - so the PC is probably not paired yet. On the PC: " +
                "Settings > Bluetooth & devices > Add device, pair this phone, then keep ChainIt open there."
        } else {
            ""
        }
        val firstRefusal = synchronized(failures) { if (failures.isEmpty()) "" else failures[0] }
        val refusalNote = if (firstRefusal.isEmpty()) "" else ". First refusal: $firstRefusal"
        return Outcome(
            problem = "no PC answered ChainIt's Bluetooth service - dialled $dialledCount of " +
                "${bonded.size} paired device(s) in ${seconds}s$ceiling$lastResort$refusalNote$pairingHint"
        )
    }

    /**
     * Ranks one paired device by whether it could plausibly be the PC (v3.0.1).
     *
     * Delegates to [BluetoothRfcommTransport.deviceTier] so both dialling paths - this browser client
     * and the share-to-PC push - order candidates the same way. Two copies of this ordering would
     * drift, and the drift would present as "Bluetooth works from one screen and not the other".
     */
    @SuppressLint("MissingPermission")
    private fun btCandidateTier(device: BluetoothDevice, knownPc: String?): Pair<Int, String> =
        Pair(BluetoothRfcommTransport.deviceTier(device, knownPc),
             BluetoothRfcommTransport.tierReason(device))

    /**
     * Opens an RFCOMM socket to one device, or says why it could not.
     *
     * Extracted from the request path so the same strategy chain can run against several devices at
     * once. `connect()` blocks for as long as the radio likes against a paired device that is asleep
     * or out of range, and running those waits one after another is exactly what used to spend the
     * whole budget on the first candidate and leave the second with the remainder.
     */
    @SuppressLint("MissingPermission")
    private fun btOpenSocket(device: BluetoothDevice, budgetMs: Int): Pair<BluetoothSocket?, String> {
        val started = System.currentTimeMillis()
        val connected = AtomicReference<BluetoothSocket?>(null)
        val dialError = AtomicReference<String?>(null)
        val dialer = Thread {
            val attempts = ArrayList<String>()
            for (entry in BluetoothRfcommTransport.rfcommStrategies(device)) {
                if (System.currentTimeMillis() - started > budgetMs) break
                val candidate = entry.second()
                if (candidate == null) {
                    attempts.add("${entry.first}: no socket")
                    continue
                }
                try {
                    candidate.connect()
                    connected.set(candidate)
                    return@Thread
                } catch (t: Throwable) {
                    attempts.add("${entry.first}: ${t.javaClass.simpleName}")
                    runCatching { candidate.close() }
                }
            }
            dialError.set(if (attempts.isEmpty()) "no strategy was tried" else attempts.last())
        }
        dialer.isDaemon = true
        dialer.name = "ChainItBtDial"
        dialer.start()
        runCatching { dialer.join(budgetMs.toLong()) }
        if (dialer.isAlive) {
            runCatching { connected.get()?.close() }
            return Pair(null, "did not accept the Bluetooth link within ${budgetMs / 1000} s")
        }
        val sock = connected.get()
        if (sock == null) {
            return Pair(null, "refused ChainIt's Bluetooth service (${dialError.get() ?: "no channel answered"})")
        }
        return Pair(sock, "")
    }

    /**
     * Dials a batch of candidates in waves of [BT_PROBE_CONCURRENCY] and returns the first that
     * answers, with its socket still open.
     *
     * Concurrent rather than serial because the waits are the cost, not the CPU: four blocked
     * `connect()` calls finish in roughly the time one does. Bounded because a radio only pages so
     * many devices at once, and 25 simultaneous ACL attempts would slow each other down past the
     * point where any of them succeed.
     */
    @SuppressLint("MissingPermission")
    private fun btProbeBatch(
        batch: List<BluetoothDevice>,
        wallBudgetMs: Int,
        perDeviceMs: Int,
        failures: MutableList<String>,
        dialled: AtomicInteger
    ): Pair<BluetoothDevice, BluetoothSocket>? {
        if (batch.isEmpty()) return null
        val winner = AtomicReference<Pair<BluetoothDevice, BluetoothSocket>?>(null)
        val abandoned = AtomicBoolean(false)
        val deadline = System.currentTimeMillis() + wallBudgetMs
        var index = 0

        while (index < batch.size && winner.get() == null) {
            val left = deadline - System.currentTimeMillis()
            if (left <= 200L) break
            val wave = ArrayList<Thread>()
            var launched = 0
            while (index < batch.size && launched < BT_PROBE_CONCURRENCY) {
                val device = batch[index]
                index += 1
                launched += 1
                val budget = (if (left < perDeviceMs.toLong()) left else perDeviceMs.toLong()).toInt()
                val worker = Thread {
                    dialled.incrementAndGet()
                    val res = btOpenSocket(device, budget)
                    val sock = res.first
                    if (sock != null) {
                        // Only one socket may carry the request: a second connection would race the
                        // first for the same body, so the loser closes immediately.
                        val previous = winner.getAndSet(Pair(device, sock))
                        if (previous != null || abandoned.get()) runCatching { sock.close() }
                    } else {
                        synchronized(failures) { failures.add("${deviceLabel(device)} ${res.second}") }
                    }
                }
                worker.isDaemon = true
                worker.name = "ChainItBtProbe"
                wave.add(worker)
            }
            for (worker in wave) worker.start()
            for (worker in wave) {
                if (winner.get() != null) break
                val remaining = deadline - System.currentTimeMillis()
                if (remaining <= 0L) break
                runCatching { worker.join(remaining) }
            }
        }

        val found = winner.get()
        if (found != null) return found

        // Nothing won. Any worker still dialling has nowhere to hand its socket, so it is told to
        // close it rather than leak an RFCOMM channel against a device nobody will ever use.
        abandoned.set(true)
        val late = winner.getAndSet(null)
        if (late != null) runCatching { late.second.close() }
        return null
    }

    @SuppressLint("MissingPermission")
    private fun btCallDevice(
        device: BluetoothDevice,
        method: String,
        pathAndQuery: String,
        body: ByteArray?,
        bodySource: BodySource?,
        key: String,
        readMs: Int,
        sink: BodySink?,
        onUploadProgress: ((Long, Long) -> Unit)?,
        onDownloadProgress: ((Long) -> Unit)?,
        connectBudgetMs: Int = BT_CONNECT_MS,
        extraHeaders: Map<String, String> = emptyMap(),
        preopened: BluetoothSocket? = null
    ): Outcome {
        val started = System.currentTimeMillis()
        var sock: BluetoothSocket? = null
        try {
            // A socket the caller already dialled (v3.0.1). Discovery now happens in parallel across
            // candidates, so the winner arrives here connected and must not be dialled a second time.
            if (preopened != null) sock = preopened
            if (sock == null) {
                // connect() can block for tens of seconds against a radio that is paired but asleep, so
                // the whole strategy chain runs on a worker with one deadline: the user gets an answer,
                // never a hang. Secure service record first, then the insecure variant, then explicit
                // channels - because a Windows-published record is exactly what the secure API often
                // refuses, and "no RFCOMM channel could be opened" used to be the end of the story.
                val connected = AtomicReference<BluetoothSocket?>(null)
                val dialError = AtomicReference<String?>(null)
                val dialer = Thread {
                    val attempts = ArrayList<String>()
                    for (entry in BluetoothRfcommTransport.rfcommStrategies(device)) {
                        if (System.currentTimeMillis() - started > connectBudgetMs) break
                        val candidate = entry.second()
                        if (candidate == null) {
                            attempts.add("${entry.first}: no socket")
                            continue
                        }
                        try {
                            candidate.connect()
                            connected.set(candidate)
                            return@Thread
                        } catch (t: Throwable) {
                            attempts.add("${entry.first}: ${t.javaClass.simpleName}")
                            runCatching { candidate.close() }
                        }
                    }
                    dialError.set(if (attempts.isEmpty()) "no strategy was tried" else attempts.last())
                }
                dialer.isDaemon = true
                dialer.name = "ChainItBtDial"
                dialer.start()
                dialer.join(connectBudgetMs.toLong())
                if (dialer.isAlive) {
                    runCatching { connected.get()?.close() }
                    return Outcome(problem = "${deviceLabel(device)} did not accept the Bluetooth link within ${connectBudgetMs / 1000} s")
                }
                sock = connected.get()
                if (sock == null) {
                    return Outcome(problem = "${deviceLabel(device)} refused ChainIt's Bluetooth service (${dialError.get() ?: "no channel answered"})")
                }
            }

            // The PC reads a fixed Content-Length, so the length must be known before dialling in.
            val payload = bodySource ?: fixedBody(body, "application/json")
            var payloadLength = -1L
            if (payload != null) {
                payloadLength = payload.length()
                if (payloadLength < 0) {
                    return Outcome(problem = "this file's size is unknown, so it cannot be sent over Bluetooth")
                }
            }

            val out = sock.outputStream
            val header = StringBuilder()
            header.append(method).append(' ').append(pathAndQuery).append(" HTTP/1.1\r\n")
            header.append("Host: chainit-bluetooth\r\n")
            header.append("X-ChainIt-Key: ").append(key).append("\r\n")
            header.append("Accept: */*\r\n")
            header.append("User-Agent: ").append(USER_AGENT).append("\r\n")
            if (payload != null) {
                header.append("Content-Type: ").append(payload.contentType()).append("\r\n")
                header.append("Content-Length: ").append(payloadLength).append("\r\n")
            }
            extraHeaders.forEach { (k, v) -> header.append(k).append(": ").append(v).append("\r\n") }
            header.append("Connection: close\r\n\r\n")
            out.write(header.toString().toByteArray(Charsets.UTF_8))
            if (payload != null) copyBody(payload, out, payloadLength, onUploadProgress)
            out.flush()

            val source = ByteSource(sock.inputStream, System.currentTimeMillis() + readMs)
            val statusLine = source.readLine()
                ?: return Outcome(problem = "${deviceLabel(device)} closed the Bluetooth link without answering")
            val status = parseStatus(statusLine)

            var contentLength = -1L
            var chunked = false
            val hdrs = HashMap<String, String>()
            while (true) {
                val line = source.readLine() ?: break
                if (line.isEmpty()) break
                val colon = line.indexOf(':')
                if (colon <= 0) continue
                val name = line.substring(0, colon).trim().lowercase()
                val value = line.substring(colon + 1).trim()
                hdrs[name] = value
                if (name == "content-length") {
                    val parsed = value.toLongOrNull()
                    if (parsed != null) contentLength = parsed
                }
                if (name == "transfer-encoding" && value.lowercase().contains("chunked")) chunked = true
            }

            val outcome = Outcome()
            outcome.status = status
            outcome.rttMs = System.currentTimeMillis() - started
            outcome.headers = hdrs

            if (status in 200..299 && sink != null) {
                val stream = sink.open()
                    ?: return Outcome(problem = "this phone cannot write that file to its own storage. Grant All-files access in ChainIt's setup list, then try again.")
                var wrote = 0L
                try {
                    stream.use {
                        wrote = readBody(source, it, contentLength, chunked, Long.MAX_VALUE) { seen, _ -> onDownloadProgress?.invoke(seen) }
                    }
                } catch (t: Throwable) {
                    return Outcome(problem = "the Bluetooth download stopped after ${humanSize(wrote)} (${t.javaClass.simpleName})")
                }
                if (contentLength >= 0 && wrote < contentLength) {
                    return Outcome(problem = "the Bluetooth link closed after ${humanSize(wrote)} of ${humanSize(contentLength)}")
                }
                return outcome
            }

            val memory = ByteArrayOutputStream()
            readBody(source, memory, contentLength, chunked, MAX_MEMORY_BODY, null)
            outcome.body = memory.toByteArray()
            if (status !in 200..299) {
                outcome.problem = describe(status, Transport.BLUETOOTH, String(outcome.body, Charsets.UTF_8))
            }
            return outcome
        } catch (t: Throwable) {
            return Outcome(problem = "the Bluetooth request to ${deviceLabel(device)} failed (${t.javaClass.simpleName})")
        } finally {
            runCatching { sock?.close() }
        }
    }

    private fun deviceLabel(device: BluetoothDevice): String =
        runCatching { device.name }.getOrNull() ?: runCatching { device.address }.getOrNull() ?: "the paired PC"

    private fun parseStatus(statusLine: String): Int {
        val parts = statusLine.split(' ')
        if (parts.size < 2) return 0
        return parts[1].toIntOrNull() ?: 0
    }

    /**
     * The response headers a ranged transfer depends on, lower-cased like every other header map here.
     * Only these are kept: a Wi-Fi reply can carry dozens, and none of the others change a decision.
     */
    private fun protocolHeaders(get: (String) -> String?): Map<String, String> {
        val out = HashMap<String, String>()
        for (name in arrayOf(
            "content-range", "content-length", "accept-ranges",
            "x-chainit-chunk-sha256", "x-chainit-file-sha256"
        )) {
            val v = get(name)
            if (v != null && v.isNotBlank()) out[name] = v.trim()
        }
        return out
    }

    /** Reads exactly one HTTP body: fixed length, chunked, or until the PC closes the link. */
    private fun readBody(
        source: ByteSource,
        out: OutputStream,
        contentLength: Long,
        chunked: Boolean,
        cap: Long,
        onProgress: ((Long, Long) -> Unit)?
    ): Long {
        if (chunked) {
            var total = 0L
            while (true) {
                val line = source.readLine() ?: break
                if (line.isEmpty()) continue
                val semi = line.indexOf(';')
                val sizeText = (if (semi >= 0) line.substring(0, semi) else line).trim()
                if (sizeText.isEmpty()) continue
                val size = try {
                    java.lang.Long.parseLong(sizeText, 16)
                } catch (_: Throwable) {
                    -1L
                }
                if (size <= 0L) break
                val room = if (cap - total < 0) 0L else (cap - total)
                val written = source.copyTo(out, size, room, onProgress)
                total += written
                source.readLine() // every chunk is followed by CRLF
                if (written < size) break
            }
            return total
        }
        return source.copyTo(out, contentLength, cap, onProgress)
    }

    /** Buffered byte source over a stream, so headers and body can be read without pushback support. */
    private class ByteSource(private val input: InputStream, private val deadlineMs: Long) {
        private var buf: ByteArray = ByteArray(0)
        private var len: Int = 0
        private var pos: Int = 0

        private fun fill(): Boolean {
            if (pos < len) return true
            if (System.currentTimeMillis() > deadlineMs) return false
            val tmp = ByteArray(32 * 1024)
            val r = runCatching { input.read(tmp) }.getOrDefault(-1)
            if (r <= 0) return false
            buf = tmp
            len = r
            pos = 0
            return true
        }

        /** One CRLF-terminated line, "" for a blank line, null at end of stream. */
        fun readLine(): String? {
            val out = ByteArrayOutputStream()
            while (true) {
                if (!fill()) return if (out.size() == 0) null else String(out.toByteArray(), Charsets.UTF_8)
                val b = buf[pos].toInt() and 0xFF
                pos++
                if (b == 13) {
                    if (fill() && (buf[pos].toInt() and 0xFF) == 10) pos++
                    break
                }
                if (b == 10) break
                out.write(b)
                if (out.size() > 64 * 1024) break
            }
            return String(out.toByteArray(), Charsets.UTF_8)
        }

        /**
         * Copies `want` bytes (`want < 0` = until end of stream) and never more than `cap`.
         * Returns how many bytes reached `out`.
         */
        fun copyTo(out: OutputStream, want: Long, cap: Long, onProgress: ((Long, Long) -> Unit)?): Long {
            var remaining = want
            var written = 0L
            while (true) {
                if (!fill()) break
                val available = (len - pos).toLong()
                val take = if (remaining < 0) available else minOf(available, remaining)
                if (take <= 0) break
                val room = cap - written
                if (room > 0) {
                    val store = if (take < room) take else room
                    out.write(buf, pos, store.toInt())
                    written += store
                    onProgress?.invoke(written, if (want >= 0) want else -1L)
                }
                pos += take.toInt()
                if (remaining >= 0) {
                    remaining -= take
                    if (remaining <= 0) break
                } else if (written >= cap) {
                    break // uncapped read hit the cap: stop rather than drain the link forever
                }
            }
            try {
                out.flush()
            } catch (_: Throwable) {
            }
            return written
        }
    }

    private fun enc(value: String): String =
        URLEncoder.encode(value, "UTF-8").replace("+", "%20")

    // ---------------------------------------------------------------------------------------------
    // Honest wording + formatting
    // ---------------------------------------------------------------------------------------------

    fun describe(status: Int, transport: Transport, body: String = ""): String = when (status) {
        in 200..299 -> when (transport) {
            Transport.LAN -> "PC answered over Wi-Fi"
            Transport.BLUETOOTH -> "PC answered over Bluetooth RFCOMM"
            Transport.NONE -> "No link"
        }
        401 -> "The PC rejected the Pairing Key. Make sure ChainIt shows the same key on the phone and on the PC."
        403 -> "Sibling Mode is off on the PC. Turn it on in the ChainIt window, then try again."
        404 -> if (body.contains("not found", true)) "The PC no longer has that file or folder — refresh the list." else "The PC does not serve that path."
        429 -> "The PC is cooling down after repeated key failures. Wait 30 seconds and try again."
        503 -> "The PC is not ready to serve that path yet (503). Try again in a moment."
        0 -> "No answer from the PC."
        else -> "The PC answered with HTTP $status."
    }

    /** Byte count formatted the way the Windows file manager formats it. */
    /**
     * "42.0 MB of 1.4 GB" - or just "42.0 MB" when the total is not known.
     *
     * A byte count on its own tells nobody whether a transfer is nearly finished or has barely
     * started. The total here comes from the PC's own listing, so it is a measured number; when the
     * PC did not report one, the fraction is left out rather than divided by zero or by a guess.
     */
    fun progressOf(bytes: Long, total: Long): String =
        if (total > 0L && bytes <= total) "${humanSize(bytes)} of ${humanSize(total)} (${(bytes * 100L) / total}%)"
        else humanSize(bytes)

    fun humanSize(bytes: Long): String {
        if (bytes < 0) return "—"
        if (bytes == 0L) return "0 B"
        val units = arrayOf("B", "KB", "MB", "GB", "TB")
        var value = bytes.toDouble()
        var u = 0
        while (value >= 1024.0 && u < units.size - 1) {
            value /= 1024.0
            u++
        }
        return if (u == 0) "$bytes B" else String.format(java.util.Locale.US, "%.1f %s", value, units[u])
    }

    /** `2026-11-16 14:05` — the same shape the native Windows list uses for its Modified column. */
    fun humanTime(ms: Long): String {
        if (ms <= 0L) return "—"
        return try {
            val fmt = java.text.SimpleDateFormat("yyyy-MM-dd HH:mm", java.util.Locale.US)
            fmt.format(java.util.Date(ms))
        } catch (_: Throwable) {
            "—"
        }
    }

    /** Virtual-path helpers: the PC root is `/`, children look like `/Desktop/photo.jpg`. */
    fun parentOf(path: String): String {
        val clean = path.replace('\\', '/')
        val cut = clean.lastIndexOf('/')
        if (cut <= 0) return "/"
        return clean.substring(0, cut)
    }

    fun joinPath(dir: String, name: String): String {
        val base = dir.replace('\\', '/')
        val trimmed = if (base.endsWith("/")) base else "$base/"
        return trimmed + name
    }

    /** Extension → accent colour, so a list of files reads at a glance like Explorer's icons do. */
    fun tintFor(item: Item): Int = when {
        item.isDirectory -> 0xFF10B981.toInt()
        item.ext in IMAGE_EXT -> 0xFF22D3EE.toInt()
        item.ext in DOC_EXT -> 0xFF3B82F6.toInt()
        item.ext in MEDIA_EXT -> 0xFFF472B6.toInt()
        item.ext in ARCHIVE_EXT -> 0xFFF59E0B.toInt()
        item.ext in CODE_EXT -> 0xFF6EE7B7.toInt()
        else -> 0xFF64748B.toInt()
    }

    private val IMAGE_EXT = setOf(".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".heic", ".svg")
    private val DOC_EXT = setOf(".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".txt", ".md", ".rtf", ".csv", ".odt")
    private val MEDIA_EXT = setOf(".mp3", ".wav", ".flac", ".m4a", ".aac", ".ogg", ".mp4", ".mkv", ".avi", ".mov", ".webm")
    private val ARCHIVE_EXT = setOf(".zip", ".rar", ".7z", ".tar", ".gz", ".iso", ".bz2")
    private val CODE_EXT = setOf(".kt", ".java", ".cpp", ".c", ".h", ".py", ".js", ".ts", ".tsx", ".json", ".xml", ".sh", ".ps1", ".html", ".css")

    fun isTextLike(item: Item): Boolean = item.ext in DOC_EXT || item.ext in CODE_EXT
    fun isImage(item: Item): Boolean = item.ext in IMAGE_EXT
}
