package com.t3band.approver.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import com.t3band.approver.R
import com.t3band.approver.runtime.CompanionRuntime
import com.t3band.approver.ui.MainActivity

/**
 * Foreground keep-alive service.
 *
 * The service owns the lifecycle of the process-wide runtime: START brings the
 * T3 connection up, STOP tears it down. It publishes a live notification and a
 * local status broadcast so MainActivity can mirror the state after rotation.
 */
class BridgeForegroundService : Service(), CompanionRuntime.Listener {

    companion object {
        const val ACTION_START = "com.t3band.approver.action.START"
        const val ACTION_STOP = "com.t3band.approver.action.STOP"
        const val ACTION_STATUS = "com.t3band.approver.action.STATUS"
        const val EXTRA_T3_STATUS = "t3Status"
        const val EXTRA_BAND_STATUS = "bandStatus"
        const val EXTRA_RUNNING = "running"

        private const val CHANNEL_ID = "t3_band_bridge"
        private const val NOTIFICATION_ID = 4102
    }

    private var running = false

    override fun onCreate() {
        super.onCreate()
        CompanionRuntime.init(applicationContext)
        createNotificationChannel()
        CompanionRuntime.addListener(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                CompanionRuntime.stop()
                running = false
                CompanionRuntime.isServiceRunning = false
                broadcastStatus()
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
                return START_NOT_STICKY
            }

            else -> {
                running = true
                CompanionRuntime.isServiceRunning = true
                val foregroundStarted = try {
                    startForegroundCompat(buildNotification())
                    true
                } catch (error: Exception) {
                    CompanionRuntime.log("启动前台服务失败: ${error.message}")
                    false
                }
                if (!foregroundStarted) {
                    // Never leave a half-started service behind: tear down the
                    // runtime and stop without asking Android to restart us.
                    CompanionRuntime.stop()
                    running = false
                    CompanionRuntime.isServiceRunning = false
                    try {
                        stopForeground(STOP_FOREGROUND_REMOVE)
                    } catch (_: Exception) {
                        // ignore: we are already shutting down
                    }
                    broadcastStatus()
                    stopSelf(startId)
                    return START_NOT_STICKY
                }
                val runtimeStarted = try {
                    CompanionRuntime.start()
                } catch (error: Exception) {
                    CompanionRuntime.log("\u542f\u52a8 T3 \u8fd0\u884c\u65f6\u5931\u8d25: ${error.message}")
                    false
                }
                if (!runtimeStarted) {
                    // No usable config / connection: never keep a foreground
                    // service alive that has nothing to do.
                    CompanionRuntime.stop()
                    running = false
                    CompanionRuntime.isServiceRunning = false
                    broadcastStatus()
                    try {
                        stopForeground(STOP_FOREGROUND_REMOVE)
                    } catch (_: Exception) {
                        // ignore: we are already shutting down
                    }
                    stopSelf(startId)
                    return START_NOT_STICKY
                }
                broadcastStatus()
            }
        }
        return START_STICKY
    }

    /**
     * Android 15+ dataSync timeout. The OS will stop the FGS if we do not, so
     * disconnect, drop the notification and stop ourselves immediately.
     */
    override fun onTimeout(startId: Int, fgsType: Int) {
        CompanionRuntime.log("前台服务超时（type=$fgsType），已断开 T3 连接")
        CompanionRuntime.stop()
        running = false
        CompanionRuntime.isServiceRunning = false
        broadcastStatus()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf(startId)
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        CompanionRuntime.stop()
        CompanionRuntime.removeListener(this)
        running = false
        CompanionRuntime.isServiceRunning = false
        broadcastStatus()
        super.onDestroy()
    }

    override fun onStateChanged() {
        if (!running) return
        val manager = getSystemService(NotificationManager::class.java)
        try {
            manager.notify(NOTIFICATION_ID, buildNotification())
        } catch (_: Exception) {
            // notification updates are best-effort
        }
        broadcastStatus()
    }

    override fun onLogAppended(line: String) {
        // Log lines are surfaced by MainActivity directly; no need to broadcast.
    }

    private fun startForegroundCompat(notification: Notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = getSystemService(NotificationManager::class.java)
        val channel = NotificationChannel(
            CHANNEL_ID,
            getString(R.string.notification_channel),
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = getString(R.string.notification_channel_desc)
            setShowBadge(false)
        }
        manager.createNotificationChannel(channel)
    }

    private fun buildNotification(): Notification {
        val contentIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val t3 = t3StatusText()
        val band = bandStatusText()
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
            .setContentTitle(getString(R.string.notification_title))
            .setContentText("T3: $t3 · 手环: $band")
            .setStyle(NotificationCompat.BigTextStyle().bigText("T3: $t3\n手环: $band"))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(contentIntent)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()
    }

    private fun t3StatusText(): String =
        if (CompanionRuntime.isInitialized()) CompanionRuntime.t3StateLabel() else "未初始化"

    private fun bandStatusText(): String {
        if (!CompanionRuntime.isInitialized()) return "未初始化"
        val nodeId = CompanionRuntime.store.boundNodeId
        if (nodeId.isBlank()) return "未绑定"
        val name = CompanionRuntime.store.boundNodeName.ifBlank { nodeId }
        val ready = if (CompanionRuntime.wear.isReady()) "通道就绪" else "等待互联"
        return "$name · $ready"
    }

    private fun broadcastStatus() {
        val intent = Intent(ACTION_STATUS).setPackage(packageName)
        intent.putExtra(EXTRA_T3_STATUS, t3StatusText())
        intent.putExtra(EXTRA_BAND_STATUS, bandStatusText())
        intent.putExtra(EXTRA_RUNNING, running)
        sendBroadcast(intent)
    }
}
