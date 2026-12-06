package com.chainit.android.vfs

import android.os.Environment
import android.os.StatFs
import android.webkit.MimeTypeMap
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.nio.file.Files

data class AndroidVfsEntry(
    val name: String,
    val path: String,
    val isDirectory: Boolean,
    val sizeBytes: Long,
    val modifiedUnixMs: Long,
    val mimeType: String,
    val ext: String
) {
    fun toJson(): JSONObject {
        val obj = JSONObject()
        obj.put("name", name)
        obj.put("path", path)
        obj.put("kind", if (isDirectory) "directory" else "file")
        obj.put("sizeBytes", sizeBytes)
        obj.put("modifiedMs", modifiedUnixMs)
        obj.put("mimeType", mimeType)
        obj.put("ext", ext)
        return obj
    }
}

class AndroidStorageVfsProvider(
    val storageRoot: File = Environment.getExternalStorageDirectory()
) {
    companion object {
        /**
         * Entries one search may look at before it gives up and says so. A whole-storage walk on a
         * phone with a card in it is hundreds of thousands of entries and tens of seconds of IO, with
         * the PC waiting on a socket - and over RFCOMM that socket is the same serialized stream a
         * transfer would use. The cap keeps the cost bounded and the answer honest.
         */
        const val SEARCH_SCAN_LIMIT = 20000L
        const val SEARCH_DEFAULT_LIMIT = 200
    }

    private val canonicalRoot: String
        get() = try {
            storageRoot.canonicalPath
        } catch (_: Exception) {
            storageRoot.absolutePath
        }

    fun resolveSafe(virtualPath: String?): File {
        val raw = (virtualPath ?: "/").replace('\\', '/').trim()
        val rel = raw.trimStart('/')
        val candidate = if (rel.isEmpty()) storageRoot else File(storageRoot, rel)
        val canonical = candidate.canonicalPath
        val root = canonicalRoot
        require(canonical == root || canonical.startsWith("$root/")) {
            "Blocked path outside storage root: $virtualPath"
        }
        return candidate
    }

    fun normalizeVirtualPath(file: File): String {
        val root = canonicalRoot
        val can = file.canonicalPath
        if (can == root) return "/"
        return "/" + can.removePrefix(root).trimStart('/').replace('\\', '/')
    }

    fun listDirectory(virtualPath: String?): Pair<String, List<AndroidVfsEntry>> {
        val dir = resolveSafe(virtualPath)
        require(dir.exists() && dir.isDirectory) {
            "Directory does not exist: ${virtualPath ?: "/"}"
        }
        val children = (dir.listFiles() ?: emptyArray())
            .filter { !it.name.startsWith(".") }
            .sortedWith(FileOps.EXPLORER_ORDER)
            .map { toEntry(it) }
        return Pair(normalizeVirtualPath(dir), children)
    }

    fun toEntry(file: File): AndroidVfsEntry {
        val isDir = file.isDirectory
        val ext = if (isDir || !file.name.contains('.')) "" else "." + file.extension.lowercase()
        val mime = if (isDir) {
            "inode/directory"
        } else {
            guessMime(file.name)
        }
        return AndroidVfsEntry(
            name = file.name,
            path = normalizeVirtualPath(file),
            isDirectory = isDir,
            sizeBytes = if (file.isFile) file.length() else 0L,
            modifiedUnixMs = file.lastModified(),
            mimeType = mime,
            ext = ext
        )
    }

    fun guessMime(filename: String): String {
        val ext = filename.substringAfterLast('.', "").lowercase()
        if (ext.isEmpty()) return "application/octet-stream"
        val sys = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)
        if (!sys.isNullOrBlank()) return sys
        return when (ext) {
            "md" -> "text/markdown"
            "json" -> "application/json"
            "txt", "log", "ini", "kt", "rs", "ts", "js", "ps1" -> "text/plain"
            "csv" -> "text/csv"
            "svg" -> "image/svg+xml"
            else -> "application/octet-stream"
        }
    }

    fun isEditableText(filename: String): Boolean {
        val ext = filename.substringAfterLast('.', "").lowercase()
        return ext in setOf("md", "txt", "json", "csv", "xml", "svg", "html", "js", "ts", "kt", "rs", "log", "ini", "yml", "yaml")
    }

    fun makeDirectory(parentDir: String, folderName: String): AndroidVfsEntry {
        val clean = FileOps.stripIllegal(folderName)
        require(clean.isNotEmpty()) { "Invalid folder name" }
        val parent = resolveSafe(parentDir)
        val target = File(parent, clean)
        require(!target.exists()) { "\"$clean\" already exists" }
        require(target.mkdirs()) { "Unable to create directory" }
        return toEntry(target)
    }

    fun renameItem(itemPath: String, newName: String): AndroidVfsEntry {
        val clean = FileOps.stripIllegal(newName)
        require(clean.isNotEmpty()) { "Invalid file name" }
        val src = resolveSafe(itemPath)
        require(src.exists()) { "Item not found" }
        val dst = File(src.parentFile, clean)
        if (dst.canonicalPath != src.canonicalPath && dst.exists()) {
            throw IllegalArgumentException("\"$clean\" already exists")
        }
        require(src.renameTo(dst)) { "Rename failed" }
        return toEntry(dst)
    }

    fun deleteItems(paths: List<String>): Int {
        var count = 0
        for (p in paths) {
            val target = resolveSafe(p)
            if (target.canonicalPath == canonicalRoot) continue
            if (target.exists()) {
                if (FileOps.deleteRecursive(target)) count++
            }
        }
        return count
    }

    fun copyOrMove(op: String, fromPaths: List<String>, toDir: String): Pair<Long, List<String>> {
        val destDir = resolveSafe(toDir)
        destDir.mkdirs()
        var totalBytes = 0L
        val names = mutableListOf<String>()

        for (p in fromPaths) {
            val src = resolveSafe(p)
            if (!src.exists()) continue
            var dst = File(destDir, src.name)
            if (op == "copy" && src.parentFile?.canonicalPath == destDir.canonicalPath) {
                val base = src.nameWithoutExtension
                val ext = if (src.extension.isEmpty()) "" else ".${src.extension}"
                var idx = 1
                while (dst.exists()) {
                    val suffix = if (idx == 1) " - Copy" else " - Copy ($idx)"
                    dst = File(destDir, "$base$suffix$ext")
                    idx++
                }
            }
            val bytes = FileOps.sizeOf(src)
            if (op == "move") {
                if (src.canonicalPath != dst.canonicalPath) {
                    if (dst.exists()) FileOps.deleteRecursive(dst)
                    if (!src.renameTo(dst)) {
                        FileOps.copyRecursive(src, dst)
                        FileOps.deleteRecursive(src)
                    }
                }
            } else {
                FileOps.copyRecursive(src, dst)
            }
            totalBytes += bytes
            names.add(dst.name)
        }
        return Pair(totalBytes, names)
    }

    fun getStorageCapacity(): Pair<Long, Long> {
        return try {
            val stat = StatFs(storageRoot.absolutePath)
            val total = stat.totalBytes
            val used = total - stat.availableBytes
            Pair(total, used)
        } catch (_: Exception) {
            Pair(128L * 1024 * 1024 * 1024, 48L * 1024 * 1024 * 1024)
        }
    }

    /**
     * Finds entries whose name contains the query, in one folder or down the whole tree.
     *
     * The phone's browser could already sort by name, size, type and date, and the PC could already
     * type-ahead filter the folder it had open - and neither could answer "where is that file", which
     * is the question people actually ask a file manager. This is the phone's half of one shared
     * contract: substring match, case-insensitive, folders before files, and an explicit statement of
     * how much was searched.
     *
     * Two rules match the PC's implementation exactly, because a search that behaves differently on
     * the two sides of the same link is two features and not one:
     *  - symbolic links are never walked and never reported. A link can point at an ancestor (an
     *    infinite walk) or outside [storageRoot] (an escape), and `resolveSafe` guards a path that is
     *    handed to it, not one discovered by walking;
     *  - a folder that cannot be read is counted as truncation and skipped, not thrown. On Android
     *    that is ordinary: another app's private directory, a USB volume that was pulled mid-walk.
     *
     * `truncated` is the field that keeps the answer honest. "No matches" and "no matches in the part
     * I managed to look at" are different answers, and a phone screen that cannot tell them apart
     * sends the user hunting for a file that is there.
     */
    fun search(virtualPath: String?, query: String?, recursive: Boolean, limit: Int): JSONObject {
        val started = System.currentTimeMillis()
        val cap = if (limit in 1..1000) limit else SEARCH_DEFAULT_LIMIT
        val needle = (query ?: "").trim().lowercase()

        val res = JSONObject()
        res.put("query", query ?: "")
        res.put("recursive", recursive)

        fun unfinished(root: String, error: String?): JSONObject {
            res.put("root", root)
            res.put("items", JSONArray())
            res.put("matched", 0)
            res.put("scanned", 0)
            res.put("foldersWalked", 0)
            res.put("truncated", false)
            res.put("elapsedMs", (System.currentTimeMillis() - started).coerceAtLeast(1L))
            if (error != null) res.put("error", error)
            return res
        }

        // An empty query matching everything is not a search result, it is a directory listing wearing
        // a search's clothes - and it would report a match count nobody asked for.
        if (needle.isEmpty()) {
            val root = runCatching { normalizeVirtualPath(resolveSafe(virtualPath)) }.getOrDefault("/")
            return unfinished(root, "A search needs something to look for.")
        }

        val dir = runCatching { resolveSafe(virtualPath) }.getOrNull()
            ?: return unfinished("/", "That folder is outside the phone's shared storage.")
        if (!dir.exists() || !dir.isDirectory) {
            return unfinished(normalizeVirtualPath(dir), "That folder is not there, so there was nothing to search.")
        }

        val rows = ArrayList<AndroidVfsEntry>()
        var matched = 0
        var scanned = 0L
        var foldersWalked = 0
        var truncated = false

        // Breadth-first and iterative: a recursive walk over a deep tree can exhaust the stack on a
        // phone, and breadth-first reports the matches nearest the starting folder first.
        val queue = ArrayDeque<File>()
        queue.addLast(dir)

        while (queue.isNotEmpty()) {
            val current = queue.removeFirst()
            val children = current.listFiles()
            if (children == null) {
                truncated = true
                continue
            }
            foldersWalked += 1
            for (child in children) {
                if (scanned >= SEARCH_SCAN_LIMIT) {
                    truncated = true
                    break
                }
                val name = child.name
                if (name.startsWith(".")) continue
                val isLink = runCatching { Files.isSymbolicLink(child.toPath()) }.getOrDefault(false)
                if (isLink) continue

                scanned += 1
                val isDir = child.isDirectory
                if (name.lowercase().contains(needle)) {
                    matched += 1
                    if (rows.size < cap) rows.add(toEntry(child)) else truncated = true
                }
                if (isDir && recursive) queue.addLast(child)
            }
            if (scanned >= SEARCH_SCAN_LIMIT) break
        }

        // Same ordering as every listing on both sides: folders first, then name.
        rows.sortWith(object : Comparator<AndroidVfsEntry> {
            override fun compare(a: AndroidVfsEntry, b: AndroidVfsEntry): Int {
                if (a.isDirectory != b.isDirectory) return if (a.isDirectory) -1 else 1
                val cmp = a.name.lowercase().compareTo(b.name.lowercase())
                return if (cmp != 0) cmp else a.name.compareTo(b.name)
            }
        })

        val arr = JSONArray()
        rows.forEach { arr.put(it.toJson()) }
        res.put("root", normalizeVirtualPath(dir))
        res.put("items", arr)
        // `matched` reports the truth even when `items` is capped, so "3 of 412 returned" is legible.
        res.put("matched", matched)
        res.put("scanned", scanned)
        res.put("foldersWalked", foldersWalked)
        res.put("truncated", truncated)
        res.put("elapsedMs", (System.currentTimeMillis() - started).coerceAtLeast(1L))
        return res
    }

    fun listAsJson(virtualPath: String?): JSONObject {
        val (cur, items) = listDirectory(virtualPath)
        val arr = JSONArray()
        items.forEach { arr.put(it.toJson()) }
        val res = JSONObject()
        res.put("currentPath", cur)
        res.put("items", arr)
        return res
    }
}
