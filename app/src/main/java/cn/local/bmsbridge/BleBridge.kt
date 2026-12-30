package cn.local.bmsbridge

import android.Manifest
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/**
 * BLE 透传层：扫描、连接、服务发现、通知订阅、写入。
 * 协议组帧与解析都在网页端完成，这里只负责收发字节。
 */
class BleBridge(private val context: Context, private val onEvent: (String, JSONObject) -> Unit) {

    private val adapter: BluetoothAdapter? =
        (context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)?.adapter

    private val handler = Handler(Looper.getMainLooper())
    private var gatt: BluetoothGatt? = null
    private var scanCallback: ScanCallback? = null
    private val scanResults = LinkedHashMap<String, JSONObject>()
    private val characteristics = HashMap<String, BluetoothGattCharacteristic>()
    private var streamOnDone: ((Int) -> Unit)? = null
    private var streamCount = 0

    fun hasScanPermission(): Boolean = if (Build.VERSION.SDK_INT >= 31) {
        granted(Manifest.permission.BLUETOOTH_SCAN)
    } else {
        granted(Manifest.permission.ACCESS_FINE_LOCATION)
    }

    fun hasConnectPermission(): Boolean = if (Build.VERSION.SDK_INT >= 31) {
        granted(Manifest.permission.BLUETOOTH_CONNECT)
    } else {
        true
    }

    private fun granted(permission: String): Boolean =
        ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED

    // ---------------------------------------------------------------- 扫描

    fun scan(durationMs: Long = 6000, onDone: (List<JSONObject>) -> Unit) {
        val bluetooth = adapter
        if (bluetooth == null) {
            emitState("failed", "当前设备不支持蓝牙")
            onDone(emptyList())
            return
        }
        if (!bluetooth.isEnabled) {
            emitState("failed", "请先打开手机蓝牙")
            onDone(emptyList())
            return
        }
        if (!hasScanPermission()) {
            emitState("failed", "蓝牙扫描权限被拒绝")
            onDone(emptyList())
            return
        }
        stopScan()
        scanResults.clear()

        val callback = object : ScanCallback() {
            override fun onScanResult(callbackType: Int, result: ScanResult) {
                val payload = devicePayload(result) ?: return
                scanResults[payload.optString("id")] = payload
            }
        }
        scanCallback = callback

        try {
            val settings = ScanSettings.Builder()
                .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
                .build()
            bluetooth.bluetoothLeScanner?.startScan(null, settings, callback)
        } catch (e: Exception) {
            emitState("failed", "无法开始扫描：${e.message}")
            onDone(emptyList())
            return
        }

        handler.postDelayed({
            stopScan()
            onDone(scanResults.values.toList())
        }, durationMs)
    }

    private fun stopScan() {
        val callback = scanCallback ?: return
        scanCallback = null
        try {
            adapter?.bluetoothLeScanner?.stopScan(callback)
        } catch (e: Exception) {
        }
    }

    // ---------------------------------------------------------------- 流式扫描

    /**
     * 流式扫描：每发现一台新设备（按 address 去重）立刻回调 onFound，
     * 扫描结束时回调 onDone(设备数)。失败原因先通过 onError 回调。
     * 结束条件：到达 durationMs，或外部调用 stopScanStream()。
     */
    fun scanStream(
        durationMs: Long = 12000,
        onFound: (JSONObject) -> Unit,
        onError: (String) -> Unit,
        onDone: (Int) -> Unit
    ) {
        val bluetooth = adapter
        if (bluetooth == null) {
            failScan("当前设备不支持蓝牙", onError, onDone)
            return
        }
        if (!bluetooth.isEnabled) {
            failScan("请先打开手机蓝牙", onError, onDone)
            return
        }
        if (!hasScanPermission()) {
            failScan("蓝牙扫描权限被拒绝", onError, onDone)
            return
        }
        val scanner = bluetooth.bluetoothLeScanner
        if (scanner == null) {
            failScan("无法开始扫描：蓝牙扫描器不可用", onError, onDone)
            return
        }

        stopScan()
        scanResults.clear()
        streamCount = 0
        streamOnDone = onDone
        val seen = HashSet<String>()

        val callback = object : ScanCallback() {
            override fun onScanResult(callbackType: Int, result: ScanResult) {
                val payload = devicePayload(result) ?: return
                val address = payload.optString("id")
                if (address.isEmpty() || !seen.add(address)) return
                streamCount = seen.size
                onFound(payload)
            }

            override fun onScanFailed(errorCode: Int) {
                if (scanCallback !== this) return
                val message = "扫描出错（$errorCode）"
                val done = streamOnDone
                streamOnDone = null
                val count = streamCount
                stopScan()
                emitState("failed", message)
                onError(message)
                done?.invoke(count)
            }
        }
        scanCallback = callback

        try {
            val settings = ScanSettings.Builder()
                .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
                .build()
            scanner.startScan(null, settings, callback)
        } catch (e: SecurityException) {
            scanCallback = null
            streamOnDone = null
            failScan("蓝牙扫描权限被拒绝", onError, onDone)
            return
        } catch (e: Exception) {
            scanCallback = null
            streamOnDone = null
            failScan("无法开始扫描：${e.message}", onError, onDone)
            return
        }

        handler.postDelayed({
            if (scanCallback !== callback) return@postDelayed
            val done = streamOnDone
            streamOnDone = null
            val count = streamCount
            stopScan()
            done?.invoke(count)
        }, durationMs)
    }

    /** 页面点「停止扫描」时调用；没有进行中的流式扫描则忽略。 */
    fun stopScanStream() {
        val done = streamOnDone ?: return
        streamOnDone = null
        val count = streamCount
        stopScan()
        done.invoke(count)
    }

    private fun failScan(message: String, onError: (String) -> Unit, onDone: (Int) -> Unit) {
        emitState("failed", message)
        onError(message)
        onDone(0)
    }

    private fun devicePayload(result: ScanResult): JSONObject? {
        val device = result.device ?: return null
        val address = device.address ?: return null
        val name = try {
            result.scanRecord?.deviceName ?: device.name
        } catch (e: SecurityException) {
            null
        }
        return JSONObject()
            .put("id", address)
            .put("name", if (name.isNullOrBlank()) "未知设备" else name)
            .put("rssi", result.rssi)
    }

    // ---------------------------------------------------------------- 连接

    fun connect(address: String) {
        val bluetooth = adapter
        if (bluetooth == null) {
            emitState("failed", "当前设备不支持蓝牙")
            return
        }
        if (!bluetooth.isEnabled) {
            emitState("failed", "请先打开手机蓝牙")
            return
        }
        if (!hasConnectPermission()) {
            emitState("failed", "蓝牙连接权限被拒绝")
            return
        }
        if (address.isBlank()) {
            emitState("failed", "设备标识无效")
            return
        }

        disconnect()
        val device = try {
            bluetooth.getRemoteDevice(address)
        } catch (e: Exception) {
            emitState("failed", "设备标识无效")
            return
        }
        val name = try { device.name } catch (e: SecurityException) { null }
        emitState("connecting", "正在连接 ${if (name.isNullOrBlank()) "BMS" else name}…")
        gatt = try {
            device.connectGatt(context, false, gattCallback, BluetoothDevice.TRANSPORT_LE)
        } catch (e: Exception) {
            emitState("failed", "连接失败：${e.message}")
            null
        }
    }

    fun disconnect() {
        characteristics.clear()
        val current = gatt
        gatt = null
        try {
            current?.disconnect()
            current?.close()
        } catch (e: Exception) {
        }
    }

    private val gattCallback = object : BluetoothGattCallback() {
        override fun onConnectionStateChange(gatt: BluetoothGatt, status: Int, newState: Int) {
            if (newState == BluetoothProfile.STATE_CONNECTED) {
                emitState("connected", "链路已建立，正在发现服务…")
                try {
                    gatt.discoverServices()
                } catch (e: Exception) {
                    emitState("failed", "服务发现失败")
                }
            } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                if (this@BleBridge.gatt === gatt) {
                    emitState("disconnected", "连接已断开")
                    this@BleBridge.gatt = null
                }
                try { gatt.close() } catch (e: Exception) { }
            }
        }

        override fun onServicesDiscovered(gatt: BluetoothGatt, status: Int) {
            if (status != BluetoothGatt.GATT_SUCCESS) {
                emitState("failed", "未能发现 BLE 服务")
                return
            }
            characteristics.clear()
            val services = JSONArray()
            for (service in gatt.services) {
                for (characteristic in service.characteristics) {
                    val serviceUuid = service.uuid.toString().uppercase()
                    val charUuid = characteristic.uuid.toString().uppercase()
                    characteristics["$serviceUuid|$charUuid"] = characteristic
                    val properties = characteristic.properties
                    val item = JSONObject()
                        .put("service", serviceUuid)
                        .put("characteristic", charUuid)
                        .put(
                            "notify",
                            properties and (BluetoothGattCharacteristic.PROPERTY_NOTIFY or BluetoothGattCharacteristic.PROPERTY_INDICATE) != 0
                        )
                        .put(
                            "write",
                            properties and (BluetoothGattCharacteristic.PROPERTY_WRITE or BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE) != 0
                        )
                    services.put(item)
                }
            }
            onEvent("ble_ready", JSONObject().put("services", services))
        }

        @Suppress("DEPRECATION")
        override fun onCharacteristicChanged(gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic) {
            val value = characteristic.value ?: return
            if (value.isEmpty()) return
            onEvent("ble_data", JSONObject().put("hex", value.joinToString("") { "%02x".format(it) }))
        }

        override fun onCharacteristicWrite(gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic, status: Int) {
            if (status != BluetoothGatt.GATT_SUCCESS) {
                onEvent("log", JSONObject().put("type", "ble").put("message", "写入失败（$status）"))
            }
        }
    }

    // ---------------------------------------------------------------- 订阅 / 写入

    fun subscribe(service: String, characteristic: String) {
        val char = find(service, characteristic) ?: run {
            emitState("failed", "未找到通知特征 $characteristic")
            return
        }
        val target = gatt ?: return
        val properties = char.properties
        val supportsNotify =
            properties and (BluetoothGattCharacteristic.PROPERTY_NOTIFY or BluetoothGattCharacteristic.PROPERTY_INDICATE) != 0
        if (!supportsNotify) {
            emitState("failed", "该特征不支持通知")
            return
        }
        try {
            target.setCharacteristicNotification(char, true)
            val descriptor = char.getDescriptor(UUID.fromString("00002902-0000-1000-8000-00805f9b34fb"))
            if (descriptor != null) {
                val value = if (properties and BluetoothGattCharacteristic.PROPERTY_INDICATE != 0) {
                    BluetoothGattDescriptor.ENABLE_INDICATION_VALUE
                } else {
                    BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
                }
                if (Build.VERSION.SDK_INT >= 33) {
                    target.writeDescriptor(descriptor, value)
                } else {
                    @Suppress("DEPRECATION")
                    descriptor.value = value
                    @Suppress("DEPRECATION")
                    target.writeDescriptor(descriptor)
                }
            }
        } catch (e: SecurityException) {
            emitState("failed", "蓝牙权限被拒绝")
        } catch (e: Exception) {
            emitState("failed", "订阅失败：${e.message}")
        }
    }

    fun write(service: String, characteristic: String, data: ByteArray, withResponse: Boolean) {
        val char = find(service, characteristic) ?: run {
            emitState("failed", "未找到写入特征 $characteristic")
            return
        }
        val target = gatt ?: return
        val type = if (withResponse) {
            BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
        } else {
            BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE
        }
        try {
            if (Build.VERSION.SDK_INT >= 33) {
                target.writeCharacteristic(char, data, type)
            } else {
                @Suppress("DEPRECATION")
                char.writeType = type
                @Suppress("DEPRECATION")
                char.value = data
                @Suppress("DEPRECATION")
                target.writeCharacteristic(char)
            }
        } catch (e: SecurityException) {
            emitState("failed", "蓝牙权限被拒绝")
        } catch (e: Exception) {
            emitState("failed", "写入失败：${e.message}")
        }
    }

    private fun find(service: String, characteristic: String): BluetoothGattCharacteristic? {
        val key = "${service.uppercase()}|${characteristic.uppercase()}"
        characteristics[key]?.let { return it }
        // 兼容短 UUID：只给 4 位时按后缀匹配
        if (characteristic.length < 8) {
            return characteristics.entries.firstOrNull {
                it.key.endsWith("|${characteristic.uppercase()}-0000-1000-8000-00805F9B34FB")
            }?.value
        }
        return null
    }

    private fun emitState(state: String, message: String) {
        onEvent("ble_state", JSONObject().put("state", state).put("message", message))
    }
}
