package com.chainit.android.net

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothClass
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothServerSocket
import android.bluetooth.BluetoothSocket
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import java.io.ByteArrayOutputStream
import java.net.URLEncoder
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

/**
 * Pure Native Bluetooth RFCOMM Transport for ChainIt Sibling Mode.
 * Works 100% offline even when Wi-Fi, Hotspot, Mobile Data, and USB are ALL turned OFF!
 * - Server UUID (Phone): c4a1b170-0001-4000-8000-00805f9b34fb (serves Z:\ & File Manager to Windows PC)
 * - Server UUID (PC)   : c4a1b170-0002-4000-8000-00805f9b34fb (receives instant files pushed from Phone -> PC)
 *
 * v1.8.0 - "Bluetooth must work smoothly and fast". Four things used to stop it working, and
 * each is fixed here rather than papered over:
 *
 *  1. The listener *publishes an SDP record*, which on Android 12+ needs BLUETOOTH_ADVERTISE
 *     as well as BLUETOOTH_CONNECT. Only CONNECT was ever checked, so a phone that granted
 *     one and denied the other threw a SecurityException from listen*, published nothing, and
 *     the PC's SDP query could never resolve it. The failure is now named exactly.
 *  2. The phone -> PC push had a single way to connect (secure RFCOMM by service record). When
 *     that fails - the classic "read failed, socket might closed or timeout, read ret: -1" that
 *     a desktop-published record produces on many handsets - there was nothing else to try. It
 *     now walks secure -> insecure -> explicit channel, and only accepts an HTTP 200.
 *  3. Nothing told the PC which RFCOMM channel this phone is listening on, so the PC had to
 *     re-run an SDP query (or guess) on every dial. The resolved channel is now exposed and
 *     published in the UDP beacon and the ping reply, so the PC can dial it directly.
 *  4. The device that answered last is remembered and tried first, which is the difference
 *     between a push that takes one connect and one that walks every paired device.
 */
class BluetoothRfcommTransport(
    private val context: Context,
    private val httpServer: PhoneHttpAndWebDavServer
) {
    companion object {
        val CHAINIT_PHONE_UUID: UUID = UUID.fromString("c4a1b170-0001-4000-8000-00805f9b34fb")
        val CHAINIT_PC_UUID: UUID = UUID.fromString("c4a1b170-0002-4000-8000-00805f9b34fb")

        /** Highest RFCOMM channel the connect fallbacks will try. Android services sit low. */
        private const val MAX_FALLBACK_CHANNEL = 12

        private const val PREFS = "chainit_bluetooth"
        private const val KEY_LAST_PC = "lastPcAddress"

        /**
         * Ranks one paired device by whether it could plausibly be the PC (v3.0.1).
         *
         * 0 - the PC this phone has already spoken to. 1 - reports itself as a computer.
         * 2 - reports no usable device class, so it might be one. 3 - reports as audio, wearable,
         * phone, imaging, health or toy hardware.
         *
         * Shared by both dialling paths on purpose. The file browser and the share-to-PC push ranked
         * candidates independently, and the push path did not rank at all - it walked every paired
         * device in whatever order Android returned, which on a phone paired with earbuds, a watch and
         * a car kit means spending the whole budget on hardware that can never answer an RFCOMM
         * service. Two copies of this ordering would drift, and the drift would look like "Bluetooth
         * works from one screen and not the other".
         *
         * Tier 3 is dialled last, never skipped. Class-of-device is whatever the far end's radio driver
         * chose to publish, and a desktop with an unusual driver can report UNCATEGORIZED - so a hard
         * filter would turn a cosmetic metadata quirk into "Bluetooth cannot find my PC", a worse
         * failure than the slow walk this exists to fix.
         */
        @SuppressLint("MissingPermission")
        fun deviceTier(device: BluetoothDevice, knownPc: String?): Int {
            val addr = runCatching { device.address }.getOrNull()?.uppercase()
            if (knownPc != null && addr == knownPc) return 0
            val cls = runCatching { device.bluetoothClass }.getOrNull() ?: return 2
            return when (cls.majorDeviceClass) {
                BluetoothClass.Device.Major.COMPUTER -> 1
                BluetoothClass.Device.Major.AUDIO_VIDEO -> 3
                BluetoothClass.Device.Major.WEARABLE -> 3
                BluetoothClass.Device.Major.PHONE -> 3
                BluetoothClass.Device.Major.IMAGING -> 3
                BluetoothClass.Device.Major.HEALTH -> 3
                BluetoothClass.Device.Major.TOY -> 3
                // NETWORK and anything unrecognised stay plausible: a PC is likelier to misreport as
                // one of those than as a headset.
                else -> 2
            }
        }

        /** A short human reason for a device's class, for the failure sentence. */
        @SuppressLint("MissingPermission")
        fun tierReason(device: BluetoothDevice): String {
            val cls = runCatching { device.bluetoothClass }.getOrNull() ?: return "no device class reported"
            return when (cls.majorDeviceClass) {
                BluetoothClass.Device.Major.COMPUTER -> "a computer"
                BluetoothClass.Device.Major.AUDIO_VIDEO -> "audio/video hardware"
                BluetoothClass.Device.Major.WEARABLE -> "a wearable"
                BluetoothClass.Device.Major.PHONE -> "a phone"
                BluetoothClass.Device.Major.IMAGING -> "imaging hardware"
                BluetoothClass.Device.Major.HEALTH -> "health hardware"
                BluetoothClass.Device.Major.TOY -> "a toy or controller"
                else -> "device class ${cls.majorDeviceClass}"
            }
        }

        /**
         * Sorts a bonded set into dialling order: remembered PC, computers, unknowns, then the rest.
         * Stable within a tier, so the order is reproducible from one run to the next.
         */
        @SuppressLint("MissingPermission")
        fun orderedCandidates(bonded: Collection<BluetoothDevice>, knownPc: String?): List<BluetoothDevice> {
            val out = ArrayList<BluetoothDevice>()
            for (tier in 0..3) {
                for (device in bonded) {
                    if (deviceTier(device, knownPc) == tier) out.add(device)
                }
            }
            return out
        }

        /** True when the phone may *dial* another device (BLUETOOTH_CONNECT). */
        fun hasBluetoothPermission(context: Context): Boolean {
            return if (Build.VERSION.SDK_INT >= 31) {
                context.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED
            } else {
                // Below Android 12 the install-time BLUETOOTH/BLUETOOTH_ADMIN pair covers it.
                context.checkSelfPermission(Manifest.permission.BLUETOOTH) == PackageManager.PERMISSION_GRANTED ||
                    Build.VERSION.SDK_INT < 23
            }
        }

        /**
         * True when the phone may *publish* its RFCOMM service (BLUETOOTH_ADVERTISE on 12+).
         * `listenUsingRfcommWithServiceRecord` registers an SDP record, so without this the
         * listener cannot be found by the PC even though it is running.
         */
        fun hasBluetoothAdvertisePermission(context: Context): Boolean {
            return if (Build.VERSION.SDK_INT >= 31) {
                context.checkSelfPermission(Manifest.permission.BLUETOOTH_ADVERTISE) == PackageManager.PERMISSION_GRANTED
            } else {
                hasBluetoothPermission(context)
            }
        }

        /**
         * Names the missing permission instead of reporting a generic failure, because
         * "Bluetooth did not connect" is not something a user can act on. Null when all is well.
         */
        fun bluetoothPermissionProblem(context: Context): String? {
            if (Build.VERSION.SDK_INT < 31) return null
            val missing = ArrayList<String>()
            if (context.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED) {
                missing.add("Nearby devices (BLUETOOTH_CONNECT)")
            }
            if (context.checkSelfPermission(Manifest.permission.BLUETOOTH_ADVERTISE) != PackageManager.PERMISSION_GRANTED) {
                missing.add("advertise to nearby devices (BLUETOOTH_ADVERTISE)")
            }
            if (missing.isEmpty()) return null
            val joined = StringBuilder()
            for (i in missing.indices) {
                if (i > 0) joined.append(" and ")
                joined.append(missing[i])
            }
            return "Android withheld the Bluetooth permission to $joined. Grant it in Settings > Apps > ChainIt > Permissions, then reopen ChainIt."
        }

        @SuppressLint("MissingPermission")
        fun getLocalAdapter(context: Context): BluetoothAdapter? {
            val mgr = context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
            return mgr?.adapter
        }

        /** This phone's own Bluetooth address, so the PC never has to guess which paired device it is. */
        @SuppressLint("MissingPermission")
        fun localAddress(context: Context): String? {
            if (!hasBluetoothPermission(context)) return null
            val adapter = getLocalAdapter(context) ?: return null
            return runCatching { adapter.address }.getOrNull()
        }

        /**
         * Connects to `device`'s ChainIt PC service, trying every way Android offers.
         *
         * The order matters: the secure service-record dial is what normally works, the insecure
         * variant covers desktop stacks that do not negotiate authentication, and the explicit
         * channel dial is the recovery for records that resolve to a channel the secure API then
         * refuses. Returns a *connected* socket or null.
         */
        /**
         * Every way Android offers to reach a device's ChainIt PC service, best first.
         *
         * Shared by the file push and by [PcVfsClient]'s native PC browser, because both used to
         * fail the same way: one socket-creation call, and when it produced nothing the request was
         * reported as "no RFCOMM channel could be opened" with nothing else tried. Each entry is a
         * label plus a factory, so a caller can decide whether to connect inline or on its own
         * deadline-bounded worker and still report *which* strategy failed.
         */
        @SuppressLint("MissingPermission")
        fun rfcommStrategies(device: BluetoothDevice): List<Pair<String, () -> BluetoothSocket?>> {
            val strategies = ArrayList<Pair<String, () -> BluetoothSocket?>>()
            strategies.add(Pair("secure service record") {
                runCatching { device.createRfcommSocketToServiceRecord(CHAINIT_PC_UUID) }.getOrNull()
            })
            strategies.add(Pair("insecure service record") {
                runCatching { device.createInsecureRfcommSocketToServiceRecord(CHAINIT_PC_UUID) }.getOrNull()
            })
            // Reflection path: createRfcommSocket(int channel). Hidden but stable across releases,
            // and the only way to reach a desktop listener whose SDP record the secure API rejects.
            for (channel in 1..MAX_FALLBACK_CHANNEL) {
                strategies.add(Pair("channel $channel") {
                    runCatching {
                        val m = device.javaClass.getMethod("createRfcommSocket", Int::class.javaPrimitiveType)
                        m.invoke(device, channel) as? BluetoothSocket
                    }.getOrNull()
                })
            }
            return strategies
        }

        /**
         * Per-device and whole-walk ceilings, and wave width, for a share-to-PC push (v3.0.1).
         *
         * The numbers have to be read together. A per-device ceiling that is a large fraction of the
         * whole-walk ceiling silently caps coverage: 12 s of a 16 s walk reaches two devices out of
         * twenty-five, and the phone then reports "gave up across 25 paired devices" having dialled
         * two. Bounding each dial to a fraction of the walk and dialling several at once is what lets
         * the ceiling cover the candidate set rather than its first few entries.
         */
        private const val PUSH_CONNECT_MS = 6000
        private const val PUSH_WALK_BUDGET_MS = 20000
        private const val PUSH_PROBE_CONCURRENCY = 4

        /**
         * Dials one device through the strategy chain, under a deadline (v3.0.1).
         *
         * It had no deadline at all: `connect()` against a paired device that is asleep or out of range
         * blocks for as long as the radio likes, and with fourteen strategies per device across a
         * 25-device paired list the push path could block for minutes while the UI showed nothing. A
         * deadline turns that into an answer.
         */
        @SuppressLint("MissingPermission")
        private fun connectToPc(
            device: BluetoothDevice,
            attempts: MutableList<String>,
            budgetMs: Int = PUSH_CONNECT_MS
        ): BluetoothSocket? {
            val dialStarted = System.currentTimeMillis()
            for (entry in rfcommStrategies(device)) {
                if (System.currentTimeMillis() - dialStarted > budgetMs) {
                    attempts.add("ran out of time after ${budgetMs / 1000} s")
                    return null
                }
                val sock = entry.second()
                if (sock == null) {
                    attempts.add("${entry.first}: socket could not be created")
                    continue
                }
                try {
                    sock.connect()
                    return sock
                } catch (e: Exception) {
                    attempts.add("${entry.first}: ${e.message ?: e.javaClass.simpleName}")
                    runCatching { sock.close() }
                }
            }
            return null
        }

        /**
         * Remembers which PC actually answered, so the next Bluetooth request dials it first.
         *
         * Shared by the file push and by [PcVfsClient]: both used to walk the whole paired-device
         * list every time, paying one failed connect per wrong device before reaching the PC. The
         * address is learned either from a successful Bluetooth reply or from the X-ChainIt-Pc-Bt
         * header the PC puts on every response, so a single Wi-Fi request is enough to teach it.
         */
        fun rememberPcAddress(context: Context, address: String) {
            val normalized = address.trim().uppercase()
            if (normalized.isEmpty()) return
            runCatching {
                context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                    .edit().putString(KEY_LAST_PC, normalized).apply()
            }
        }

        fun rememberedPcAddress(context: Context): String? = runCatching {
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_LAST_PC, null)
        }.getOrNull()

        /**
         * Sends a file from Android Phone -> Paired Windows PC purely over Bluetooth RFCOMM
         * (zero Wi-Fi, zero Hotspot, zero USB needed!).
         */
        @SuppressLint("MissingPermission")
        fun sendUriOverBluetoothToPairedPc(
            context: Context,
            uri: Uri,
            fileName: String
        ): Pair<Boolean, String> {
            bluetoothPermissionProblem(context)?.let { return Pair(false, it) }
            if (!hasBluetoothPermission(context)) {
                return Pair(false, "Grant Bluetooth permission in ChainIt setup first.")
            }
            val adapter = getLocalAdapter(context)
                ?: return Pair(false, "Bluetooth hardware not available on this device.")
            if (!adapter.isEnabled) {
                return Pair(false, "Turn on Bluetooth first.")
            }

            val bonded = adapter.bondedDevices ?: emptySet()
            if (bonded.isEmpty()) {
                return Pair(false, "Pair your Android phone and Windows laptop once in Bluetooth Settings.")
            }

            // Determine exact byte length of the selected URI
            var byteLength = -1L
            context.contentResolver.query(uri, null, null, null, null)?.use { c ->
                val sizeIdx = c.getColumnIndex(OpenableColumns.SIZE)
                if (sizeIdx >= 0 && c.moveToFirst() && !c.isNull(sizeIdx)) {
                    byteLength = c.getLong(sizeIdx)
                }
            }
            val bufferedBytes: ByteArray? = if (byteLength < 0) {
                val baos = ByteArrayOutputStream()
                context.contentResolver.openInputStream(uri)?.use { it.copyTo(baos) }
                val arr = baos.toByteArray()
                byteLength = arr.size.toLong()
                arr
            } else {
                null
            }

            try {
                adapter.cancelDiscovery()
            } catch (_: Exception) {
            }

            /* v3.0.1: dial in the order a PC could actually answer in.
             *
             * This walk used to take `bonded` in whatever order Android returned it and call
             * `connectToPc` on each with no deadline, so on a phone paired with 25 devices the push
             * spent its time on earbuds, a watch and a car kit - none of which can answer an RFCOMM
             * service - and could block for minutes doing it. Candidates are now ranked by device
             * class (remembered PC, computers, unknown, then audio/wearable/phone hardware) and each
             * dial is bounded, with the whole walk bounded too.
             */
            val last = rememberedPcAddress(context)
            val ordered = orderedCandidates(bonded, last)

            val attempts = ArrayList<String>()
            val walkStarted = System.currentTimeMillis()
            val dialled = AtomicInteger(0)
            val triedAddresses = HashSet<String>()
            val waveLock = Object()

            /* Concurrent waves, not a serial walk (v3.0.1).
             *
             * The push path had the same defect as the browser path, in a worse form: it walked the
             * paired list one device at a time with no deadline on any single dial, so a phone paired
             * with 25 devices could block for minutes on earbuds and a car kit while the share sheet
             * showed nothing. Now each dial is bounded, four run at once, and the whole walk has a
             * ceiling - so the ceiling covers the candidate list instead of its first two entries.
             *
             * Devices that accept a connection are still tried one after another, in order: a headset
             * will happily accept RFCOMM on some channel and then fail the HTTP exchange, and the old
             * behaviour of moving on to the next candidate is worth keeping.
             */
            var pushed: Pair<Boolean, String>? = null
            var index = 0
            while (index < ordered.size && pushed == null) {
                val left = PUSH_WALK_BUDGET_MS - (System.currentTimeMillis() - walkStarted).toInt()
                if (left < 800) {
                    synchronized(attempts) {
                        attempts.add(
                            "reached the ${PUSH_WALK_BUDGET_MS / 1000} s ceiling after " +
                                "${dialled.get()} device(s)"
                        )
                    }
                    break
                }
                val budget = if (left < PUSH_CONNECT_MS) left else PUSH_CONNECT_MS

                val wave = ArrayList<Pair<BluetoothDevice, BluetoothSocket>>()
                val workers = ArrayList<Thread>()
                while (index < ordered.size && workers.size < PUSH_PROBE_CONCURRENCY) {
                    val device = ordered[index]
                    index += 1
                    val address = try { device.address } catch (_: Exception) { "" }
                    if (address.isNotEmpty() && !triedAddresses.add(address)) continue
                    val worker = Thread {
                        dialled.incrementAndGet()
                        val local = ArrayList<String>()
                        val sock = connectToPc(device, local, budget)
                        synchronized(attempts) { attempts.addAll(local) }
                        if (sock != null) synchronized(waveLock) { wave.add(Pair(device, sock)) }
                    }
                    worker.isDaemon = true
                    worker.name = "ChainItBtPushProbe"
                    workers.add(worker)
                }
                if (workers.isEmpty()) continue
                for (worker in workers) worker.start()
                for (worker in workers) {
                    val remaining = PUSH_WALK_BUDGET_MS - (System.currentTimeMillis() - walkStarted).toInt()
                    if (remaining <= 0) break
                    runCatching { worker.join(remaining.toLong()) }
                }

                val connected = synchronized(waveLock) { ArrayList(wave) }
                for (candidate in connected) {
                    val device = candidate.first
                    val sock = candidate.second
                    val devLabel = try { device.name ?: device.address } catch (_: Exception) { "Windows PC" }
                    try {
                        val encodedName = URLEncoder.encode(fileName, "UTF-8").replace("+", "%20")
                        val hdr = buildString {
                            append("POST /api/vfs/pc/upload?dir=%2FDesktop&filename=$encodedName HTTP/1.1\r\n")
                            append("Host: bluetooth-pc\r\n")
                            append("X-ChainIt-Transport: bluetooth-rfcomm\r\n")
                            append("Content-Type: application/octet-stream\r\n")
                            append("Content-Length: $byteLength\r\n")
                            append("Connection: close\r\n")
                            append("\r\n")
                        }
                        val out = sock.outputStream
                        out.write(hdr.toByteArray(Charsets.UTF_8))
                        if (bufferedBytes != null) {
                            out.write(bufferedBytes)
                        } else {
                            context.contentResolver.openInputStream(uri)?.use { input ->
                                val buf = ByteArray(64 * 1024)
                                var rem = byteLength
                                while (rem > 0) {
                                    val r = input.read(buf, 0, minOf(buf.size.toLong(), rem).toInt())
                                    if (r <= 0) break
                                    out.write(buf, 0, r)
                                    rem -= r
                                }
                            }
                        }
                        out.flush()

                        // Wait for the PC's HTTP status line. Reading once and searching for the
                        // substring "200" is not a check: a body containing "200" anywhere, or a
                        // status line split across two reads, both produced a wrong verdict.
                        val respBuf = ByteArray(1024)
                        var got = 0
                        val deadline = System.currentTimeMillis() + 20_000L
                        while (got < respBuf.size && System.currentTimeMillis() < deadline) {
                            val n = sock.inputStream.read(respBuf, got, respBuf.size - got)
                            if (n <= 0) break
                            got += n
                            val head = String(respBuf, 0, got, Charsets.UTF_8)
                            if (head.contains("\r\n\r\n") || head.contains("\n\n")) break
                        }
                        val respText = String(respBuf, 0, got, Charsets.UTF_8)
                        val statusLine = respText.substringBefore("\r\n").substringBefore("\n")
                        if (statusLine.contains(" 200 ") || statusLine.contains(" 201 ")) {
                            rememberPcAddress(context, device.address)
                            pushed = Pair(true, "Sent $fileName over Bluetooth to $devLabel (C:\\Desktop)")
                            break
                        }
                        synchronized(attempts) { attempts.add("$devLabel answered \"$statusLine\"") }
                        if (statusLine.contains(" 401 ") || statusLine.contains(" 403 ")) {
                            pushed = Pair(
                                false,
                                "$devLabel rejected the push ($statusLine). The sibling key on the PC does not match the phone - open the Link tab on both and check it."
                            )
                            break
                        }
                    } catch (e: Exception) {
                        synchronized(attempts) { attempts.add("$devLabel: ${e.message ?: e.javaClass.simpleName}") }
                    } finally {
                        try {
                            sock.close()
                        } catch (_: Exception) {
                        }
                    }
                    if (pushed != null) break
                }

                // Anything that connected but was not reached before a verdict: close it. A leaked
                // RFCOMM channel against a headset is exactly the kind of thing that makes the next
                // attempt fail in a way nobody can explain.
                for (candidate in synchronized(waveLock) { ArrayList(wave) }) {
                    runCatching { candidate.second.close() }
                }
            }

            val done = pushed
            if (done != null) return done

            val why = if (attempts.isEmpty()) "no paired device was reachable" else attempts.last()
            // Say how much of the paired list was actually dialled. "No PC answered" over a list of 25
            // reads as 25 attempts, and if only three were dialled the user is left checking their PC
            // when the real answer is that the other 22 are headsets.
            val implausible = ordered.count { deviceTier(it, last) == 3 }
            val skippedNote = if (implausible > 0) {
                " $implausible of them report as audio, wearable or phone hardware and were dialled last."
            } else {
                ""
            }
            // When nothing paired could be a PC, the fix is in Windows' Bluetooth settings and not in
            // ChainIt - and no amount of checking the Link tab will reveal that unless it is said.
            val plausible = ordered.count { deviceTier(it, last) <= 1 }
            val pairingHint = if (plausible == 0 && last == null) {
                " None of them reports itself as a computer and no PC has ever answered, so the PC is " +
                    "probably not paired with this phone yet: on the PC, Settings > Bluetooth & devices > " +
                    "Add device, pair this phone, then keep ChainIt open there."
            } else {
                ""
            }
            return Pair(
                false,
                "No paired Windows PC running ChainIt-Windows.exe answered over Bluetooth - dialled " +
                    "${dialled.get()} of ${ordered.size} paired device(s).$skippedNote Last attempt: $why." +
                    "$pairingHint Otherwise, on the PC, check the Link tab says the Bluetooth receiver " +
                    "is published."
            )
        }
    }

    private val pool = Executors.newCachedThreadPool()

    @Volatile
    private var running = false

    @Volatile
    var isListeningRfcomm: Boolean = false
        private set

    @Volatile
    var lastBtPeerName: String? = null
        private set

    private var serverSocket: BluetoothServerSocket? = null

    /**
     * How the listen socket was obtained, so the Windows side and the UI can explain a failure
     * instead of showing a link that is "connected" but serves nothing.
     */
    @Volatile
    var listenMode: String = "idle"
        private set

    @Volatile
    var lastError: String? = null
        private set

    @Volatile
    var acceptedSessions: Long = 0L
        private set

    /**
     * The RFCOMM channel this phone's listener actually sits on, or 0 when the platform will
     * not say. Published to the PC so it can dial the channel directly instead of re-running an
     * SDP query on every request - the single biggest latency in the Bluetooth path.
     */
    @Volatile
    var rfcommChannel: Int = 0
        private set

    /** Reads the channel out of a BluetoothServerSocket. Best effort: 0 when hidden away. */
    private fun resolveServerChannel(ss: BluetoothServerSocket): Int {
        runCatching {
            val m = ss.javaClass.getDeclaredMethod("getChannel")
            m.isAccessible = true
            val v = m.invoke(ss)
            if (v is Int && v > 0) return v
        }
        runCatching {
            val f = ss.javaClass.getDeclaredField("mChannel")
            f.isAccessible = true
            val v = f.get(ss)
            if (v is Int && v > 0) return v
        }
        return 0
    }

    /**
     * Publishes the ChainIt VFS over RFCOMM and keeps it published.
     *
     * Two things make Bluetooth behave like a LAN link rather than a one-shot file push:
     *  1. the accepted socket is handed to [PhoneHttpAndWebDavServer.handleStreamSession] as a
     *     *keep-alive* session, so Windows dials the radio once and then serves a whole Explorer
     *     session (PROPFIND, GET ranges, PUT, MKCOL, MOVE, DELETE) over that single link;
     *  2. the listener is re-armed forever - secure channel first, then the insecure channel that
     *     many stacks require - and a watchdog restarts it if `accept()` ever dies, if Bluetooth is
     *     toggled off/on, or if the phone has been locked for hours.
     *
     * Both listen variants register an SDP record, so both need BLUETOOTH_ADVERTISE on Android
     * 12+. When it is missing the reason is reported verbatim rather than as "could not open an
     * RFCOMM channel", because that message tells a user nothing they can fix.
     */
    @SuppressLint("MissingPermission")
    fun start() {
        if (running) return
        running = true
        Thread {
            while (running) {
                try {
                    val permissionProblem = bluetoothPermissionProblem(context)
                    if (permissionProblem != null) {
                        isListeningRfcomm = false
                        listenMode = "blocked: permission"
                        lastError = permissionProblem
                        Thread.sleep(2500L)
                        continue
                    }
                    val adapter = getLocalAdapter(context)
                    if (adapter == null) {
                        isListeningRfcomm = false
                        listenMode = "blocked: no adapter"
                        lastError = "This device has no Bluetooth adapter."
                        Thread.sleep(2500L)
                        continue
                    }
                    if (!adapter.isEnabled) {
                        isListeningRfcomm = false
                        listenMode = "blocked: radio off"
                        lastError = "Bluetooth radio is off. Turn it on and ChainIt re-publishes itself automatically."
                        Thread.sleep(2500L)
                        continue
                    }

                    // Secure (authenticated + encrypted) first; fall back to the insecure channel,
                    // which is what a lot of desktop stacks actually negotiate against.
                    var ss: BluetoothServerSocket? = null
                    var mode = "secure"
                    var secureError: String? = null
                    try {
                        ss = adapter.listenUsingRfcommWithServiceRecord("ChainItSibling", CHAINIT_PHONE_UUID)
                    } catch (e: Exception) {
                        secureError = e.message ?: e.javaClass.simpleName
                        try {
                            ss = adapter.listenUsingInsecureRfcommWithServiceRecord("ChainItSibling", CHAINIT_PHONE_UUID)
                            mode = "insecure"
                        } catch (e2: Exception) {
                            val second = e2.message ?: e2.javaClass.simpleName
                            val hint = if (second.contains("Permission", ignoreCase = true) ||
                                secureError?.contains("Permission", ignoreCase = true) == true
                            ) {
                                " Android withheld the advertise permission, so no SDP record could be published."
                            } else if (second.contains("in use", ignoreCase = true) ||
                                second.contains("Address already", ignoreCase = true)
                            ) {
                                " Another ChainIt listener already holds the channel; the older instance is still running."
                            } else {
                                ""
                            }
                            lastError = "Could not open an RFCOMM channel: secure=$secureError, insecure=$second.$hint"
                        }
                    }
                    if (ss == null) {
                        isListeningRfcomm = false
                        listenMode = "failed"
                        Thread.sleep(2500L)
                        continue
                    }

                    serverSocket = ss
                    isListeningRfcomm = true
                    listenMode = mode
                    lastError = null
                    rfcommChannel = resolveServerChannel(ss)

                    while (running) {
                        val client = ss.accept()
                        acceptedSessions += 1
                        // Discovery competes with an RFCOMM link for the radio; stopping it for the
                        // duration of a session is what keeps a transfer from stalling.
                        runCatching { adapter.cancelDiscovery() }
                        try {
                            lastBtPeerName = client.remoteDevice?.name ?: client.remoteDevice?.address
                        } catch (_: Exception) {
                        }
                        pool.execute {
                            client.use { btSock ->
                                try {
                                    httpServer.handleStreamSession(
                                        btSock.inputStream,
                                        btSock.outputStream,
                                        viaBluetooth = true,
                                        closeable = btSock
                                    )
                                } catch (_: Exception) {
                                }
                            }
                        }
                    }
                } catch (_: InterruptedException) {
                    break
                } catch (e: Exception) {
                    // accept() throws when the radio is toggled, when a peer drops mid-dial, or when
                    // Doze finally suspends us. Never give up: re-arm and keep listening.
                    isListeningRfcomm = false
                    listenMode = "re-arming"
                    rfcommChannel = 0
                    lastError = e.message ?: e.javaClass.simpleName
                    try {
                        serverSocket?.close()
                    } catch (_: Exception) {
                    }
                    serverSocket = null
                    try {
                        Thread.sleep(2500L)
                    } catch (_: InterruptedException) {
                        break
                    }
                }
            }
        }.apply { isDaemon = true; name = "ChainItRfcommListener"; start() }

        // Watchdog: if the listener is supposed to be up but is not, force a re-arm.
        Thread {
            while (running) {
                try {
                    Thread.sleep(20_000L)
                    if (running && !isListeningRfcomm) {
                        try {
                            serverSocket?.close()
                        } catch (_: Exception) {
                        }
                        serverSocket = null
                    }
                } catch (_: InterruptedException) {
                    return@Thread
                } catch (_: Throwable) {
                }
            }
        }.apply { isDaemon = true; name = "ChainItRfcommWatchdog"; start() }
    }

    fun stop() {
        running = false
        isListeningRfcomm = false
        listenMode = "stopped"
        rfcommChannel = 0
        try {
            serverSocket?.close()
        } catch (_: Exception) {
        }
        serverSocket = null
    }
}
