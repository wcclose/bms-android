package cn.local.bmsbridge

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

/** 定位回调总线：Service 与 Activity 同进程，直接回调，省掉 IPC */
object GeoBus {
    var onFix: ((Location) -> Unit)? = null
    var onState: (() -> Unit)? = null
}

/**
 * 骑行时的前台定位服务：保证锁屏后仍然持续拿到位置。
 */
class GeoService : Service() {

    companion object {
        const val CHANNEL_ID = "bms_ride"
        const val NOTIFICATION_ID = 1001
        const val ACTION_START = "cn.local.bmsbridge.GEO_START"
        const val ACTION_STOP = "cn.local.bmsbridge.GEO_STOP"

        @Volatile
        var running: Boolean = false
            private set

        fun start(context: Context) {
            val intent = Intent(context, GeoService::class.java).setAction(ACTION_START)
            if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent) else context.startService(intent)
        }

        fun stop(context: Context) {
            val intent = Intent(context, GeoService::class.java).setAction(ACTION_STOP)
            try { context.startService(intent) } catch (e: Exception) { }
        }
    }

    private var listening = false

    private val listener = object : LocationListener {
        override fun onLocationChanged(location: Location) {
            GeoBus.onFix?.invoke(location)
        }

        override fun onProviderEnabled(provider: String) {}

        override fun onProviderDisabled(provider: String) {}

        @Deprecated("Deprecated in Java")
        override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        ensureChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopUpdates()
                running = false
                GeoBus.onState?.invoke()
                if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE) else @Suppress("DEPRECATION") stopForeground(true)
                stopSelf()
                return START_NOT_STICKY
            }
            else -> {
                startForeground(NOTIFICATION_ID, buildNotification())
                startUpdates()
                running = true
                GeoBus.onState?.invoke()
            }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        stopUpdates()
        running = false
        GeoBus.onState?.invoke()
        super.onDestroy()
    }

    private fun startUpdates() {
        if (listening) return
        val manager = getSystemService(Context.LOCATION_SERVICE) as? LocationManager ?: return
        if (ContextCompat.checkSelfPermission(this, android.Manifest.permission.ACCESS_FINE_LOCATION)
            != PackageManager.PERMISSION_GRANTED
        ) {
            GeoBus.onState?.invoke()
            return
        }
        val providers = listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER)
        for (provider in providers) {
            if (!manager.isProviderEnabled(provider)) continue
            try {
                manager.requestLocationUpdates(provider, 1000L, 0f, listener)
                listening = true
            } catch (e: Exception) {
            }
        }
    }

    private fun stopUpdates() {
        if (!listening) return
        val manager = getSystemService(Context.LOCATION_SERVICE) as? LocationManager ?: return
        try { manager.removeUpdates(listener) } catch (e: Exception) { }
        listening = false
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT < 26) return
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        val channel = NotificationChannel(CHANNEL_ID, "骑行记录", NotificationManager.IMPORTANCE_LOW)
        channel.description = "记录骑行轨迹时显示"
        manager.createNotificationChannel(channel)
    }

    private fun buildNotification(): Notification {
        val flags = if (Build.VERSION.SDK_INT >= 23) PendingIntent.FLAG_IMMUTABLE else 0
        val openIntent = Intent(this, MainActivity::class.java)
        val pending = PendingIntent.getActivity(this, 0, openIntent, flags)
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("BMS 随行")
            .setContentText("正在记录骑行轨迹")
            .setSmallIcon(android.R.drawable.ic_menu_mylocation)
            .setOngoing(true)
            .setContentIntent(pending)
            .build()
    }
}
