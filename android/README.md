# SaveVido Android

Separate Android WebView client; Windows desktop source is not changed.

- Minimum Android 6.0 (API 23)
- Existing SaveVido downloader UI is rendered responsively
- Location permission is requested only when the page asks for geolocation
- HTTP downloads use Android DownloadManager; Blob downloads are saved via MediaStore
- API origin: https://savevido.vercel.app/

This is a development/test build. The Flask backend currently uses background job threads and filesystem/database state. Those operations must be verified on Vercel before claiming full Android feature parity.

Build: `gradle assembleDebug`
APK: `app/build/outputs/apk/debug/app-debug.apk`
