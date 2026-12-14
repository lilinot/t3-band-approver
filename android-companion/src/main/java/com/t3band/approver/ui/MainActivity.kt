package com.t3band.approver.ui

import android.Manifest
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.view.View
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.switchmaterial.SwitchMaterial
import com.t3band.approver.R
import com.t3band.approver.runtime.CompanionRuntime
import com.t3band.approver.service.BridgeForegroundService
import com.t3band.approver.t3.PendingApproval
import kotlinx.coroutines.launch

/**
 * Single-screen Chinese UI for the T3 Band Approver companion.
 *
 * All state lives in [CompanionRuntime]; this Activity only renders it and
 * forwards user intent, so rotation or recreation never drops the connection.
 */
class MainActivity : AppCompatActivity(), CompanionRuntime.Listener {

    private lateinit var mainScroll: ScrollView
    private lateinit var tvT3Status: TextView
    private lateinit var tvBandStatus: TextView
    private lateinit var tvPermissionStatus: TextView
    private lateinit var tvServiceStatus: TextView
    private lateinit var tvPingResult: TextView
    private lateinit var btnBindBand: Button
    private lateinit var btnPermission: Button
    private lateinit var btnPingProbe: Button
    private lateinit var tvEmptyApprovals: TextView
    private lateinit var rvApprovals: RecyclerView
    private lateinit var etServerUrl: EditText
    private lateinit var cbAllowLanHttp: CheckBox
    private lateinit var etPairingCode: EditText
    private lateinit var btnExchangeToken: Button
    private lateinit var tvTokenStatus: TextView
    private lateinit var btnClearToken: Button
    private lateinit var btnStartService: Button
    private lateinit var btnStopService: Button
    private lateinit var swDnd: SwitchMaterial
    private lateinit var swNotifyBand: SwitchMaterial
    private lateinit var btnClearLog: Button
    private lateinit var tvLog: TextView

    private lateinit var adapter: ApprovalAdapter
    private var permissionGranted: Boolean? = null
    private var receiverRegistered = false

    private val statusReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            val received = intent ?: return
            if (received.action != BridgeForegroundService.ACTION_STATUS) return
            val t3 = received.getStringExtra(BridgeForegroundService.EXTRA_T3_STATUS).orEmpty()
            val band = received.getStringExtra(BridgeForegroundService.EXTRA_BAND_STATUS).orEmpty()
            val running = received.getBooleanExtra(BridgeForegroundService.EXTRA_RUNNING, false)
            tvServiceStatus.text = if (running) "后台服务: 运行中 · $t3 · $band" else "后台服务: 未启动"
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        CompanionRuntime.init(applicationContext)
        setContentView(R.layout.activity_main)
        bindViews()
        setupRecycler()
        setupListeners()
        restoreState()
        maybeRequestNotificationPermission()
    }

    override fun onStart() {
        super.onStart()
        CompanionRuntime.addListener(this)
        if (!receiverRegistered) {
            ContextCompat.registerReceiver(
                this,
                statusReceiver,
                IntentFilter(BridgeForegroundService.ACTION_STATUS),
                ContextCompat.RECEIVER_NOT_EXPORTED,
            )
            receiverRegistered = true
        }
        refreshUi()
    }

    override fun onStop() {
        CompanionRuntime.removeListener(this)
        if (receiverRegistered) {
            try {
                unregisterReceiver(statusReceiver)
            } catch (_: Exception) {
                // ignore double-unregister
            }
            receiverRegistered = false
        }
        super.onStop()
    }

    override fun onStateChanged() {
        refreshUi()
    }

    override fun onLogAppended(line: String) {
        appendLog(line)
    }

    private fun bindViews() {
        mainScroll = findViewById(R.id.mainScroll)
        tvT3Status = findViewById(R.id.tvT3Status)
        tvBandStatus = findViewById(R.id.tvBandStatus)
        tvPermissionStatus = findViewById(R.id.tvPermissionStatus)
        tvServiceStatus = findViewById(R.id.tvServiceStatus)
        tvPingResult = findViewById(R.id.tvPingResult)
        btnBindBand = findViewById(R.id.btnBindBand)
        btnPermission = findViewById(R.id.btnPermission)
        btnPingProbe = findViewById(R.id.btnPingProbe)
        tvEmptyApprovals = findViewById(R.id.tvEmptyApprovals)
        rvApprovals = findViewById(R.id.rvApprovals)
        etServerUrl = findViewById(R.id.etServerUrl)
        cbAllowLanHttp = findViewById(R.id.cbAllowLanHttp)
        etPairingCode = findViewById(R.id.etPairingCode)
        btnExchangeToken = findViewById(R.id.btnExchangeToken)
        tvTokenStatus = findViewById(R.id.tvTokenStatus)
        btnClearToken = findViewById(R.id.btnClearToken)
        btnStartService = findViewById(R.id.btnStartService)
        btnStopService = findViewById(R.id.btnStopService)
        swDnd = findViewById(R.id.swDnd)
        swNotifyBand = findViewById(R.id.swNotifyBand)
        btnClearLog = findViewById(R.id.btnClearLog)
        tvLog = findViewById(R.id.tvLog)
    }

    private fun setupRecycler() {
        adapter = ApprovalAdapter(
            revisionOf = { pending -> CompanionRuntime.revisionOf(pending) },
            onDecision = { pending, decision, rev -> onPhoneDecision(pending, decision, rev) },
        )
        rvApprovals.layoutManager = LinearLayoutManager(this)
        rvApprovals.adapter = adapter
        rvApprovals.isNestedScrollingEnabled = false
    }

    private fun setupListeners() {
        btnBindBand.setOnClickListener { bindBand() }
        btnPermission.setOnClickListener { checkPermission() }
        btnPingProbe.setOnClickListener { runPingProbe() }

        btnExchangeToken.setOnClickListener { exchangeToken() }
        btnClearToken.setOnClickListener {
            CompanionRuntime.clearToken()
            refreshUi()
        }

        btnStartService.setOnClickListener { startBridgeService() }
        btnStopService.setOnClickListener { stopBridgeService() }
        btnClearLog.setOnClickListener {
            CompanionRuntime.clearLogs()
            tvLog.text = ""
        }

        cbAllowLanHttp.setOnCheckedChangeListener { _, checked ->
            CompanionRuntime.store.allowInsecureLanHttp = checked
            tvLanHttpWarningVisible(checked)
        }

        swDnd.setOnCheckedChangeListener { _, checked ->
            CompanionRuntime.applyDnd(checked)
        }
        swNotifyBand.setOnCheckedChangeListener { _, checked ->
            CompanionRuntime.applyNotifyOnBand(checked)
        }
    }

    private fun tvLanHttpWarningVisible(checked: Boolean) {
        val warning = findViewById<TextView>(R.id.tvLanHttpWarning)
        warning.visibility = if (checked) View.VISIBLE else View.GONE
    }

    private fun restoreState() {
        etServerUrl.setText(CompanionRuntime.store.serverUrl)
        cbAllowLanHttp.isChecked = CompanionRuntime.store.allowInsecureLanHttp
        swDnd.isChecked = CompanionRuntime.store.dndEnabled
        swNotifyBand.isChecked = CompanionRuntime.store.notifyOnBand
        tvLanHttpWarningVisible(cbAllowLanHttp.isChecked)
        tvLog.text = CompanionRuntime.logSnapshot().joinToString("\n")
        refreshUi()
    }

    private fun refreshUi() {
        tvT3Status.text = "T3 状态: ${CompanionRuntime.t3StateLabel()}"

        val nodeId = CompanionRuntime.store.boundNodeId
        if (nodeId.isBlank()) {
            tvBandStatus.text = "手环: 未绑定"
        } else {
            val name = CompanionRuntime.store.boundNodeName.ifBlank { nodeId }
            val ready = if (CompanionRuntime.wear.isReady()) "通道就绪" else "等待互联"
            tvBandStatus.text = "手环: $name ($nodeId) · $ready"
        }

        tvPermissionStatus.text = when (permissionGranted) {
            true -> "互联权限: 已授权"
            false -> "互联权限: 未授权"
            null -> "互联权限: 未检查"
        }

        tvServiceStatus.text =
            if (CompanionRuntime.isServiceRunning) "后台服务: 运行中" else "后台服务: 未启动"
        tvTokenStatus.text = if (CompanionRuntime.store.hasToken()) "Token: 已加密保存" else "Token: 未设置"

        val approvals = CompanionRuntime.pendingApprovals()
        adapter.submit(approvals)
        tvEmptyApprovals.visibility = if (approvals.isEmpty()) View.VISIBLE else View.GONE
        rvApprovals.visibility = if (approvals.isEmpty()) View.GONE else View.VISIBLE
        btnStopService.isEnabled = CompanionRuntime.isServiceRunning
    }

    private fun bindBand() {
        CompanionRuntime.log("正在查询已连接的小米手环…")
        CompanionRuntime.queryNodes(
            onResult = { nodes ->
                if (nodes.isEmpty()) {
                    toast("未发现已连接的手环，请先在小米运动健康中连接手环")
                    return@queryNodes
                }
                val labels = nodes.map { node ->
                    val name = node.name ?: node.id
                    "$name (${node.id})"
                }.toTypedArray()
                MaterialAlertDialogBuilder(this)
                    .setTitle("选择要绑定的手环")
                    .setItems(labels) { _, which ->
                        val node = nodes[which]
                        CompanionRuntime.bindNode(node.id, node.name ?: node.id)
                        refreshUi()
                    }
                    .setNegativeButton("取消", null)
                    .show()
            },
            onError = { error -> toast("查询手环失败: ${error.message}") },
        )
    }

    private fun checkPermission() {
        val nodeId = CompanionRuntime.store.boundNodeId
        if (nodeId.isBlank()) {
            toast("请先绑定手环")
            return
        }
        CompanionRuntime.checkPermission(
            nodeId,
            onResult = { granted ->
                permissionGranted = granted
                if (granted) {
                    toast("互联权限已授权")
                    refreshUi()
                } else {
                    requestPermission(nodeId)
                }
            },
            onError = { error -> toast("检查权限失败: ${error.message}") },
        )
    }

    private fun requestPermission(nodeId: String) {
        CompanionRuntime.requestPermission(
            nodeId,
            onResult = {
                permissionGranted = true
                toast("互联权限已授权")
                refreshUi()
            },
            onError = { error ->
                permissionGranted = false
                toast("申请权限失败: ${error.message}")
                refreshUi()
            },
        )
    }

    private fun runPingProbe() {
        if (CompanionRuntime.store.boundNodeId.isBlank()) {
            toast("请先绑定手环")
            return
        }
        tvPingResult.text = "PING/PONG 自检中…"
        CompanionRuntime.pingProbe(10) { report ->
            tvPingResult.text = report.summary()
        }
    }

    private fun exchangeToken() {
        val url = etServerUrl.text.toString().trim()
        if (url.isBlank()) {
            toast("请填写 T3 地址")
            return
        }
        val code = etPairingCode.text.toString().trim()
        if (code.isBlank()) {
            toast("请填写一次性配对码")
            return
        }
        CompanionRuntime.updateServerUrl(url)
        btnExchangeToken.isEnabled = false
        lifecycleScope.launch {
            try {
                val result = CompanionRuntime.exchangePairingCode(code)
                result.onSuccess {
                    toast("Token \u5df2\u6362\u53d6\u5e76\u52a0\u5bc6\u4fdd\u5b58")
                }.onFailure {
                    toast("\u6362\u53d6\u5931\u8d25: ${it.message}")
                }
                etPairingCode.setText("")
                refreshUi()
            } finally {
                // Whatever happens (failure, cancellation, config change) the
                // button must never stay disabled and strand the user.
                btnExchangeToken.isEnabled = true
            }
        }
    }
    private fun onPhoneDecision(pending: PendingApproval, decision: String, expectedRev: String) {
        val result = CompanionRuntime.decideFromPhone(
            pending.threadId,
            pending.requestId,
            expectedRev,
            decision,
        )
        toast(if (result.ok) "已提交: ${result.message}" else "提交失败: ${result.message}")
        refreshUi()
    }

    private fun startBridgeService() {
        CompanionRuntime.updateServerUrl(etServerUrl.text.toString().trim())
        val intent = Intent(this, BridgeForegroundService::class.java)
            .setAction(BridgeForegroundService.ACTION_START)
        ContextCompat.startForegroundService(this, intent)
        toast("已请求启动后台连接")
    }

    private fun stopBridgeService() {
        val intent = Intent(this, BridgeForegroundService::class.java)
            .setAction(BridgeForegroundService.ACTION_STOP)
        startService(intent)
    }

    private fun maybeRequestNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        val granted = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.POST_NOTIFICATIONS,
        ) == PackageManager.PERMISSION_GRANTED
        if (!granted) {
            ActivityCompat.requestPermissions(
                this,
                arrayOf(Manifest.permission.POST_NOTIFICATIONS),
                1001,
            )
        }
    }

    private fun appendLog(line: String) {
        val current = tvLog.text?.toString().orEmpty()
        tvLog.text = if (current.isEmpty()) line else "$current\n$line"
        mainScroll.post { mainScroll.fullScroll(View.FOCUS_DOWN) }
    }

    private fun toast(message: String) {
        Toast.makeText(this, message, Toast.LENGTH_SHORT).show()
    }
}
