package io.github.minhaj1324.jhotpot

import android.Manifest
import android.app.Activity
import android.app.DownloadManager
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Base64
import android.webkit.URLUtil
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.io.File
import java.net.URLDecoder
import java.util.concurrent.Executors

/**
 * Shows the Jhotpot web app in a WebView and adds what a website cannot do:
 * YouTube downloads with the NewPipe engine, saving files to Downloads, and the Share menu entry.
 */
class MainActivity : Activity() {

    private lateinit var web: WebView
    private var reply: JavaScriptReplyProxy? = null
    private val io = Executors.newFixedThreadPool(3)
    private val main = Handler(Looper.getMainLooper())

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        web = WebView(this)
        setContentView(web)
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            userAgentString = "$userAgentString JhotpotApp/${BuildConfig.VERSION_NAME}"
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(web, "JhotpotNative", setOf(ORIGIN)) { _, message, _, _, replyProxy ->
                reply = replyProxy
                message.data?.let { handle(it) }
            }
        }
        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = route(request.url)
        }
        web.webChromeClient = WebChromeClient()
        web.setDownloadListener { url, _, disposition, mime, _ -> enqueue(url, disposition, mime) }

        if (Build.VERSION.SDK_INT <= 28 &&
            checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(Manifest.permission.WRITE_EXTERNAL_STORAGE), 1)
        }
        web.loadUrl(startUrl(intent))
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (intent.action == Intent.ACTION_SEND) web.loadUrl(startUrl(intent))
    }

    @Deprecated("Back navigation inside the web app")
    override fun onBackPressed() {
        if (web.canGoBack()) web.goBack() else @Suppress("DEPRECATION") super.onBackPressed()
    }

    /** Text shared from another app arrives as ?text=…&auto=1, and the web app starts the download. */
    private fun startUrl(i: Intent?): String {
        val shared = if (i?.action == Intent.ACTION_SEND) {
            i.getStringExtra(Intent.EXTRA_TEXT) ?: i.getStringExtra(Intent.EXTRA_SUBJECT)
        } else null
        return "$BASE?app=android" + (shared?.let { "&auto=1&text=" + Uri.encode(it) } ?: "")
    }

    /** Our own pages stay in the app; everything else opens in the right app or the browser. */
    private fun route(uri: Uri): Boolean {
        if (uri.scheme == "https" && uri.host == HOST && (uri.path ?: "").startsWith(PATH)) return false
        try {
            val intent = if (uri.scheme == "intent") Intent.parseUri(uri.toString(), Intent.URI_INTENT_SCHEME)
            else Intent(Intent.ACTION_VIEW, uri)
            startActivity(intent)
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(this, "এই লিংক খোলার মতো অ্যাপ নেই", Toast.LENGTH_SHORT).show()
        } catch (_: Exception) {
        }
        return true
    }

    /** Normal download links (TikTok, Facebook, Instagram, X) go to Android's download manager. */
    private fun enqueue(url: String, disposition: String?, mime: String?) {
        if (!url.startsWith("http")) return
        val utf8 = disposition?.let { Regex("filename\\*=UTF-8''([^;]+)", RegexOption.IGNORE_CASE).find(it)?.groupValues?.get(1) }
        val name = (utf8?.let { URLDecoder.decode(it, "UTF-8") } ?: URLUtil.guessFileName(url, disposition, mime))
            .replace("/", " ")
        val req = DownloadManager.Request(Uri.parse(url))
            .setTitle(name)
            .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, "Minazuki/$name")
        mime?.let { req.setMimeType(it) }
        (getSystemService(DOWNLOAD_SERVICE) as DownloadManager).enqueue(req)
        Toast.makeText(this, "ডাউনলোড শুরু হয়েছে: Downloads/Minazuki", Toast.LENGTH_SHORT).show()
    }

    // ------------------------------------------------------------ messages from the web app

    private fun handle(data: String) {
        val m = try { JSONObject(data) } catch (_: Exception) { return }
        val id = m.optInt("id")
        when (m.optString("cmd")) {
            "hello" -> send(JSONObject().put("id", id).put("ok", true).put("version", BuildConfig.VERSION_NAME))
            "yt" -> io.execute {
                try {
                    send(YouTubeEngine.lookup(m.getString("url")).put("id", id).put("ok", true))
                } catch (e: Throwable) {
                    send(error(id, e))
                }
            }
            "ytdl" -> io.execute {
                try {
                    var last = 0L
                    val name = YouTubeEngine.download(this, m.getString("key")) { stage, got, total ->
                        val now = SystemClock.uptimeMillis()
                        if (now - last > 300 || stage == "merge" || stage == "save") {
                            last = now
                            send(JSONObject().put("id", id).put("progress", true).put("stage", stage).put("got", got).put("total", total))
                        }
                    }
                    send(JSONObject().put("id", id).put("ok", true).put("name", name))
                } catch (e: Throwable) {
                    send(error(id, e))
                }
            }
            "save" -> io.execute {
                try {
                    val tmp = File(cacheDir, "blob-$id").apply { writeBytes(Base64.decode(m.getString("b64"), Base64.DEFAULT)) }
                    val name = YouTubeEngine.save(this, tmp, m.getString("name"), m.optString("mime", "application/octet-stream"))
                    tmp.delete()
                    send(JSONObject().put("id", id).put("ok", true).put("name", name))
                } catch (e: Throwable) {
                    send(error(id, e))
                }
            }
        }
    }

    private fun error(id: Int, e: Throwable): JSONObject {
        val name = e.javaClass.simpleName
        val msg = when {
            name.contains("AgeRestricted") -> "বয়সসীমা থাকা ভিডিও লগইন ছাড়া নামানো যায় না।"
            name.contains("Private") -> "ভিডিওটি প্রাইভেট।"
            name.contains("GeographicRestriction") -> "ভিডিওটি আপনার দেশে বন্ধ।"
            name.contains("ContentNotAvailable") || name.contains("ContentNotSupported") -> "ভিডিওটি পাওয়া যায়নি বা সাপোর্ট করে না।"
            name.contains("ReCaptcha") -> "YouTube কিছুক্ষণের জন্য আটকে দিয়েছে। একটু পরে চেষ্টা করুন।"
            e is java.io.IOException && e.message?.any { it in 'ঀ'..'৿' } == true -> e.message!!
            else -> "YouTube থেকে আনা যায়নি ($name)। অ্যাপ আপডেট আছে কিনা দেখুন, বা একটু পরে চেষ্টা করুন।"
        }
        return JSONObject().put("id", id).put("ok", false).put("error", msg)
    }

    private fun send(o: JSONObject) {
        val s = o.toString()
        main.post { reply?.postMessage(s) }
    }

    companion object {
        private const val HOST = "minhaj1324.github.io"
        private const val PATH = "/jhotpot-downloade"
        private const val ORIGIN = "https://$HOST"
        private const val BASE = "https://$HOST$PATH/"
    }
}
