package com.chainit.android.ui

import android.app.Activity
import android.content.Intent
import android.database.Cursor
import android.net.Uri
import android.os.Bundle
import android.provider.OpenableColumns
import android.widget.Toast
import com.chainit.android.service.SiblingDaemonService

/**
 * Receives another app's share and sends it to the PC without ever showing a screen (v3.0.0).
 *
 * This is the piece that makes "no need to open apps in order to share files" literally true. Before
 * it, sending a photo to the PC meant: open ChainIt, open PC files, tap Send file here, pick the
 * photo, watch a progress overlay, wait for it. Now the photo app's own share sheet lists ChainIt, the
 * user taps it, and the file goes - this activity is themed NoDisplay, does its work in a few
 * milliseconds, and finishes before the share sheet has even closed.
 *
 * Everything is deliberately minimal and defensive:
 *  - no UI is created, so nothing can be left on screen if the send fails;
 *  - the work is handed to [SiblingDaemonService] rather than done here, because a large file over
 *    Bluetooth outlives this activity by minutes and an activity that finishes takes its threads with
 *    it;
 *  - a share with no usable URI is reported in a toast. The alternative is a tap that appears to
 *    succeed and sends nothing, which is the worst possible failure for a feature whose whole promise
 *    is that the user does not have to look.
 */
class ShareToPcActivity : Activity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        try {
            handleShare(intent)
        } catch (t: Throwable) {
            toast("ChainIt could not read that share (${t.javaClass.simpleName}).")
        }
        // No window was ever created, so finish() is all there is to tear down.
        finish()
    }

    override fun onNewIntent(intent: Intent?) {
        super.onNewIntent(intent)
        try {
            if (intent != null) handleShare(intent)
        } catch (_: Throwable) {
        }
        finish()
    }

    private fun handleShare(intent: Intent?) {
        if (intent == null) {
            toast("Nothing was shared.")
            return
        }

        val uris = ArrayList<Uri>()
        val names = ArrayList<String>()

        // ACTION_SEND_MULTIPLE arrives as a parcelled list; ACTION_SEND as a single stream (or, for
        // some senders, only as the intent's own data URI).
        val multiple = runCatching { intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM) }.getOrNull()
        if (multiple != null && multiple.isNotEmpty()) {
            for (uri in multiple) {
                if (uri == null) continue
                uris.add(uri)
                names.add(displayName(uri))
            }
        } else {
            val single = runCatching { intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM) }.getOrNull()
                ?: intent.data
            if (single != null) {
                uris.add(single)
                names.add(displayName(single))
            }
        }

        if (uris.isEmpty()) {
            // Text-only shares have no file to send. Saying so beats sending nothing silently.
            toast(if (intent.hasExtra(Intent.EXTRA_TEXT)) {
                "ChainIt sends files, not text. Share a photo, document or video instead."
            } else {
                "That app did not hand ChainIt a file."
            })
            return
        }

        val service = Intent(this, SiblingDaemonService::class.java).apply {
            action = SiblingDaemonService.ACTION_SHARE_SEND
            putParcelableArrayListExtra(SiblingDaemonService.EXTRA_SHARE_URIS, uris)
            putStringArrayListExtra(SiblingDaemonService.EXTRA_SHARE_NAMES, names)
            putExtra(SiblingDaemonService.EXTRA_SHARE_DIR, SiblingDaemonService.SHARE_INBOX_DIR)
        }
        val started = runCatching { startForegroundService(service) }.isSuccess
        if (!started) {
            toast("ChainIt's background service could not start, so nothing was sent.")
            return
        }

        toast(
            if (uris.size == 1) {
                "Sending ${names[0]} to the PC \\u2014 progress is in ChainIt's notification"
            } else {
                "Sending ${uris.size} files to the PC \\u2014 progress is in ChainIt's notification"
            }
        )
    }

    /** The sender's own file name, or a timestamped fallback. Never guesses an extension. */
    private fun displayName(uri: Uri): String {
        var name = ""
        runCatching {
            val cursor: Cursor? = contentResolver.query(uri, null, null, null, null)
            cursor?.use { c ->
                val idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (idx >= 0 && c.moveToFirst()) name = c.getString(idx) ?: ""
            }
        }
        if (name.isNotBlank()) return name
        // A content URI's last segment is often the file name; if not, the timestamp is honest.
        val last = uri.lastPathSegment ?: ""
        return if (last.isNotBlank() && !last.startsWith(":")) last else "phone_share_${System.currentTimeMillis()}"
    }

    private fun toast(message: String) {
        runCatching { Toast.makeText(this, message, Toast.LENGTH_LONG).show() }
    }
}
