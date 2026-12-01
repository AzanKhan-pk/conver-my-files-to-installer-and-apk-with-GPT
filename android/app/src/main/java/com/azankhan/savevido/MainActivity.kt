package com.azankhan.savevido

import android.Manifest
import android.app.Activity
import android.app.DownloadManager
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.webkit.CookieManager
import android.webkit.DownloadListener
import android.webkit.GeolocationPermissions
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.URLUtil
import android.widget.Toast
import android.util.Base64
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import java.io.File
import java.io.FileOutputStream

class MainActivity : Activity() {
    private lateinit var webView: WebView
    private var pendingGeoCallback: GeolocationPermissions.Callback? = null
    private var pendingGeoOrigin: String? = null
    private var pendingLegacyFile: Pair<String, ByteArray>? = null
    private val geoRequestCode = 7401
    private val storageRequestCode = 7402

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = android.graphics.Color.rgb(8, 8, 14)
        window.navigationBarColor = android.graphics.Color.rgb(8, 8, 14)
        webView = WebView(this)
        webView.setBackgroundColor(android.graphics.Color.rgb(8, 8, 14))
        setContentView(webView)

        val settings = webView.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.databaseEnabled = true
        settings.setGeolocationEnabled(true)
        settings.allowFileAccess = false
        settings.allowContentAccess = true
        settings.javaScriptCanOpenWindowsAutomatically = false
        settings.setSupportMultipleWindows(false)
        settings.mixedContentMode = android.webkit.WebSettings.MIXED_CONTENT_NEVER_ALLOW
        settings.userAgentString = settings.userAgentString + " SaveVidoAndroid/0.1.0"

        CookieManager.getInstance().setAcceptCookie(true)
        webView.addJavascriptInterface(DownloadBridge(), "SaveVidoAndroid")

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val uri = request?.url ?: return false
                val host = uri.host?.lowercase() ?: return false
                if (host == "savevido.vercel.app") return false
                if (uri.scheme == "https" || uri.scheme == "http") {
                    try { startActivity(Intent(Intent.ACTION_VIEW, uri)) } catch (_: Exception) {}
                    return true
                }
                return true
            }
            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                installBlobDownloadHandler()
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onGeolocationPermissionsShowPrompt(origin: String, callback: GeolocationPermissions.Callback) {
                if (hasLocationPermission()) callback.invoke(origin, true, false)
                else {
                    pendingGeoOrigin = origin
                    pendingGeoCallback = callback
                    ActivityCompat.requestPermissions(this@MainActivity, arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION), geoRequestCode)
                }
            }
        }

        webView.setDownloadListener(DownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
            queueDownload(url, userAgent, contentDisposition, mimeType)
        })

        if (savedInstanceState != null) webView.restoreState(savedInstanceState)
        else {
            val page = assets.open("index.html").bufferedReader(Charsets.UTF_8).use { it.readText() }
            webView.loadDataWithBaseURL("https://savevido.vercel.app/", page, "text/html", "UTF-8", null)
        }
    }

    private fun installBlobDownloadHandler() {
        val script = """
          (function(){
            if(window.__saveVidoBlobHandlerInstalled)return;
            window.__saveVidoBlobHandlerInstalled=true;
            document.addEventListener('click',function(event){
              var a=event.target&&event.target.closest?event.target.closest('a[download]'):null;
              if(!a||!a.href||!a.href.startsWith('blob:'))return;
              event.preventDefault();event.stopImmediatePropagation();
              fetch(a.href).then(function(r){return r.blob();}).then(function(blob){
                var reader=new FileReader();
                reader.onloadend=function(){window.SaveVidoAndroid.saveBase64File(String(reader.result),a.download||'SaveVido-download');};
                reader.readAsDataURL(blob);
              }).catch(function(){});
            },true);
          })();
        """.trimIndent()
        webView.evaluateJavascript(script, null)
    }

    private fun hasLocationPermission(): Boolean =
        ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
        ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == geoRequestCode) {
            pendingGeoCallback?.invoke(pendingGeoOrigin, hasLocationPermission(), false)
            pendingGeoCallback = null
            pendingGeoOrigin = null
        } else if (requestCode == storageRequestCode) {
            val file = pendingLegacyFile
            pendingLegacyFile = null
            if (grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED && file != null) saveLegacyFile(file.first, file.second)
            else toast("Storage permission was denied.")
        }
    }

    private fun queueDownload(url: String, userAgent: String?, contentDisposition: String?, mimeType: String?) {
        try {
            val name = URLUtil.guessFileName(url, contentDisposition, mimeType).replace(Regex("[^A-Za-z0-9._ -]"), "_")
            val request = DownloadManager.Request(Uri.parse(url))
                .setTitle(name).setDescription("Downloading with SaveVido")
                .setMimeType(mimeType ?: "application/octet-stream")
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
            userAgent?.let { request.addRequestHeader("User-Agent", it) }
            CookieManager.getInstance().getCookie(url)?.let { request.addRequestHeader("Cookie", it) }
            (getSystemService(DOWNLOAD_SERVICE) as DownloadManager).enqueue(request)
            toast("Download added to Downloads.")
        } catch (e: Exception) { toast("Could not start download: " + (e.message ?: "unknown error")) }
    }

    private fun saveBase64File(dataUrl: String, fileName: String) {
        try {
            val comma = dataUrl.indexOf(',')
            if (comma < 0) throw IllegalArgumentException("Invalid file data")
            val bytes = Base64.decode(dataUrl.substring(comma + 1), Base64.DEFAULT)
            val safeName = fileName.replace(Regex("[^A-Za-z0-9._ -]"), "_").take(140).ifBlank { "SaveVido-download" }
            if (Build.VERSION.SDK_INT >= 29) {
                val values = ContentValues().apply {
                    put(MediaStore.Downloads.DISPLAY_NAME, safeName)
                    put(MediaStore.Downloads.MIME_TYPE, "application/octet-stream")
                    put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                    put(MediaStore.Downloads.IS_PENDING, 1)
                }
                val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: throw IllegalStateException("Could not create download file")
                contentResolver.openOutputStream(uri)?.use { it.write(bytes) } ?: throw IllegalStateException("Could not write download file")
                values.clear()
                values.put(MediaStore.Downloads.IS_PENDING, 0)
                contentResolver.update(uri, values, null, null)
                toast("Saved to Downloads: " + safeName)
            } else if (ContextCompat.checkSelfPermission(this, Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
                pendingLegacyFile = safeName to bytes
                ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.WRITE_EXTERNAL_STORAGE), storageRequestCode)
            } else saveLegacyFile(safeName, bytes)
        } catch (e: Exception) { toast("Could not save file: " + (e.message ?: "unknown error")) }
    }

    private fun saveLegacyFile(name: String, bytes: ByteArray) {
        val folder = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
        folder.mkdirs()
        FileOutputStream(File(folder, name)).use { it.write(bytes) }
        toast("Saved to Downloads: " + name)
    }

    private fun toast(message: String) = runOnUiThread { Toast.makeText(this, message, Toast.LENGTH_LONG).show() }

    override fun onSaveInstanceState(outState: Bundle) {
        webView.saveState(outState)
        super.onSaveInstanceState(outState)
    }

    @Deprecated("WebView back navigation")
    override fun onBackPressed() {
        if (webView.canGoBack()) webView.goBack() else super.onBackPressed()
    }

    inner class DownloadBridge {
        @JavascriptInterface
        fun saveBase64File(dataUrl: String, filename: String) {
            runOnUiThread { this@MainActivity.saveBase64File(dataUrl, filename) }
        }
    }
}
