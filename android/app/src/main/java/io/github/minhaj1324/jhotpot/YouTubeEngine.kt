package io.github.minhaj1324.jhotpot

import android.content.ContentValues
import android.content.Context
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaMuxer
import android.media.MediaScannerConnection
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import org.schabi.newpipe.extractor.MediaFormat
import org.schabi.newpipe.extractor.ServiceList
import org.schabi.newpipe.extractor.services.youtube.YoutubeParsingHelper
import org.schabi.newpipe.extractor.stream.DeliveryMethod
import org.schabi.newpipe.extractor.stream.Stream
import org.schabi.newpipe.extractor.stream.StreamInfo
import org.schabi.newpipe.extractor.stream.VideoStream
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.nio.ByteBuffer
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/** YouTube lookups and downloads on the phone itself, using the NewPipe engine. */
object YouTubeEngine {

    private class Plan(val name: String, val mime: String, val single: String?, val video: String?, val audio: String?)

    private val plans = ConcurrentHashMap<String, Plan>()
    private val BN = "০১২৩৪৫৬৭৮৯"
    private fun bn(s: String) = s.map { if (it in '0'..'9') BN[it - '0'] else it }.joinToString("")
    private fun height(v: VideoStream) = Regex("^(\\d+)").find(v.resolution ?: "")?.groupValues?.get(1)?.toIntOrNull() ?: 0
    private fun usable(s: Stream) = s.deliveryMethod == DeliveryMethod.PROGRESSIVE_HTTP && s.isUrl

    fun safeName(title: String, tag: String, ext: String): String {
        val base = title.replace(Regex("[^\\p{L}\\p{N}\\p{M} ._()-]+"), " ").replace(Regex("\\s+"), " ").trim().take(70).trim()
        return "${base.ifEmpty { "jhotpot" }}${if (tag.isNotEmpty()) " $tag" else ""}.$ext"
    }

    fun lookup(url: String): JSONObject {
        val info = StreamInfo.getInfo(ServiceList.YouTube, url)
        val title = info.name ?: "YouTube"
        val items = JSONArray()
        fun add(kind: String, label: String, quality: String, ext: String, plan: Plan) {
            val key = UUID.randomUUID().toString()
            plans[key] = plan
            items.put(JSONObject().put("kind", kind).put("label", label).put("quality", quality).put("ext", ext).put("key", key))
        }

        val audio = info.audioStreams.filter { usable(it) && it.format == MediaFormat.M4A }.maxByOrNull { it.averageBitrate }
        val videoOnly = info.videoOnlyStreams.filter {
            usable(it) && it.format == MediaFormat.MPEG_4 && (it.codec ?: "avc").startsWith("avc")
        }
        val muxed = info.videoStreams.filter { usable(it) && it.format == MediaFormat.MPEG_4 }
        val seen = HashSet<Int>()

        if (audio != null) {
            for (v in videoOnly.sortedByDescending { height(it) }) {
                val h = height(v)
                if (h > 1080 || h < 480 || !seen.add(h)) continue
                add("video", "ভিডিও ${h}p", if (h >= 720) "HD" else "", "mp4",
                    Plan(safeName(title, "${h}p", "mp4"), "video/mp4", null, v.content, audio.content))
            }
        }
        for (m in muxed.sortedByDescending { height(it) }) {
            val h = height(m)
            if (!seen.add(h)) continue
            add("video", "ভিডিও ${h}p", "", "mp4", Plan(safeName(title, "${h}p", "mp4"), "video/mp4", m.content, null, null))
        }
        if (audio != null) {
            val kbps = (audio.averageBitrate.takeIf { it > 0 } ?: audio.bitrate) / 1000
            add("audio", "অডিও M4A", if (kbps > 0) "${kbps}kbps" else "", "m4a",
                Plan(safeName(title, "", "m4a"), "audio/mp4", audio.content, null, null))
        }
        if (items.length() == 0) throw IOException("এই ভিডিওর কোনো ডাউনলোডযোগ্য ফাইল পাওয়া যায়নি।")

        return JSONObject()
            .put("platform", "youtube")
            .put("engine", "app")
            .put("title", title)
            .put("author", info.uploaderName ?: "")
            .put("thumb", info.thumbnails.maxByOrNull { it.height }?.url ?: "")
            .put("duration", info.duration)
            .put("items", items)
    }

    /** Downloads one item and saves it to Downloads/Minazuki. Returns the file name. */
    fun download(ctx: Context, key: String, progress: (String, Long, Long) -> Unit): String {
        val plan = plans[key] ?: throw IOException("লিংকের মেয়াদ শেষ। আবার খুঁজুন।")
        val dir = File(ctx.cacheDir, "dl").apply { mkdirs() }
        val out = File(dir, "out-$key")
        try {
            if (plan.single != null) {
                fetch(plan.single, out) { got, total -> progress("download", got, total) }
            } else {
                val v = File(dir, "v-$key")
                val a = File(dir, "a-$key")
                try {
                    fetch(plan.video!!, v) { got, total -> progress("video", got, total) }
                    fetch(plan.audio!!, a) { got, total -> progress("audio", got, total) }
                    progress("merge", 0, 0)
                    mux(v, a, out)
                } finally {
                    v.delete()
                    a.delete()
                }
            }
            progress("save", 0, 0)
            return save(ctx, out, plan.name, plan.mime)
        } finally {
            out.delete()
        }
    }

    // Requests YouTube files the way NewPipe's player does: POST with a tiny body, the byte range
    // in the URL (&range=), a request counter (&rn=), the right User-Agent and, for web-client
    // URLs, the Origin/Referer headers a browser would send.
    private val POST_BODY = byteArrayOf(0x78, 0)

    private fun fetch(url: String, out: File, onBytes: (Long, Long) -> Unit) {
        val client = NpDownloader.getInstance().client
        val ua = if (YoutubeParsingHelper.isVisionOsStreamingUrl(url)) YoutubeParsingHelper.getVisionOsUserAgent(null)
        else NpDownloader.USER_AGENT
        val web = YoutubeParsingHelper.isWebStreamingUrl(url)
        val total = Regex("[?&]clen=(\\d+)").find(url)?.groupValues?.get(1)?.toLongOrNull() ?: -1L
        val chunk = 2L * 1024 * 1024
        var pos = 0L
        var rn = 1
        FileOutputStream(out).use { fos ->
            while (true) {
                var u = url + "&rn=" + rn++
                if (total > 0) u += "&range=$pos-${minOf(pos + chunk, total) - 1}"
                val rb = Request.Builder().url(u)
                    .post(POST_BODY.toRequestBody())
                    .header("User-Agent", ua)
                    .header("Accept", "*/*")
                    .header("Accept-Encoding", "identity")
                if (web) {
                    rb.header("Origin", "https://www.youtube.com")
                        .header("Referer", "https://www.youtube.com/")
                        .header("Sec-Fetch-Dest", "empty")
                        .header("Sec-Fetch-Mode", "cors")
                        .header("Sec-Fetch-Site", "cross-site")
                }
                client.newCall(rb.build()).execute().use { r ->
                    if (!r.isSuccessful) throw IOException("YouTube ফাইল দিচ্ছে না (HTTP ${r.code})")
                    r.body!!.byteStream().use { ins ->
                        val buf = ByteArray(64 * 1024)
                        while (true) {
                            val n = ins.read(buf)
                            if (n < 0) break
                            fos.write(buf, 0, n)
                            pos += n
                            onBytes(pos, total)
                        }
                    }
                }
                if (total <= 0 || pos >= total) break
            }
        }
    }

    /** Joins a video-only MP4 and an M4A audio file into one MP4, without re-encoding. */
    private fun mux(video: File, audio: File, out: File) {
        val muxer = MediaMuxer(out.path, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
        val sources = listOf(video to "video/", audio to "audio/").map { (file, prefix) ->
            val ex = MediaExtractor().apply { setDataSource(file.path) }
            val track = (0 until ex.trackCount).first {
                ex.getTrackFormat(it).getString(android.media.MediaFormat.KEY_MIME)?.startsWith(prefix) == true
            }
            ex.selectTrack(track)
            ex to muxer.addTrack(ex.getTrackFormat(track))
        }
        muxer.start()
        val buf = ByteBuffer.allocate(8 * 1024 * 1024)
        val info = MediaCodec.BufferInfo()
        for ((ex, outTrack) in sources) {
            while (true) {
                val size = ex.readSampleData(buf, 0)
                if (size < 0) break
                info.set(0, size, ex.sampleTime, if (ex.sampleFlags and MediaExtractor.SAMPLE_FLAG_SYNC != 0) MediaCodec.BUFFER_FLAG_KEY_FRAME else 0)
                muxer.writeSampleData(outTrack, buf, info)
                ex.advance()
            }
            ex.release()
        }
        muxer.stop()
        muxer.release()
    }

    /** Copies a finished file into the public Downloads/Minazuki folder. */
    fun save(ctx: Context, src: File, name: String, mime: String): String {
        if (Build.VERSION.SDK_INT >= 29) {
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, name)
                put(MediaStore.Downloads.MIME_TYPE, mime)
                put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Minazuki")
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val uri = ctx.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw IOException("ফাইল সেভ করা যায়নি")
            ctx.contentResolver.openOutputStream(uri)!!.use { o -> src.inputStream().use { it.copyTo(o) } }
            values.clear()
            values.put(MediaStore.Downloads.IS_PENDING, 0)
            ctx.contentResolver.update(uri, values, null, null)
            return name
        }
        @Suppress("DEPRECATION")
        val dir = File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "Minazuki").apply { mkdirs() }
        var f = File(dir, name)
        var i = 1
        while (f.exists()) {
            f = File(dir, "${name.substringBeforeLast('.')} ($i).${name.substringAfterLast('.')}")
            i++
        }
        src.copyTo(f)
        MediaScannerConnection.scanFile(ctx, arrayOf(f.path), arrayOf(mime), null)
        return f.name
    }
}
