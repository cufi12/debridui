package com.debridui.mobile

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast

/**
 * Touch-first DebridUI wrapper for Android phones.
 * Authentication stays on the same HTTPS origin and WebView cookie storage is enabled.
 */
class MainActivity : Activity() {
    private lateinit var webView: WebView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = Color.rgb(12, 12, 12)
        window.navigationBarColor = Color.BLACK

        val cookies = CookieManager.getInstance()
        cookies.setAcceptCookie(true)

        webView = WebView(this).apply {
            setBackgroundColor(Color.rgb(12, 12, 12))
            isFocusable = true
            isFocusableInTouchMode = true

            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                loadsImagesAutomatically = true
                javaScriptCanOpenWindowsAutomatically = false
                setSupportMultipleWindows(false)
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                allowFileAccess = false
                allowContentAccess = false
                cacheMode = WebSettings.LOAD_DEFAULT
                mediaPlaybackRequiresUserGesture = true
            }

            cookies.setAcceptThirdPartyCookies(this, true)
            webChromeClient = WebChromeClient()
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(
                    view: WebView,
                    request: WebResourceRequest
                ): Boolean = openExternalScheme(request.url)

                @Suppress("DEPRECATION")
                override fun shouldOverrideUrlLoading(view: WebView, url: String): Boolean =
                    openExternalScheme(Uri.parse(url))

                override fun onPageFinished(view: WebView, url: String) {
                    super.onPageFinished(view, url)
                    cookies.flush()
                }

                override fun onReceivedError(
                    view: WebView,
                    request: WebResourceRequest,
                    error: WebResourceError
                ) {
                    super.onReceivedError(view, request, error)
                    if (request.isForMainFrame) {
                        Toast.makeText(
                            this@MainActivity,
                            "Verbindung fehlgeschlagen. Bitte Internetverbindung prüfen.",
                            Toast.LENGTH_LONG
                        ).show()
                    }
                }
            }
        }

        setContentView(webView)
        if (savedInstanceState == null) {
            webView.loadUrl("https://debridui-vxparser-integration-test.onrender.com/login")
        } else {
            webView.restoreState(savedInstanceState)
        }
    }

    private fun openExternalScheme(uri: Uri): Boolean {
        val scheme = uri.scheme?.lowercase() ?: return false
        if (scheme == "https" || scheme == "http") return false

        // Handle VLC intent:// links from the embedded IPTV page.
        return try {
            val launchIntent = if (scheme == "intent") {
                Intent.parseUri(uri.toString(), Intent.URI_INTENT_SCHEME).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
            } else {
                Intent(Intent.ACTION_VIEW, uri)
            }
            val resolved = launchIntent.resolveActivity(packageManager)
            if (resolved == null) {
                val fallbackUrl = launchIntent.getStringExtra("browser_fallback_url")
                if (!fallbackUrl.isNullOrBlank()) {
                    startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(fallbackUrl)))
                } else {
                    Toast.makeText(this, "VLC-Link kann nicht geöffnet werden. Bitte VLC aktualisieren.", Toast.LENGTH_LONG).show()
                }
            } else {
                startActivity(launchIntent)
            }
            true
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(this, "VLC konnte den Sender nicht öffnen.", Toast.LENGTH_LONG).show()
            true
        } catch (_: Exception) {
            Toast.makeText(this, "Der VLC-Link ist ungültig oder konnte nicht geöffnet werden.", Toast.LENGTH_LONG).show()
            true
        }
    }

    @Deprecated("Deprecated by Android; retained for compatibility with older devices")
    override fun onBackPressed() {
        if (::webView.isInitialized && webView.canGoBack()) {
            webView.goBack()
        } else {
            super.onBackPressed()
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        if (::webView.isInitialized) webView.saveState(outState)
        super.onSaveInstanceState(outState)
    }

    override fun onDestroy() {
        if (::webView.isInitialized) {
            webView.stopLoading()
            webView.destroy()
        }
        super.onDestroy()
    }
}
