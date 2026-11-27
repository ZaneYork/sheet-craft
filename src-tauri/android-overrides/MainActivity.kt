package cn.zaneyork.sheetcraft

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.OpenableColumns
import android.webkit.JavascriptInterface
import android.webkit.MimeTypeMap
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

class MainActivity : TauriActivity() {
  private val intentLock = Any()
  private var mainWebView: WebView? = null
  private var pendingIntentJson: String? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    handleIncomingIntent(intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    handleIncomingIntent(intent)
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    mainWebView = webView
    webView.addJavascriptInterface(AndroidIntentBridge(), "__SHEETCRAFT_ANDROID__")
    notifyWebViewIfPending()
  }

  inner class AndroidIntentBridge {
    @JavascriptInterface
    fun takePendingIntentFiles(): String {
      synchronized(intentLock) {
        val payload = pendingIntentJson ?: ""
        pendingIntentJson = null
        return payload
      }
    }
  }

  private fun notifyWebViewIfPending() {
    val hasPending = synchronized(intentLock) { pendingIntentJson != null }
    if (!hasPending) return
    val wv = mainWebView ?: return
    wv.post {
      wv.evaluateJavascript(
        "window.dispatchEvent(new Event('sheetcraft-android-intent'));",
        null
      )
    }
  }

  private fun handleIncomingIntent(intent: Intent?) {
    if (intent == null) return
    val action = intent.action ?: return
    val uris = ArrayList<Uri>()

    when (action) {
      Intent.ACTION_VIEW -> {
        intent.data?.let { uris.add(it) }
      }
      Intent.ACTION_SEND -> {
        extractSingleStreamUri(intent)?.let { uris.add(it) }
      }
      Intent.ACTION_SEND_MULTIPLE -> {
        uris.addAll(extractMultipleStreamUris(intent))
      }
      else -> return
    }

    // Fallback to ClipData if EXTRA_STREAM / data was empty
    if (uris.isEmpty()) {
      val clip = intent.clipData
      if (clip != null) {
        for (i in 0 until clip.itemCount) {
          clip.getItemAt(i)?.uri?.let { uris.add(it) }
        }
      }
    }

    if (uris.isEmpty()) return

    val importedPaths = ArrayList<String>()
    val batchId = System.currentTimeMillis()
    for ((idx, uri) in uris.withIndex()) {
      copyUriToCache(uri, batchId, idx)?.let { importedPaths.add(it) }
    }
    if (importedPaths.isEmpty()) return

    pruneOldImports()

    val actionKind = when (action) {
      Intent.ACTION_SEND_MULTIPLE -> "send_multiple"
      Intent.ACTION_SEND -> "send"
      else -> "view"
    }

    val payload = JSONObject().apply {
      put("action", actionKind)
      put("files", JSONArray(importedPaths))
    }.toString()

    synchronized(intentLock) {
      pendingIntentJson = payload
    }
    notifyWebViewIfPending()
  }

  @Suppress("DEPRECATION")
  private fun extractSingleStreamUri(intent: Intent): Uri? {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
    } else {
      intent.getParcelableExtra(Intent.EXTRA_STREAM)
    }
  }

  @Suppress("DEPRECATION")
  private fun extractMultipleStreamUris(intent: Intent): List<Uri> {
    val list = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
    } else {
      intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM)
    }
    return list ?: emptyList()
  }

  private fun resolveDisplayName(uri: Uri): String {
    var name: String? = null
    if (uri.scheme == "content") {
      try {
        contentResolver.query(
          uri,
          arrayOf(OpenableColumns.DISPLAY_NAME),
          null,
          null,
          null
        )?.use { cursor ->
          if (cursor.moveToFirst()) {
            val col = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            if (col >= 0) {
              name = cursor.getString(col)
            }
          }
        }
      } catch (_: Exception) {
        // Fallback below
      }
    }
    if (name.isNullOrBlank()) {
      name = uri.lastPathSegment?.substringAfterLast('/')?.substringAfterLast(':')
    }
    var safe = (name ?: "表格文件")
      .replace(Regex("[\\\\/:*?\"<>|]"), "_")
      .trim()
    if (safe.isEmpty() || safe == "." || safe == "..") {
      safe = "表格文件"
    }
    // Append extension from MIME type if missing
    if (!safe.contains('.')) {
      val mime = try {
        contentResolver.getType(uri)
      } catch (_: Exception) {
        null
      }
      val ext = mime?.let { MimeTypeMap.getSingleton().getExtensionFromMimeType(it) }
      if (!ext.isNullOrBlank()) {
        safe = "$safe.$ext"
      }
    }
    return safe
  }

  private fun copyUriToCache(uri: Uri, batchId: Long, index: Int): String? {
    return try {
      val displayName = resolveDisplayName(uri)
      val importDir = File(cacheDir, "shared_imports/${batchId}_$index")
      if (!importDir.exists()) {
        importDir.mkdirs()
      }
      val target = File(importDir, displayName)
      contentResolver.openInputStream(uri)?.use { input ->
        target.outputStream().use { output ->
          input.copyTo(output)
        }
      } ?: return null
      target.absolutePath
    } catch (_: Exception) {
      null
    }
  }

  private fun pruneOldImports() {
    try {
      val root = File(cacheDir, "shared_imports")
      val children = root.listFiles() ?: return
      if (children.size <= 15) return
      children.sortByDescending { it.lastModified() }
      for (i in 15 until children.size) {
        children[i].deleteRecursively()
      }
    } catch (_: Exception) {
      // Best-effort cleanup
    }
  }
}
