/*
 * BMS 随行 · Android 原生桥（注入到页面 documentStart 阶段）
 *
 * 职责划分：
 *   Kotlin 原生只做 WebView、BLE 透传（扫描/连接/订阅/写入）、定位、存储、方向/常亮、分享。
 *   本文件负责 window.BMSNative 同步 API、动作路由、BLE 协议组帧与解析、快照组装、骑行统计。
 *
 * 页面通过 window.BMSNative.postMessage(JSON) 调用原生，
 * 本文件通过 window.onBmsNativeEvent({type,data}) 回推事件。
 */
(function () {
  'use strict';

  var HOST = window.__BMS_ANDROID__ || {};
  var VERSION = HOST.version || '1.0.7';

  // ---------------------------------------------------------------- 状态模型

  var st = {
    version: VERSION,
    themeMode: HOST.themeMode || 'system',
    systemDark: !!HOST.systemDark,
    keepScreenOn: !!HOST.keepScreenOn,
    performanceMode: false,
    noticeAccepted: HOST.noticeAcceptedVersion || 0,
    protocol: 'jk',
    protocolExplicit: false,
    ratedAh: 0,
    devices: [],
    selectedId: '',
    bms: null,
    bmsConnected: false,
    bmsRetained: false,
    retainedAt: 0,
    seq: 0,
    frames: 0,
    rxBytes: 0,
    rejected: 0,
    reconnects: 0,
    lastFailure: '',
    autoConnect: true,
    autoRide: false,
    landscapeSpeed: null,
    historyRevision: 0,
    lowBattery: { allowed: false, phone: true, threshold: 15 },
    // 安全告警：过温与压差，阈值可由界面调整（温度单位 °C，压差内部用 V 存）
    tempAlert: { enabled: true, limit: 60 },
    deltaAlert: { enabled: true, limit: 0.1 },
    logs: []
  };

  var PREFS_KEY = 'bms_android_prefs';

  function loadPrefs() {
    try {
      var raw = localStorage.getItem(PREFS_KEY);
      if (!raw) return;
      var p = JSON.parse(raw);
      if (!p || typeof p !== 'object') return;
      if (typeof p.autoRide === 'boolean') st.autoRide = p.autoRide;
      if (p.landscapeSpeed != null) st.landscapeSpeed = Number(p.landscapeSpeed) || null;
      if (p.lowBattery && typeof p.lowBattery === 'object') {
        st.lowBattery = Object.assign(st.lowBattery, p.lowBattery);
      }
      if (p.tempAlert && typeof p.tempAlert === 'object') {
        var tt = Object.assign(st.tempAlert, p.tempAlert);
        st.tempAlert.enabled = tt.enabled !== false;
        st.tempAlert.limit = clampNumber(tt.limit, 30, 100, 60);
      }
      if (p.deltaAlert && typeof p.deltaAlert === 'object') {
        var dd = Object.assign(st.deltaAlert, p.deltaAlert);
        st.deltaAlert.enabled = dd.enabled !== false;
        st.deltaAlert.limit = clampNumber(dd.limit, 0.02, 0.5, 0.1);
      }
    } catch (e) {}
  }

  function clampNumber(value, min, max, fallback) {
    var n = Number(value);
    if (!isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  }

  function savePrefs() {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify({
        autoRide: st.autoRide,
        landscapeSpeed: st.landscapeSpeed,
        lowBattery: st.lowBattery,
        tempAlert: st.tempAlert,
        deltaAlert: st.deltaAlert
      }));
    } catch (e) {}
  }

  var gps = {
    permission: false,
    alwaysGranted: false,
    enabled: false,
    ride: false,
    signal: false,
    state: 'idle',
    lat: null,
    lng: null,
    speedKmh: null,
    accuracyM: null,
    altitudeM: null,
    bearingDeg: null,
    tripKm: 0,
    energyWh: 0,
    rideSeconds: 0,
    maxSpeedKmh: 0,
    avgSpeedKmh: null,
    maxPowerW: 0,
    avgPowerW: null,
    rangeKm: null,
    avgWhPerKm: null,
    maxCellDeltaV: 0,
    tripStartMs: 0,
    track: [],
    lastFixAt: 0,
    lastPoint: null,
    lastTrackAt: 0,
    // 为 true 表示里程/时长/轨迹由原生累计（App 在后台也不会断）
    nativeTrip: false,
    // 运动中（速度≥3km/h）累计的秒数，用于计算与车机一致的行驶均速
    movingSeconds: 0,
    // 安时积分：逐秒累加 |电流|，比用 Wh÷电压更接近真实耗电
    ahUsed: 0
  };

  // 全部协议开放选择；其中只有 PARSED 里的品牌完成了帧解析移植
  var SUPPORTED = {
    jk: true, jbd: true, ant: true, xt: true, daly: true, yybms: true, mtxny: true,
    lanbao: true, fengrui: true, luxing: true, baolian: true, huajiyuan: true,
    tianneng: true, tybms: true
  };
  var PARSED = { jk: true, lanbao: true, baolian: true, ant: true };

  // 各协议的 GATT 通道（与 Android BleChannel.select 对齐），支持备用通道
  var CHANNELS = {
    jk: [{ service: 'FFE0', write: 'FFE1', notify: 'FFE1' }],
    jbd: [{ service: 'FF00', write: 'FF02', notify: 'FF01' }],
    ant: [
      { service: 'FFE0', write: 'FFE1', notify: 'FFE1' },
      { service: 'FFE0', write: 'FFF3', notify: 'FFF4' },
      { service: 'FFE0', write: 'FFF5', notify: 'FFF6' }
    ],
    xt: [{ service: 'FFE0', write: 'FFE1', notify: 'FFE1' }],
    daly: [{ service: 'FFF0', write: 'FFF2', notify: 'FFF1' }],
    yybms: [{ service: 'FFE0', write: 'FFE2', notify: 'FFE1' }],
    mtxny: [
      { service: 'FA00', write: 'FFE2', notify: 'FFE1' },
      { service: '180F', write: '2A19', notify: '2A19' }
    ],
    lanbao: [{ service: 'FFE0', write: 'FFE2', notify: 'FFE1' }],
    fengrui: [{ service: 'AE30', write: 'AE01', notify: 'AE02' }],
    luxing: [{ service: 'FFE0', write: 'FFE2', notify: 'FFE1' }],
    baolian: [
      { service: '00010203-0405-0607-0809-0A0B0C0DFFE0', write: '00010203-0405-0607-0809-0A0B0C0DFFE2', notify: '00010203-0405-0607-0809-0A0B0C0DFFE1' },
      { service: 'FEE7', write: '36F5', notify: '36F6' }
    ],
    huajiyuan: [
      { service: '00010203-0405-0607-0809-0A0B0C0DFFE0', write: '00010203-0405-0607-0809-0A0B0C0DFFE1', notify: '00010203-0405-0607-0809-0A0B0C0DFFE2' },
      { service: 'FF00', write: 'FF02', notify: 'FF01' }
    ],
    tianneng: [{ service: 'FFE0', write: 'FFE1', notify: 'FFE2' }],
    tybms: [{ service: '8900', write: '8901', notify: '8901' }]
  };

  var PROTOCOL_NAMES = {
    jk: '极空', jbd: '嘉佰达', ant: '蚂蚁', xt: 'XTBMS', daly: '达锂', yybms: '彦阳',
    mtxny: '明唐', lanbao: '蓝宝', fengrui: '峰锐', luxing: '陆行', baolian: '保锂安',
    huajiyuan: '华集源', tianneng: '天能', tybms: 'TYBMS', xh: '小哈'
  };
  var VENDORS = { jk: 'JK', lanbao: 'LANBAO', baolian: 'BAOLIAN', ant: 'ANT' };

  // ---------------------------------------------------------------- 工具函数

  function u8(b, i) { return b[i] & 0xFF; }
  function u16le(b, i) { return (b[i] & 0xFF) | ((b[i + 1] & 0xFF) << 8); }
  function i16le(b, i) { var v = u16le(b, i); return v >= 0x8000 ? v - 0x10000 : v; }
  function u16be(b, i) { return ((b[i] & 0xFF) << 8) | (b[i + 1] & 0xFF); }
  function u32le(b, i) { return ((b[i] & 0xFF) | ((b[i + 1] & 0xFF) << 8) | ((b[i + 2] & 0xFF) << 16) | ((b[i + 3] & 0xFF) << 24)) >>> 0; }
  function i32le(b, i) { var v = u32le(b, i); return v >= 0x80000000 ? v - 0x100000000 : v; }
  function u32be(b, i) { return (((b[i] & 0xFF) << 24) | ((b[i + 1] & 0xFF) << 16) | ((b[i + 2] & 0xFF) << 8) | (b[i + 3] & 0xFF)) >>> 0; }
  function i32be(b, i) { var v = u32be(b, i); return v >= 0x80000000 ? v - 0x100000000 : v; }
  function hex2(bytes) {
    var out = '';
    for (var i = 0; i < bytes.length; i++) out += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    return out.toUpperCase();
  }
  function fromHex(hex) {
    var clean = String(hex || '').replace(/[^0-9a-fA-F]/g, '');
    var out = new Uint8Array(clean.length >> 1);
    for (var i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
    return out;
  }
  function round(v, digits) {
    var p = Math.pow(10, digits || 0);
    return Math.round(v * p) / p;
  }
  function clamp(v, min, max) { return v < min ? min : (v > max ? max : v); }
  function nowTime() {
    var d = new Date();
    return [d.getHours(), d.getMinutes(), d.getSeconds()].map(function (n) { return (n < 10 ? '0' : '') + n; }).join(':');
  }

  // ---------------------------------------------------------------- 与原生通信

  function post(action, payload) {
    var msg = JSON.stringify({ v: 1, action: action, payload: payload || {} });
    try {
      if (window.AndroidHost && typeof window.AndroidHost.post === 'function') {
        window.AndroidHost.post(msg);
        return true;
      }
      if (window.BMSNative && typeof window.BMSNative.postMessage === 'function') {
        window.BMSNative.postMessage(msg);
        return true;
      }
      return false;
    } catch (e) {
      return false;
    }
  }

  var eventQueue = [];
  var flushing = false;

  function deliver(ev) {
    if (typeof window.onBmsNativeEvent === 'function') {
      try { window.onBmsNativeEvent(JSON.stringify(ev)); return; } catch (e) { /* 降到队列 */ }
    }
    eventQueue.push(ev);
    if (eventQueue.length > 200) eventQueue.shift();
  }

  function flushQueue() {
    if (flushing || !eventQueue.length) return;
    if (typeof window.onBmsNativeEvent !== 'function') return;
    flushing = true;
    while (eventQueue.length) {
      var ev = eventQueue.shift();
      try { window.onBmsNativeEvent(JSON.stringify(ev)); } catch (e) { eventQueue.unshift(ev); break; }
    }
    flushing = false;
  }

  setInterval(flushQueue, 250);

  function log(type, message) {
    var entry = { time: nowTime(), type: type || 'event', message: String(message || '') };
    st.logs.unshift(entry);
    st.logs = st.logs.slice(0, 18);
    deliver({ type: 'log', data: entry });
  }

  // ---------------------------------------------------------------- 偏好持久化

  function savePrefs(key, value) {
    post('pref_set', { key: key, value: typeof value === 'string' ? value : JSON.stringify(value) });
  }

  function loadDevices() {
    try {
      var raw = HOST.prefs && HOST.prefs.devices;
      if (!raw) return;
      var list = JSON.parse(raw);
      if (Array.isArray(list)) st.devices = list.filter(function (d) { return d && d.id; });
    } catch (e) { st.devices = []; }
    try {
      if (HOST.prefs && HOST.prefs.protocol) { st.protocol = String(HOST.prefs.protocol); st.protocolExplicit = true; }
      if (HOST.prefs && HOST.prefs.selectedId) st.selectedId = String(HOST.prefs.selectedId);
      if (HOST.prefs && HOST.prefs.ratedAh) st.ratedAh = Number(HOST.prefs.ratedAh) || 0;
      if (HOST.prefs && HOST.prefs.rides) RIDES = JSON.parse(HOST.prefs.rides) || {};
    } catch (e) { /* 忽略损坏的偏好 */ }
  }

  // 骑行记录：id -> { summary, detail }
  var RIDES = {};

  function rideSummaries() {
    return Object.keys(RIDES).map(function (id) { return RIDES[id].summary; })
      .filter(Boolean)
      .sort(function (a, b) { return (Number(b.t) || 0) - (Number(a.t) || 0); });
  }

  function persistRides() {
    savePrefs('rides', JSON.stringify(RIDES));
  }

  // ---------------------------------------------------------------- 同步 API

  var bridgeAPI = {
    postMessage: function (raw) {
      var msg = raw;
      if (typeof raw === 'string') {
        try { msg = JSON.parse(raw); } catch (e) { return; }
      }
      if (!msg || typeof msg !== 'object') return;
      routeAction(String(msg.action || ''), msg.payload || {});
    },
    themeMode: function () { return st.themeMode; },
    systemDark: function () { return st.systemDark; },
    keepScreenOn: function () { return st.keepScreenOn; },
    performanceMode: function () { return st.performanceMode; },
    mapKey: function () { return ''; },
    // 高德「Web端(JS API)」Key 与安全密钥，供页面内嵌地图使用
    amapKey: function () { return '35eb75b19222d03f09fba2ffaf4df6d0'; },
    amapSecurity: function () { return 'd4a043876aa073043bd8cc3ceae48fd7'; },
    noticeAcceptedVersion: function () { return st.noticeAccepted; },
    entitlementJson: function () {
      return JSON.stringify({
        loggedIn: true,
        email: '',
        proActive: true,
        fullProActive: true,
        tierLabel: '全能',
        xhCloud: false,
        landDashPro: true,
        expireText: '永久解锁',
        landTrial: { status: 'pro', totalSec: 7200, remainingSec: 7200, startedAt: 0 }
      });
    },
    listRideHistory: function () { return JSON.stringify(rideSummaries()); },
    saveRideRecord: function (summaryJson, detailJson) {
      try {
        var summary = typeof summaryJson === 'string' ? JSON.parse(summaryJson) : summaryJson;
        if (!summary || !summary.id) return false;
        RIDES[String(summary.id)] = {
          summary: summary,
          detail: detailJson ? (typeof detailJson === 'string' ? JSON.parse(detailJson) : detailJson) : (RIDES[String(summary.id)] || {}).detail || null
        };
        persistRides();
        // 新记录马上占个位，等坐标反查地址
        setTimeout(requestMissingAddresses, 600);
        return true;
      } catch (e) { return false; }
    },
    getRideRecord: function (id) {
      var hit = RIDES[String(id || '')];
      if (!hit) return '';
      return JSON.stringify(hit.detail || {});
    },
    deleteRideRecord: function (id) {
      delete RIDES[String(id || '')];
      persistRides();
      return true;
    },
    setBackIntercept: function () { /* 返回键由安卓原生处理 */ }
  };

  window.BMSNative = bridgeAPI;

  // ---- 历史地址反查：把始发/终点的经纬度换成可读地址 ----
  var geocodeAsked = {};

  function requestMissingAddresses() {
    var items = [];
    var ids = Object.keys(RIDES);
    for (var i = 0; i < ids.length && items.length < 12; i++) {
      var record = RIDES[ids[i]];
      if (!record || !record.summary) continue;
      var s = record.summary;
      var startKey = ids[i] + '#start';
      var endKey = ids[i] + '#end';
      if (Array.isArray(s.startCoord) && s.startCoord.length === 2 && !s.startName && !geocodeAsked[startKey]) {
        geocodeAsked[startKey] = 1;
        items.push({ id: ids[i], kind: 'start', lat: Number(s.startCoord[0]), lng: Number(s.startCoord[1]) });
      }
      if (Array.isArray(s.endCoord) && s.endCoord.length === 2 && !s.endName && !geocodeAsked[endKey]) {
        geocodeAsked[endKey] = 1;
        items.push({ id: ids[i], kind: 'end', lat: Number(s.endCoord[0]), lng: Number(s.endCoord[1]) });
      }
    }
    if (items.length) post('geocode_addresses', { items: items });
  }

  // ---------------------------------------------------------------- 动作路由

  function routeAction(action, payload) {
    switch (action) {
      case 'ui_ready':
        publish();
        autoReconnect();
        // 历史记录里缺地址的，稍后排队做逆地理编码（系统服务有限流，别和启动抢资源）
        setTimeout(requestMissingAddresses, 1500);
        break;
      case 'request_snapshot':
        publish();
        break;

      case 'select_bms':
        post('select_bms', {});
        break;

      case 'set_bms_protocol':
        selectProtocol(String(payload.protocol || 'jk'));
        break;

      case 'set_rated_ah':
        st.ratedAh = Number(payload.ratedAh) || 0;
        savePrefs('ratedAh', String(st.ratedAh));
        publish();
        break;

      case 'connect_bms':
        connectSelected();
        break;
      case 'disconnect_bms':
        stopPolling();
        post('ble_disconnect', {});
        break;

      case 'switch_bms_device':
        if (payload.id) {
          st.selectedId = String(payload.id);
          savePrefs('selectedId', st.selectedId);
          var target = findDevice(st.selectedId);
          if (target && target.protocol) st.protocol = target.protocol;
          connectSelected();
        }
        break;

      case 'remove_bms_device':
        removeDevice(String(payload.id || ''));
        break;

      case 'set_gps_enabled':
        gps.enabled = !!payload.enabled;
        post('gps_set', { enabled: gps.enabled });
        // 打开开关时若还没授权，立刻发起系统权限申请
        if (gps.enabled && !gps.permission) post('gps_permission', {});
        publish();
        break;
      case 'request_gps_permission':
        post('gps_permission', {});
        break;
      case 'locate_now':
        post('gps_locate', {});
        break;

      case 'start_trip':
        gps.ride = true;
        if (!gps.tripStartMs) gps.tripStartMs = Date.now();
        if (!gps.enabled) {
          gps.enabled = true;
          post('gps_set', { enabled: true });
        }
        lastLiveSync = 0;
        post('gps_trip_start', {});
        publish();
        break;
      case 'stop_trip':
        gps.ride = false;
        lastLiveSync = 0;
        post('gps_trip_stop', {});
        // 由原生或快捷指令触发停止时，通知页面收尾保存；页面按钮自己保存过就带 saved 标记
        if (!payload.saved) {
          deliver({ type: 'ride_stopped', data: { reason: payload.reason || 'auto' } });
        }
        publish();
        break;
      case 'reset_trip':
        resetTrip();
        break;

      case 'theme_applied':
        st.themeMode = payload.mode === 'light' || payload.mode === 'dark' ? payload.mode : 'system';
        post('theme_applied', { mode: st.themeMode, resolved: payload.resolved || '' });
        publish();
        break;

      case 'set_keep_screen_on':
        st.keepScreenOn = !!payload.enabled;
        post('set_keep_screen_on', { enabled: st.keepScreenOn });
        publish();
        break;

      case 'set_performance_mode':
        st.performanceMode = !!payload.enabled;
        publish();
        break;

      case 'set_orientation':
        post('set_orientation', { mode: payload.mode || 'portrait' });
        break;
      case 'set_immersive':
        post('set_immersive', { enabled: !!payload.enabled });
        break;
      case 'set_landscape_boost':
        break;

      case 'notice_accepted':
        st.noticeAccepted = Number(payload.version) || 1;
        post('notice_accepted', { version: st.noticeAccepted });
        break;
      case 'notice_declined':
        post('notice_declined', { version: Number(payload.version) || 1 });
        break;

      case 'clear_logs':
        st.logs = [];
        deliver({ type: 'clear_logs', data: {} });
        break;

      case 'refresh_entitlement':
        deliver({
          type: 'entitlement',
          data: {
            loggedIn: true, email: '', proActive: true, fullProActive: true, tierLabel: '全能', xhCloud: false,
            landDashPro: true, expireText: '永久解锁',
            landTrial: { status: 'pro', totalSec: 7200, remainingSec: 7200, startedAt: 0 }
          }
        });
        break;

      case 'start_land_trial':
        break;

      case 'save_image':
        post('save_image', { data: payload.data || '', name: payload.name || 'bms_share' });
        break;

      case 'open_external':
      case 'open_website':
        post('open_external', { url: payload.url || 'https://suixing.cc' });
        break;
      case 'open_douyin':
        post('open_douyin', {});
        break;

      case 'open_subscription':
        break;

      case 'check_update':
      case 'fetch_changelog':
        note('本版本为本地编译版，不支持在线更新');
        break;

      case 'open_diagnostics':
        openDiagnostics();
        break;

      // ---- 1.0.7 新增：自动骑行 / 横屏速度刻度 / 低电量告警 ----
      case 'set_auto_ride':
        st.autoRide = !!payload.enabled;
        savePrefs();
        publish();
        break;

      case 'set_landscape_speed':
        st.landscapeSpeed = payload.enabled && Number.isFinite(Number(payload.kmh)) ? Number(payload.kmh) : null;
        savePrefs();
        publish();
        break;

      case 'set_low_battery_threshold':
        st.lowBattery.threshold = Math.max(1, Math.min(50, Number(payload.threshold) || 15));
        savePrefs();
        publish();
        break;

      case 'set_low_battery_phone':
        st.lowBattery.phone = !!payload.enabled;
        ensureAlertPermission();
        savePrefs();
        publish();
        break;

      case 'set_temp_alert':
        st.tempAlert.enabled = !!payload.enabled;
        ensureAlertPermission();
        savePrefs();
        publish();
        break;

      case 'set_temp_alert_limit':
        st.tempAlert.limit = clampNumber(payload.limit, 30, 100, 60);
        savePrefs();
        publish();
        break;

      case 'set_delta_alert':
        st.deltaAlert.enabled = !!payload.enabled;
        ensureAlertPermission();
        savePrefs();
        publish();
        break;

      case 'set_delta_alert_limit':
        // 界面按 mV 传入，内部统一存 V
        st.deltaAlert.limit = clampNumber(Number(payload.limitMv) / 1000, 0.02, 0.5, 0.1);
        savePrefs();
        publish();
        break;

      case 'allow_low_battery':
        ensureAlertPermission(true);
        publish();
        break;

      // ---- 1.0.7 新增：本机没有对应硬件或系统能力的入口 ----
      case 'meter_settings':
        note('暂未接入原车仪表');
        break;

      case 'tpms_bind_start':
      case 'tpms_bind_pick':
      case 'tpms_bind_cancel':
      case 'tpms_config':
      case 'tpms_swap':
      case 'tpms_unbind':
        note('暂未接入胎压传感器');
        break;

      case 'xh_battery_location':
        note('暂不支持小哈云端定位');
        break;

      case 'media_control':
      case 'xh_setup':
        note('该功能暂未实现');
        break;

      default:
        post(action, payload);
        break;
    }
  }

  function note(message) {
    deliver({ type: 'toast', data: { message: message } });
  }

  // ---------------------------------------------------------------- 协议诊断面板

  var diagTimer = null;

  function isDarkUi() {
    var bg = getComputedStyle(document.body).backgroundColor || '';
    var m = bg.match(/(\d+),\s*(\d+),\s*(\d+)/);
    if (!m) return true;
    return (0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])) < 128;
  }

  function stampText(ts) {
    var d = new Date(ts);
    function p(n) { return n < 10 ? '0' + n : '' + n; }
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  function diagnosticsText() {
    var device = findDevice(st.selectedId) || {};
    var p = link.params || {};
    var lines = [
      'BMS 诊断报告 ' + new Date().toLocaleString(),
      '版本：' + st.version,
      '设备：' + (device.name || st.selectedName || '未选择'),
      '标识：' + (st.selectedId || '-'),
      '协议：' + st.protocol,
      '通道：' + (p.notify ? (p.notify + ' / ' + p.write + ' (' + p.via + ')') : '未建立'),
      '连接：' + (st.bmsConnected ? '已连接' : '未连接'),
      '通知：' + (st.frames + st.rejected),
      '字节：' + st.rxBytes,
      '有效帧：' + st.frames,
      '拒绝帧：' + st.rejected,
      '恢复：' + st.reconnects,
      '最近错误：' + (st.lastFailure || '无'),
      '云端：本地模式',
      '',
      '---- 原始采集（' + link.raw.length + ' 条）----'
    ];
    for (var i = 0; i < link.raw.length; i++) {
      var r = link.raw[i];
      lines.push(stampText(r.t) + ' ' + (r.dir === 'rx' ? '↓' : '↑') + ' ' + r.hex);
    }
    return lines.join('\n');
  }

  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;';
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    note(ok ? '诊断信息已复制' : '复制失败，请长按选择文本');
  }

  function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () {
          note('诊断信息已复制');
        }, function () {
          fallbackCopy(text);
        });
        return;
      }
    } catch (e) {}
    fallbackCopy(text);
  }

  function openDiagnostics() {
    var old = document.getElementById('__bms_diag');
    if (old) old.remove();
    if (diagTimer) { clearInterval(diagTimer); diagTimer = null; }

    var dark = isDarkUi();
    var c = dark
      ? { bg: '#0b1117', card: '#141d26', text: '#e6edf3', muted: '#8b9bab', line: '#22303d', accent: '#35d0ba' }
      : { bg: '#f6f8f9', card: '#ffffff', text: '#101820', muted: '#66737f', line: '#e3e9ee', accent: '#0f8f7e' };

    var root = document.createElement('div');
    root.id = '__bms_diag';
    root.style.cssText = 'position:fixed;inset:0;z-index:2147483000;background:' + c.bg + ';color:' + c.text + ';display:flex;flex-direction:column;font-size:13px;';
    root.innerHTML =
      '<div style="display:flex;align-items:center;justify-content:space-between;padding:14px 16px;border-bottom:1px solid ' + c.line + ';">' +
        '<div style="font-size:16px;font-weight:600;">协议诊断与原始采集</div>' +
        '<div id="__bms_diag_close" style="padding:6px 12px;border-radius:8px;background:' + c.card + ';border:1px solid ' + c.line + ';">关闭</div>' +
      '</div>' +
      '<div style="flex:1;overflow:auto;-webkit-overflow-scrolling:touch;padding:12px 16px 90px;">' +
        '<div id="__bms_diag_stats" style="background:' + c.card + ';border:1px solid ' + c.line + ';border-radius:12px;padding:12px;margin-bottom:12px;line-height:1.9;"></div>' +
        '<div style="display:flex;align-items:center;justify-content:space-between;margin:4px 0 8px;">' +
          '<div style="color:' + c.muted + ';">原始帧（最近 200 条）</div>' +
          '<div id="__bms_diag_collect" style="padding:4px 10px;border-radius:8px;border:1px solid ' + c.line + ';color:' + c.accent + ';"></div>' +
        '</div>' +
        '<div id="__bms_diag_raw" style="font-family:ui-monospace,Menlo,monospace;font-size:11px;line-height:1.7;word-break:break-all;background:' + c.card + ';border:1px solid ' + c.line + ';border-radius:12px;padding:10px;min-height:120px;"></div>' +
      '</div>' +
      '<div style="display:flex;gap:10px;padding:10px 16px;background:' + c.bg + ';border-top:1px solid ' + c.line + ';">' +
        '<div id="__bms_diag_copy" style="flex:1;text-align:center;padding:11px;border-radius:10px;background:' + c.accent + ';color:#04140f;font-weight:600;">复制诊断</div>' +
        '<div id="__bms_diag_clear" style="flex:1;text-align:center;padding:11px;border-radius:10px;border:1px solid ' + c.line + ';background:' + c.card + ';">清空</div>' +
      '</div>';

    document.body.appendChild(root);

    var stats = root.querySelector('#__bms_diag_stats');
    var rawBox = root.querySelector('#__bms_diag_raw');
    var collectBtn = root.querySelector('#__bms_diag_collect');

    function row(k, v) {
      return '<div><span style="color:' + c.muted + ';">' + k + '：</span>' + v + '</div>';
    }

    function render() {
      var device = findDevice(st.selectedId) || {};
      var p = link.params || {};
      var lastOk = st.lastFrameAt ? Math.round((Date.now() - st.lastFrameAt) / 1000) + ' 秒前' : '无';
      stats.innerHTML =
        row('设备', device.name || st.selectedName || '未选择') +
        row('协议', st.protocol || '-') +
        row('通道', p.notify ? (p.notify + ' / ' + p.write) : '未建立') +
        row('匹配方式', p.via || '-') +
        row('连接', st.bmsConnected ? '已连接' : '未连接') +
        row('通知 / 字节', (st.frames + st.rejected) + ' / ' + st.rxBytes) +
        row('有效 / 拒绝', st.frames + ' / ' + st.rejected) +
        row('恢复次数', st.reconnects) +
        row('最后有效', lastOk) +
        row('最近错误', st.lastFailure || '无') +
        row('云端', '本地模式');

      var items = link.raw.slice(-200);
      var html = '';
      for (var i = items.length - 1; i >= 0; i--) {
        var r = items[i];
        html += '<div style="color:' + (r.dir === 'rx' ? c.text : c.muted) + ';">' +
          stampText(r.t) + ' ' + (r.dir === 'rx' ? '↓' : '↑') + ' ' + r.hex + '</div>';
      }
      rawBox.innerHTML = html || '<div style="color:' + c.muted + ';">暂无数据，连接设备后自动记录收发帧</div>';
      collectBtn.textContent = link.collect ? '采集中' : '已暂停';
    }

    function stop() {
      if (diagTimer) clearInterval(diagTimer);
      diagTimer = null;
      root.remove();
    }

    root.querySelector('#__bms_diag_close').onclick = stop;
    collectBtn.onclick = function () {
      link.collect = !link.collect;
      render();
    };
    root.querySelector('#__bms_diag_clear').onclick = function () {
      link.raw = [];
      st.frames = 0;
      st.rejected = 0;
      st.rxBytes = 0;
      st.reconnects = 0;
      st.lastFrameAt = 0;
      st.lastFailure = '';
      render();
      publish();
    };
    root.querySelector('#__bms_diag_copy').onclick = function () {
      copyText(diagnosticsText());
    };

    render();
    diagTimer = setInterval(render, 700);
  }

  // ---------------------------------------------------------------- 骑行地图（免密钥瓦片）

  var tileMap = {
    canvas: null,
    ctx: null,
    center: null,
    zoom: 16,
    follow: true,
    dragging: false,
    lastX: 0,
    lastY: 0,
    moved: 0,
    tiles: {},
    tileCount: 0,
    raf: 0,
    lastDraw: 0,
    lastProbe: 0,
    pinchDist: 0,
    pinchZoom: 16
  };

  // 瓦片模式：隐藏页面自带的离线 canvas、空态与依赖密钥的容器
  // 注意：高德容器只能用透明度隐藏，不能 display:none，否则初始化时尺寸为 0 而失败
  var MAP_CSS_TILE = '#ride-map-canvas{display:none!important}' +
    '#ride-map-tencent{opacity:0!important}' +
    '#ride-map-empty{display:none!important}' +
    '#ride-map-overlay{display:none!important}' +
    '#ride-map-locate{display:none!important}' +
    '#ride-map-bat-pin{display:none!important}' +
    '#ride-map-xh-loc{display:none!important}';
  // 高德模式：只隐藏页面 canvas，其余交还给页面
  var MAP_CSS_AMAP = '#ride-map-canvas{display:none!important}';
  var mapStyleEl = null;
  var mapAmapMode = null;

  function applyMapMode(useAmap) {
    if (mapAmapMode === useAmap) return;
    mapAmapMode = useAmap;
    if (mapStyleEl) mapStyleEl.textContent = useAmap ? MAP_CSS_AMAP : MAP_CSS_TILE;
    if (tileMap.canvas) tileMap.canvas.style.display = useAmap ? 'none' : 'block';
    var recenter = document.getElementById('__bms_recenter');
    if (recenter) recenter.style.display = useAmap ? 'none' : 'flex';
  }

  // 高德加载成功会在容器里插入 .amap-maps；没有则继续用离线瓦片
  function detectMapMode() {
    var host = document.getElementById('ride-map-tencent');
    applyMapMode(!!(host && host.querySelector('.amap-maps')));
  }

  function lngToPx(lng, scale) { return (lng + 180) / 360 * scale; }

  function latToPx(lat, scale) {
    var s = Math.sin(lat * Math.PI / 180);
    return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * scale;
  }

  function pxToLat(y, scale) {
    var n = Math.PI - 2 * Math.PI * y / scale;
    return 180 / Math.PI * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  }

  function mapTile(z, x, y) {
    var key = z + '/' + x + '/' + y;
    var t = tileMap.tiles[key];
    if (t) return t;
    t = new Image();
    t.decoding = 'async';
    var s = 1 + ((x + y) % 4);
    t.src = 'https://webrd0' + s + '.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=7&x=' + x + '&y=' + y + '&z=' + z;
    tileMap.tiles[key] = t;
    tileMap.tileCount += 1;
    if (tileMap.tileCount > 600) {
      tileMap.tiles = {};
      tileMap.tileCount = 0;
    }
    return t;
  }

  function mapTouchDist(a, b) {
    var dx = a.clientX - b.clientX;
    var dy = a.clientY - b.clientY;
    return Math.sqrt(dx * dx + dy * dy);
  }

  function bindMapGestures(cv) {
    cv.addEventListener('touchstart', function (e) {
      if (e.touches.length >= 2) {
        tileMap.pinchDist = mapTouchDist(e.touches[0], e.touches[1]);
        tileMap.pinchZoom = tileMap.zoom;
        tileMap.dragging = false;
      } else if (e.touches.length === 1) {
        tileMap.dragging = true;
        tileMap.lastX = e.touches[0].clientX;
        tileMap.lastY = e.touches[0].clientY;
        tileMap.moved = 0;
      }
      e.preventDefault();
    }, { passive: false });

    cv.addEventListener('touchmove', function (e) {
      if (e.touches.length >= 2 && tileMap.pinchDist > 0) {
        var d = mapTouchDist(e.touches[0], e.touches[1]);
        tileMap.zoom = Math.max(12, Math.min(18, tileMap.pinchZoom + Math.log(d / tileMap.pinchDist) / Math.LN2));
        tileMap.follow = false;
      } else if (e.touches.length === 1 && tileMap.dragging && tileMap.center) {
        var dx = e.touches[0].clientX - tileMap.lastX;
        var dy = e.touches[0].clientY - tileMap.lastY;
        tileMap.lastX = e.touches[0].clientX;
        tileMap.lastY = e.touches[0].clientY;
        tileMap.moved += Math.abs(dx) + Math.abs(dy);
        if (tileMap.moved > 6) tileMap.follow = false;
        var scale = 256 * Math.pow(2, Math.round(tileMap.zoom));
        tileMap.center = {
          lat: pxToLat(latToPx(tileMap.center.lat, scale) - dy, scale),
          lng: tileMap.center.lng - dx / scale * 360
        };
      }
      e.preventDefault();
    }, { passive: false });

    cv.addEventListener('touchend', function (e) {
      if (e.touches.length === 0) {
        tileMap.dragging = false;
        tileMap.pinchDist = 0;
        // 轻点地图回到跟随当前位置
        if (tileMap.moved < 6) tileMap.follow = true;
      }
    }, { passive: false });
  }

  function drawRideMap() {
    var m = tileMap;
    var cv = m.canvas;
    if (!cv) return;
    if (mapAmapMode) return;
    var wrap = cv.parentElement;
    if (!wrap) return;
    var w = wrap.clientWidth;
    var h = wrap.clientHeight;
    if (w < 20 || h < 20) return;

    var dpr = Math.min(2, window.devicePixelRatio || 1);
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
    }

    var ctx = m.ctx;
    var dark = isDarkUi();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    var hasFix = isFinite(gps.lat) && isFinite(gps.lng);
    if (m.follow && hasFix) {
      if (!m.center) m.center = { lat: gps.lat, lng: gps.lng };
      else {
        m.center.lat += (gps.lat - m.center.lat) * 0.3;
        m.center.lng += (gps.lng - m.center.lng) * 0.3;
      }
    }
    if (!m.center) {
      ctx.fillStyle = dark ? '#0d1620' : '#eef3f5';
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = dark ? '#7c93a5' : '#5f7784';
      ctx.font = '13px -apple-system,sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('等待定位…', w / 2, h / 2);
      return;
    }

    var z = Math.max(3, Math.min(18, Math.round(m.zoom)));
    var scale = 256 * Math.pow(2, z);
    var ox = w / 2 - lngToPx(m.center.lng, scale);
    var oy = h / 2 - latToPx(m.center.lat, scale);

    ctx.fillStyle = dark ? '#0d1620' : '#e8eef0';
    ctx.fillRect(0, 0, w, h);

    var maxTile = Math.pow(2, z);
    var minX = Math.floor(-ox / 256);
    var maxX = Math.floor((w - ox) / 256);
    var minY = Math.floor(-oy / 256);
    var maxY = Math.floor((h - oy) / 256);
    for (var tx = minX; tx <= maxX; tx++) {
      for (var ty = minY; ty <= maxY; ty++) {
        if (ty < 0 || ty >= maxTile) continue;
        var wx = ((tx % maxTile) + maxTile) % maxTile;
        var img = mapTile(z, wx, ty);
        if (img && img.complete && img.naturalWidth > 0) {
          ctx.drawImage(img, Math.round(ox + tx * 256), Math.round(oy + ty * 256), 256, 256);
        }
      }
    }

    if (dark) {
      ctx.fillStyle = 'rgba(5,12,18,0.52)';
      ctx.fillRect(0, 0, w, h);
    }

    var toXY = function (lat, lng) {
      return { x: lngToPx(lng, scale) + ox, y: latToPx(lat, scale) + oy };
    };

    var pts = gps.track || [];
    if (pts.length > 1) {
      ctx.beginPath();
      for (var i = 0; i < pts.length; i++) {
        var q = toXY(Number(pts[i][0]), Number(pts[i][1]));
        if (i === 0) ctx.moveTo(q.x, q.y);
        else ctx.lineTo(q.x, q.y);
      }
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.strokeStyle = 'rgba(53,208,186,0.35)';
      ctx.lineWidth = 7;
      ctx.stroke();
      ctx.strokeStyle = '#35d0ba';
      ctx.lineWidth = 3;
      ctx.stroke();
    }

    if (pts.length) {
      var p0 = toXY(Number(pts[0][0]), Number(pts[0][1]));
      ctx.beginPath();
      ctx.arc(p0.x, p0.y, 6, 0, Math.PI * 2);
      ctx.fillStyle = '#35d0ba';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
    }

    if (hasFix) {
      var cu = toXY(gps.lat, gps.lng);
      ctx.beginPath();
      ctx.arc(cu.x, cu.y, 14, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(33,133,255,0.22)';
      ctx.fill();
      ctx.beginPath();
      ctx.arc(cu.x, cu.y, 6, 0, Math.PI * 2);
      ctx.fillStyle = '#2185ff';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
    }
  }

  function loopRideMap() {
    tileMap.raf = requestAnimationFrame(function (ts) {
      if (ts - tileMap.lastDraw > 80) {
        tileMap.lastDraw = ts;
        if (ts - tileMap.lastProbe > 1000) {
          tileMap.lastProbe = ts;
          try { detectMapMode(); } catch (e) {}
        }
        try { drawRideMap(); } catch (e) {}
      }
      loopRideMap();
    });
  }

  function initRideMap() {
    if (tileMap.canvas) return;
    var wrap = document.getElementById('ride-map');
    if (!wrap) {
      setTimeout(initRideMap, 800);
      return;
    }

    // 页面原有地图依赖高德/腾讯密钥，缺省时用免密钥瓦片自绘
    var style = document.createElement('style');
    style.id = '__bms_map_style';
    style.textContent = MAP_CSS_TILE;
    document.head.appendChild(style);
    mapStyleEl = style;

    var cv = document.createElement('canvas');
    cv.id = '__bms_tiles';
    cv.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;z-index:3;touch-action:none;';
    wrap.appendChild(cv);

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.id = '__bms_recenter';
    btn.textContent = '◎';
    btn.style.cssText = 'position:absolute;right:10px;bottom:10px;z-index:6;width:38px;height:38px;border-radius:19px;border:1px solid rgba(120,200,190,.35);background:rgba(12,20,28,.82);color:#7fe3d6;font-size:19px;line-height:1;';
    btn.onclick = function () { tileMap.follow = true; };
    wrap.appendChild(btn);

    tileMap.canvas = cv;
    tileMap.ctx = cv.getContext('2d');
    bindMapGestures(cv);
    detectMapMode();
    loopRideMap();
  }

  // 单元测试环境没有 DOM，跳过地图初始化
  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', initRideMap);
    } else {
      initRideMap();
    }
  }

  // ---------------------------------------------------------------- 设备管理

  function findDevice(id) {
    for (var i = 0; i < st.devices.length; i++) {
      if (st.devices[i].id === id) return st.devices[i];
    }
    return null;
  }

  function saveDevices() {
    savePrefs('devices', JSON.stringify(st.devices));
  }

  function upsertDevice(id, name) {
    var device = findDevice(id);
    var ts = Date.now();
    if (!device) {
      device = { id: id, address: '', name: name || 'BMS', protocol: st.protocol, channel: '', connected: false, lastUsedAt: ts, lastConnectedAt: 0 };
      st.devices.unshift(device);
    } else {
      device.name = name || device.name;
      device.lastUsedAt = ts;
      device.protocol = st.protocol || device.protocol;
    }
    st.devices = st.devices.slice(0, 12);
    saveDevices();
    return device;
  }

  function removeDevice(id) {
    if (!id) return;
    st.devices = st.devices.filter(function (d) { return d.id !== id; });
    saveDevices();
    if (st.selectedId === id) {
      st.selectedId = '';
      savePrefs('selectedId', '');
      post('ble_disconnect', {});
      stopPolling();
      st.bmsConnected = false;
    }
    publish();
  }

  function selectProtocol(protocol) {
    if (protocol === 'xh') {
      note('小哈为云端广播协议，暂未接入');
      publish();
      return;
    }
    st.protocol = protocol;
    st.protocolExplicit = true;
    savePrefs('protocol', protocol);
    if (!PARSED[protocol]) {
      log('ble', (PROTOCOL_NAMES[protocol] || protocol) + ' 协议尚未移植解析，仅保留连接通道');
    }
    var device = findDevice(st.selectedId);
    if (device) {
      device.protocol = protocol;
      saveDevices();
      connectSelected();
    } else {
      publish();
    }
  }

  function connectSelected() {
    var device = findDevice(st.selectedId);
    if (!device) {
      note('请先选择 BMS 设备');
      return;
    }
    // 用户手动选过协议就以界面为准，否则按设备广播名自动识别（与原版 ProtocolRegistry.match 对齐）
    var wanted = st.protocolExplicit ? st.protocol : (device.protocol || st.protocol);
    if (!st.protocolExplicit) {
      var detected = protocolFromName(device.name);
      if (detected) wanted = detected;
    }
    if (!SUPPORTED[wanted]) wanted = device.protocol || 'jk';
    if (!SUPPORTED[wanted]) wanted = 'jk';
    st.protocol = wanted;
    if (device.protocol !== wanted) {
      device.protocol = wanted;
      saveDevices();
    }
    st.lastFailure = '';
    antReset();
    log('ble', '正在连接 ' + (device.name || device.id) + ' · ' + (PROTOCOL_NAMES[wanted] || wanted));
    post('ble_connect', { id: device.id });
    publish();
  }

  // 按广播名识别协议，规则取自原版 ProtocolRegistry.match
  function protocolFromName(name) {
    var n = String(name || '').toUpperCase();
    if (!n) return '';
    if (n.indexOf('HBB') >= 0 && n.indexOf('SOC') >= 0) return 'xh';
    if (n.indexOf('XGBMS') >= 0 || n.indexOf('星光') >= 0 || n.indexOf('通用BMS') >= 0) return 'tybms';
    if (n.indexOf('ANT') === 0) return 'ant';
    if (n.indexOf('JK') === 0 || n.indexOf('JIKONG') === 0) return 'jk';
    if (n.indexOf('XT') === 0) return 'xt';
    if (n.indexOf('DALY') >= 0 || n.indexOf('DL-') === 0) return 'daly';
    if (n.indexOf('YYBMS') >= 0 || n.indexOf('YY-') === 0) return 'yybms';
    if (n.indexOf('MTXNY') >= 0 || n.indexOf('MT-') === 0) return 'mtxny';
    if (n.indexOf('FENGRUI') >= 0) return 'fengrui';
    if (n.indexOf('BAOLIAN') >= 0 || n.indexOf('BLA') === 0) return 'baolian';
    if (n.indexOf('HUAJIYUAN') >= 0 || n.indexOf('LJA') >= 0 || n.indexOf('LJB') >= 0 || n.indexOf('LK8625') >= 0) return 'huajiyuan';
    if (n.indexOf('TIANNENG') >= 0) return 'tianneng';
    return '';
  }

  var reconnectTimer = null;

  function autoReconnect() {
    if (!st.selectedId || !st.autoConnect) return;
    var device = findDevice(st.selectedId);
    if (!device) return;
    if (!SUPPORTED[device.protocol || st.protocol]) return;
    scheduleReconnect(1200);
  }

  function scheduleReconnect(delay) {
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(function () {
      reconnectTimer = null;
      if (!st.autoConnect || st.bmsConnected || !st.selectedId) return;
      connectSelected();
    }, delay || 5000);
  }

  // ---------------------------------------------------------------- BLE 传输

  var link = {
    active: false,
    params: null,
    notifyUuid: '',
    writeUuid: '',
    pollTimer: null,
    tick: 0,
    buffer: new Uint8Array(0),
    raw: [],
    collect: true,
    lastRawAt: 0
  };

  var RAW_LIMIT = 1500;

  function pushRaw(dir, bytes) {
    if (!link.collect) return;
    link.raw.push({ t: Date.now(), dir: dir, hex: hex2(bytes) });
    if (link.raw.length > RAW_LIMIT) link.raw.splice(0, link.raw.length - RAW_LIMIT);
    link.lastRawAt = Date.now();
  }

  function normalizeUuid(uuid) {
    return String(uuid || '').toUpperCase().replace(/-/g, '');
  }

  function matchUuid(actual, wanted) {
    var a = normalizeUuid(actual);
    var w = normalizeUuid(wanted);
    if (!w || !a) return false;
    if (a === w) return true;
    // 标准 16 位 UUID 可能以 0000XXXX-0000-1000-8000-00805F9B34FB 的完整形式返回
    if (w.length === 4 && a.length === 32) return a.slice(4, 8) === w;
    if (w.length === 8 && a.length === 32) return a.slice(0, 8) === w;
    return false;
  }

  function channelOf(write, notify, via) {
    return {
      service: write.service,
      write: write.characteristic,
      notifyService: notify.service,
      notify: notify.characteristic,
      via: via || 'strict'
    };
  }

  function describeServices(services) {
    return (services || []).map(function (s) {
      return s.service + ':' + s.characteristic + (s.notify ? 'N' : '') + (s.write ? 'W' : '');
    }).join(' ');
  }

  function pickChannel(services) {
    var list = services || [];
    var candidates = CHANNELS[st.protocol] || [];
    var i, j, item;

    // 1) 严格匹配：服务与特征都和配置一致
    for (i = 0; i < candidates.length; i++) {
      var c = candidates[i];
      var strictWrite = null, strictNotify = null;
      for (j = 0; j < list.length; j++) {
        item = list[j];
        if (!matchUuid(item.service, c.service)) continue;
        if (!strictWrite && item.write && matchUuid(item.characteristic, c.write)) strictWrite = item;
        if (!strictNotify && item.notify && matchUuid(item.characteristic, c.notify)) strictNotify = item;
      }
      if (strictWrite && strictNotify) return channelOf(strictWrite, strictNotify, 'strict');
    }

    // 2) 宽松匹配：忽略服务，只按特征 UUID 查找
    for (i = 0; i < candidates.length; i++) {
      var cc = candidates[i];
      var looseWrite = null, looseNotify = null;
      for (j = 0; j < list.length; j++) {
        item = list[j];
        if (!looseWrite && item.write && matchUuid(item.characteristic, cc.write)) looseWrite = item;
        if (!looseNotify && item.notify && matchUuid(item.characteristic, cc.notify)) looseNotify = item;
      }
      if (looseWrite && looseNotify) return channelOf(looseWrite, looseNotify, 'loose');
    }

    // 3) 兜底：直接取设备上任意可写 + 可通知的特征（多数 BMS 透传模块可用）
    var anyWrite = null, anyNotify = null;
    for (j = 0; j < list.length; j++) {
      item = list[j];
      if (!anyWrite && item.write) anyWrite = item;
      if (!anyNotify && item.notify) anyNotify = item;
    }
    if (anyWrite && anyNotify) return channelOf(anyWrite, anyNotify, 'fallback');
    return null;
  }

  // BMS 断开后延时停止骑行记录的定时器（容忍蓝牙瞬时抖动）
  var rideDisconnectTimer = null;

  function onBleState(state, message) {
    if (state === 'connected') {
      st.lastFailure = '';
      if (rideDisconnectTimer) {
        clearTimeout(rideDisconnectTimer);
        rideDisconnectTimer = null;
      }
      log('ble', message || 'BLE 已连接');
    } else if (state === 'disconnected' || state === 'failed') {
      st.bmsConnected = false;
      st.reconnects += 1;
      st.lastFailure = message || state;
      link.active = false;
      stopPolling();
      log('ble', message || ('BLE ' + state));
      var device = findDevice(st.selectedId);
      if (device) device.connected = false;
      // 骑行中断开 BMS：留 5 秒宽限，没重连就自动结束本次记录
      if (gps.ride) {
        if (rideDisconnectTimer) clearTimeout(rideDisconnectTimer);
        rideDisconnectTimer = setTimeout(function () {
          rideDisconnectTimer = null;
          if (!gps.ride || st.bmsConnected) return;
          routeAction('stop_trip', { reason: 'bms_disconnect' });
          note('BMS 已断开，行程已结束并保存');
        }, 5000);
      }
      if (st.autoConnect && st.selectedId) scheduleReconnect(2000);
      publish();
    } else if (state === 'connecting') {
      log('ble', message || '正在连接');
    }
  }

  function onBleReady(services) {
    var channel = pickChannel(services || []);
    if (!channel) {
      st.lastFailure = '未找到可用 BLE 通道';
      log('ble', '可用通道：' + (describeServices(services) || '空'));
      note('未找到可用蓝牙通道，请确认该设备是否为 BMS 模块');
      post('ble_disconnect', {});
      publish();
      return;
    }
    if (channel.via !== 'strict') {
      log('ble', '通道自动匹配(' + channel.via + ') 通知=' + channel.notify + ' 写入=' + channel.write);
    } else {
      log('ble', '通道匹配成功 通知=' + channel.notify + ' 写入=' + channel.write);
    }
    link.params = channel;
    link.notifyUuid = channel.notify;
    link.writeUuid = channel.write;
    link.active = true;
    st.bmsConnected = true;
    var device = findDevice(st.selectedId);
    if (device) {
      device.connected = true;
      device.lastConnectedAt = Date.now();
      saveDevices();
    }
    post('ble_subscribe', { service: channel.notifyService, characteristic: channel.notify });
    log('ble', '通道就绪 ' + channel.notify);
    // 等订阅真正生效再发首帧，避免第一包被丢掉
    if (link.subscribeTimer) clearTimeout(link.subscribeTimer);
    link.subscribeTimer = setTimeout(function () {
      link.subscribeTimer = null;
      if (link.active) startPolling();
    }, 150);
    link.awaitingData = true;
    link.awaitingSince = Date.now();
    link.framesAtConnect = st.frames;
    publish();
  }

  function bleWrite(bytes) {
    if (!link.active || !link.params) return;
    pushRaw('tx', bytes);
    post('ble_write', {
      service: link.params.service,
      characteristic: link.writeUuid,
      hex: hex2(bytes),
      withResponse: false
    });
  }

  function startPolling() {
    stopPolling();
    link.tick = 0;
    var pollOnce = function () {
      if (!link.active || !link.params) return;
      link.tick += 1;
      try {
        var frames = Protocol.buildPoll(st.protocol, link.tick);
        for (var i = 0; i < frames.length; i++) bleWrite(frames[i]);
      } catch (e) {
        log('error', '组帧失败：' + e.message);
      }
    };
    pollOnce();
    link.pollTimer = setInterval(pollOnce, 600);
  }

  function stopPolling() {
    if (link.pollTimer) clearInterval(link.pollTimer);
    link.pollTimer = null;
    link.buffer = new Uint8Array(0);
    link.awaitingData = false;
    antReset();
  }

  function onBleData(hex) {
    var bytes = fromHex(hex);
    if (!bytes.length) return;
    pushRaw('rx', bytes);
    link.buffer = Protocol.appendChunk(link.buffer, bytes);
    var frames = Protocol.extract(st.protocol, link.buffer);
    link.buffer = frames.rest;
    st.rxBytes += bytes.length;
    if (!frames.items.length) return;
    for (var i = 0; i < frames.items.length; i++) {
      var metrics = null;
      try {
        metrics = Protocol.parse(st.protocol, frames.items[i]);
      } catch (e) {
        metrics = null;
      }
      st.frames += 1;
      st.lastFrameAt = Date.now();
      if (metrics) {
        applyMetrics(metrics);
      } else {
        st.rejected += 1;
      }
    }
    publish();
  }

  // ---------------------------------------------------------------- 协议实现

  var Protocol = {
    appendChunk: function (buffer, chunk) {
      var merged = new Uint8Array(buffer.length + chunk.length);
      merged.set(buffer, 0);
      merged.set(chunk, buffer.length);
      return merged;
    },

    // 从缓冲区里切出完整帧，返回 {items, rest}
    extract: function (protocol, buffer) {
      if (protocol === 'jk') return extractJK(buffer);
      if (protocol === 'lanbao') return extractLanbao(buffer);
      if (protocol === 'baolian') return extractBaolian(buffer);
      if (protocol === 'ant') return antState.mode === 'legacy' ? antExtractLegacy(buffer) : antExtractV2(buffer);
      return { items: [], rest: new Uint8Array(0) };
    },

    buildPoll: function (protocol, tick) {
      if (protocol === 'jk') {
        var cmds = [buildJKCommand(150)];
        // 首轮同时取静态信息，容量/循环次数等立即出数
        if (tick === 1 || tick % 10 === 0) cmds.push(buildJKCommand(151));
        return cmds;
      }
      if (protocol === 'lanbao') return buildLanbaoPoll(tick);
      if (protocol === 'baolian') return [baolianCommand([30, 31, 32, 80][tick % 4])];
      if (protocol === 'ant') return antPoll();
      return [];
    },

    parse: function (protocol, frame) {
      if (protocol === 'jk') return parseJK(frame);
      if (protocol === 'lanbao') return parseLanbao(frame);
      if (protocol === 'baolian') return parseBaolian(frame);
      if (protocol === 'ant') {
        if (frame && frame.kind === 'legacy') return antDecodeLegacy(frame.bytes);
        if (frame && frame.kind === 'v2') {
          // 只认功能码 0x11、寄存器 0 的实时状态段
          if (frame.fn !== 17 || frame.reg !== 0) return null;
          return antDecodeV2(frame.payload);
        }
        return null;
      }
      return null;
    }
  };

  // ---- 极空（JK）：AA 55 90 EB + cmd，应答 55 AA EB 90 ... 共 300 字节
  function buildJKCommand(cmd) {
    var frame = new Uint8Array(20);
    frame[0] = 0xAA; frame[1] = 0x55; frame[2] = 0x90; frame[3] = 0xEB;
    frame[4] = cmd & 0xFF;
    var sum = 0;
    for (var i = 0; i < 19; i++) sum = (sum + frame[i]) & 0xFF;
    frame[19] = sum;
    return frame;
  }

  function extractJK(buffer) {
    var items = [];
    var offset = 0;
    while (buffer.length - offset >= 4) {
      if (!(buffer[offset] === 0x55 && buffer[offset + 1] === 0xAA && buffer[offset + 2] === 0xEB && buffer[offset + 3] === 0x90)) {
        offset += 1;
        continue;
      }
      if (buffer.length - offset < 300) break;
      items.push(buffer.slice(offset, offset + 300));
      offset += 300;
    }
    return { items: items, rest: buffer.slice(offset) };
  }

  function parseJK(frame) {
    var type = u8(frame, 4);
    if (type === 1) {
      // 设置帧：出厂/额定容量
      var capacity = u32le(frame, 130) / 1000;
      if (!(capacity > 0 && capacity < 2000)) return null;
      return { capacityAh: capacity, nominalCapacityAh: capacity };
    }
    if (type !== 2) return null;

    var mask = u32le(frame, 70);
    var cells = [];
    for (var i = 0; i < 32; i++) {
      if (mask !== 0 && ((mask >>> i) & 1) === 0) continue;
      var voltage = u16le(frame, 6 + i * 2) / 1000;
      if (voltage >= 0.5 && voltage <= 6.0) cells.push(round(voltage, 3));
    }
    if (cells.length < 4) return null;

    var packVoltage = u32le(frame, 150) / 1000;
    var current = -i32le(frame, 158) / 1000;
    var soc = u8(frame, 173);
    if (!(packVoltage >= 5 && packVoltage <= 300) || !(soc >= 0 && soc <= 100)) return null;

    var temps = [];
    var tempValid = [];
    [162, 164, 254, 256, 258].forEach(function (offset) {
      var t = i16le(frame, offset) / 10;
      var ok = t >= -60 && t <= 150;
      temps.push(ok ? round(t, 1) : null);
      tempValid.push(ok);
    });
    var mos = i16le(frame, 144) / 10;
    if (!(mos >= -60 && mos <= 150)) mos = null;

    var maxCell = Math.max.apply(null, cells);
    var minCell = Math.min.apply(null, cells);

    return {
      voltageV: round(packVoltage, 2),
      currentA: round(current, 2),
      socPct: soc,
      remainingAh: round(u32le(frame, 174) / 1000, 2),
      capacityAh: round(u32le(frame, 178) / 1000, 2),
      sohPct: u8(frame, 190),
      cells: cells,
      cellDeltaV: round(maxCell - minCell, 3),
      temperaturesC: temps,
      temperatureValid: tempValid,
      mosC: mos === null ? null : round(mos, 1),
      chargeMosState: u8(frame, 198) !== 0,
      dischargeMosState: u8(frame, 199) !== 0,
      equilibriumState: u8(frame, 172) !== 0,
      protectionBits: String(u32le(frame, 166))
    };
  }

  // ---- 蓝宝（LANBAO）：FA 50 ... E5，CRC16 多项式 0xC328
  function crc16Lanbao(bytes, length) {
    var crc = 0xFFFF;
    var len = Math.min(length, bytes.length);
    for (var i = 0; i < len; i++) {
      crc ^= bytes[i] & 0xFF;
      for (var b = 0; b < 8; b++) {
        var lsb = crc & 1;
        crc >>>= 1;
        if (lsb) crc ^= 0xC328;
      }
    }
    return crc & 0xFFFF;
  }

  function lanbaoCommand(cmd, sub, length) {
    var frame = new Uint8Array(19);
    var head = [0xFA, 0x50, 0x28, 0xA0, 0x15, 0x00, 0x09];
    for (var i = 0; i < head.length; i++) frame[i] = head[i];
    for (var m = 0; m < 6; m++) frame[7 + m] = 6; // 默认匹配码 666666
    frame[13] = cmd & 0xFF;
    frame[14] = sub & 0xFF;
    frame[15] = length & 0xFF;
    var crc = crc16Lanbao(frame, 16);
    frame[16] = (crc >>> 8) & 0xFF;
    frame[17] = crc & 0xFF;
    frame[18] = 0xE5;
    return frame;
  }

  var lanbaoState = { staticReceived: false, packCounts: {}, packCells: {} };

  function buildLanbaoPoll(tick) {
    var frames = [lanbaoCommand(1, 0, 98)];
    if (!lanbaoState.staticReceived) frames.push(lanbaoCommand(2, 0, 134));
    Object.keys(lanbaoState.packCounts).forEach(function (pack) {
      var count = lanbaoState.packCounts[pack] || 0;
      var sub = count > 0 ? 1 : 0;
      var len = count > 0 ? Math.min(255, count * 2) : 1;
      if (tick % 4 === Number(pack) % 4) frames.push(lanbaoCommand(Number(pack), sub, len));
    });
    return frames;
  }

  function extractLanbao(buffer) {
    var items = [];
    var offset = 0;
    while (buffer.length - offset >= 10) {
      if (!(buffer[offset] === 0xFA && buffer[offset + 1] === 0x50)) {
        offset += 1;
        continue;
      }
      var declared = u16be(buffer, offset + 5);
      var total = declared + 10;
      if (declared <= 0 || total > 600) {
        offset += 1;
        continue;
      }
      if (buffer.length - offset < total) break;
      var frame = buffer.slice(offset, offset + total);
      if (frame[total - 1] !== 0xE5 || crc16Lanbao(frame, total - 3) !== u16be(frame, total - 3)) {
        offset += 1;
        continue;
      }
      items.push(frame);
      offset += total;
    }
    return { items: items, rest: buffer.slice(offset) };
  }

  function parseLanbao(frame) {
    var declared = u16be(frame, 5);
    var body = frame.slice(7, 7 + declared);
    if (body.length < 9) return null;
    var cmd = u8(body, 6);
    var sub = u8(body, 7);
    var length = u8(body, 8);
    var payload = body.slice(9, 9 + length);
    if (payload.length !== length) return null;

    if (cmd === 2 && sub === 0) {
      lanbaoState.staticReceived = true;
      var capacity = payload.length >= 52 ? u32be(payload, 48) / 1000 : null;
      var cycles = payload.length >= 59 ? u16be(payload, 57) : null;
      return { capacityAh: capacity, cycles: cycles };
    }
    if (cmd === 3 || cmd === 4) {
      if (sub === 0 && payload.length) {
        var count = u8(payload, 0) & 63;
        if (count > 0) lanbaoState.packCounts[cmd] = count;
        return null;
      }
      if (sub === 1) {
        var list = [];
        for (var i = 0; i + 1 < payload.length && list.length < 64; i += 2) {
          var v = u16be(payload, i) / 1000;
          if (v >= 0.5 && v <= 6.0) list.push(round(v, 3));
        }
        lanbaoState.packCells[cmd] = list;
        var all = [];
        Object.keys(lanbaoState.packCells).sort().forEach(function (k) { all = all.concat(lanbaoState.packCells[k]); });
        if (!all.length) return null;
        return {
          cells: all.slice(0, 64),
          cellCount: all.length,
          cellDeltaV: round(Math.max.apply(null, all) - Math.min.apply(null, all), 3)
        };
      }
      return null;
    }
    if (cmd !== 1 || sub !== 0 || payload.length < 45) return null;

    var voltage = u16be(payload, 0) / 100;
    var current = i32be(payload, 2) / 100;
    var soc = clamp(u16be(payload, 6) / 10, 0, 100);
    var temperature = payload[14] > 127 ? payload[14] - 256 : payload[14];
    var deltaV = u16be(payload, 86) / 1000;
    var highCell = u16be(payload, 82) / 1000;
    var lowCell = u16be(payload, 84) / 1000;
    var packMask = payload.length >= 45 ? u16be(payload, 43) : 0;

    // 支持的单体包：bit2 -> 包3，bit3 -> 包4
    [3, 4].forEach(function (pack, idx) {
      if ((packMask >>> (idx + 2)) & 1) {
        if (!lanbaoState.packCounts[pack]) lanbaoState.packCounts[pack] = 0;
      }
    });

    if (!(voltage >= 5 && voltage <= 300)) return null;
    var metrics = {
      voltageV: round(voltage, 2),
      currentA: round(current, 2),
      socPct: round(soc, 1),
      temperatureValue: temperature,
      temperaturesC: [temperature],
      temperatureValid: [temperature >= -80 && temperature <= 200],
      batteryC: temperature,
      cellDeltaV: deltaV > 0 ? round(deltaV, 3) : (highCell > 0 && lowCell > 0 ? round(highCell - lowCell, 3) : null)
    };
    if (st.bms && Array.isArray(st.bms.cells) && st.bms.cells.length) {
      metrics.cells = st.bms.cells;
      metrics.cellCount = st.bms.cells.length;
    }
    return metrics;
  }

  // ---- 保锂安（BAOLIAN）：3A 7E 01 / 应答 3B 7E 01，长度 byte[5]+7，校验和
  function baolianCommand(cmd) {
    var frame = new Uint8Array(7);
    frame[0] = 0x3A; frame[1] = 0x7E; frame[2] = 0x01; frame[3] = 0x01;
    frame[4] = cmd & 0xFF; frame[5] = 0;
    var sum = 0;
    for (var i = 0; i < 6; i++) sum = (sum + frame[i]) & 0xFF;
    frame[6] = sum;
    return frame;
  }

  function checksum8(bytes, length) {
    var sum = 0;
    for (var i = 0; i < length; i++) sum = (sum + (bytes[i] & 0xFF)) & 0xFF;
    return sum;
  }

  function hasBaolianHeader(buffer, index) {
    if (index + 2 >= buffer.length) return false;
    var h0 = buffer[index];
    return (h0 === 0x3A || h0 === 0x3B) && buffer[index + 1] === 0x7E && buffer[index + 2] === 0x01;
  }

  function extractBaolian(buffer) {
    var items = [];
    var offset = 0;
    while (buffer.length - offset >= 7) {
      if (!hasBaolianHeader(buffer, offset)) {
        offset += 1;
        continue;
      }
      var total = u8(buffer, offset + 5) + 7;
      if (total < 7 || total >= 263) {
        offset += 1;
        continue;
      }
      if (buffer.length - offset < total) break;
      var frame = buffer.slice(offset, offset + total);
      if (checksum8(frame, total - 1) !== u8(frame, total - 1)) {
        offset += 1;
        continue;
      }
      items.push(frame);
      offset += total;
    }
    return { items: items, rest: buffer.slice(offset) };
  }

  function parseBaolian(frame) {
    var length = u8(frame, 5);
    var payload = frame.slice(6, 6 + length);
    var cmd = u8(frame, 4);
    if (cmd === 30 && payload.length >= 26) {
      var voltage = u16le(payload, 0) / 100;
      var current = i16le(payload, 2) / 100;
      var soc = u16le(payload, 4) / 50;
      var soh = u16le(payload, 6);
      var maxCell = u16le(payload, 8) / 1000;
      var minCell = u16le(payload, 12) / 1000;
      var avgCell = u16le(payload, 16) / 1000;
      var t1 = (u16le(payload, 18) - 2731) / 10;
      var t2 = (u16le(payload, 22) - 2731) / 10;
      if (!(voltage >= 5 && voltage <= 300)) return null;
      var temps = [t1, t2].filter(function (t) { return t >= -80 && t <= 200; });
      return {
        voltageV: round(voltage, 2),
        currentA: round(current, 2),
        socPct: soc >= 0 && soc <= 100 ? round(soc, 1) : null,
        sohPct: soh >= 0 && soh <= 100 ? soh : null,
        cellDeltaV: maxCell > 0 && minCell > 0 ? round(maxCell - minCell, 3) : null,
        temperaturesC: temps.map(function (t) { return round(t, 1); }),
        temperatureValid: temps.map(function () { return true; }),
        batteryC: temps.length ? round(Math.max.apply(null, temps), 1) : null
      };
    }
    if (cmd === 31 && payload.length >= 4) {
      var count = Math.min(u16le(payload, 0), 16);
      var list = [];
      for (var i = 0; i < count; i++) {
        var offset = 2 + i * 2;
        if (offset + 1 >= payload.length) break;
        var t = (u16le(payload, offset) - 2731) / 10;
        if (t >= -80 && t <= 200) list.push(round(t, 1));
      }
      if (!list.length) return null;
      return { temperaturesC: list, temperatureValid: list.map(function () { return true; }), batteryC: round(Math.max.apply(null, list), 1) };
    }
    if (cmd === 32 && payload.length >= 2) {
      var cellCount = Math.min(u16le(payload, 0), 64);
      var base = Math.ceil(cellCount / 8) + 2;
      var cells = [];
      for (var c = 0; c < cellCount; c++) {
        var at = base + c * 2;
        if (at + 1 >= payload.length) break;
        var v = u16le(payload, at) / 1000;
        if (v >= 0.5 && v <= 6.0) cells.push(round(v, 3));
      }
      if (cells.length < 2) return null;
      return {
        cells: cells,
        cellCount: cells.length,
        cellDeltaV: round(Math.max.apply(null, cells) - Math.min.apply(null, cells), 3)
      };
    }
    if (cmd === 80 && payload.length >= 20) {
      var p = 3;
      for (var s = 0; s < 3; s++) {
        if (p >= payload.length) return null;
        p = p + u8(payload, p) + 1;
      }
      if (p + 8 > payload.length) return null;
      var packCount = u16le(payload, p);
      var capacityA = u16le(payload, p + 2) / 100;
      var capacityB = u16le(payload, p + 4) / 100;
      var capacity = capacityB >= 0.01 && capacityB <= 5000 ? capacityB : (capacityA >= 0.01 && capacityA <= 5000 ? capacityA : null);
      var result = { capacityAh: capacity, cellCount: packCount || null };
      var cursor = p + 19;
      if (cursor < payload.length) {
        var tempCount = Math.min(u8(payload, cursor), 16);
        cursor += 1;
        var tempList = [];
        for (var t2i = 0; t2i < tempCount; t2i++) {
          if (cursor + 1 >= payload.length) break;
          var tv = u16le(payload, cursor) / 10;
          if (tv >= -80 && tv <= 200) tempList.push(round(tv, 1));
          cursor += 2;
        }
        if (tempList.length) {
          result.temperaturesC = tempList;
          result.temperatureValid = tempList.map(function () { return true; });
          result.batteryC = round(Math.max.apply(null, tempList), 1);
        }
      }
      return result;
    }
    return null;
  }

  // ---------------------------------------------------------------- 指标合并与快照

  function applyMetrics(metrics) {
    if (!metrics) return;
    var base = st.bms || {};
    var next = {};
    Object.keys(base).forEach(function (k) { next[k] = base[k]; });
    Object.keys(metrics).forEach(function (k) {
      if (metrics[k] !== undefined) next[k] = metrics[k];
    });
    if (next.capacityAh && next.capacityAh > 0) {
      next.capacity = next.capacityAh;
    }
    if (next.voltageV != null && next.currentA != null) {
      next.powerW = round(next.voltageV * next.currentA, 1);
    }
    st.bms = next;
    // 骑行期间记录最高单体压差，供行车页展示
    if (gps.ride && Number.isFinite(next.cellDeltaV) && next.cellDeltaV > gps.maxCellDeltaV) {
      gps.maxCellDeltaV = next.cellDeltaV;
    }
    st.seq += 1;
    st.bmsConnected = true;
    st.bmsRetained = false;
    st.lastFailure = '';
  }

  // ---------------------------------------------------------------- 蚂蚁（ANT）
  // 新版 v2：7E A1 段式报文，段头 [fn][regLo][regHi][len] + 载荷 + CRC16 + AA 55
  // 老版 v1：AA 55 起头、固定 140 字节、字节和校验
  var ANT_V2 = 'ant_bms_v2_0x11';
  var ANT_V1 = 'ant_bms_v1_aa55';

  var antState = {
    mode: 'v2', shortRequest: false, timeouts: 0,
    v2Locked: false, legacyLocked: false,
    waiting: false, requested: 0, nextAt: 0,
    buffer: new Uint8Array(0), lastAt: 0
  };

  function antReset() {
    antState.mode = 'v2'; antState.shortRequest = false; antState.timeouts = 0;
    antState.v2Locked = false; antState.legacyLocked = false;
    antState.waiting = false; antState.requested = 0; antState.nextAt = 0;
    antState.buffer = new Uint8Array(0); antState.lastAt = 0;
  }

  function antTimeoutMs() {
    return (antState.v2Locked || antState.legacyLocked) ? 4500 : 3000;
  }

  // 与原版 AntProtocol.readRealtime / AntLegacyProtocol.readRealtime 完全一致
  function antRequestFrame() {
    if (antState.mode === 'legacy') return fromHex('DBDB00000000');
    return fromHex(antState.shortRequest ? '7EA1010000BE1855AA55' : '7EA1010000F55862AA55');
  }

  // CRC16/MODBUS（多项式 0xA001），原版 AntProtocol.crc
  function antCrc(b, from, to) {
    var c = 0xFFFF;
    for (var i = from; i < to; i++) {
      c ^= (b[i] & 0xFF);
      for (var k = 0; k < 8; k++) {
        if (c & 1) c = (c >>> 1) ^ 0xA001;
        else c >>>= 1;
      }
    }
    return c & 0xFFFF;
  }

  // 8 字节小端位域，返回等宽十六进制串，避免 JS 数值精度丢失
  function antBitsHex(b, at) {
    var out = '';
    for (var i = 7; i >= 0; i--) {
      var v = b[at + i] & 0xFF;
      out += (v < 16 ? '0' : '') + v.toString(16);
    }
    return out.toUpperCase();
  }

  function antS16be(b, k) {
    var v = u16be(b, k);
    return v >= 0x8000 ? v - 0x10000 : v;
  }

  function antTri(v) {
    if (v === 0) return false;
    if (v === 1 || v === 2) return true;
    return null;
  }

  function antPoll() {
    var now = Date.now();
    if (antState.waiting) {
      if (now - antState.requested < antTimeoutMs()) return [];
      antState.waiting = false;
      antState.buffer = new Uint8Array(0);
      if (antState.mode === 'legacy' && !antState.legacyLocked) {
        antState.mode = 'v2'; antState.shortRequest = false; antState.timeouts = 0;
        log('ble', 'ANT 读取超时 · 切回新版协议');
      } else if (antState.legacyLocked || antState.v2Locked) {
        log('ble', 'ANT 读取超时');
      } else {
        antState.timeouts += 1;
        if (antState.timeouts === 1) {
          antState.shortRequest = true;
          log('ble', 'ANT 读取超时 · 切换兼容读取长度');
        } else {
          antState.mode = 'legacy';
          log('ble', 'ANT 读取超时 · 尝试兼容老款协议');
        }
      }
    }
    if (now < antState.nextAt) return [];
    antState.waiting = true;
    antState.requested = now;
    antState.nextAt = now + 1000;
    return [antRequestFrame()];
  }

  function antExtractV2(buffer) {
    var items = [];
    var i = 0;
    while (i < buffer.length) {
      if ((buffer[i] & 0xFF) !== 0x7E) { i += 1; continue; }
      var segs = [];
      var pos = i;
      var first = true;
      var done = false;
      var bad = false;
      while (true) {
        var headLen = first ? 6 : 4;
        if (buffer.length - pos < headLen) break;
        if (first && (buffer[pos + 1] & 0xFF) !== 0xA1) break;
        var fn = buffer[first ? pos + 2 : pos] & 0xFF;
        if (fn < 16) break;
        var payloadAt = pos + headLen;
        var len = buffer[payloadAt - 1] & 0xFF;
        var end = payloadAt + len;
        if (buffer.length < end + 2) break;
        if (antCrc(buffer, pos + (first ? 1 : 0), end) !== u16le(buffer, end)) break;
        segs.push({
          kind: 'v2',
          fn: fn,
          reg: u16le(buffer, pos + (first ? 3 : 1)),
          payload: buffer.slice(payloadAt, end)
        });
        var next = end + 2;
        if (buffer.length - next < 2) break;
        if ((buffer[next] & 0xFF) === 0xAA && (buffer[end + 3] & 0xFF) === 0x55) {
          done = true;
          pos = end + 4;
          break;
        }
        if (segs.length >= 8 || (buffer[next] & 0xFF) === 0x7E) { bad = true; break; }
        first = false;
        pos = next;
      }
      if (done) {
        for (var s = 0; s < segs.length; s++) items.push(segs[s]);
        i = pos;
      } else {
        if (bad) i += 1; else i += 1;
      }
    }
    return { items: items, rest: buffer.slice(i) };
  }

  function antExtractLegacy(buffer) {
    var items = [];
    var i = 0;
    while (i + 1 < buffer.length) {
      if ((buffer[i] & 0xFF) === 0xAA && (buffer[i + 1] & 0xFF) === 0x55) {
        if (buffer.length - i < 140) break;
        var frame = buffer.slice(i, i + 140);
        if (antLegacyChecksum(frame)) {
          items.push({ kind: 'legacy', bytes: frame });
          i += 140;
          continue;
        }
        i += 1;
        continue;
      }
      i += 1;
    }
    return { items: items, rest: buffer.slice(i) };
  }

  function antLegacyChecksum(b) {
    if (b.length !== 140) return false;
    if ((b[0] & 0xFF) !== 0xAA || (b[1] & 0xFF) !== 0x55) return false;
    var sum = 0;
    for (var i = 4; i < 138; i++) sum += (b[i] & 0xFF);
    return (sum & 0xFFFF) === u16be(b, 138);
  }

  // 新版解码，字段偏移与原版 AntProtocol.decode 一致
  function antDecodeV2(payload) {
    if (payload.length < 28 || payload.length > 255) return null;
    var cellCount = payload[2] & 0xFF;
    var tempCount = payload[3] & 0xFF;
    var tempAt = 28 + cellCount * 2;
    var statAt = tempAt + tempCount * 2;
    if (cellCount < 1 || cellCount > 64 || tempCount > 32 || payload.length < statAt + 70) return null;

    var cells = [];
    var sum = 0;
    for (var c = 0; c < cellCount; c++) {
      var v = (u16le(payload, 28 + c * 2) & 8191) / 1000;
      if (v < 0.5 || v > 5.5) return null;
      cells.push(round(v, 3));
      sum += v;
    }
    var temps = [];
    for (var t = 0; t < tempCount; t++) {
      var tc = i16le(payload, tempAt + t * 2);
      if (tc < -50 || tc > 150) return null;
      temps.push(tc === -40 ? null : tc);
    }

    var voltage = u16le(payload, statAt + 4) / 100;
    var current = i16le(payload, statAt + 6) / 10;
    var capacityAh = u32le(payload, statAt + 16) / 1000000;
    var remainingAh = u32le(payload, statAt + 20) / 1000000;
    var soc = u16le(payload, statAt + 8);
    var sohRaw = u16le(payload, statAt + 10);
    var soh = (sohRaw < 1 || sohRaw > 100) ? null : sohRaw;
    if (!(voltage > 0) || voltage > 1000 || soc > 100 || !(capacityAh > 0) || remainingAh > 1.05 * capacityAh) return null;
    if (Math.abs(sum - voltage) > Math.max(1, cellCount * 0.05)) return null;
    var mosRaw = i16le(payload, statAt);
    var mosC = mosRaw === -40 ? null : mosRaw;
    if (mosC !== null && (mosC < -50 || mosC > 150)) return null;

    var maxTemp = null;
    for (var m = 0; m < temps.length; m++) {
      if (temps[m] == null) continue;
      maxTemp = maxTemp === null ? temps[m] : Math.max(maxTemp, temps[m]);
    }
    var values = cells.filter(function (x) { return Number.isFinite(x); });
    return {
      vendor: 'ANT',
      protocolVersion: ANT_V2,
      voltageV: round(voltage, 2),
      currentA: round(current, 2),
      remainingAh: round(remainingAh, 3),
      capacityAh: round(capacityAh, 3),
      socPct: soc,
      sohPct: soh,
      batteryC: maxTemp,
      mosC: mosC,
      cells: cells,
      temperaturesC: temps,
      temperatureValid: temps.map(function (x) { return x != null; }),
      cellDeltaV: values.length ? round(Math.max.apply(null, values) - Math.min.apply(null, values), 4) : 0,
      protectionBits: antBitsHex(payload, 4),
      chargeMosState: antTri(payload[statAt + 13] & 0xFF),
      dischargeMosState: antTri(payload[statAt + 12] & 0xFF),
      equilibriumState: antTri(payload[statAt + 14] & 0xFF)
    };
  }

  // 老版解码，字段偏移与原版 AntLegacyProtocol.decode 一致
  function antDecodeLegacy(b) {
    if (!antLegacyChecksum(b)) return null;
    var count = Math.min(b[123] & 0xFF, 32);
    if (count < 1) return null;
    var cells = [];
    var sum = 0;
    for (var i = 0; i < count; i++) {
      var v = u16be(b, 6 + i * 2) / 1000;
      if (v < 0.5 || v > 5.5) continue;
      cells.push(round(v, 3));
      sum += v;
    }
    if (!cells.length) return null;
    var voltage = u16be(b, 4) / 10;
    var curRaw = u32be(b, 70);
    if (curRaw >= 0x80000000) curRaw -= 0x100000000;
    var current = curRaw / 10;
    var soc = b[74] & 0xFF;
    var remainingAh = u32be(b, 75) / 1000000;
    var capacityAh = u32be(b, 79) / 1000000;
    if (!(voltage > 0) || voltage > 1000 || soc > 100 || Math.abs(current) > 10000) return null;
    if (Math.abs(sum - voltage) > Math.max(1.5, cells.length * 0.08)) return null;
    if (capacityAh <= 0 && remainingAh > 0 && soc > 0) capacityAh = remainingAh * 100 / soc;
    var cap = (capacityAh < 0 || capacityAh > 10000) ? 0 : capacityAh;
    var rem = (remainingAh < 0 || remainingAh > 1.05 * cap) ? soc * cap / 100 : remainingAh;

    function vt(raw) {
      if (raw === -40 || raw < -50 || raw > 150) return null;
      return raw;
    }
    var mainTemp = vt(antS16be(b, 91));
    var packTemp = vt(antS16be(b, 93));
    var temps = [];
    for (var k = 95; k <= 101; k += 2) {
      var t = vt(antS16be(b, k));
      if (t != null) temps.push(t);
    }
    if (!temps.length) {
      if (packTemp != null) temps.push(packTemp);
      else if (mainTemp != null) temps.push(mainTemp);
    }
    var maxTemp = null;
    for (var m = 0; m < temps.length; m++) {
      maxTemp = maxTemp === null ? temps[m] : Math.max(maxTemp, temps[m]);
    }
    var values = cells.filter(function (x) { return Number.isFinite(x); });
    return {
      vendor: 'ANT',
      protocolVersion: ANT_V1,
      voltageV: round(voltage, 2),
      currentA: round(current, 2),
      remainingAh: round(rem, 3),
      capacityAh: round(cap, 3),
      socPct: soc,
      sohPct: null,
      batteryC: packTemp != null ? packTemp : maxTemp,
      mosC: mainTemp,
      cells: cells,
      temperaturesC: temps,
      temperatureValid: temps.map(function () { return true; }),
      cellDeltaV: values.length ? round(Math.max.apply(null, values) - Math.min.apply(null, values), 4) : 0,
      chargeMosState: antTri(b[103] & 0xFF),
      dischargeMosState: antTri(b[104] & 0xFF),
      equilibriumState: antTri(b[105] & 0xFF)
    };
  }

  function buildSnapshotData() {
    var b = st.bms || {};
    var device = findDevice(st.selectedId);
    var capacityManual = st.ratedAh > 0;
    var capacityAh = capacityManual ? st.ratedAh : (Number(b.capacityAh) || 0) || (Number(b.nominalCapacityAh) || 0);
    var remainingAh = Number(b.remainingAh);
    if (!isFinite(remainingAh) || remainingAh <= 0) {
      remainingAh = capacityAh > 0 && Number(b.socPct) >= 0 ? round(capacityAh * b.socPct / 100, 2) : null;
    }

    var bms = {
      connected: !!st.bmsConnected,
      retained: st.bmsRetained,
      retainedAt: st.bmsRetained ? st.retainedAt : 0,
      seq: st.seq,
      selectedName: device ? (device.name || '') : '',
      vendor: st.bmsConnected || st.bmsRetained ? (VENDORS[st.protocol] || '') : '',
      protocol: PROTOCOL_NAMES[st.protocol] || st.protocol,
      selectedProtocol: st.protocol,
      channel: 'ffe1',
      selectedId: st.selectedId,
      savedDevices: st.devices.map(function (d) {
        return {
          id: d.id, address: d.address || '', name: d.name || '',
          protocol: d.protocol || '', channel: d.channel || '',
          connected: !!d.connected && d.id === st.selectedId,
          lastUsedAt: d.lastUsedAt || 0, lastConnectedAt: d.lastConnectedAt || 0
        };
      }),
      capacityManual: capacityManual,
      manualRatedAh: capacityManual ? st.ratedAh : null,
      capacity: capacityAh || null,
      capacityAh: capacityAh || null,
      socPct: Number.isFinite(Number(b.socPct)) ? Number(b.socPct) : null,
      sohPct: Number.isFinite(Number(b.sohPct)) ? Number(b.sohPct) : null,
      sohSource: Number.isFinite(Number(b.sohPct)) ? 'bms' : '',
      remainingAh: remainingAh,
      voltageV: Number.isFinite(Number(b.voltageV)) ? Number(b.voltageV) : null,
      currentA: Number.isFinite(Number(b.currentA)) ? Number(b.currentA) : null,
      powerW: Number.isFinite(Number(b.powerW)) ? Math.abs(Number(b.powerW)) : null,
      cellCount: Array.isArray(b.cells) && b.cells.length ? b.cells.length : null,
      cellDeltaV: Number.isFinite(Number(b.cellDeltaV)) ? Number(b.cellDeltaV) : null,
      cells: Array.isArray(b.cells) ? b.cells : [],
      cellsV: Array.isArray(b.cells) ? b.cells : [],
      temperaturesC: Array.isArray(b.temperaturesC) ? b.temperaturesC : [],
      temperatureValid: Array.isArray(b.temperatureValid) ? b.temperatureValid : (Array.isArray(b.temperaturesC) ? b.temperaturesC.map(function (t) { return t != null; }) : []),
      batteryC: Number.isFinite(Number(b.batteryC)) ? Number(b.batteryC) : (Array.isArray(b.temperaturesC) && b.temperaturesC.length ? b.temperaturesC.filter(function (t) { return t != null; })[0] : null),
      mosC: Number.isFinite(Number(b.mosC)) ? Number(b.mosC) : null,
      balanceC: Number.isFinite(Number(b.balanceC)) ? Number(b.balanceC) : null,
      cycles: Number.isFinite(Number(b.cycles)) && Number(b.cycles) > 0 ? Math.round(Number(b.cycles)) : null,
      protectionBits: b.protectionBits != null ? String(b.protectionBits) : null,
      warningBits: null,
      protectionLabels: [],
      warningLabels: [],
      chargeMosState: typeof b.chargeMosState === 'boolean' ? b.chargeMosState : null,
      dischargeMosState: typeof b.dischargeMosState === 'boolean' ? b.dischargeMosState : null,
      equilibriumState: typeof b.equilibriumState === 'boolean' ? b.equilibriumState : null,
      protocolName: PROTOCOL_NAMES[st.protocol] || st.protocol,
      protocolVersion: '',
      batteryTemperatureMode: 'single_reported',
      cellVoltages: Array.isArray(b.cells) ? b.cells : [],
      xhReadAt: 0,
      // 未接入原车仪表读取，保持空态
      meter: null,
      meterError: ''
    };

    var gpsData = {
      permissionGranted: gps.permission,
      alwaysGranted: !!gps.alwaysGranted,
      enabled: gps.enabled,
      ride: gps.ride,
      signal: gps.signal,
      state: gps.state,
      speedKmh: gps.speedKmh,
      accuracyM: gps.accuracyM,
      altitudeM: gps.altitudeM,
      bearingDeg: gps.bearingDeg,
      tripKm: round(gps.tripKm, 3),
      energyWh: round(gps.energyWh, 2),
      avgWhPerKm: gps.avgWhPerKm,
      rangeKm: gps.rangeKm,
      rideSeconds: gps.rideSeconds,
      maxSpeedKmh: gps.maxSpeedKmh,
      avgSpeedKmh: gps.avgSpeedKmh,
      maxPowerW: gps.maxPowerW,
      avgPowerW: gps.avgPowerW,
      movingSeconds: gps.movingSeconds,
      ahUsed: round(gps.ahUsed, 3),
      lat: gps.lat,
      lng: gps.lng,
      maxCellDeltaV: round(gps.maxCellDeltaV, 3),
      autoRide: !!st.autoRide,
      landscapeSpeedKmh: st.landscapeSpeed,
      tripStartMs: gps.tripStartMs || 0,
      priorRideBatteryId: '',
      historyRevision: st.historyRevision,
      locationReady: !!gps.lastFixAt,
      // 胎压传感器为独立硬件，未接入，页面显示"未绑定"
      tpms: {
        unit: 'bar', lowBar: 1.6, highBar: 4.0, highTempC: 70,
        bindingPos: -1, scanning: false, updatedAt: 0, nearby: [],
        front: { bound: false, hasData: false, alarms: [] },
        rear: { bound: false, hasData: false, alarms: [] }
      },
      track: gps.track
    };

    var service = {
      running: !!(link.active || gps.enabled),
      autoEnabled: st.autoConnect,
      appVersion: st.version,
      frames: st.frames,
      rxBytes: st.rxBytes,
      rejected: st.rejected,
      notifications: st.frames + st.rejected,
      reconnects: st.reconnects,
      lastFailure: st.lastFailure,
      state: st.bmsConnected ? 'running' : 'idle',
      cloudStatus: '本地模式',
      lowBatteryAllowed: !!st.lowBattery.allowed,
      lowBatteryPhone: !!st.lowBattery.phone,
      lowBatteryThreshold: st.lowBattery.threshold,
      tempAlertEnabled: !!st.tempAlert.enabled,
      tempAlertLimit: st.tempAlert.limit,
      deltaAlertEnabled: !!st.deltaAlert.enabled,
      deltaAlertLimitMv: Math.round(st.deltaAlert.limit * 1000)
    };

    return {
      bms: bms,
      gps: gpsData,
      service: service,
      logs: st.logs
    };
  }

  var publishTimer = null;

  function publish() {
    if (publishTimer) return;
    publishTimer = setTimeout(function () {
      publishTimer = null;
      flushQueue();
      var snap = buildSnapshotData();
      deliver({ type: 'snapshot', data: snap });
      checkAlerts();
    }, 120);
  }

  // ---- 安全告警：低电量 / 过温 / 压差 ----
  // 三类告警都走本地通知，锁屏或后台时同样能收到。
  // 每条告警只在跨过阈值时提醒一次，回落到滞回区后才重新布防，避免刷屏。

  var alertState = { low: false, temp: false, delta: false };
  var alertPermissionAsked = false;

  // 任一告警开关打开时申请系统通知权限（已授权则不再重复弹窗）
  function ensureAlertPermission(force) {
    if (st.lowBattery.allowed && !force) return;
    alertPermissionAsked = true;
    st.lowBattery.allowed = true;
    savePrefs();
    post('notify_permission', {});
  }

  function alertsEnabled() {
    if (!st.lowBattery.allowed) return false;
    if (st.lowBattery.phone) return true;
    return !!(st.tempAlert.enabled || st.deltaAlert.enabled);
  }

  function pushAlert(title, body) {
    post('notify_local', {
      title: title,
      body: body
    });
    log('alert', title + '：' + body);
  }

  function pickTemperature(b) {
    var values = [];
    if (Number.isFinite(Number(b.batteryC))) values.push(Number(b.batteryC));
    if (Number.isFinite(Number(b.mosC))) values.push(Number(b.mosC));
    if (!values.length) return null;
    return Math.max.apply(null, values);
  }

  function checkAlerts() {
    if (!alertsEnabled()) return;
    var b = st.bms || {};

    // 低电量
    if (st.lowBattery.phone) {
      var soc = Number(b.socPct);
      if (isFinite(soc)) {
        var limit = st.lowBattery.threshold;
        if (soc <= limit) {
          if (!alertState.low) {
            alertState.low = true;
            pushAlert('电池电量低', '剩余 ' + Math.round(soc) + '%，已低于 ' + limit + '%，请及时充电');
          }
        } else if (soc > limit + 3) {
          alertState.low = false;
        }
      }
    }

    // 过温：取电池与 MOS 温度中较高的一个
    if (st.tempAlert.enabled) {
      var temp = pickTemperature(b);
      if (temp != null) {
        var tl = st.tempAlert.limit;
        if (temp >= tl) {
          if (!alertState.temp) {
            alertState.temp = true;
            pushAlert('电池温度偏高', '当前 ' + Math.round(temp) + '°C，已达 ' + tl + '°C 告警线');
          }
        } else if (temp < tl - 3) {
          alertState.temp = false;
        }
      }
    }

    // 压差：回落到告警线的 85% 才重新布防，避免在阈值附近抖动
    if (st.deltaAlert.enabled) {
      var dv = Number(b.cellDeltaV);
      if (isFinite(dv) && dv > 0) {
        var dl = st.deltaAlert.limit;
        if (dv >= dl) {
          if (!alertState.delta) {
            alertState.delta = true;
            pushAlert('单体压差偏大', '最大压差 ' + Math.round(dv * 1000) + 'mV，已超过 ' + Math.round(dl * 1000) + 'mV');
          }
        } else if (dv < dl * 0.85) {
          alertState.delta = false;
        }
      }
    }
  }

  // ---------------------------------------------------------------- GPS 与骑行统计

  function haversine(a, b) {
    var R = 6371000;
    var toRad = Math.PI / 180;
    var dLat = (b[0] - a[0]) * toRad;
    var dLng = (b[1] - a[1]) * toRad;
    var lat1 = a[0] * toRad;
    var lat2 = b[0] * toRad;
    var h = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  // 静止噪声抑制：低速死区 + 指数平滑，避免 GPS 抖动把静止显示成 1~2 km/h
  var speedFilter = { ema: 0, still: 0 };

  function smoothSpeedKmh(rawMps, accuracyM) {
    var v = Number(rawMps);
    v = isFinite(v) && v > 0 ? v * 3.6 : 0;
    var acc = Number(accuracyM);
    if (isFinite(acc) && acc > 30) v = 0;
    if (v < 2.5) speedFilter.still += 1;
    else speedFilter.still = 0;
    if (speedFilter.still >= 2) v = 0;
    speedFilter.ema = speedFilter.ema * 0.45 + v * 0.55;
    if (speedFilter.ema < 1) speedFilter.ema = 0;
    return round(speedFilter.ema, 1);
  }

  // WGS-84（CoreLocation 原始坐标）→ GCJ-02（高德地图 / 高德瓦片坐标系）。
  // 中国大陆境内两者相差 300~600 米，不转换就会"定位偏到隔壁街区"。
  function wgs84ToGcj02(lat, lng) {
    var PI = Math.PI;
    var A = 6378245.0;
    var EE = 0.00669342162296594323;
    if (lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271) return [lat, lng];
    function tLat(x, y) {
      var r = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
      r += (20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2 / 3;
      r += (20 * Math.sin(y * PI) + 40 * Math.sin(y / 3 * PI)) * 2 / 3;
      r += (160 * Math.sin(y / 12 * PI) + 320 * Math.sin(y * PI / 30)) * 2 / 3;
      return r;
    }
    function tLng(x, y) {
      var r = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
      r += (20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2 / 3;
      r += (20 * Math.sin(x * PI) + 40 * Math.sin(x / 3 * PI)) * 2 / 3;
      r += (150 * Math.sin(x / 12 * PI) + 300 * Math.sin(x / 30 * PI)) * 2 / 3;
      return r;
    }
    var dLat = tLat(lng - 105.0, lat - 35.0);
    var dLng = tLng(lng - 105.0, lat - 35.0);
    var radLat = lat / 180.0 * PI;
    var magic = Math.sin(radLat);
    magic = 1 - EE * magic * magic;
    var sqrtMagic = Math.sqrt(magic);
    dLat = (dLat * 180.0) / ((A * (1 - EE)) / (magic * sqrtMagic) * PI);
    dLng = (dLng * 180.0) / (A / sqrtMagic * Math.cos(radLat) * PI);
    return [lat + dLat, lng + dLng];
  }

  function onGpsFix(fix) {
    // 统计先合并：回到前台补发的数据没有坐标，也要把锁屏期间积压的里程与轨迹补齐
    var nativeTrip = applyNativeTrip(fix);

    var lat = Number(fix.lat);
    var lng = Number(fix.lng);
    if (!isFinite(lat) || !isFinite(lng)) {
      if (nativeTrip) publish();
      return;
    }

    var acc = Number(fix.accuracy);
    if (!isFinite(acc) || acc < 0) acc = 999;
    // 已有稳定定位后忽略精度极差的点（关闭「精确位置」时可能偏差上千米）
    if (acc > 200 && gps.lastFixAt) return;

    var gcj = wgs84ToGcj02(lat, lng);
    lat = gcj[0];
    lng = gcj[1];

    gps.lat = lat;
    gps.lng = lng;
    gps.lastFixAt = Date.now();
    gps.accuracyM = acc;
    if (acc > 100) {
      gps.poorFixes = (gps.poorFixes || 0) + 1;
      if (gps.poorFixes === 3) note('定位精度较差，请在 设置 › BMS 随行 › 位置 中开启「精确位置」');
    } else {
      gps.poorFixes = 0;
    }
    if (isFinite(Number(fix.altitudeM))) gps.altitudeM = round(Number(fix.altitudeM), 1);
    if (isFinite(Number(fix.bearingDeg))) gps.bearingDeg = round(Number(fix.bearingDeg), 1);
    gps.signal = fix.signal !== false;
    gps.speedKmh = smoothSpeedKmh(fix.speedMps, fix.accuracy);

    if (gps.ride) {
      var point = [lat, lng];
      if (nativeTrip) {
        // 里程已由原生累计（含锁屏期间），这里只更新基准点，避免重复相加
        gps.lastPoint = { point: point, at: Date.now() };
      } else if (gps.lastPoint) {
        var meters = haversine(gps.lastPoint.point, point);
        if (meters > 1.5 && meters < 500) {
          gps.tripKm += meters / 1000;
          gps.lastPoint = { point: point, at: Date.now() };
        } else if (meters >= 500) {
          gps.lastPoint = { point: point, at: Date.now() };
        }
      } else {
        gps.lastPoint = { point: point, at: Date.now() };
      }
      if (isFinite(gps.speedKmh) && gps.speedKmh > gps.maxSpeedKmh) gps.maxSpeedKmh = gps.speedKmh;
      if (!isFinite(gps.speedKmh)) gps.speedKmh = gps.speedKmh || null;

      if (!nativeTrip) {
        var ts = Date.now();
        if (ts - gps.lastTrackAt > 4000) {
          gps.lastTrackAt = ts;
          gps.track.push([lat, lng]);
          if (gps.track.length > 2000) gps.track.shift();
        }
      }
      var movingSec = gps.movingSeconds > 1 ? gps.movingSeconds : gps.rideSeconds;
      var hours = gps.rideSeconds / 3600;
      var movingHours = movingSec / 3600;
      // 与车机口径一致：均速按「运动中」的时间算，等红灯的时间不计入分母
      gps.avgSpeedKmh = movingHours > 0.0005 ? round(gps.tripKm / movingHours, 1) : null;
      gps.avgPowerW = hours > 0.0005 ? round(gps.energyWh / hours, 0) : null;
      gps.avgWhPerKm = gps.tripKm > 0.05 ? round(gps.energyWh / gps.tripKm, 1) : null;
      var packVoltage = st.bms && isFinite(Number(st.bms.voltageV)) ? Number(st.bms.voltageV) : 0;
      var capacityAh = st.ratedAh > 0 ? st.ratedAh : (st.bms && Number(st.bms.capacityAh)) || 0;
      if (packVoltage > 0 && capacityAh > 0 && gps.avgWhPerKm > 0) {
        gps.rangeKm = round((packVoltage * capacityAh * 0.8) / gps.avgWhPerKm, 1);
      }
    }
    publish();
  }

  // 每秒推进骑行计时与能耗积分
  setInterval(function () {
    if (gps.ride) {
      // 原生模式下骑行时长由原生计时覆盖，避免两边同时累加
      if (!gps.nativeTrip) {
        gps.rideSeconds += 1;
        if (isFinite(gps.speedKmh) && gps.speedKmh >= 3) gps.movingSeconds += 1;
      }
      var power = st.bms && isFinite(Number(st.bms.powerW)) ? Math.abs(Number(st.bms.powerW)) : 0;
      if (power > 0 && power < 20000) {
        gps.energyWh += power / 3600;
        if (power > gps.maxPowerW) gps.maxPowerW = round(power, 0);
      }
      // 安时积分：library 级库仑计思路，逐秒累加电流绝对值
      var currentA = st.bms && isFinite(Number(st.bms.currentA)) ? Math.abs(Number(st.bms.currentA)) : 0;
      if (currentA > 0.2 && currentA < 400) gps.ahUsed += currentA / 3600;
      var hours = gps.rideSeconds / 3600;
      gps.avgPowerW = hours > 0.0005 ? round(gps.energyWh / hours, 0) : null;
      gps.avgWhPerKm = gps.tripKm > 0.05 ? round(gps.energyWh / gps.tripKm, 1) : null;
    }
    // 断连后保留最后数据 60 秒，供界面展示
    if (!st.bmsConnected && st.bms && !st.bmsRetained && st.seq > 0) {
      st.bmsRetained = true;
      st.retainedAt = Date.now();
    }
    if (st.bmsRetained && Date.now() - st.retainedAt > 60000) {
      st.bmsRetained = false;
    }
    // 已连接但长时间收不到应答时提示协议不匹配
    if (link.active && link.awaitingData) {
      if (st.frames > link.framesAtConnect) {
        link.awaitingData = false;
      } else if (Date.now() - link.awaitingSince > 12000) {
        link.awaitingData = false;
        st.lastFailure = '未收到 BMS 应答';
        note('已连接但未收到数据，请确认品牌/协议是否匹配');
      }
    }
    publish();
  }, 1000);

  function resetTrip() {
    gps.tripKm = 0;
    gps.energyWh = 0;
    gps.rideSeconds = 0;
    gps.maxSpeedKmh = 0;
    gps.maxPowerW = 0;
    gps.avgSpeedKmh = null;
    gps.avgPowerW = null;
    gps.avgWhPerKm = null;
    gps.maxCellDeltaV = 0;
    gps.tripStartMs = 0;
    gps.movingSeconds = 0;
    gps.ahUsed = 0;
    gps.track = [];
    gps.lastPoint = null;
    gps.lastTrackAt = 0;
    gps.nativeTrip = false;
    post('gps_trip_reset', {});
    publish();
  }

  // 原生在锁屏后仍持续累计里程与轨迹，这里把权威值合并进页面数据。
  // 原点位是 WGS-84，需要转成 GCJ-02 才能和高德地图上的轨迹对齐。
  function applyNativeTrip(fix) {
    if (!isFinite(Number(fix.tripMeters))) return false;
    gps.tripKm = Number(fix.tripMeters) / 1000;
    if (isFinite(Number(fix.tripSeconds))) gps.rideSeconds = Number(fix.tripSeconds);
    if (isFinite(Number(fix.movingSeconds))) gps.movingSeconds = Number(fix.movingSeconds);
    if (isFinite(Number(fix.tripMaxSpeedKmh)) && Number(fix.tripMaxSpeedKmh) > gps.maxSpeedKmh) {
      gps.maxSpeedKmh = Number(fix.tripMaxSpeedKmh);
    }
    if (Array.isArray(fix.trackTail) && fix.trackTail.length) {
      for (var i = 0; i < fix.trackTail.length; i++) {
        var point = fix.trackTail[i];
        if (!Array.isArray(point) || point.length !== 2) continue;
        var plat = Number(point[0]);
        var plng = Number(point[1]);
        if (!isFinite(plat) || !isFinite(plng)) continue;
        var gcj = wgs84ToGcj02(plat, plng);
        gps.track.push([gcj[0], gcj[1]]);
      }
      if (gps.track.length > 4000) gps.track = gps.track.slice(-4000);
      post('gps_track_ack', { count: Number(fix.trackCount) || gps.track.length });
    }
    gps.nativeTrip = true;
    return true;
  }

  // ---------------------------------------------------------------- 原生事件入口

  window.__bmsAndroidEvent = function (raw) {
    var ev;
    try { ev = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (e) { return; }
    if (!ev || !ev.type) return;
    var data = ev.data || {};
    switch (ev.type) {
      case 'ble_state':
        onBleState(String(data.state || ''), String(data.message || ''));
        break;
      case 'ble_ready':
        onBleReady(data.services || []);
        break;
      case 'ble_data':
        onBleData(String(data.hex || ''));
        break;
      case 'ble_pick':
        var picked = upsertDevice(String(data.id || ''), String(data.name || 'BMS'));
        st.selectedId = picked.id;
        savePrefs('selectedId', st.selectedId);
        connectSelected();
        break;
      case 'gps_state':
        if (typeof data.permissionGranted === 'boolean') gps.permission = data.permissionGranted;
        if (typeof data.alwaysGranted === 'boolean') gps.alwaysGranted = data.alwaysGranted;
        if (typeof data.enabled === 'boolean') gps.enabled = data.enabled;
        if (typeof data.state === 'string') gps.state = data.state;
        if (data.message) {
          log('gps', String(data.message));
          deliver({ type: 'toast', data: { message: String(data.message) } });
        }
        publish();
        break;
      case 'gps_fix':
        onGpsFix(data);
        break;
      case 'system_theme':
        st.systemDark = !!data.dark;
        publish();
        break;

      case 'notify_state':
        // 系统通知权限的最终结果，决定"允许通知"按钮是否继续显示
        st.lowBattery.allowed = !!data.granted;
        savePrefs();
        publish();
        break;
      case 'deep_link':
        // 通知栏「结束」快捷入口会带着 bmshud://ride/stop 回到 App
        var deepUrl = String(data.url || '');
        if (deepUrl.indexOf('ride/stop') >= 0) {
          routeAction('stop_trip', {});
        }
        break;
      case 'geocode_result':
        var rideRec = RIDES[String(data.id || '')];
        if (rideRec && rideRec.summary) {
          var addr = String(data.address || '');
          if (addr) {
            if (data.kind === 'start') rideRec.summary.startName = addr;
            else rideRec.summary.endName = addr;
            if (rideRec.detail) {
              if (data.kind === 'start') rideRec.detail.startName = addr;
              else rideRec.detail.endName = addr;
            }
            persistRides();
            st.historyRevision += 1;
            publish();
          }
        }
        break;
      case 'app_info':
        if (data.version) st.version = String(data.version);
        break;
      case 'entitlement':
      case 'toast':
      case 'log':
        deliver(ev);
        break;
      default:
        deliver(ev);
        break;
    }
  };

  // ---------------------------------------------------------------- 启动

  loadDevices();
  loadPrefs();
  if (st.selectedId && !findDevice(st.selectedId)) st.selectedId = '';

  // 页面脚本可能较晚定义 onBmsNativeEvent，这里做一次补偿刷新
  var bootTimer = setInterval(function () {
    flushQueue();
    if (typeof window.onBmsNativeEvent === 'function') {
      clearInterval(bootTimer);
      publish();
    }
  }, 200);

  log('system', '原生桥已注入 v' + VERSION);
})();
