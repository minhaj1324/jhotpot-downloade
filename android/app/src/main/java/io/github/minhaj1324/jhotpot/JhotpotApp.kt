package io.github.minhaj1324.jhotpot

import android.app.Application
import io.github.minhaj1324.jhotpot.potoken.PoTokenProviderImpl
import org.schabi.newpipe.extractor.NewPipe
import org.schabi.newpipe.extractor.services.youtube.extractors.YoutubeStreamExtractor

/** Starts the NewPipe engine (used for YouTube) once, when the app starts. */
class JhotpotApp : Application() {
    override fun onCreate() {
        super.onCreate()
        instance = this
        NewPipe.init(NpDownloader.init())
        YoutubeStreamExtractor.setPoTokenProvider(PoTokenProviderImpl)
    }

    companion object {
        lateinit var instance: JhotpotApp
    }
}
