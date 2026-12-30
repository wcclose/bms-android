package cn.local.bmsbridge

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.location.Geocoder
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Looper
import android.provider.MediaStore
import android.util.Base64
import android.view.View
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale

class MainActivity : Activity() {

    companion object {
        const val VERSION = "1.0.8"
        private const val REQ_PERMISSIONS = 1001
        private const val REQ_BLE_SCAN = 1002
        private const val BLE_SCAN_MS = 12000L
        private const val ALERT_CHANNEL = "bms_alerts"
    }

    private lateinit var webView: WebView
    private lateinit var prefs: SharedPreferences
    private lateinit var assetServer: AssetServer
    private lateinit var ble: BleBridge

    private var uiReady = false
    private var pendingDeepLink: String? = null
    private var pendingBleScan = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = getSharedPreferences("bms", Context.MODE_PRIVATE)

        assetServer = AssetServer(assets)
        try { assetServer.start() } catch (e: Exception) { }

        webView = WebView(this)
        setContentView(webView)

        ble = BleBridge(this) { type, data -> emit(type, data) }
        GeoBus.onFix = { location -> emit("gps_fix", buildFix(location)) }
        GeoBus.onState = { emitGpsState() }

        setupWebView()
        ensureAlertChannel()
        handleIntent(intent)
        requestStartupPermissions()
    }

    override fun onNewIntent(intent: Intent?) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntent(intent)
    }

    override fun onDestroy() {
        try { ble.disconnect() } catch (e: Exception) { }
        assetServer.stop()
        super.onDestroy()
    }

    // ---------------------------------------------------------------- WebView

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupWebView() {
        webView.setBackgroundColor(Color.parseColor("#0b1620"))
        val settings = webView.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.databaseEnabled = true
        settings.mediaPlaybackRequiresUserGesture = false
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
        settings.userAgentString = settings.userAgentString + " BMSHudAndroid/" + VERSION

        webView.addJavascriptInterface(HostApi(), "AndroidHost")
        webView.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
            }
        }

        // 注入原生桥（安卓 JavascriptInterface，无跨平台兼容层）
        val bridgeSource = try {
            assets.open("web/native-bridge.js").bufferedReader().use { it.readText() }
        } catch (e: Exception) {
            ""
        }

        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            WebViewCompat.addDocumentStartJavaScript(webView, "window.__BMS_ANDROID__ = " + bootstrapJson() + ";", setOf("*"))
            WebViewCompat.addDocumentStartJavaScript(webView, bridgeSource, setOf("*"))
        }

        val port = assetServer.port
        webView.loadUrl("http://127.0.0.1:$port/index.html?v=" + System.currentTimeMillis())
    }

    private fun bootstrapJson(): String {
        val prefBundle = JSONObject()
        prefs.all.forEach { (key, value) ->
            if (key.startsWith("bms.pref.") && value is String) {
                prefBundle.put(key.removePrefix("bms.pref."), value)
            }
        }
        return JSONObject()
            .put("version", VERSION)
            .put("themeMode", prefs.getString("themeMode", "system"))
            .put("keepScreenOn", prefs.getBoolean("keepScreenOn", false))
            .put("noticeAcceptedVersion", prefs.getInt("noticeAccepted", 0))
            .put("prefs", prefBundle)
            .toString()
    }

    inner class HostApi {
        @JavascriptInterface
        fun post(raw: String) {
            try {
                val message = JSONObject(raw)
                val action = message.optString("action")
                val payload = message.optJSONObject("payload") ?: JSONObject()
                runOnUiThread { dispatch(action, payload) }
            } catch (e: Exception) {
            }
        }
    }

    // ---------------------------------------------------------------- 事件回推

    private fun emit(type: String, data: JSONObject) {
        if (!::webView.isInitialized) return
        val envelope = JSONObject().put("type", type).put("data", data)
        val literal = JSONObject.quote(envelope.toString())
        runOnUiThread {
            try {
                webView.evaluateJavascript("window.__bmsAndroidEvent && window.__bmsAndroidEvent($literal)", null)
            } catch (e: Exception) {
            }
        }
    }

    // ---------------------------------------------------------------- 动作分发

    private fun dispatch(action: String, payload: JSONObject) {
        when (action) {
            "ui_ready" -> {
                uiReady = true
                emit("app_info", JSONObject().put("version", VERSION))
                emit("system_theme", JSONObject().put("dark", isDarkMode()))
                emit("entitlement", entitlementJson())
                emitGpsState()
                pendingDeepLink?.let { url ->
                    pendingDeepLink = null
                    emit("deep_link", JSONObject().put("url", url))
                }
            }

            "pref_set" -> {
                val key = payload.optString("key")
                if (key.isNotEmpty()) {
                    prefs.edit().putString("bms.pref.$key", payload.optString("value")).apply()
                }
            }

            "select_bms" -> startBleScan()
            "ble_scan_stop" -> ble.stopScanStream()

            "ble_connect" -> ble.connect(payload.optString("id"))
            "ble_disconnect" -> ble.disconnect()
            "ble_subscribe" -> ble.subscribe(payload.optString("service"), payload.optString("characteristic"))
            "ble_write" -> {
                val service = payload.optString("service")
                val characteristic = payload.optString("characteristic")
                val bytes = hexToBytes(payload.optString("hex"))
                if (service.isNotEmpty() && characteristic.isNotEmpty() && bytes.isNotEmpty()) {
                    ble.write(service, characteristic, bytes, payload.optBoolean("withResponse", false))
                }
            }

            "gps_permission" -> requestLocationPermission()
            "gps_set" -> if (payload.optBoolean("enabled", false)) startGeo() else stopGeo()
            "gps_locate" -> locateOnce()
            "gps_trip_start" -> startGeo()
            "gps_trip_stop" -> stopGeo()
            "gps_trip_reset", "gps_track_ack" -> { }

            "theme_applied" -> prefs.edit().putString("themeMode", payload.optString("mode", "system")).apply()
            "set_keep_screen_on" -> {
                val enabled = payload.optBoolean("enabled", false)
                prefs.edit().putBoolean("keepScreenOn", enabled).apply()
                runOnUiThread {
                    if (enabled) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                    else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                }
            }
            "set_orientation" -> {
                val mode = payload.optString("mode", "portrait")
                requestedOrientation = if (mode == "landscape") {
                    ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                } else {
                    ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
                }
            }
            "set_immersive" -> applyImmersive(payload.optBoolean("enabled", false))

            "notice_accepted" -> prefs.edit().putInt("noticeAccepted", payload.optInt("version", 1)).apply()
            "notice_declined" -> { }

            "notify_permission" -> requestNotifyPermission()
            "notify_local" -> postAlert(
                payload.optString("title", "BMS 提醒"),
                payload.optString("body", "")
            )

            "save_image" -> saveImage(payload.optString("data"), payload.optString("name", "bms_share"))
            "open_external" -> openExternal(payload.optString("url", "https://suixing.cc"))
            "open_douyin" -> openExternal("snssdk1128://")

            "geocode_addresses" -> geocode(payload.optJSONArray("items"))

            else -> emit("toast", JSONObject().put("message", "安卓版暂未实现：$action"))
        }
    }

    private fun entitlementJson(): JSONObject = JSONObject()
        .put("loggedIn", true)
        .put("email", "")
        .put("proActive", true)
        .put("fullProActive", true)
        .put("tierLabel", "全能")
        .put("xhCloud", false)
        .put("landDashPro", true)
        .put("expireText", "永久解锁")
        .put("landTrial", JSONObject().put("status", "pro").put("totalSec", 7200).put("remainingSec", 7200).put("startedAt", 0))

    // ---------------------------------------------------------------- 设备扫描（流式）

    /**
     * 点「扫描设备」后立刻开始扫描：每发现一台设备就回推一条 ble_scan_result，
     * 页面自己渲染弹层，不再弹系统 AlertDialog。
     * 没有扫描权限时先申请权限并记下待扫描，授权通过后在
     * onRequestPermissionsResult 里自动重试。
     */
    private fun startBleScan() {
        if (!ble.hasScanPermission()) {
            pendingBleScan = true
            requestBleScanPermissions()
            return
        }
        emit("ble_scan_started", JSONObject().put("durationMs", BLE_SCAN_MS))
        ble.scanStream(
            BLE_SCAN_MS,
            onFound = { device -> emit("ble_scan_result", device) },
            onError = { message -> emit("toast", JSONObject().put("message", message)) },
            onDone = { count -> emit("ble_scan_done", JSONObject().put("count", count)) }
        )
    }

    private fun requestBleScanPermissions() {
        val needed = mutableListOf<String>()
        if (Build.VERSION.SDK_INT >= 31) {
            if (!isGranted(Manifest.permission.BLUETOOTH_SCAN)) needed.add(Manifest.permission.BLUETOOTH_SCAN)
            if (!isGranted(Manifest.permission.BLUETOOTH_CONNECT)) needed.add(Manifest.permission.BLUETOOTH_CONNECT)
        }
        if (!isGranted(Manifest.permission.ACCESS_FINE_LOCATION)) {
            needed.add(Manifest.permission.ACCESS_FINE_LOCATION)
        }
        if (needed.isEmpty()) {
            pendingBleScan = false
            emit("toast", JSONObject().put("message", "蓝牙扫描权限被拒绝，请在系统设置中允许"))
            emit("ble_scan_done", JSONObject().put("count", 0))
            return
        }
        requestPermissions(needed.toTypedArray(), REQ_BLE_SCAN)
    }

    // ---------------------------------------------------------------- 定位

    private fun buildFix(location: Location): JSONObject {
        val payload = JSONObject()
            .put("lat", location.latitude)
            .put("lng", location.longitude)
            .put("accuracy", if (location.hasAccuracy()) location.accuracy.toDouble() else -1.0)
            .put("ts", location.time)
            .put("signal", location.hasAccuracy() && location.accuracy < 50f)
        if (location.hasSpeed()) payload.put("speedMps", location.speed.toDouble())
        return payload
    }

    private fun startGeo() {
        if (!isGranted(Manifest.permission.ACCESS_FINE_LOCATION)) {
            requestLocationPermission()
            emitGpsState("请先允许定位权限")
            return
        }
        GeoService.start(this)
        emitGpsState("定位已开始")
    }

    private fun stopGeo() {
        GeoService.stop(this)
        emitGpsState("定位已停止")
    }

    private fun locateOnce() {
        if (!isGranted(Manifest.permission.ACCESS_FINE_LOCATION)) {
            requestLocationPermission()
            return
        }
        val manager = getSystemService(Context.LOCATION_SERVICE) as? LocationManager ?: return
        try {
            val last = listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER)
                .mapNotNull { provider -> runCatching { manager.getLastKnownLocation(provider) }.getOrNull() }
                .maxByOrNull { it.time }
            if (last != null) emit("gps_fix", buildFix(last))
            manager.requestSingleUpdate(LocationManager.GPS_PROVIDER, object : LocationListener {
                override fun onLocationChanged(location: Location) {
                    emit("gps_fix", buildFix(location))
                }

                override fun onProviderEnabled(provider: String) {}
                override fun onProviderDisabled(provider: String) {}

                @Deprecated("Deprecated in Java")
                override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}
            }, Looper.getMainLooper())
        } catch (e: Exception) {
        }
    }

    private fun emitGpsState(message: String? = null) {
        val fine = isGranted(Manifest.permission.ACCESS_FINE_LOCATION)
        val background = if (Build.VERSION.SDK_INT >= 29) {
            isGranted(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
        } else {
            fine
        }
        val data = JSONObject()
            .put("permissionGranted", fine)
            .put("alwaysGranted", background)
            .put("enabled", GeoService.running)
            .put("state", if (!fine) "denied" else if (GeoService.running) "running" else "idle")
        if (message != null) data.put("message", message)
        emit("gps_state", data)
    }

    // ---------------------------------------------------------------- 权限

    private fun isGranted(permission: String): Boolean =
        ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED

    private fun requestStartupPermissions() {
        val missing = mutableListOf<String>()
        if (Build.VERSION.SDK_INT >= 31) {
            if (!isGranted(Manifest.permission.BLUETOOTH_SCAN)) missing.add(Manifest.permission.BLUETOOTH_SCAN)
            if (!isGranted(Manifest.permission.BLUETOOTH_CONNECT)) missing.add(Manifest.permission.BLUETOOTH_CONNECT)
        }
        if (!isGranted(Manifest.permission.ACCESS_FINE_LOCATION)) {
            missing.add(Manifest.permission.ACCESS_FINE_LOCATION)
            missing.add(Manifest.permission.ACCESS_COARSE_LOCATION)
        }
        if (Build.VERSION.SDK_INT >= 33 && !isGranted(Manifest.permission.POST_NOTIFICATIONS)) {
            missing.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        if (missing.isNotEmpty()) requestPermissions(missing.distinct().toTypedArray(), REQ_PERMISSIONS)
    }

    private fun requestLocationPermission() {
        val needed = mutableListOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)
        if (Build.VERSION.SDK_INT >= 29 && !isGranted(Manifest.permission.ACCESS_BACKGROUND_LOCATION)) {
            needed.add(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
        }
        requestPermissions(needed.distinct().toTypedArray(), REQ_PERMISSIONS)
    }

    private fun requestNotifyPermission() {
        if (Build.VERSION.SDK_INT >= 33 && !isGranted(Manifest.permission.POST_NOTIFICATIONS)) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQ_PERMISSIONS)
        } else {
            emit("toast", JSONObject().put("message", "通知权限已开启"))
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        emitGpsState()
        if (requestCode == REQ_BLE_SCAN) {
            val retry = pendingBleScan
            pendingBleScan = false
            if (retry) {
                if (ble.hasScanPermission()) {
                    startBleScan()
                } else {
                    emit("toast", JSONObject().put("message", "未授权蓝牙权限，无法扫描设备"))
                    emit("ble_scan_done", JSONObject().put("count", 0))
                }
            }
        }
    }

    // ---------------------------------------------------------------- 通知

    private fun ensureAlertChannel() {
        if (Build.VERSION.SDK_INT < 26) return
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        if (manager.getNotificationChannel(ALERT_CHANNEL) != null) return
        val channel = NotificationChannel(ALERT_CHANNEL, "电池告警", NotificationManager.IMPORTANCE_HIGH)
        channel.description = "低电量、过温、压差异常提醒"
        manager.createNotificationChannel(channel)
    }

    private fun postAlert(title: String, body: String) {
        if (Build.VERSION.SDK_INT >= 33 && !isGranted(Manifest.permission.POST_NOTIFICATIONS)) {
            requestNotifyPermission()
            return
        }
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        val flags = if (Build.VERSION.SDK_INT >= 23) PendingIntent.FLAG_IMMUTABLE else 0
        val pending = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), flags)
        val notification = NotificationCompat.Builder(this, ALERT_CHANNEL)
            .setContentTitle(title)
            .setContentText(body)
            .setSmallIcon(android.R.drawable.ic_dialog_alert)
            .setAutoCancel(true)
            .setContentIntent(pending)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .build()
        try {
            manager.notify((System.currentTimeMillis() % 100000).toInt(), notification)
        } catch (e: Exception) {
        }
    }

    // ---------------------------------------------------------------- 分享 / 打开链接

    private fun saveImage(base64: String, name: String) {
        try {
            if (base64.isEmpty()) return
            val payload = base64.substringAfter(',', base64)
            val bytes = Base64.decode(payload, Base64.DEFAULT)
            val values = ContentValues().apply {
                put(MediaStore.Images.Media.DISPLAY_NAME, "$name.png")
                put(MediaStore.Images.Media.MIME_TYPE, "image/png")
                if (Build.VERSION.SDK_INT >= 29) {
                    put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/BMSHud")
                }
            }
            val uri = contentResolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values)
            if (uri != null) {
                contentResolver.openOutputStream(uri)?.use { it.write(bytes) }
                emit("toast", JSONObject().put("message", "图片已保存到相册"))
            }
        } catch (e: Exception) {
            emit("toast", JSONObject().put("message", "保存图片失败"))
        }
    }

    private fun openExternal(url: String) {
        try {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url))
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            startActivity(intent)
        } catch (e: Exception) {
            emit("toast", JSONObject().put("message", "无法打开链接：$url"))
        }
    }

    // ---------------------------------------------------------------- 地址反查

    private fun geocode(items: JSONArray?) {
        if (items == null || items.length() == 0) return
        val snapshot = (0 until items.length()).mapNotNull { items.optJSONObject(it) }
        Thread {
            val geocoder = Geocoder(this, Locale.CHINA)
            for (item in snapshot) {
                val id = item.optString("id")
                val kind = item.optString("kind")
                val lat = item.optDouble("lat")
                val lng = item.optDouble("lng")
                if (id.isEmpty() || kind.isEmpty()) continue
                try {
                    @Suppress("DEPRECATION")
                    val results = geocoder.getFromLocation(lat, lng, 1)
                    val address = results?.firstOrNull()
                    val text = buildString {
                        address?.subLocality?.let { if (it.isNotBlank()) append(it) }
                        address?.thoroughfare?.let { if (it.isNotBlank()) append(it) }
                        address?.subThoroughfare?.let { if (it.isNotBlank()) append(it) }
                    }.ifBlank { address?.locality ?: "" }
                    if (text.isNotBlank()) {
                        emit(
                            "geocode_result",
                            JSONObject().put("id", id).put("kind", kind).put("address", text)
                        )
                    }
                } catch (e: Exception) {
                }
                try { Thread.sleep(400) } catch (e: InterruptedException) { }
            }
        }.start()
    }

    // ---------------------------------------------------------------- 杂项

    private fun applyImmersive(enabled: Boolean) {
        runOnUiThread {
            window.decorView.systemUiVisibility = if (enabled) {
                (View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    or View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                    or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                    or View.SYSTEM_UI_FLAG_FULLSCREEN
                    or View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY)
            } else {
                View.SYSTEM_UI_FLAG_VISIBLE
            }
        }
    }

    private fun isDarkMode(): Boolean =
        (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES

    private fun handleIntent(intent: Intent?) {
        val data = intent?.data?.toString() ?: return
        if (!data.startsWith("bmshud://")) return
        if (uiReady) emit("deep_link", JSONObject().put("url", data)) else pendingDeepLink = data
    }

    private fun hexToBytes(hex: String): ByteArray {
        val clean = hex.filter { it.isLetterOrDigit() }
        if (clean.length < 2 || clean.length % 2 != 0) return ByteArray(0)
        return ByteArray(clean.length / 2) { index ->
            ((Character.digit(clean[index * 2], 16) shl 4) or Character.digit(clean[index * 2 + 1], 16)).toByte()
        }
    }
}
