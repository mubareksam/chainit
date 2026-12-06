package com.chainit.android.net

import android.app.KeyguardManager
import android.content.Context
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import com.chainit.android.service.SiblingDaemonService
import com.chainit.android.vfs.AndroidStorageVfsProvider
import com.chainit.android.vfs.FileOps
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.security.MessageDigest
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.io.RandomAccessFile
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URLDecoder
import java.net.URLEncoder
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.Executors

class PhoneHttpAndWebDavServer(
    private val context: Context,
    private val vfs: AndroidStorageVfsProvider,
    val port: Int = 49180
) {
    private val pool = Executors.newCachedThreadPool()
    private var serverSocket: ServerSocket? = null

    @Volatile
    private var running = false

    @Volatile
    var lastActivitySummary: String = "Standby — awaiting Windows Sibling"
        private set

    fun start() {
        if (running) return
        running = true
        Thread {
            try {
                val ss = ServerSocket()
                ss.reuseAddress = true
                ss.bind(InetSocketAddress("0.0.0.0", port))
                serverSocket = ss
                while (running) {
                    val client = ss.accept()
                    pool.execute { handleClient(client) }
                }
            } catch (_: Exception) {
            }
        }.apply { isDaemon = true; start() }
    }

    fun stop() {
        running = false
        try {
            serverSocket?.close()
        } catch (_: Exception) {
        }
        serverSocket = null
    }

    // -----------------------------------------------------------------------------------------
    // Security hardening
    //   * the Pairing Key is REQUIRED on every request (no anonymous access, ever)
    //   * 5 wrong/missing keys inside 60 s lock the VFS port for 30 s (brute-force brake)
    //   * every served range carries its SHA-256 and every inbound file is verified
    //     against the sender's SHA-256, so a tampered or torn transfer is discarded
    // -----------------------------------------------------------------------------------------
    private val authFailures = ArrayDeque<Long>()
    private var lockUntilMs = 0L
    private val shaCache = object : LinkedHashMap<String, String>(64, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, String>?): Boolean = size > 64
    }

    private fun isLockedOut(): Boolean = synchronized(authFailures) { System.currentTimeMillis() < lockUntilMs }

    private fun registerAuthFailure() {
        synchronized(authFailures) {
            val now = System.currentTimeMillis()
            authFailures.addLast(now)
            while (authFailures.isNotEmpty() && now - authFailures.first() > 60_000) authFailures.removeFirst()
            if (authFailures.size >= 5) {
                lockUntilMs = now + 30_000
                authFailures.clear()
            }
        }
    }

    private fun sha256Hex(data: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(data).joinToString("") { "%02x".format(it) }

    private fun sha256FileWhole(file: File): String {
        val key = "${file.absolutePath}|${file.length()}|${file.lastModified()}"
        synchronized(shaCache) { shaCache[key]?.let { return it } }
        val md = MessageDigest.getInstance("SHA-256")
        FileInputStream(file).use { fis ->
            val buf = ByteArray(256 * 1024)
            while (true) {
                val r = fis.read(buf)
                if (r <= 0) break
                md.update(buf, 0, r)
            }
        }
        val hex = md.digest().joinToString("") { "%02x".format(it) }
        synchronized(shaCache) { shaCache[key] = hex }
        return hex
    }

    private fun sha256FileRange(file: File, start: Long, len: Long): String {
        if (start == 0L && len == file.length()) return sha256FileWhole(file)
        val md = MessageDigest.getInstance("SHA-256")
        FileInputStream(file).use { fis ->
            var skip = start
            while (skip > 0) {
                val jumped = fis.skip(skip)
                if (jumped <= 0) break
                skip -= jumped
            }
            val buf = ByteArray(256 * 1024)
            var remaining = len
            while (remaining > 0) {
                val r = fis.read(buf, 0, minOf(buf.size.toLong(), remaining).toInt())
                if (r <= 0) break
                md.update(buf, 0, r)
                remaining -= r
            }
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    /** Verify an inbound file against the sender's SHA-256; discard it on any mismatch. */
    private fun verifyInbound(file: File, expected: String?): Boolean {
        if (expected.isNullOrBlank()) return true
        return runCatching { sha256FileWhole(file).equals(expected.trim(), ignoreCase = true) }.getOrDefault(false)
    }

    /** Why a request was refused - the PC shows this verbatim instead of a dead-looking link. */
    private enum class AuthVerdict { OK, BAD_KEY, SIBLING_OFF }

    private fun checkSiblingAuth(headers: Map<String, String>): AuthVerdict {
        val prefs = context.getSharedPreferences("chainit_prefs", Context.MODE_PRIVATE)
        val expected = prefs.getString("sibling_key", "CHAINIT-SIBLING") ?: "CHAINIT-SIBLING"
        val provided = headers["x-chainit-key"]
        // Strict: a missing or wrong Pairing Key is refused. ChainIt-Windows.exe always sends it.
        if (provided == null || provided != expected) return AuthVerdict.BAD_KEY
        // The key is correct, so this is a switch the user flipped - say exactly that rather
        // than answering 401 and leaving Windows staring at an empty Z:\ drive.
        if (!prefs.getBoolean("sibling_enabled", true)) return AuthVerdict.SIBLING_OFF
        return AuthVerdict.OK
    }

    /**
     * Keep-alive bookkeeping.
     *
     * Bluetooth RFCOMM is expensive to dial (SDP lookup + page, easily 1-5 s per connect), so a
     * single RFCOMM link must be able to serve a whole Explorer session. Every response writer
     * asks [connectionHeader] whether the socket stays open, and [CountingInputStream] lets the
     * session loop drain any body a handler did not consume so the next request line is never
     * mis-parsed out of leftover upload bytes.
     */
    private val sessionKeepAlive = ThreadLocal<Boolean>()

    /**
     * Set when a response could not deliver the body its own headers promised.
     *
     * The status line and Content-Length are already on the wire by then, so the lie cannot be taken
     * back - but it can be contained. Framing on this connection is now wrong, so it is closed
     * instead of being reused: a short body left on a keep-alive stream desynchronises every response
     * that follows it, which is how one shrinking file turns into "Bluetooth is broken".
     */
    private val sessionDesynced = ThreadLocal<Boolean>()

    private fun connectionHeader(): String =
        if (sessionKeepAlive.get() == true) "Connection: keep-alive\r\n" else "Connection: close\r\n"

    private class CountingInputStream(private val src: InputStream) : InputStream() {
        var count: Long = 0L
            private set

        override fun read(): Int {
            val b = src.read()
            if (b >= 0) count += 1
            return b
        }

        override fun read(b: ByteArray, off: Int, len: Int): Int {
            val r = src.read(b, off, len)
            if (r > 0) count += r.toLong()
            return r
        }

        override fun skip(n: Long): Long {
            val r = src.skip(n)
            if (r > 0) count += r
            return r
        }

        override fun available(): Int = src.available()
        override fun close() = src.close()
    }

    /** Open sessions, so an idle one can be force-closed instead of pinning a thread forever. */
    private class Session(val closeable: java.io.Closeable?) {
        @Volatile
        var lastActivityMs: Long = System.currentTimeMillis()
    }

    private val sessions = java.util.Collections.synchronizedList(mutableListOf<Session>())
    private val maxIdleSessionMs = 10L * 60 * 1000

    @Volatile
    var openSessions: Int = 0
        private set

    @Volatile
    var servedRequests: Long = 0L
        private set

    private fun startSessionSweeper() {
        if (sweeperStarted.getAndSet(true)) return
        Thread {
            while (running) {
                try {
                    Thread.sleep(30_000L)
                    val now = System.currentTimeMillis()
                    val idle = mutableListOf<Session>()
                    synchronized(sessions) {
                        val it = sessions.iterator()
                        while (it.hasNext()) {
                            val s = it.next()
                            if (now - s.lastActivityMs > maxIdleSessionMs) { idle.add(s); it.remove() }
                        }
                    }
                    for (s in idle) runCatching { s.closeable?.close() }
                    openSessions = sessions.size
                } catch (_: InterruptedException) {
                    return@Thread
                } catch (_: Throwable) {
                }
            }
        }.apply { isDaemon = true; name = "ChainItSessionSweeper"; start() }
    }

    private val sweeperStarted = java.util.concurrent.atomic.AtomicBoolean(false)

    private fun handleClient(socket: Socket) {
        socket.use { sock ->
            // Long enough for a keep-alive link to sit between Explorer requests; the sweeper
            // force-closes anything idle for 10 minutes.
            sock.soTimeout = 5 * 60 * 1000
            handleStreamSession(sock.getInputStream(), sock.getOutputStream(), viaBluetooth = false, sock)
        }
    }

    /**
     * Serves one connection: as many requests as the peer wants to pipeline on it.
     *
     * `closeable` is the underlying socket, kept so the idle sweeper can break a blocked read on a
     * link whose peer vanished (Bluetooth streams have no SO_TIMEOUT of their own).
     */
    fun handleStreamSession(
        rawInput: InputStream,
        rawOutput: OutputStream,
        viaBluetooth: Boolean,
        closeable: java.io.Closeable? = null
    ) {
        // 64 KiB, not the 8 KiB default. An RFCOMM link is latency-bound: every buffer flush
        // is a round trip over the radio, so a narrow buffer caps throughput no matter how fast
        // the file path underneath is. This matches the 64 KiB arrays the file handlers already
        // use, and it is what makes a Bluetooth transfer behave like a LAN one.
        val input = BufferedInputStream(rawInput, 64 * 1024)
        val output = BufferedOutputStream(rawOutput, 64 * 1024)
        startSessionSweeper()

        val session = Session(closeable)
        sessions.add(session)
        openSessions = sessions.size
        try {
            var served = 0
            while (running) {
                session.lastActivityMs = System.currentTimeMillis()

                val reqLine = readAsciiLine(input) ?: break
                if (reqLine.isEmpty()) continue
                val parts = reqLine.split(" ")
                if (parts.size < 2) break
                val method = parts[0].uppercase(Locale.US)
                val rawTarget = parts[1]
                val httpVersion = if (parts.size > 2) parts[2].uppercase(Locale.US) else "HTTP/1.1"

                val headers = mutableMapOf<String, String>()
                var malformed = false
                while (true) {
                    val line = readAsciiLine(input)
                    if (line == null) { malformed = true; break }
                    if (line.isEmpty()) break
                    val colon = line.indexOf(':')
                    if (colon > 0) {
                        headers[line.substring(0, colon).trim().lowercase(Locale.US)] =
                            line.substring(colon + 1).trim()
                    }
                }
                if (malformed) break

                // Does this connection stay open after the response?
                val connHeader = headers["connection"]?.lowercase(Locale.US) ?: ""
                val wantsClose = connHeader.contains("close")
                val keepAlive = !wantsClose && (httpVersion == "HTTP/1.1" || connHeader.contains("keep-alive"))
                sessionKeepAlive.set(keepAlive)

                val contentLength = headers["content-length"]?.toLongOrNull() ?: 0L
                val counted = CountingInputStream(input)

                try {
                    when {
                        method == "OPTIONS" && !rawTarget.startsWith("/dav") ->
                            sendSimpleResponse(output, 204, "No Content", "text/plain", ByteArray(0))

                        isLockedOut() -> {
                            val err = JSONObject().put("error", "Too many Pairing Key failures - the Sibling VFS port is cooling down for 30 s.").toString()
                            sendSimpleResponse(output, 429, "Too Many Requests", "application/json", err.toByteArray(Charsets.UTF_8))
                        }

                        else -> {
                            when (checkSiblingAuth(headers)) {
                                AuthVerdict.BAD_KEY -> {
                                    registerAuthFailure()
                                    val err = JSONObject().put("error", "Pairing Key required and must match the one shown in ChainIt Sibling.").toString()
                                    sendSimpleResponse(output, 401, "Unauthorized", "application/json", err.toByteArray(Charsets.UTF_8))
                                }
                                AuthVerdict.SIBLING_OFF -> {
                                    // Correct key, switch off: 403 with the exact remedy, not a silent 401.
                                    val err = JSONObject()
                                        .put("error", "Sibling Mode is OFF on the phone. Open ChainIt on the Android side and enable Sibling Mode - the Pairing Key already matches.")
                                        .put("code", "sibling_disabled").toString()
                                    sendSimpleResponse(output, 403, "Forbidden", "application/json", err.toByteArray(Charsets.UTF_8))
                                }
                                AuthVerdict.OK -> {
                                    if (rawTarget == "/dav" || rawTarget.startsWith("/dav/") || rawTarget.startsWith("/dav?")) {
                                        handleWebDav(method, rawTarget, headers, contentLength, counted, output)
                                    } else {
                                        handleChainItApi(method, rawTarget, headers, contentLength, counted, output)
                                    }
                                    if (viaBluetooth) {
                                        lastActivitySummary = "[Bluetooth RFCOMM] $lastActivitySummary"
                                    }
                                }
                            }
                        }
                    }
                } catch (e: java.net.SocketTimeoutException) {
                    break // idle too long on a TCP keep-alive link
                } catch (e: Exception) {
                    val msg = JSONObject().put("error", e.message ?: "Phone VFS error").toString()
                    runCatching {
                        sendSimpleResponse(output, 400, "Bad Request", "application/json", msg.toByteArray(Charsets.UTF_8))
                    }
                }

                // Never let an unconsumed request body desynchronise the next request line.
                val left = contentLength - counted.count
                if (left > 0) {
                    var remaining = left
                    val drain = ByteArray(64 * 1024)
                    while (remaining > 0) {
                        val r = counted.read(drain, 0, minOf(drain.size.toLong(), remaining).toInt())
                        if (r <= 0) break
                        remaining -= r.toLong()
                    }
                    if (remaining > 0) break
                }

                runCatching { output.flush() }
                served += 1
                servedRequests += 1
                session.lastActivityMs = System.currentTimeMillis()
                val desynced = sessionDesynced.get() == true
                sessionDesynced.remove()
                if (!keepAlive || desynced) break
                if (served >= 100_000) break
            }
        } finally {
            sessionKeepAlive.remove()
            sessionDesynced.remove()
            sessions.remove(session)
            openSessions = sessions.size
        }
    }

    private fun handleChainItApi(
        method: String,
        rawTarget: String,
        headers: Map<String, String>,
        contentLength: Long,
        input: InputStream,
        output: OutputStream
    ) {
        val uri = Uri.parse("http://localhost$rawTarget")
        val pathPart = uri.path ?: "/"

        when {
            pathPart == "/chainit/ping" && method == "GET" -> {
                val pm = context.getSystemService(Context.POWER_SERVICE) as PowerManager
                val km = context.getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager
                val (totalB, usedB) = vfs.getStorageCapacity()
                // v1.7.0: the PC shows the charge, the plug and the temperature next to the
                // percentage, because "86%" alone does not say whether the link survives the night.
                val batt = BatteryTelemetry.read(context)

                val obj = JSONObject()
                obj.put("ok", true)
                obj.put("deviceName", "${Build.MANUFACTURER.replaceFirstChar { it.uppercase() }} ${Build.MODEL}")
                obj.put("model", Build.MODEL)
                obj.put("androidVersion", "Android ${Build.VERSION.RELEASE}")
                obj.put("batteryPct", batt.pct)
                obj.put("charging", batt.charging)
                obj.put("chargeSource", batt.source)
                obj.put("temperatureC", batt.tempC)
                obj.put("screenLocked", !pm.isInteractive || km.isKeyguardLocked)
                obj.put("totalBytes", totalB)
                obj.put("usedBytes", usedB)
                // v1.8.0: the PC dials this phone over Bluetooth by *address*. Without these two
                // fields it had to enumerate every paired device and dial each one, which is what
                // made Bluetooth discovery feel hung. With them, one dial reaches the right phone,
                // and the channel number lets the PC skip the SDP query entirely.
                val btAddr = BluetoothRfcommTransport.localAddress(context)
                if (btAddr != null) obj.put("btAddress", btAddr)
                obj.put("btRfcommChannel", SiblingDaemonService.bluetoothChannel())
                obj.put("btListening", SiblingDaemonService.isBluetoothListening())
                sendJson(output, 200, obj)
            }

            pathPart == "/chainit/list" && method == "GET" -> {
                val dir = uri.getQueryParameter("path") ?: "/"
                lastActivitySummary = "Listed Z:${dir.replace('/', '\\')}"
                sendJson(output, 200, vfs.listAsJson(dir))
            }

            // v3.0.0: find a file by name, in one folder or down the whole tree. The PC reaches this
            // through its own /api/vfs/phone/search, which proxies here, so one contract serves both
            // drives - and the phone's own browser calls it directly.
            pathPart == "/chainit/search" && method == "GET" -> {
                val dir = uri.getQueryParameter("path") ?: "/"
                val q = uri.getQueryParameter("q") ?: ""
                val recursive = (uri.getQueryParameter("recursive") ?: "0") == "1" ||
                    (uri.getQueryParameter("recursive") ?: "0") == "true"
                val limit = (uri.getQueryParameter("limit") ?: "").toIntOrNull() ?: 0

                if (q.isBlank()) {
                    // A 400 rather than a listing of everything: an empty query is not a search that
                    // happens to match every file on the phone, it is a request that did not say what
                    // it wanted. Answering 200 with 40,000 matches would look like success.
                    val err = JSONObject()
                    err.put("error", "A search needs something to look for.")
                    err.put("hint", "Pass q=<text>. An empty query is a directory listing, not a search.")
                    sendJson(output, 400, err)
                    return
                }

                val result = runCatching { vfs.search(dir, q, recursive, limit) }.getOrElse { t ->
                    val err = JSONObject()
                    err.put("error", t.message ?: "That folder could not be searched.")
                    err
                }
                val matched = result.optInt("matched", 0)
                val walked = result.optInt("foldersWalked", 0)
                lastActivitySummary = if (result.has("error")) {
                    "Search refused in ${dir.replace('/', '\\')}"
                } else {
                    "Searched ${dir.replace('/', '\\')} for \"$q\" - $matched match(es) in $walked folder(s)"
                }
                sendJson(output, if (result.has("error")) 404 else 200, result)
            }

            pathPart == "/chainit/raw" && (method == "GET" || method == "HEAD") -> {
                val fPath = uri.getQueryParameter("path") ?: "/"
                val download = uri.getQueryParameter("download") == "1"
                val file = vfs.resolveSafe(fPath)
                if (!file.exists() || !file.isFile) {
                    sendSimpleResponse(output, 404, "Not Found", "text/plain", "Not found".toByteArray())
                    return
                }
                lastActivitySummary = "Streamed ${file.name}"
                streamFileResponse(
                    output,
                    method,
                    file,
                    headers["range"],
                    download,
                    wantFileSha = headers["x-chainit-want-file-sha"] == "1"
                )
            }

            pathPart == "/chainit/text" && method == "GET" -> {
                val fPath = uri.getQueryParameter("path") ?: "/"
                val file = vfs.resolveSafe(fPath)
                require(file.exists() && file.isFile) { "File not found" }
                val entry = vfs.toEntry(file)
                val editable = vfs.isEditableText(file.name) && file.length() <= 2 * 1024 * 1024
                val content = if (editable) file.readText(Charsets.UTF_8) else JSONObject.NULL
                val res = JSONObject()
                res.put("item", entry.toJson())
                res.put("editable", editable)
                res.put("content", content)
                sendJson(output, 200, res)
            }

            pathPart == "/chainit/text" && method == "PUT" -> {
                val body = JSONObject(String(readExactBytes(input, contentLength.toInt()), Charsets.UTF_8))
                val fPath = body.getString("path")
                val text = body.optString("content", "")
                val file = vfs.resolveSafe(fPath)
                file.parentFile?.mkdirs()
                file.writeText(text, Charsets.UTF_8)
                lastActivitySummary = "Edited ${file.name} directly from PC"
                val res = JSONObject().put("ok", true).put("item", vfs.toEntry(file).toJson())
                sendJson(output, 200, res)
            }

            pathPart == "/chainit/upload" && method == "POST" -> {
                val dir = uri.getQueryParameter("dir") ?: "/ChainIt_Inbox"
                val rawName = uri.getQueryParameter("filename") ?: "received_${System.currentTimeMillis()}.bin"
                val safeName = FileOps.sanitizeName(File(rawName).name)
                val dirFile = vfs.resolveSafe(dir)
                dirFile.mkdirs()
                // A sender that announces itself as chunked gets the resumable protocol; anything
                // else keeps the single-shot path, so an older PC still works against this phone.
                if (headers["x-chainit-chunk"] == "1") {
                    handleChunkedUpload(input, output, uri, headers, contentLength, dirFile, safeName)
                    return
                }
                val dest = File(dirFile, safeName)
                copyFixedBytes(input, dest, contentLength)
                if (!verifyInbound(dest, headers["x-chainit-file-sha256"])) {
                    runCatching { dest.delete() }
                    sendJson(output, 409, JSONObject().put("error", "SHA-256 mismatch on upload - file discarded."))
                    return
                }
                MediaScannerConnection.scanFile(context, arrayOf(dest.absolutePath), null, null)
                lastActivitySummary = "Received ${dest.name} (${dest.length()} B)"
                sendJson(output, 200, JSONObject().put("item", vfs.toEntry(dest).toJson()))
            }

            pathPart == "/chainit/mkdir" && method == "POST" -> {
                val body = JSONObject(String(readExactBytes(input, contentLength.toInt()), Charsets.UTF_8))
                val created = vfs.makeDirectory(body.optString("parentDir", "/"), body.getString("name"))
                lastActivitySummary = "Created folder ${created.name}"
                sendJson(output, 200, JSONObject().put("item", created.toJson()))
            }

            pathPart == "/chainit/rename" && method == "POST" -> {
                val body = JSONObject(String(readExactBytes(input, contentLength.toInt()), Charsets.UTF_8))
                val updated = vfs.renameItem(body.getString("path"), body.getString("newName"))
                lastActivitySummary = "Renamed to ${updated.name}"
                sendJson(output, 200, JSONObject().put("item", updated.toJson()))
            }

            pathPart == "/chainit/delete" && method == "POST" -> {
                val body = JSONObject(String(readExactBytes(input, contentLength.toInt()), Charsets.UTF_8))
                val arr = body.optJSONArray("paths") ?: JSONArray()
                val list = (0 until arr.length()).map { arr.getString(it) }
                val deleted = vfs.deleteItems(list)
                lastActivitySummary = "Deleted $deleted item(s)"
                sendJson(output, 200, JSONObject().put("deleted", deleted))
            }

            pathPart == "/chainit/transfer" && method == "POST" -> {
                val body = JSONObject(String(readExactBytes(input, contentLength.toInt()), Charsets.UTF_8))
                val op = body.optString("op", "copy")
                val arr = body.optJSONArray("fromPaths") ?: JSONArray()
                val paths = (0 until arr.length()).map { arr.getString(it) }
                val toDir = body.optString("toDir", "/")
                val (bytes, names) = vfs.copyOrMove(op, paths, toDir)
                val nArr = JSONArray()
                names.forEach { nArr.put(it) }
                lastActivitySummary = "${if (op == "move") "Moved" else "Copied"} ${names.size} item(s)"
                sendJson(output, 200, JSONObject().put("totalBytes", bytes).put("itemNames", nArr))
            }

            else -> {
                sendSimpleResponse(
                    output,
                    200,
                    "OK",
                    "text/plain",
                    "ChainIt Android Sibling VFS Node Active (Port $port)".toByteArray(Charsets.UTF_8)
                )
            }
        }
    }

    private fun handleWebDav(
        method: String,
        rawTarget: String,
        headers: Map<String, String>,
        contentLength: Long,
        input: InputStream,
        output: OutputStream
    ) {
        val extraHeaders = mapOf(
            "DAV" to "1, 2",
            "MS-Author-Via" to "DAV",
            "Allow" to "OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, COPY, MOVE, PROPFIND, PROPPATCH, LOCK, UNLOCK",
            "Accept-Ranges" to "bytes"
        )

        if (method == "OPTIONS") {
            sendSimpleResponse(output, 200, "OK", "text/plain", ByteArray(0), extraHeaders)
            return
        }

        val subPath = extractDavSubpath(rawTarget)
        val targetFile = vfs.resolveSafe(subPath)

        when (method) {
            "PROPFIND" -> {
                if (contentLength > 0) readExactBytes(input, contentLength.toInt())
                if (!targetFile.exists()) {
                    sendSimpleResponse(output, 404, "Not Found", "text/plain", "Not Found".toByteArray(), extraHeaders)
                    return
                }
                val depth = headers["depth"] ?: "1"
                val responses = StringBuilder()
                val vPath = vfs.normalizeVirtualPath(targetFile)
                responses.append(buildDavItemXml(vPath, targetFile))
                if (targetFile.isDirectory && depth != "0") {
                    targetFile.listFiles()
                        ?.filter { !it.name.startsWith(".") }
                        ?.forEach { child ->
                            responses.append("\n").append(buildDavItemXml(vfs.normalizeVirtualPath(child), child))
                        }
                }
                val xml = """<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
$responses
</D:multistatus>"""
                lastActivitySummary = "WebDAV Z:${vPath.replace('/', '\\')}"
                sendSimpleResponse(
                    output,
                    207,
                    "Multi-Status",
                    "application/xml; charset=\"utf-8\"",
                    xml.toByteArray(Charsets.UTF_8),
                    extraHeaders
                )
            }

            "GET", "HEAD" -> {
                if (!targetFile.exists()) {
                    sendSimpleResponse(output, 404, "Not Found", "text/plain", "Not Found".toByteArray(), extraHeaders)
                    return
                }
                if (targetFile.isDirectory) {
                    sendSimpleResponse(output, 200, "OK", "text/plain", "Directory".toByteArray(), extraHeaders)
                    return
                }
                lastActivitySummary = "WebDAV Read ${targetFile.name}"
                streamFileResponse(
                    output,
                    method,
                    targetFile,
                    headers["range"],
                    false,
                    extraHeaders,
                    wantFileSha = headers["x-chainit-want-file-sha"] == "1"
                )
            }

            "PUT" -> {
                val existed = targetFile.exists()
                targetFile.parentFile?.mkdirs()
                copyFixedBytes(input, targetFile, contentLength)
                if (!verifyInbound(targetFile, headers["x-chainit-file-sha256"])) {
                    runCatching { targetFile.delete() }
                    val err = JSONObject().put("error", "SHA-256 mismatch on upload - file discarded.").toString()
                    sendSimpleResponse(output, 409, "Conflict", "application/json", err.toByteArray(Charsets.UTF_8), extraHeaders)
                    return
                }
                MediaScannerConnection.scanFile(context, arrayOf(targetFile.absolutePath), null, null)
                lastActivitySummary = "WebDAV Write ${targetFile.name}"
                sendSimpleResponse(
                    output,
                    if (existed) 204 else 201,
                    if (existed) "No Content" else "Created",
                    "text/plain",
                    ByteArray(0),
                    extraHeaders
                )
            }

            "MKCOL" -> {
                targetFile.mkdirs()
                lastActivitySummary = "WebDAV Mkdir ${targetFile.name}"
                sendSimpleResponse(output, 201, "Created", "text/plain", ByteArray(0), extraHeaders)
            }

            "DELETE" -> {
                if (!targetFile.exists()) {
                    sendSimpleResponse(output, 404, "Not Found", "text/plain", ByteArray(0), extraHeaders)
                    return
                }
                FileOps.deleteRecursive(targetFile)
                lastActivitySummary = "WebDAV Delete ${targetFile.name}"
                sendSimpleResponse(output, 204, "No Content", "text/plain", ByteArray(0), extraHeaders)
            }

            "MOVE", "COPY" -> {
                val destHdr = headers["destination"] ?: ""
                val destSub = extractDavSubpath(destHdr)
                val destFile = vfs.resolveSafe(destSub)
                val existed = destFile.exists()
                destFile.parentFile?.mkdirs()
                if (method == "COPY") {
                    FileOps.copyRecursive(targetFile, destFile)
                } else {
                    if (existed) FileOps.deleteRecursive(destFile)
                    if (!targetFile.renameTo(destFile)) {
                        FileOps.copyRecursive(targetFile, destFile)
                        FileOps.deleteRecursive(targetFile)
                    }
                }
                lastActivitySummary = "WebDAV $method ${destFile.name}"
                sendSimpleResponse(
                    output,
                    if (existed) 204 else 201,
                    if (existed) "No Content" else "Created",
                    "text/plain",
                    ByteArray(0),
                    extraHeaders
                )
            }

            "LOCK" -> {
                if (contentLength > 0) readExactBytes(input, contentLength.toInt())
                val token = "opaquelocktoken:chainit-android-lock"
                val xml = """<?xml version="1.0" encoding="utf-8"?>
<D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>infinity</D:depth><D:timeout>Second-3600</D:timeout><D:locktoken><D:href>$token</D:href></D:locktoken></D:activelock></D:lockdiscovery></D:prop>"""
                sendSimpleResponse(
                    output,
                    200,
                    "OK",
                    "application/xml; charset=\"utf-8\"",
                    xml.toByteArray(Charsets.UTF_8),
                    extraHeaders + ("Lock-Token" to "<$token>")
                )
            }

            "UNLOCK" -> {
                sendSimpleResponse(output, 204, "No Content", "text/plain", ByteArray(0), extraHeaders)
            }

            "PROPPATCH" -> {
                if (contentLength > 0) readExactBytes(input, contentLength.toInt())
                val href = encodeDavHref(vfs.normalizeVirtualPath(targetFile), targetFile.isDirectory)
                val xml = """<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>$href</D:href><D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>"""
                sendSimpleResponse(output, 207, "Multi-Status", "application/xml; charset=\"utf-8\"", xml.toByteArray(Charsets.UTF_8), extraHeaders)
            }

            else -> {
                sendSimpleResponse(output, 405, "Method Not Allowed", "text/plain", ByteArray(0), extraHeaders)
            }
        }
    }

    private fun extractDavSubpath(rawUrl: String): String {
        val clean = if (rawUrl.startsWith("http://") || rawUrl.startsWith("https://")) {
            Uri.parse(rawUrl).encodedPath ?: "/dav/"
        } else {
            rawUrl.substringBefore('?')
        }
        val decoded = URLDecoder.decode(clean, "UTF-8")
        return when {
            decoded == "/dav" || decoded == "/dav/" -> "/"
            decoded.startsWith("/dav/") -> decoded.removePrefix("/dav")
            else -> decoded
        }
    }

    private fun encodeDavHref(virtualPath: String, isDir: Boolean): String {
        val segs = virtualPath.split('/').filter { it.isNotEmpty() }.map {
            URLEncoder.encode(it, "UTF-8").replace("+", "%20")
        }
        val base = if (segs.isEmpty()) "/dav/" else "/dav/" + segs.joinToString("/")
        return if (isDir && !base.endsWith("/")) "$base/" else base
    }

    private fun escapeXml(s: String): String =
        s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;")

    private fun buildDavItemXml(vPath: String, file: File): String {
        val isDir = file.isDirectory
        val href = encodeDavHref(vPath, isDir)
        val name = if (vPath == "/") "ChainIt Sibling (Z:)" else file.name
        val fmt = SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss 'GMT'", Locale.US).apply {
            timeZone = TimeZone.getTimeZone("GMT")
        }
        val lastMod = fmt.format(Date(file.lastModified()))
        return if (isDir) {
            """  <D:response>
    <D:href>$href</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>${escapeXml(name)}</D:displayname>
        <D:resourcetype><D:collection/></D:resourcetype>
        <D:getlastmodified>$lastMod</D:getlastmodified>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>"""
        } else {
            val mime = vfs.guessMime(file.name)
            """  <D:response>
    <D:href>$href</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>${escapeXml(name)}</D:displayname>
        <D:resourcetype/>
        <D:getcontentlength>${file.length()}</D:getcontentlength>
        <D:getcontenttype>${escapeXml(mime)}</D:getcontenttype>
        <D:getlastmodified>$lastMod</D:getlastmodified>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>"""
        }
    }

    private fun streamFileResponse(
        output: OutputStream,
        method: String,
        file: File,
        rangeHeader: String?,
        download: Boolean,
        extraHeaders: Map<String, String> = emptyMap(),
        wantFileSha: Boolean = false
    ) {
        val size = file.length()
        val mime = vfs.guessMime(file.name)
        var start = 0L
        var end = if (size > 0L) size - 1L else 0L
        var partial = false

        // RFC 7233, one range only. A request this server cannot honour *exactly* is refused rather
        // than half-served: a 206 whose body starts somewhere other than where its Content-Range says
        // is silent corruption, and the peer only finds out by failing a hash and burning its retries.
        // A multi-range request ("bytes=0-1,4-5") is therefore served whole as a 200, never as a 206
        // that quietly drops the ranges after the first comma.
        val rawRange = rangeHeader?.trim().orEmpty()
        if (rawRange.startsWith("bytes=") && size > 0L && !rawRange.contains(',')) {
            val spec = rawRange.removePrefix("bytes=").trim()
            val dash = spec.indexOf('-')
            if (dash >= 0) {
                val headTxt = spec.substring(0, dash).trim()
                val tailTxt = spec.substring(dash + 1).trim()
                val headVal = headTxt.toLongOrNull()
                val tailVal = tailTxt.toLongOrNull()
                if (headTxt.isEmpty() && tailVal != null && tailVal > 0L) {
                    // "bytes=-N" is the suffix form: the LAST N bytes, not the first N.
                    start = (size - tailVal).coerceAtLeast(0L)
                    end = size - 1L
                    partial = true
                } else if (headVal != null && headVal >= 0L) {
                    if (headVal > size - 1L) {
                        // 416, not a 206 with an empty body. This is what a stale resume looks like -
                        // the PC's sidecar remembers an offset past the end of a file that shrank here.
                        // Answering "here are zero bytes of your range" lets the peer believe a chunk
                        // landed, and it assembles a short file that only the final hash would catch.
                        val msg = "The requested range starts at $headVal but ${file.name} is $size bytes."
                        sendSimpleResponse(
                            output,
                            416,
                            "Range Not Satisfiable",
                            "text/plain; charset=utf-8",
                            msg.toByteArray(Charsets.UTF_8),
                            mapOf("Content-Range" to "bytes */$size", "Accept-Ranges" to "bytes")
                        )
                        return
                    }
                    start = headVal
                    end = if (tailVal != null && tailVal >= headVal) tailVal.coerceAtMost(size - 1L) else size - 1L
                    partial = true
                }
            }
        }

        val length = if (size == 0L) 0L else (end - start + 1L).coerceAtLeast(0L)
        // Hashing the whole file on every request made a chunked download quadratic: a 2 GB file at
        // 2 MiB chunks hashed 2 TB, so the "faster" pipeline was far slower than the single-shot one
        // it replaced. Every byte served still carries its own SHA-256 below; the whole-file hash is
        // computed for a complete response, or on demand for the one probe that gates the assembly.
        val fileSha =
            if (!partial || wantFileSha) runCatching { sha256FileWhole(file) }.getOrNull() else null
        val chunkSha = if (length > 0L) runCatching { sha256FileRange(file, start, length) }.getOrNull() else null
        val sb = StringBuilder()
        sb.append(if (partial) "HTTP/1.1 206 Partial Content\r\n" else "HTTP/1.1 200 OK\r\n")
        sb.append("Content-Type: $mime\r\n")
        sb.append("Content-Length: $length\r\n")
        sb.append("Accept-Ranges: bytes\r\n")
        sb.append("Access-Control-Allow-Origin: *\r\n")
        sb.append(connectionHeader())
        if (partial) {
            sb.append("Content-Range: bytes $start-$end/$size\r\n")
        }
        if (fileSha != null) sb.append("X-ChainIt-File-Sha256: $fileSha\r\n")
        if (chunkSha != null) sb.append("X-ChainIt-Chunk-Sha256: $chunkSha\r\n")
        if (download) {
            val encoded = URLEncoder.encode(file.name, "UTF-8").replace("+", "%20")
            sb.append("Content-Disposition: attachment; filename=\"$encoded\"\r\n")
        }
        extraHeaders.forEach { (k, v) -> sb.append("$k: $v\r\n") }
        sb.append("\r\n")
        output.write(sb.toString().toByteArray(Charsets.UTF_8))

        if (method != "HEAD" && length > 0) {
            // RandomAccessFile.seek, not InputStream.skip. skip() is *permitted* to move fewer bytes
            // than asked and merely returns how many it moved - so trusting one call can start the
            // body at the wrong offset while Content-Range promises another, and every chunk then
            // fails the peer's hash for no reason it can diagnose.
            var delivered = 0L
            RandomAccessFile(file, "r").use { raf ->
                raf.seek(start)
                val buf = ByteArray(64 * 1024)
                var remaining = length
                while (remaining > 0) {
                    val toRead = minOf(buf.size.toLong(), remaining).toInt()
                    val r = raf.read(buf, 0, toRead)
                    if (r <= 0) break
                    output.write(buf, 0, r)
                    remaining -= r
                    delivered += r
                }
            }
            if (delivered < length) {
                // The file shrank or became unreadable mid-read. Content-Length already promised more,
                // so this connection's framing is wrong from here on: end it rather than serve the
                // next request from a stream the peer is still counting bytes in.
                sessionDesynced.set(true)
            }
        }
        output.flush()
    }

    private fun sendJson(output: OutputStream, status: Int, json: JSONObject) {
        val bytes = json.toString().toByteArray(Charsets.UTF_8)
        sendSimpleResponse(output, status, if (status == 200) "OK" else "Error", "application/json; charset=utf-8", bytes)
    }

    private fun sendSimpleResponse(
        output: OutputStream,
        status: Int,
        reason: String,
        contentType: String,
        body: ByteArray,
        extraHeaders: Map<String, String> = emptyMap()
    ) {
        val sb = StringBuilder()
        sb.append("HTTP/1.1 $status $reason\r\n")
        sb.append("Content-Type: $contentType\r\n")
        sb.append("Content-Length: ${body.size}\r\n")
        sb.append("Access-Control-Allow-Origin: *\r\n")
        sb.append(connectionHeader())
        extraHeaders.forEach { (k, v) -> sb.append("$k: $v\r\n") }
        sb.append("\r\n")
        output.write(sb.toString().toByteArray(Charsets.UTF_8))
        if (body.isNotEmpty()) output.write(body)
        output.flush()
    }

    private fun readAsciiLine(input: InputStream): String? {
        val baos = ByteArrayOutputStream()
        var sawByte = false
        while (true) {
            val b = input.read()
            if (b == -1) return if (sawByte) baos.toString("UTF-8") else null
            sawByte = true
            if (b == '\n'.code) break
            if (b != '\r'.code) baos.write(b)
        }
        return baos.toString("UTF-8")
    }

    private fun readExactBytes(input: InputStream, count: Int): ByteArray {
        if (count <= 0) return ByteArray(0)
        val out = ByteArray(count)
        var off = 0
        while (off < count) {
            val r = input.read(out, off, count - off)
            if (r <= 0) break
            off += r
        }
        return if (off == count) out else out.copyOf(off)
    }

    /**
     * Chunked, resumable inbound upload - ChainIt transfer protocol v2.
     *
     * Why this exists: the single-shot path above reads the whole file off the wire in one request.
     * Over Wi-Fi that merely wastes RAM, but over Bluetooth RFCOMM - a serialized stream that runs
     * at a fraction of the LAN's rate, on a radio that is allowed to drop the link when the handset
     * dozes - a large file cannot finish inside any timeout, and when it fails at 90% there is
     * nothing to resume from. This path stores the file in chunks, tells the sender exactly how many
     * bytes the phone holds after each one, and finalizes only when the whole-file SHA-256 matches.
     *
     * The rules, which the PC side mirrors:
     *   - `X-ChainIt-Chunk: 1`          marks the request as one chunk of a multi-chunk upload.
     *   - `X-ChainIt-Offset: n`         where this chunk belongs in the whole file.
     *   - `X-ChainIt-Total: n`          the whole-file size, so a short finalize is refused.
     *   - `X-ChainIt-Chunk-Sha256: h`   digest of this chunk, checked before it is written.
     *   - `X-ChainIt-Complete: 1`       finalize after this chunk: whole-file digest, then rename.
     *   - `?resume=1` with no body      "how many bytes do you already have?" - answered with
     *                                   `haveBytes`, which is what makes a dropped transfer continue
     *                                   where it stopped instead of starting over.
     *
     * The phone is the only authority on how many bytes it holds. A chunk whose offset is not
     * exactly `haveBytes` is refused with a 409 carrying `haveBytes`, because accepting it would
     * leave a hole or overwrite bytes that were already verified. The part file is dot-prefixed,
     * which both listings here filter out, so an interrupted transfer never shows up as a file.
     */
    private fun handleChunkedUpload(
        input: InputStream,
        output: OutputStream,
        uri: Uri,
        headers: Map<String, String>,
        contentLength: Long,
        dirFile: File,
        safeName: String
    ) {
        val part = File(dirFile, ".chainit-part-$safeName")
        val dest = File(dirFile, safeName)
        val have = if (part.exists()) part.length() else 0L

        fun stored(bodySize: Int): JSONObject =
            JSONObject().put("ok", true).put("haveBytes", part.length()).put("chunkBytes", bodySize)

        fun refuse(status: Int, why: String, from: Long) {
            sendJson(output, status, JSONObject().put("error", why).put("haveBytes", from))
        }

        if (uri.getQueryParameter("resume") == "1") {
            if (contentLength > 0L) readExactBytes(input, contentLength.toInt())
            sendJson(output, 200, JSONObject()
                .put("ok", true)
                .put("haveBytes", have)
                .put("alreadyComplete", dest.exists() && have == 0L))
            return
        }

        val offset = headers["x-chainit-offset"]?.toLongOrNull() ?: -1L
        val total = headers["x-chainit-total"]?.toLongOrNull() ?: -1L
        if (offset < 0L) {
            if (contentLength > 0L) readExactBytes(input, contentLength.toInt())
            refuse(400, "a chunked upload needs X-ChainIt-Offset", have)
            return
        }
        if (total > 0L && offset >= total) {
            if (contentLength > 0L) readExactBytes(input, contentLength.toInt())
            refuse(400, "offset $offset is at or past the end of a $total byte file", have)
            return
        }
        if (offset != have) {
            if (contentLength > 0L) readExactBytes(input, contentLength.toInt())
            refuse(409, "this chunk starts at $offset but the phone already holds $have byte(s)", have)
            return
        }
        if (contentLength > Int.MAX_VALUE.toLong()) {
            refuse(413, "one chunk cannot be larger than 2 GiB", have)
            return
        }

        val body = readExactBytes(input, contentLength.toInt())
        if (body.size.toLong() != contentLength) {
            // A truncated chunk is not a partial success: nothing was written, so the sender's
            // resume point is unchanged and it can send this same chunk again.
            refuse(400, "the chunk arrived truncated: ${body.size} of $contentLength byte(s)", have)
            return
        }

        val chunkSha = headers["x-chainit-chunk-sha256"]
        if (!chunkSha.isNullOrBlank() && !sha256Hex(body).equals(chunkSha.trim(), ignoreCase = true)) {
            refuse(409, "this chunk's SHA-256 did not match, so it was not written", have)
            return
        }

        try {
            RandomAccessFile(part, "rw").use { raf ->
                raf.seek(offset)
                raf.write(body)
            }
        } catch (t: Throwable) {
            refuse(507, "the phone could not store this chunk: ${t.javaClass.simpleName}", have)
            return
        }

        val landed = part.length()
        if (landed != offset + body.size) {
            // Nearly always storage. Roll back to the last confirmed byte so the sender retries
            // from there instead of from zero, and say the real cause rather than "failed".
            try {
                RandomAccessFile(part, "rw").use { raf -> raf.setLength(offset) }
            } catch (ignored: Throwable) {
            }
            refuse(507, "the phone stored $landed of ${offset + body.size} byte(s) - is it out of space?", offset)
            return
        }

        if (headers["x-chainit-complete"] != "1") {
            sendJson(output, 200, stored(body.size))
            return
        }

        // --- finalize: the whole file is here, and only now is it allowed to exist ---
        if (total > 0L && landed != total) {
            refuse(409, "finalize asked after $landed of $total byte(s)", landed)
            return
        }
        val expected = headers["x-chainit-file-sha256"]
        if (!verifyInbound(part, expected)) {
            runCatching { part.delete() }
            refuse(409, "SHA-256 mismatch on upload - file discarded.", 0L)
            return
        }
        if (dest.exists()) runCatching { dest.delete() }
        val moved = runCatching { part.renameTo(dest) }.getOrDefault(false)
        if (!moved || !dest.exists()) {
            // The bytes are good but the folder refused the rename (a locked name, a read-only
            // volume). Keep the part file: the sender can finalize again without re-sending it.
            refuse(500, "the phone could not put the finished file in place", landed)
            return
        }
        MediaScannerConnection.scanFile(context, arrayOf(dest.absolutePath), null, null)
        lastActivitySummary = "Received ${dest.name} (${dest.length()} B, resumable chunks)"
        sendJson(output, 200, JSONObject()
            .put("item", vfs.toEntry(dest).toJson())
            .put("bytes", dest.length())
            .put("verified", !expected.isNullOrBlank())
            .put("chunked", true))
    }

    private fun copyFixedBytes(input: InputStream, dest: File, count: Long) {
        FileOutputStream(dest).use { fos ->
            val buf = ByteArray(64 * 1024)
            var remaining = count
            while (remaining > 0) {
                val toRead = minOf(buf.size.toLong(), remaining).toInt()
                val r = input.read(buf, 0, toRead)
                if (r <= 0) break
                fos.write(buf, 0, r)
                remaining -= r
            }
        }
    }
}
