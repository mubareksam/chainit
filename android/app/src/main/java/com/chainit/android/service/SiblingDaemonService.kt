package com.chainit.android.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.app.AlarmManager
import android.os.PowerManager
import android.os.SystemClock
import android.net.Uri
import com.chainit.android.R
import com.chainit.android.net.BluetoothRfcommTransport
import com.chainit.android.net.DiscoveredPcInfo
import com.chainit.android.net.LocalLinkEndpoint
import com.chainit.android.net.PcVfsClient
import com.chainit.android.net.PhoneHttpAndWebDavServer
import com.chainit.android.net.UdpSiblingDiscovery
import com.chainit.android.ui.MainActivity
import com.chainit.android.vfs.AndroidStorageVfsProvider
import java.io.File

/**
 * Screen-off Sibling daemon: serves the phone VFS/WebDAV endpoint on every local link
 * (USB tethering, Wi-Fi LAN, hotspot, native Bluetooth RFCOMM) and keeps the process alive with a
 * low-importance foreground notification.
 *
 * Robustness rule: nothing here is allowed to take the process down. The foreground notification is
 * raised *first* (so Android can never kill us with ForegroundServiceDidNotStartInTimeException) and
 * every subsystem is started inside its own guard, with its state exposed to the UI.
 */
class SiblingDaemonService : Service() {

    companion object {
        const val CHANNEL_ID = "chainit_sibling_channel"
        const val NOTIFICATION_ID = 4918
        const val VFS_PORT = 49180
        const val DISCOVERY_PORT = 49179

        /** Doze heartbeat: re-arms listeners and renews the wake lock while the phone is locked. */
        const val ACTION_HEARTBEAT = "com.chainit.android.action.SIBLING_HEARTBEAT"
        private const val HEARTBEAT_MINUTES = 9L

        /**
         * Sends a file another app handed to ChainIt straight to the PC, with no screen (v3.0.0).
         *
         * This is the answer to "no need to open apps in order to share files". Sharing used to mean:
         * open ChainIt, open PC files, tap Send file here, pick a file, wait. Now any app's share sheet
         * can name ChainIt and the file goes - the activity that receives the intent is invisible and
         * finishes immediately, and the daemon does the work because it outlives the activity, the
         * screen turning off and the user walking away.
         */
        const val ACTION_SHARE_SEND = "com.chainit.android.action.SHARE_SEND"
        const val EXTRA_SHARE_URIS = "com.chainit.android.extra.SHARE_URIS"
        const val EXTRA_SHARE_NAMES = "com.chainit.android.extra.SHARE_NAMES"
        const val EXTRA_SHARE_DIR = "com.chainit.android.extra.SHARE_DIR"

        /** Where a headless share lands when the sender did not say. */
        const val SHARE_INBOX_DIR = "/ChainIt_Inbox"

        @Volatile
        private var shareInFlight: Int = 0

        @Volatile
        var lastShareSummary: String = ""
            private set

        /**
         * True when Android is allowed to ignore battery optimisation for us. A phone that stays
         * locked for hours is put into Doze, which suspends sockets - this is the single most
         * important switch for "still works in the morning".
         */
        fun isIgnoringBatteryOptimizations(ctx: Context): Boolean = runCatching {
            val pm = ctx.getSystemService(Context.POWER_SERVICE) as PowerManager
            pm.isIgnoringBatteryOptimizations(ctx.packageName)
        }.getOrDefault(false)

        fun batteryOptimizationIntent(ctx: Context): Intent =
            Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
                .setData(Uri.parse("package:" + ctx.packageName))

        @Volatile
        var isRunning: Boolean = false
            private set

        @Volatile
        private var activeServer: PhoneHttpAndWebDavServer? = null

        @Volatile
        private var activeDiscovery: UdpSiblingDiscovery? = null

        @Volatile
        private var activeBluetooth: BluetoothRfcommTransport? = null

        @Volatile
        var vfsReady: Boolean = false
            private set

        @Volatile
        var httpReady: Boolean = false
            private set

        @Volatile
        var discoveryReady: Boolean = false
            private set

        @Volatile
        var startupError: String? = null
            private set

        fun getLastVfsSummary(): String =
            activeServer?.lastActivitySummary ?: if (isRunning) "Idle — waiting for Windows request" else "Service stopped"

        fun getEndpoints(context: Context): List<LocalLinkEndpoint> =
            try {
                activeDiscovery?.enumerateEndpoints() ?: UdpSiblingDiscovery(context).enumerateEndpoints()
            } catch (_: Exception) {
                emptyList()
            }

        fun getDiscoveredPc(): DiscoveredPcInfo? = activeDiscovery?.lastDiscoveredPc

        fun isBluetoothListening(): Boolean = activeBluetooth?.isListeningRfcomm == true

        /** RFCOMM listener detail for the UI: secure vs insecure channel, and the last failure. */
        fun bluetoothListenMode(): String = activeBluetooth?.listenMode ?: "not started"

        fun bluetoothLastError(): String? = activeBluetooth?.lastError

        /**
         * The RFCOMM channel the phone's listener sits on, or 0 when the platform will not say.
         * Published to the PC so it can dial the channel directly instead of re-resolving SDP on
         * every request.
         */
        fun bluetoothChannel(): Int = activeBluetooth?.rfcommChannel ?: 0

        fun bluetoothSessions(): Long = activeBluetooth?.acceptedSessions ?: 0L

        fun openVfsSessions(): Int = activeServer?.openSessions ?: 0

        fun servedRequests(): Long = activeServer?.servedRequests ?: 0L

        fun heartbeatsSurvived(): Long = activeHeartbeats

        @Volatile
        var activeHeartbeats: Long = 0L
            private set

        fun getLastBluetoothPeer(): String? = activeBluetooth?.lastBtPeerName

        fun start(ctx: Context) {
            try {
                val intent = Intent(ctx, SiblingDaemonService::class.java)
                if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(intent) else ctx.startService(intent)
            } catch (t: Throwable) {
                startupError = "Service start blocked: ${t.javaClass.simpleName}"
            }
        }
    }

    private var vfs: AndroidStorageVfsProvider? = null
    private var httpServer: PhoneHttpAndWebDavServer? = null
    private var discovery: UdpSiblingDiscovery? = null
    private var btTransport: BluetoothRfcommTransport? = null

    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var multicastLock: WifiManager.MulticastLock? = null
    private var lockAcquiredMs: Long = 0L

    /** Renew 30 minutes before the 12 h ceiling so there is never an unlocked gap. */
    private val RENEW_AFTER_MS = 11L * 60 * 60 * 1000 + 30 * 60 * 1000

    override fun onCreate() {
        try {
            super.onCreate()
        } catch (_: Throwable) {
        }

        // 1. Raise the foreground notification before doing any work at all.
        var foregroundOk = false
        try {
            ensureChannel()
            val notification = buildForegroundNotification("Starting Sibling link…")
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID, notification, foregroundType())
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
            foregroundOk = true
        } catch (t: Throwable) {
            startupError = "Foreground notification refused: ${t.javaClass.simpleName} ${t.message}"
            // Fall back to a bare notification so the service can still run in the background.
            try {
                ensureChannel()
                startForeground(
                    NOTIFICATION_ID,
                    Notification.Builder(this, CHANNEL_ID)
                        .setContentTitle(getString(R.string.app_name))
                        .setSmallIcon(R.drawable.ic_stat_chainit)
                        .build()
                )
                foregroundOk = true
            } catch (_: Throwable) {
            }
        }

        // 2. Storage provider (never throws: falls back to the app-private dir).
        try {
            val provider = AndroidStorageVfsProvider()
            vfs = provider
            vfsReady = true
            runCatching { File(provider.storageRoot, "ChainIt_Inbox").mkdirs() }
        } catch (t: Throwable) {
            startupError = (startupError ?: "") + " Storage: ${t.javaClass.simpleName};"
            vfsReady = false
        }

        // 3. HTTP + WebDAV endpoint for Z:\ (binds on its own thread).
        val storage = vfs
        if (storage != null) {
            try {
                val server = PhoneHttpAndWebDavServer(applicationContext, storage, VFS_PORT)
                httpServer = server
                server.start()
                activeServer = server
                httpReady = true
            } catch (t: Throwable) {
                startupError = (startupError ?: "") + " VFS server: ${t.javaClass.simpleName};"
                httpReady = false
            }
        }

        // 4. UDP Sibling discovery (LAN / hotspot / USB broadcast).
        try {
            val d = UdpSiblingDiscovery(applicationContext, VFS_PORT, DISCOVERY_PORT)
            discovery = d
            d.start()
            activeDiscovery = d
            discoveryReady = true
        } catch (t: Throwable) {
            startupError = (startupError ?: "") + " Discovery: ${t.javaClass.simpleName};"
            discoveryReady = false
        }

        // 5. Native Bluetooth RFCOMM server (UUID c4a1b170-0001-4000-8000-00805f9b34fb).
        val server = httpServer
        if (server != null) {
            try {
                val bt = BluetoothRfcommTransport(applicationContext, server)
                btTransport = bt
                bt.start()
                activeBluetooth = bt
            } catch (t: Throwable) {
                startupError = (startupError ?: "") + " Bluetooth: ${t.javaClass.simpleName};"
            }
        }

        acquireScreenOffLocks()
        isRunning = true

        if (foregroundOk) {
            updateNotification()
        }
    }

    @Volatile
    var lastSelfCheckMs: Long = 0L
        private set

    /**
     * Re-arm everything a long lock screen can break: renew the wake lock before its hard ceiling
     * expires, restart the VFS server or the RFCOMM listener if either died, and re-schedule the
     * next heartbeat. Runs from [onStartCommand] on the Doze alarm and from the local watchdog, so
     * it must never throw.
     */
    private fun selfCheck() {
        lastSelfCheckMs = System.currentTimeMillis()
        try {
            renewWakeLock()
            if (!httpReady || activeServer == null) {
                val storage = vfs ?: AndroidStorageVfsProvider().also { vfs = it }
                runCatching {
                    val server = PhoneHttpAndWebDavServer(applicationContext, storage, VFS_PORT)
                    server.start()
                    httpServer = server
                    activeServer = server
                    httpReady = true
                }
            }
            val srv = httpServer
            if (srv != null && (activeBluetooth == null || !isBluetoothListening())) {
                runCatching {
                    btTransport?.stop()
                    val bt = BluetoothRfcommTransport(applicationContext, srv)
                    btTransport = bt
                    bt.start()
                    activeBluetooth = bt
                }
            }
            if (!discoveryReady || activeDiscovery == null) {
                runCatching {
                    val d = UdpSiblingDiscovery(applicationContext, VFS_PORT, DISCOVERY_PORT)
                    d.start()
                    discovery = d
                    activeDiscovery = d
                    discoveryReady = true
                }
            }
            runCatching { wifiLock?.takeIf { !it.isHeld }?.acquire() }
            updateNotification()
        } catch (_: Throwable) {
        }
    }

    /** The wake lock has a hard 12 h ceiling; renew it well before that so Doze cannot win. */
    private fun renewWakeLock() {
        try {
            val held = wakeLock?.isHeld == true
            if (held && System.currentTimeMillis() - lockAcquiredMs < RENEW_AFTER_MS) return
            runCatching { if (wakeLock?.isHeld == true) wakeLock?.release() }
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "ChainIt::SiblingScreenOffLock").apply {
                setReferenceCounted(false)
                acquire(12L * 60 * 60 * 1000)
            }
            lockAcquiredMs = System.currentTimeMillis()
        } catch (_: Throwable) {
        }
    }

    /**
     * Exact-while-idle alarm: the only scheduler Doze still honours. Cadence is 9 minutes because
     * that is the minimum Android allows for a repeating while-idle alarm.
     */
    private fun scheduleHeartbeat() {
        try {
            val am = getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
            val pi = PendingIntent.getForegroundService(
                this, 7,
                Intent(this, SiblingDaemonService::class.java).setAction(ACTION_HEARTBEAT),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            val triggerAt = SystemClock.elapsedRealtime() + HEARTBEAT_MINUTES * 60 * 1000
            try {
                am.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi)
            } catch (_: Throwable) {
                // No exact-alarm privilege: the inexact while-idle variant still keeps us alive.
                am.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi)
            }
        } catch (_: Throwable) {
        }
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        // Swiping ChainIt out of recents must not drop the link: come straight back.
        scheduleHeartbeat()
        try {
            val pi = PendingIntent.getForegroundService(
                this, 8,
                Intent(applicationContext, SiblingDaemonService::class.java),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            val am = getSystemService(Context.ALARM_SERVICE) as? AlarmManager
            am?.set(
                AlarmManager.ELAPSED_REALTIME,
                SystemClock.elapsedRealtime() + 1200,
                pi
            )
        } catch (_: Throwable) {
        }
        try {
            super.onTaskRemoved(rootIntent)
        } catch (_: Throwable) {
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_HEARTBEAT) {
            activeHeartbeats += 1
            selfCheck()
            scheduleHeartbeat()
            return START_STICKY
        }
        if (intent?.action == ACTION_SHARE_SEND) {
            // Raised before any work so Android cannot stop a foreground service that has not yet
            // announced itself, and so a share that takes two minutes is a share that is allowed to.
            try {
                if (!isForeground()) {
                    ensureChannel()
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        startForeground(NOTIFICATION_ID, buildForegroundNotification("Sending to the PC…"), foregroundType())
                    } else {
                        startForeground(NOTIFICATION_ID, buildForegroundNotification("Sending to the PC…"))
                    }
                }
            } catch (_: Throwable) {
            }
            selfCheck()
            val uris = intent.getParcelableArrayListExtra<Uri>(EXTRA_SHARE_URIS) ?: arrayListOf()
            val names = intent.getStringArrayListExtra(EXTRA_SHARE_NAMES) ?: arrayListOf()
            val dir = intent.getStringExtra(EXTRA_SHARE_DIR) ?: SHARE_INBOX_DIR
            if (uris.isEmpty()) {
                lastShareSummary = "Nothing to send - the sharing app did not hand over a file."
                return START_STICKY
            }
            startHeadlessShare(uris, names, dir)
            scheduleHeartbeat()
            return START_STICKY
        }
        // Guarantee we are foregrounded even if onCreate's notification path was delayed.
        try {
            if (!isForeground()) {
                ensureChannel()
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    startForeground(
                        NOTIFICATION_ID,
                        buildForegroundNotification("Sibling link active"),
                        foregroundType()
                    )
                } else {
                    startForeground(NOTIFICATION_ID, buildForegroundNotification("Sibling link active"))
                }
            }
        } catch (_: Throwable) {
        }
        selfCheck()
        scheduleHeartbeat()
        return START_STICKY
    }

    /**
     * `dataSync` foreground services are capped by Android 14 (roughly 6 h per 24 h) and then get
     * stopped - which is exactly the "worked, then my phone was locked too long and it died" bug.
     * `connectedDevice` has no such cap and is the correct type for a link that must survive the
     * night. Older platforms fall back gracefully.
     */
    private fun foregroundType(): Int {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return 0
        return try {
            if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
            else ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
        } catch (_: Throwable) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
        }
    }

    private fun isForeground(): Boolean {
        return try {
            val am = getSystemService(Context.ACTIVITY_SERVICE) as android.app.ActivityManager
            for (svc in am.getRunningServices(32)) {
                if (svc.service.className == SiblingDaemonService::class.java.name && svc.foreground) return true
            }
            false
        } catch (_: Throwable) {
            false
        }
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT < 26) return
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (nm.getNotificationChannel(CHANNEL_ID) != null) return
        val channel = NotificationChannel(
            CHANNEL_ID,
            "ChainIt Sibling Link",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "Keeps your phone storage mounted on Windows while the screen is off"
            setShowBadge(false)
            enableLights(false)
            enableVibration(false)
        }
        nm.createNotificationChannel(channel)
    }

    private fun updateNotification() {
        try {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            nm.notify(NOTIFICATION_ID, buildForegroundNotification(statusLine()))
        } catch (_: Throwable) {
        }
    }

    private fun statusLine(): String {
        val parts = mutableListOf<String>()
        if (httpReady) parts.add("Z:\\ ready")
        if (isBluetoothListening()) parts.add("Bluetooth live")
        if (getDiscoveredPc() != null) parts.add("PC: " + (getDiscoveredPc()?.pcName ?: ""))
        if (shareInFlight > 0) parts.add("sending $shareInFlight file(s)")
        if (activeHeartbeats > 0) parts.add("awake ${activeHeartbeats}x")
        if (parts.isEmpty()) parts.add("Waiting for Windows")
        return parts.joinToString(" • ")
    }

    private fun acquireScreenOffLocks() {
        renewWakeLock()

        try {
            val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
            val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                WifiManager.WIFI_MODE_FULL_LOW_LATENCY
            } else {
                @Suppress("DEPRECATION")
                WifiManager.WIFI_MODE_FULL_HIGH_PERF
            }
            wifiLock = wm.createWifiLock(mode, "ChainIt::SiblingWifiLock").apply {
                setReferenceCounted(false)
                acquire()
            }
            multicastLock = wm.createMulticastLock("ChainIt::SiblingUdpLock").apply {
                setReferenceCounted(false)
                acquire()
            }
        } catch (_: Throwable) {
        }
    }

    /**
     * Sends files another app shared to ChainIt straight to the PC, with no screen at all (v3.0.0).
     *
     * Everything about this is chosen so that "share" never means "open ChainIt":
     *  - it runs here, in the daemon, because the activity that received the intent is invisible and
     *    already finished by the time a large file is halfway over Bluetooth;
     *  - progress goes to the ongoing notification rather than to a dialog, because the user is
     *    probably back in the app they shared from and a modal would be an interruption they did not
     *    ask for;
     *  - each file is sent on its own and failures are reported per file. One unreadable URI must not
     *    silently take the rest of the batch down with it;
     *  - when there is no PC to send to, the notification says so in words. Dropping a share on the
     *    floor without a trace is the one outcome that would make this feature untrustworthy.
     */
    private fun startHeadlessShare(uris: ArrayList<Uri>, names: ArrayList<String>, dir: String) {
        shareInFlight = uris.size
        val total = uris.size
        Thread {
            val target = runCatching { PcVfsClient.resolveTarget(this, null) }.getOrNull()
            if (target == null || target.ip.isBlank()) {
                shareInFlight = 0
                lastShareSummary = "No PC to send to - nothing was sent."
                notifyShare("No PC reachable", "ChainIt could not find the PC, so ${total} file(s) were not sent. Open ChainIt once to pair them.")
                return@Thread
            }

            var sent = 0
            var failed = 0
            val failures = ArrayList<String>()

            for (index in 0 until uris.size) {
                val uri = uris[index]
                val name = if (index < names.size && names[index].isNotBlank()) {
                    names[index]
                } else {
                    "phone_share_${System.currentTimeMillis()}"
                }

                // The share grant belongs to the activity that is already gone; without a persistable
                // grant the URI can be unreadable by the time this thread reaches it.
                runCatching {
                    contentResolver.takePersistableUriPermission(
                        uri,
                        android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION
                    )
                }

                notifyShare(
                    "Sending ${index + 1} of $total to the PC",
                    "$name \u2192 ${target.label}$dir"
                )

                var lastPostMs = 0L
                val reply = runCatching {
                    PcVfsClient.uploadUri(this, target, uri, name, dir) { bytes, of ->
                        val now = System.currentTimeMillis()
                        if (now - lastPostMs > 400L) {
                            lastPostMs = now
                            val label = if (of > 0) {
                                "$name \u2014 ${PcVfsClient.progressOf(bytes, of)}"
                            } else {
                                "$name \u2014 ${PcVfsClient.humanSize(bytes)}"
                            }
                            notifyShare("Sending ${index + 1} of $total to the PC", label)
                        }
                    }
                }.getOrNull()

                if (reply != null && reply.ok) {
                    sent += 1
                } else {
                    failed += 1
                    failures.add(name + ": " + (reply?.message ?: "the file could not be read"))
                }
                shareInFlight = uris.size - index - 1
            }

            val summary = when {
                failed == 0 -> "Sent $sent file(s) to ${target.label}$dir"
                sent == 0 -> "Could not send any of $total file(s) to the PC"
                else -> "Sent $sent of $total file(s); $failed failed"
            }
            lastShareSummary = summary
            notifyShare(
                summary,
                if (failures.isEmpty()) "In $dir on the PC" else failures.joinToString(" \u00B7 ").take(160)
            )
            shareInFlight = 0
            runCatching { updateNotification() }
        }.start()
    }

    /**
     * Shows a headless share's progress on the ongoing notification.
     *
     * Falls back to the ordinary status line when this is not a foreground service yet: a notification
     * posted by a background service on Android 8+ can be dropped, and losing progress text is fine
     * while losing the send is not.
     */
    private fun notifyShare(title: String, detail: String) {
        try {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val openIntent = Intent(this, MainActivity::class.java)
            val pi = PendingIntent.getActivity(
                this, 0, openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            val n = Notification.Builder(this, CHANNEL_ID)
                .setContentTitle(title)
                .setContentText(detail)
                .setSmallIcon(R.drawable.ic_stat_chainit)
                .setColor(0xFF10B981.toInt())
                .setContentIntent(pi)
                .setOngoing(true)
                .setShowWhen(false)
                .setOnlyAlertOnce(true)
                .setCategory(Notification.CATEGORY_PROGRESS)
                .build()
            nm.notify(NOTIFICATION_ID, n)
        } catch (_: Throwable) {
        }
    }

    private fun buildForegroundNotification(text: String): Notification {
        val openIntent = Intent(this, MainActivity::class.java)
        val pi = PendingIntent.getActivity(
            this,
            0,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        return Notification.Builder(this, CHANNEL_ID)
            .setContentTitle(getString(R.string.app_name))
            .setContentText(text)
            .setSmallIcon(R.drawable.ic_stat_chainit)
            .setColor(0xFF10B981.toInt())
            .setContentIntent(pi)
            .setOngoing(true)
            .setShowWhen(false)
            .setCategory(Notification.CATEGORY_SERVICE)
            .build()
    }

    override fun onDestroy() {
        isRunning = false
        activeServer = null
        activeDiscovery = null
        activeBluetooth = null
        runCatching { btTransport?.stop() }
        runCatching { httpServer?.stop() }
        runCatching { discovery?.stop() }
        try {
            if (wakeLock?.isHeld == true) wakeLock?.release()
            if (wifiLock?.isHeld == true) wifiLock?.release()
            if (multicastLock?.isHeld == true) multicastLock?.release()
        } catch (_: Throwable) {
        }
        try {
            super.onDestroy()
        } catch (_: Throwable) {
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null
}
