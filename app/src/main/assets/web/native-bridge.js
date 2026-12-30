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
    scan: null,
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
    tianneng: true, tybms: true, depai: true, byd: true, dianling: true
  };
  var PARSED = {
    jk: true, lanbao: true, baolian: true, ant: true, jbd: true, xt: true,
    daly: true, yybms: true, mtxny: true, fengrui: true, huajiyuan: true, tianneng: true,
    luxing: true,
    tybms: true,
    depai: true,
    byd: true,
    dianling: true
  };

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
    tybms: [
      { service: '8900', write: '8901', notify: '8901' },
      { service: 'FFE0', write: 'FFE1', notify: 'FFE1' }
    ],
    // 德派没有固定服务/特征：服务 UUID 形如 0x0FFxx 时现场挑选，见 pickDepaiChannel
    depai: [],
    // 比亚迪 F403 走 NUS 透传（BydAdapter.SERVICE / WRITE / NOTIFY）
    byd: [{ service: '6E400001-B5A3-F393-E0A9-E50E24DCCA9E', write: '6E400002-B5A3-F393-E0A9-E50E24DCCA9E', notify: '6E400003-B5A3-F393-E0A9-E50E24DCCA9E' }],
    // 电岭 dl_fc17 与其它协议相反：写 FFE1、通知 FFE2
    dianling: [{ service: 'FFE0', write: 'FFE1', notify: 'FFE2' }]
  };

  var PROTOCOL_NAMES = {
    jk: '极空', jbd: '嘉佰达', ant: '蚂蚁', xt: 'XTBMS', daly: '达锂', yybms: '彦阳',
    mtxny: '明唐', lanbao: '蓝宝', fengrui: '峰锐', luxing: '陆行', baolian: '保锂安',
    huajiyuan: '华集源', tianneng: '天能', tybms: 'TYBMS', xh: '小哈', depai: '德派',
    byd: '比亚迪', dianling: '电岭'
  };
  var VENDORS = {
    jk: 'JK', lanbao: 'LANBAO', baolian: 'BAOLIAN', ant: 'ANT', jbd: 'JBD', xt: 'XT',
    daly: 'DALY', yybms: 'YYBMS', mtxny: 'MTXNY', fengrui: 'FENGRUI', huajiyuan: 'HUAJIYUAN', tianneng: 'TIANNENG',
    luxing: 'LUXING',
    tybms: 'TYBMS',
    depai: 'DEPAI',
    byd: 'BYD',
    dianling: 'DIANLING'
  };

  // ---------------------------------------------------------------- 工具函数

  function u8(b, i) { return b[i] & 0xFF; }
  function u16le(b, i) { return (b[i] & 0xFF) | ((b[i + 1] & 0xFF) << 8); }
  function i16le(b, i) { var v = u16le(b, i); return v >= 0x8000 ? v - 0x10000 : v; }
  function u16be(b, i) { return ((b[i] & 0xFF) << 8) | (b[i + 1] & 0xFF); }
  function i16be(b, i) { var v = u16be(b, i); return v >= 0x8000 ? v - 0x10000 : v; }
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

      // 页面在扫描弹层里选中设备后回调，行为与原生 ble_pick 一致
      case 'ble_pick':
        if (payload.id) {
          upsertDevice(String(payload.id), String(payload.name || 'BMS'));
          st.selectedId = String(payload.id);
          savePrefs('selectedId', st.selectedId);
          connectSelected();
        }
        break;

      case 'ble_scan_stop':
        post('ble_scan_stop', {});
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
      // 新设备先留空协议：等用户选择或连接成功识别后再固化，避免默认值抢先占位
      device = { id: id, address: '', name: name || 'BMS', protocol: protocolFromName(name) || '', channel: '', connected: false, lastUsedAt: ts, lastConnectedAt: 0 };
      st.devices.unshift(device);
    } else {
      if (name) device.name = name;
      device.lastUsedAt = ts;
      // 已记录过协议的设备保持自己的协议，不再被设备页的当前选择覆盖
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
      // 已连接过的设备保留自己识别到的协议；只有从未记录过的设备才吃当前选择
      if (!device.protocol) {
        device.protocol = protocol;
        saveDevices();
      } else if (device.protocol !== protocol) {
        note((device.name || '该电池') + ' 已记录为 ' + (PROTOCOL_NAMES[device.protocol] || device.protocol) + '，仍按记录连接');
      }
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
    // 设备记录优先（连接成功后自动保存的名字与协议），其次按广播名识别，最后才用界面默认协议
    var detected = protocolFromName(device.name);
    var wanted = device.protocol || detected || st.protocol;
    if (!SUPPORTED[wanted]) wanted = detected;
    if (!SUPPORTED[wanted]) wanted = device.protocol && SUPPORTED[device.protocol] ? device.protocol : 'jk';
    st.protocol = wanted;
    // 只把真实识别结果写回设备记录；兜底值不固化，否则新设备会被占位后再也改不了
    if (detected && SUPPORTED[detected] && device.protocol !== detected) {
      device.protocol = detected;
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
    // 德派（原版 ProtocolRegistry.match 把它放在最前，规则同 DepaiAdapter.named）
    if (String(name || '').indexOf('德牌') >= 0 || n.indexOf('DEPAI') >= 0) return 'depai';
    // 比亚迪（原版第二位 BydAdapter.named；NUS 服务要求放到 ble_ready 里判）
    if (bydNamed(name)) return 'byd';
    if (n.indexOf('HBB') >= 0 && n.indexOf('SOC') >= 0) return 'xh';
    if (n.indexOf('XGBMS') >= 0 || n.indexOf('星光') >= 0 || n.indexOf('通用BMS') >= 0) return 'tybms';
    if (n.indexOf('ANT') === 0) return 'ant';
    if (n.indexOf('JK') === 0 || n.indexOf('JIKONG') === 0) return 'jk';
    if (n.indexOf('XT') === 0) return 'xt';
    // 电岭（原版把 DIANLING 判断放在 DALY 之前，DL-BMS 前缀要抢在 DL- 前面）
    if (n.indexOf('DL-BMS') === 0 || n.indexOf('DIANLING') >= 0 || n.indexOf('电岭') >= 0) return 'dianling';
    if (n.indexOf('DALY') >= 0 || n.indexOf('DL-') === 0) return 'daly';
    if (n.indexOf('YYBMS') >= 0 || n.indexOf('YY-') === 0) return 'yybms';
    if (n.indexOf('MTXNY') >= 0 || n.indexOf('MT-') === 0) return 'mtxny';
    if (n.indexOf('FENGRUI') >= 0) return 'fengrui';
    if (n.indexOf('BAOLIAN') >= 0 || n.indexOf('BLA') === 0) return 'baolian';
    if (n.indexOf('HUAJIYUAN') >= 0 || n.indexOf('LJA') >= 0 || n.indexOf('LJB') >= 0 || n.indexOf('LK8625') >= 0 || n.indexOf('HJY') >= 0) return 'huajiyuan';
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
    // 德派的服务/特征都要运行时才知道，走动态挑选
    if (st.protocol === 'depai') return pickDepaiChannel(list);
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
    var list = services || [];
    // 原版 ProtocolRegistry.match 对 BYD 还要求 NUS 服务在场：按名字识别成比亚迪、
    // 但设备没上报 6E40… 服务时退回默认协议（手动选过协议的以界面为准）
    if (st.protocol === 'byd' && !st.protocolExplicit && list.length && !bydNusService(list)) {
      st.protocol = 'jk';
      log('ble', '未上报 NUS 服务，比亚迪协议退回默认通道');
    }
    var channel = pickChannel(list);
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
    jbdReset();
    xtReset();
    luxingReset();
    tybmsReset();
    dalyReset();
    yybmsReset();
    mtxnyReset();
    fengruiReset();
    huajiyuanReset();
    tiannengReset();
    depaiReset();
    bydReset();
    dianlingReset();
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
      if (protocol === 'jbd') return extractJbd(buffer);
      if (protocol === 'xt') return extractXt(buffer);
      if (protocol === 'daly') return extractDaly(buffer);
      if (protocol === 'yybms') return extractYybms(buffer);
      if (protocol === 'mtxny') return extractMtxny(buffer);
      if (protocol === 'fengrui') return extractFengrui(buffer);
      if (protocol === 'huajiyuan') return extractHuajiyuan(buffer);
      if (protocol === 'tianneng') return extractTianneng(buffer);
      if (protocol === 'luxing') return extractLuxing(buffer);
      if (protocol === 'tybms') return extractTybms(buffer);
      if (protocol === 'depai') return extractDepai(buffer);
      if (protocol === 'byd') return extractByd(buffer);
      if (protocol === 'dianling') return extractDianling(buffer);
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
      if (protocol === 'jbd') return jbdPoll();
      if (protocol === 'xt') return xtPoll();
      if (protocol === 'daly') return buildDalyPoll();
      if (protocol === 'yybms') return buildYybmsPoll();
      if (protocol === 'mtxny') return buildMtxnyPoll();
      if (protocol === 'fengrui') return buildFengruiPoll();
      if (protocol === 'huajiyuan') return buildHuajiyuanPoll(tick);
      if (protocol === 'tianneng') return buildTiannengPoll();
      if (protocol === 'luxing') return buildLuxingPoll();
      if (protocol === 'tybms') return buildTybmsPoll(tick);
      if (protocol === 'depai') return buildDepaiPoll();
      if (protocol === 'byd') return buildBydPoll();
      if (protocol === 'dianling') return buildDianlingPoll();
      if (protocol === 'ant') return antPoll();
      return [];
    },

    parse: function (protocol, frame) {
      if (protocol === 'jk') return parseJK(frame);
      if (protocol === 'lanbao') return parseLanbao(frame);
      if (protocol === 'baolian') return parseBaolian(frame);
      if (protocol === 'jbd') return parseJbd(frame);
      if (protocol === 'xt') return parseXt(frame);
      if (protocol === 'daly') return parseDaly(frame);
      if (protocol === 'yybms') return parseYybms(frame);
      if (protocol === 'mtxny') return parseMtxny(frame);
      if (protocol === 'fengrui') return parseFengrui(frame);
      if (protocol === 'huajiyuan') return parseHuajiyuan(frame);
      if (protocol === 'tianneng') return parseTianneng(frame);
      if (protocol === 'luxing') return parseLuxing(frame);
      if (protocol === 'tybms') return parseTybms(frame);
      if (protocol === 'depai') return parseDepai(frame);
      if (protocol === 'byd') return parseByd(frame);
      if (protocol === 'dianling') return parseDianling(frame);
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

  var lanbaoState = { staticReceived: false, packCounts: {}, packCells: {}, serial: '', hw: '', fw: '', series: 0 };

  // 原版 MeterAdapter.ascii：从 at 起取可打印 ASCII，遇到非可打印即停
  function lanbaoAscii(frame, at, length) {
    var text = '';
    for (var i = at; i < at + length && i < frame.length; i++) {
      var c = u8(frame, i);
      if (c < 32 || c > 126) break;
      text += String.fromCharCode(c);
    }
    return text.replace(/^\s+|\s+$/g, '');
  }

  // 1.0.8 新增的 153 字节静态信息帧（原版 decode 的 bArr.length == 153 分支）：
  // 容量 = u32(64)/1000（0 < 值 ≤ 2000 才有效）、循环次数 = u16(73)（65535 视为空）；
  // SN/硬件/固件/串数只做内部保存，不出 metrics 键
  function lanbaoStatics(frame) {
    lanbaoState.staticReceived = true;
    lanbaoState.serial = lanbaoAscii(frame, 16, 16);
    lanbaoState.hw = lanbaoAscii(frame, 32, 8);
    lanbaoState.fw = lanbaoAscii(frame, 40, 8);
    var series = u8(frame, 63);
    lanbaoState.series = series <= 64 ? series : 0;
    var metrics = {};
    var capacity = u32be(frame, 64) / 1000;
    if (capacity > 0 && capacity <= 2000) metrics.capacityAh = round(capacity, 2);
    var cycles = u16be(frame, 73);
    if (cycles !== 0xFFFF) metrics.cycles = cycles;
    return metrics;
  }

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
    // 153 字节静态帧按长度识别（请求侧对应 cmd 2 / 长度 134），不走实时解析
    if (frame.length === 153) return lanbaoStatics(frame);
    var cmd = u8(body, 6);
    var sub = u8(body, 7);
    var length = u8(body, 8);
    var payload = body.slice(9, 9 + length);
    if (payload.length !== length) return null;

    if (cmd === 2 && sub === 0) {
      return lanbaoStatics(frame);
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

  // ---------------------------------------------------------------- 嘉佰达（JBD）
  // 请求：DD A5 <reg> 00 <chkHi> <chkLo> 77，应答：DD <reg> <status> <len> <载荷…> <chkHi> <chkLo> 77
  // reg 03 基本状态 + 04 单体电压；0F 为 dd0f 出厂固件的组合帧
  var jbdState = { mode: 'classic', request: 3, awaiting: 0, requestedAt: 0, basic: null, timeouts: 0 };

  function jbdReset() {
    jbdState.mode = 'classic';
    jbdState.request = 3;
    jbdState.awaiting = 0;
    jbdState.requestedAt = 0;
    jbdState.basic = null;
    jbdState.timeouts = 0;
  }

  function jbdRead(reg) {
    var chk = (-reg) & 0xFFFF;
    return new Uint8Array([0xDD, 0xA5, reg & 0xFF, 0x00, (chk >>> 8) & 0xFF, chk & 0xFF, 0x77]);
  }

  function jbdPoll() {
    var now = Date.now();
    if (jbdState.awaiting) {
      if (now - jbdState.requestedAt < 3000) return [];
      jbdState.awaiting = 0;
      jbdState.basic = null;
      jbdState.timeouts += 1;
      // 连续无应答时在 dd03/04 与 dd0f 组合帧之间切换，覆盖两种出厂固件
      if (jbdState.timeouts >= 3) {
        jbdState.timeouts = 0;
        if (jbdState.mode === 'classic') {
          jbdState.mode = 'combined';
        } else {
          jbdState.mode = 'classic';
          jbdState.request = 3;
        }
      }
    }
    var reg = jbdState.mode === 'combined' ? 15 : jbdState.request;
    jbdState.awaiting = reg;
    jbdState.requestedAt = now;
    return [jbdRead(reg)];
  }

  function extractJbd(buffer) {
    var items = [];
    var offset = 0;
    while (buffer.length - offset >= 7) {
      if (buffer[offset] !== 0xDD) { offset += 1; continue; }
      var total = u8(buffer, offset + 3) + 7;
      if (buffer.length - offset < total) break;
      var raw = buffer.slice(offset, offset + total);
      if (raw[total - 1] !== 0x77) { offset += 1; continue; }
      var sum = u8(raw, 2) + u8(raw, 3);
      for (var i = 4; i < total - 3; i++) sum = (sum + u8(raw, i)) & 0xFF;
      if (((-sum) & 0xFFFF) !== u16be(raw, total - 3)) { offset += 1; continue; }
      items.push({ reg: u8(raw, 1), status: u8(raw, 2), payload: raw.slice(4, total - 3) });
      offset += total;
    }
    return { items: items, rest: buffer.slice(offset) };
  }

  function jbdTemperatures(payload, at, count) {
    var temps = [];
    var valid = [];
    for (var i = 0; i < count; i++) {
      var t = (u16be(payload, at + i * 2) - 2731) / 10;
      var ok = t >= -50 && t <= 150;
      temps.push(ok ? round(t, 1) : null);
      valid.push(ok);
    }
    return { temps: temps, valid: valid };
  }

  // 原版 JbdProtocol.snapshot 的取值范围校验，越界整帧丢弃
  function jbdMetrics(basic, cells) {
    if (!basic || !cells || !cells.length) return null;
    if (cells.length !== basic.cellCount || basic.cellCount < 1 || basic.cellCount > 64) return null;
    if (!(basic.soc >= 0 && basic.soc <= 100)) return null;
    if (!(basic.voltage > 0 && basic.voltage <= 655.35)) return null;
    if (!(basic.capacity > 0) || !(basic.remaining >= 0) || basic.remaining > basic.capacity * 1.05) return null;
    if (!isFinite(basic.current) || Math.abs(basic.current) > 10000) return null;
    var sum = 0;
    for (var i = 0; i < cells.length; i++) {
      if (!(cells[i] >= 0.5 && cells[i] <= 5.5)) return null;
      sum += cells[i];
    }
    if (Math.abs(sum - basic.voltage) > Math.max(1, cells.length * 0.05)) return null;
    var temps = basic.temperatures || [];
    var best = null;
    for (var t = 0; t < temps.length; t++) {
      if (temps[t] == null) continue;
      if (best === null || temps[t] > best) best = temps[t];
    }
    return {
      voltageV: round(basic.voltage, 2),
      currentA: round(basic.current, 2),
      remainingAh: round(basic.remaining, 2),
      capacityAh: round(basic.capacity, 2),
      socPct: basic.soc,
      cells: cells.map(function (v) { return round(v, 3); }),
      cellCount: cells.length,
      cellDeltaV: round(Math.max.apply(null, cells) - Math.min.apply(null, cells), 3),
      temperaturesC: temps,
      temperatureValid: basic.tempValid || [],
      batteryC: best,
      protectionBits: String(basic.protection || 0),
      chargeMosState: !!basic.charge,
      dischargeMosState: !!basic.discharge,
      equilibriumState: basic.balanceBits !== 0,
      cycles: basic.cycles > 0 && basic.cycles <= 100000 ? basic.cycles : null
    };
  }

  function jbdBasic(payload) {
    if (!payload || payload.length < 23) return null;
    var tempCount = u8(payload, 22);
    var tempEnd = tempCount * 2 + 23;
    if (tempCount > 32 || payload.length < tempEnd) return null;
    var flags = u8(payload, 20);
    // 电流/容量单位：10 或 100，由标志位或尾部 0x88 特征决定
    var scale = ((flags & 0x80) !== 0 || (payload.length > tempEnd && u8(payload, tempEnd) === 0x88)) ? 10 : 100;
    var temps = jbdTemperatures(payload, 23, tempCount);
    return {
      voltage: u16be(payload, 0) / 100,
      current: i16be(payload, 2) / scale,
      remaining: u16be(payload, 4) / scale,
      capacity: u16be(payload, 6) / scale,
      cycles: u16be(payload, 8),
      balanceBits: u16be(payload, 12) + u16be(payload, 14) * 65536,
      protection: u16be(payload, 16),
      soc: u8(payload, 19),
      charge: (flags & 1) !== 0,
      discharge: (flags & 2) !== 0,
      cellCount: u8(payload, 21),
      temperatures: temps.temps,
      tempValid: temps.valid
    };
  }

  function jbdCombined(payload) {
    if (!payload || payload.length < 25) return null;
    var ntcCount = u8(payload, 23);
    var ntcEnd = ntcCount * 2 + 24;
    if (ntcCount > 32 || payload.length <= ntcEnd) return null;
    var cellCount = u8(payload, ntcEnd);
    var cellStart = ntcCount * 2 + 25;
    var cellEnd = cellCount * 2 + cellStart;
    if (cellCount < 1 || cellCount > 64 || payload.length < cellEnd) return null;
    var flags = u8(payload, 22);
    var nominal = u16be(payload, 8) / 100;
    var capacity = payload.length >= cellEnd + 19 ? u16be(payload, cellEnd + 17) / 100 : nominal;
    if (!(capacity > 0)) capacity = nominal;
    var temps = jbdTemperatures(payload, 24, ntcCount);
    var cells = [];
    for (var i = 0; i < cellCount; i++) cells.push(u16be(payload, cellStart + i * 2) / 1000);
    return jbdMetrics({
      voltage: u16be(payload, 1) / 100,
      current: i16be(payload, 3) / 10,
      remaining: u16be(payload, 6) / 100,
      capacity: capacity,
      cycles: 0,
      balanceBits: u16be(payload, 16) + u16be(payload, 18) * 65536,
      protection: u16be(payload, 10),
      soc: u8(payload, 5),
      charge: (flags & 1) !== 0,
      discharge: (flags & 2) !== 0,
      cellCount: cellCount,
      temperatures: temps.temps,
      tempValid: temps.valid
    }, cells);
  }

  function parseJbd(frame) {
    if (!frame || frame.status !== 0) return null;
    if (frame.reg === 15) {
      jbdState.mode = 'combined';
      jbdState.timeouts = 0;
      return jbdCombined(frame.payload);
    }
    if (frame.reg === 3) {
      var basic = jbdBasic(frame.payload);
      if (!basic) return null;
      jbdState.mode = 'classic';
      jbdState.timeouts = 0;
      jbdState.awaiting = 0;
      jbdState.basic = basic;
      jbdState.request = 4;
      return { capacityAh: basic.capacity > 0 ? round(basic.capacity, 2) : null, cycles: basic.cycles > 0 ? basic.cycles : null };
    }
    if (frame.reg === 4) {
      jbdState.awaiting = 0;
      var payload = frame.payload;
      var cells = [];
      if (payload.length >= 2 && payload.length <= 128 && payload.length % 2 === 0) {
        for (var i = 0; i < payload.length; i += 2) cells.push(u16be(payload, i) / 1000);
      }
      var metrics = jbdMetrics(jbdState.basic, cells);
      jbdState.basic = null;
      jbdState.request = 3;
      return metrics;
    }
    return null;
  }

  // ---------------------------------------------------------------- XTBMS（JSON 文本协议）
  var XT_READ_INFO = '{"type":"getInfo","key":"","value":0}';
  var XT_READ_INFO_COMPACT = '{"type":"getInfo"}';
  var XT_PROTECTION = 149796;
  var xtState = { text: '', capacity: NaN, exact: true, modeAt: 0, sampledAt: 0, pending: [], nextAt: 0 };

  function xtReset() {
    xtState.text = '';
    xtState.capacity = NaN;
    xtState.exact = true;
    xtState.modeAt = 0;
    xtState.sampledAt = 0;
    xtState.pending = [];
    xtState.nextAt = 0;
  }

  function xtChunks(text) {
    var bytes = [];
    for (var i = 0; i < text.length; i++) bytes.push(text.charCodeAt(i) & 0xFF);
    var out = [];
    for (var j = 0; j < bytes.length; j += 20) out.push(new Uint8Array(bytes.slice(j, j + 20)));
    return out;
  }

  function xtPoll() {
    var now = Date.now();
    if (xtState.pending.length) {
      var one = [xtState.pending.shift()];
      if (!xtState.pending.length) xtState.nextAt = now + 1500;
      return one;
    }
    if (now < xtState.nextAt) return [];
    // 5 秒无数据时在完整/精简取数指令之间切换，兼容不同固件
    if (!xtState.sampledAt && now - xtState.modeAt >= 5000) {
      xtState.exact = !xtState.exact;
      xtState.modeAt = now;
    }
    xtState.pending = xtChunks(xtState.exact ? XT_READ_INFO : XT_READ_INFO_COMPACT);
    var first = [xtState.pending.shift()];
    if (!xtState.pending.length) xtState.nextAt = now + 1500;
    return first;
  }

  // 花括号配对，忽略字符串内的括号
  function xtObjectEnd(text) {
    if (!text || text.charAt(0) !== '{') return -1;
    var inString = false;
    var escaped = false;
    var depth = 0;
    for (var i = 0; i < text.length; i++) {
      var c = text.charAt(i);
      if (inString) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') inString = true;
      else if (c === '{') depth += 1;
      else if (c === '}' && depth - 1 <= 0) return i;
    }
    return -1;
  }

  function extractXt(buffer) {
    if (!buffer.length) return { items: [], rest: new Uint8Array(0) };
    var text = '';
    for (var i = 0; i < buffer.length; i++) text += String.fromCharCode(buffer[i] & 0xFF);
    xtState.text += text.replace(/\u0000/g, '');
    if (xtState.text.length > 4096) xtState.text = xtState.text.slice(-2048);
    var items = [];
    while (true) {
      var start = xtState.text.indexOf('{');
      if (start < 0) { xtState.text = ''; break; }
      if (start > 0) xtState.text = xtState.text.slice(start);
      var end = xtObjectEnd(xtState.text);
      if (end < 0) break;
      var chunk = xtState.text.slice(0, end + 1);
      xtState.text = xtState.text.slice(end + 1);
      try { items.push(JSON.parse(chunk)); } catch (e) { /* 非状态报文直接丢弃 */ }
    }
    return { items: items, rest: new Uint8Array(0) };
  }

  function xtNumber(value) {
    if (typeof value === 'number') return isFinite(value) ? value : NaN;
    if (typeof value === 'string') {
      var n = Number(value.trim());
      return isFinite(n) ? n : NaN;
    }
    return NaN;
  }

  function xtSwitch(value) {
    var n = xtNumber(value);
    if (n === 1) return true;
    if (n === 0) return false;
    return null;
  }

  function parseXt(payload) {
    if (!payload || typeof payload !== 'object') return null;
    var statusKeys = ['soc', 'packVoltage', 'packCurrent', 'cellVoltages', 'cycleCount', 'soh', 'csq', 'buildNo', 'faultStatus', 'batteryCapacity'];
    var statusLike = false;
    for (var k = 0; k < statusKeys.length; k++) {
      if (Object.prototype.hasOwnProperty.call(payload, statusKeys[k])) { statusLike = true; break; }
    }
    if (!statusLike) return null;
    var voltage = xtNumber(payload.packVoltage);
    var current = xtNumber(payload.packCurrent);
    var soc = xtNumber(payload.soc);
    if (!(voltage >= 1 && voltage <= 1000)) return null;
    if (!(current >= -10000 && current <= 10000)) return null;
    if (!(soc >= 0 && soc <= 100)) return null;
    var capacity = xtNumber(payload.batteryCapacity);
    if (!(capacity > 0 && capacity <= 10000)) capacity = xtState.capacity;
    if (!(capacity > 0)) return null;
    var list = payload.cellVoltages;
    if (!Array.isArray(list) || !list.length || list.length > 64) return null;
    var cells = [];
    for (var i = 0; i < list.length; i++) {
      var v = xtNumber(list[i]);
      if (!(v >= 0.5 && v <= 5.5)) return null;
      cells.push(round(v, 3));
    }
    var socInt = Math.round(soc);
    var mosTemp = xtNumber(payload.mosTemp);
    var mosOk = mosTemp >= -50 && mosTemp <= 150;
    var soh = xtNumber(payload.soh);
    var fault = xtNumber(payload.faultStatus);
    var cycles = xtNumber(payload.cycleCount);
    xtState.capacity = capacity;
    xtState.sampledAt = Date.now();
    return {
      voltageV: round(voltage, 2),
      currentA: round(current, 2),
      remainingAh: round(socInt * capacity / 100, 2),
      capacityAh: round(capacity, 2),
      socPct: socInt,
      sohPct: soh >= 0 && soh <= 100 ? round(soh, 1) : null,
      cells: cells,
      cellCount: cells.length,
      cellDeltaV: round(Math.max.apply(null, cells) - Math.min.apply(null, cells), 3),
      temperaturesC: mosOk ? [round(mosTemp, 1)] : [],
      temperatureValid: mosOk ? [true] : [],
      mosC: mosOk ? round(mosTemp, 1) : null,
      protectionBits: String((isFinite(fault) ? (fault & XT_PROTECTION) : 0)),
      chargeMosState: xtSwitch(payload.chargeMos),
      dischargeMosState: xtSwitch(payload.dischargeMos),
      equilibriumState: xtSwitch(payload.isBalanced),
      cycles: cycles > 0 && cycles <= 100000 ? Math.round(cycles) : null
    };
  }

  // ---- 新增协议共用的小工具（与原版 ByteCodecKt / HudProtocolAdapter.merge 对齐）
  // CRC16-Modbus（多项式 0xA001），与 ByteCodecKt.crc16Modbus 完全一致
  function crc16Modbus(bytes, length) {
    var crc = 0xFFFF;
    var len = Math.min(length == null ? bytes.length : length, bytes.length);
    for (var i = 0; i < len; i++) {
      crc ^= (bytes[i] & 0xFF);
      for (var b = 0; b < 8; b++) {
        if (crc & 1) crc = (crc >>> 1) ^ 0xA001;
        else crc >>>= 1;
      }
    }
    return crc & 0xFFFF;
  }

  // 原版把 u16 高 16 位与低 16 位按字交换（readU32WordSwapBE）
  function u32WordSwap(b, i) { return ((u16be(b, i) | (u16be(b, i + 2) << 16)) >>> 0); }

  function concatBytes(a, b) {
    var out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  function indexOfBytes(buffer, from, pattern) {
    for (var i = Math.max(0, from); i + pattern.length <= buffer.length; i++) {
      var hit = true;
      for (var j = 0; j < pattern.length; j++) {
        if ((buffer[i + j] & 0xFF) !== pattern[j]) { hit = false; break; }
      }
      if (hit) return i;
    }
    return -1;
  }

  // 单体电压进 metrics：原版要求 ≥2 节有效才采纳
  function hudCells(metrics, cells) {
    if (!cells || cells.length < 2) return metrics;
    metrics.cells = cells;
    metrics.cellCount = cells.length;
    metrics.cellDeltaV = round(Math.max.apply(null, cells) - Math.min.apply(null, cells), 3);
    return metrics;
  }

  // 温度进 metrics；preferred 对应原版 C1344e.l（电池温度），为空时退回第一个可用温度
  function hudTemps(metrics, temps, preferred) {
    if (!temps || !temps.length) {
      if (preferred != null) metrics.batteryC = preferred;
      return metrics;
    }
    metrics.temperaturesC = temps;
    metrics.temperatureValid = temps.map(function () { return true; });
    if (preferred != null) metrics.batteryC = preferred;
    else if (metrics.batteryC == null) metrics.batteryC = temps[0];
    return metrics;
  }

  // ---------------------------------------------------------------- 达锂（DALY）
  // 三套固件：D2 读 210 起 62 个寄存器（整帧 160 字节）；P81 先写 129/372=162 再读 129 的 0/64、65/62、256/81；
  // A5 是 A5 80 <cmd> 08 的 13 字节帧。校验：A5 用累加和，其余用 CRC16-Modbus（高字节在前）
  var dalyState = { variant: 'unknown', step: 0, lastAt: 0, cellCount: 0, tempCount: 0, cells: [], temps: [] };

  function dalyReset() {
    dalyState.variant = 'unknown';
    dalyState.step = 0;
    dalyState.lastAt = 0;
    dalyState.cellCount = 0;
    dalyState.tempCount = 0;
    dalyState.cells = [];
    dalyState.temps = [];
  }

  // 原版 ProtocolCommandsKt.buildDalyReadCommand：CRC 高字节在前
  function dalyReadCommand(slave, start, count) {
    var frame = new Uint8Array(8);
    frame[0] = slave & 0xFF;
    frame[1] = 0x03;
    frame[2] = (start >>> 8) & 0xFF;
    frame[3] = start & 0xFF;
    frame[4] = (count >>> 8) & 0xFF;
    frame[5] = count & 0xFF;
    var crc = crc16Modbus(frame, 6);
    frame[6] = (crc >>> 8) & 0xFF;
    frame[7] = crc & 0xFF;
    return frame;
  }

  // 原版 ProtocolCommandsKt.buildDalyWriteSingleCommand
  function dalyWriteSingle(slave, reg, value) {
    var frame = new Uint8Array(8);
    frame[0] = slave & 0xFF;
    frame[1] = 0x06;
    frame[2] = (reg >>> 8) & 0xFF;
    frame[3] = reg & 0xFF;
    frame[4] = (value >>> 8) & 0xFF;
    frame[5] = value & 0xFF;
    var crc = crc16Modbus(frame, 6);
    frame[6] = (crc >>> 8) & 0xFF;
    frame[7] = crc & 0xFF;
    return frame;
  }

  // 原版 ProtocolCommandsKt.buildDalyA5Command：A5 80 <cmd> 08 + 8 个 0 + 累加和
  function dalyA5Command(cmd) {
    var frame = new Uint8Array(13);
    frame[0] = 0xA5;
    frame[1] = 0x80;
    frame[2] = cmd & 0xFF;
    frame[3] = 0x08;
    frame[12] = checksum8(frame, 12);
    return frame;
  }

  // 对应原版 DalyProtocol.commands()：UNKNOWN 时三套全发
  function dalyCommandList() {
    var mode = dalyState.variant;
    var list = [];
    if (mode === 'p81' || mode === 'unknown') {
      list.push(dalyWriteSingle(129, 372, 162));
      list.push(dalyReadCommand(129, 0, 64));
      list.push(dalyReadCommand(129, 65, 62));
      list.push(dalyReadCommand(129, 256, 81));
    }
    if (mode === 'd2' || mode === 'unknown') list.push(dalyReadCommand(210, 0, 62));
    if (mode === 'a5' || mode === 'unknown') {
      var cmds = [144, 147, 148, 149, 150];
      for (var i = 0; i < cmds.length; i++) list.push(dalyA5Command(cmds[i]));
    }
    return list;
  }

  // 每 600ms 推进 2 帧；8 秒没有可用帧就退回三套混发，避免锁在错误的固件变体上
  function buildDalyPoll() {
    var now = Date.now();
    if (dalyState.variant !== 'unknown' && dalyState.lastAt && now - dalyState.lastAt > 8000) {
      dalyState.variant = 'unknown';
      dalyState.step = 0;
    }
    var list = dalyCommandList();
    if (!list.length) return [];
    var out = [];
    var take = Math.min(2, list.length);
    for (var i = 0; i < take; i++) {
      out.push(list[dalyState.step % list.length]);
      dalyState.step += 1;
    }
    return out;
  }

  // 原版 DalyProtocol.Companion.expectedLength
  function dalyFrameLength(buffer, at) {
    if (buffer.length - at < 1) return 0;
    if (u8(buffer, at) === 0xA5) return 13;
    if (buffer.length - at < 3) return 0;
    var fn = u8(buffer, at + 1);
    if (fn === 3) return u8(buffer, at + 2) + 5;
    if (fn === 6 || fn === 16) return 8;
    return 0;
  }

  function dalyChecksumOk(frame, total) {
    if (u8(frame, 0) === 0xA5) return checksum8(frame, total - 1) === u8(frame, total - 1);
    var crc = crc16Modbus(frame, total - 2);
    return crc === (((u8(frame, total - 1) | (u8(frame, total - 2) << 8)) & 0xFFFF));
  }

  // 对应 FrameAssembler.pushDaly
  function extractDaly(buffer) {
    var items = [];
    var offset = 0;
    while (buffer.length - offset >= 5) {
      var head = u8(buffer, offset);
      var next = u8(buffer, offset + 1);
      var start = head === 0xA5 || ((head === 210 || head === 81 || head === 129) && (next === 3 || next === 6 || next === 16));
      if (!start) { offset += 1; continue; }
      var total = dalyFrameLength(buffer, offset);
      if (!total) { offset += 1; continue; }
      if (total < 5 || total >= 181) { offset += 1; continue; }
      if (buffer.length - offset < total) break;
      var frame = buffer.slice(offset, offset + total);
      if (!dalyChecksumOk(frame, total)) { offset += 1; continue; }
      items.push(frame);
      offset += total;
    }
    return { items: items, rest: buffer.slice(offset) };
  }

  function dalyParseA5(frame) {
    if (u8(frame, 3) !== 8) return {};
    var cmd = u8(frame, 2);
    var now = Date.now();
    if (cmd === 144) {
      var voltage = u16be(frame, 4) * 0.1;
      var current = (u16be(frame, 8) - 30000) * 0.1;
      var soc = u16be(frame, 10) * 0.1;
      if (!(voltage >= 5 && voltage <= 1000) || !(soc >= 0 && soc <= 100)) return {};
      dalyState.variant = 'a5';
      dalyState.lastAt = now;
      return { voltageV: round(voltage, 2), currentA: round(current, 2), socPct: Math.round(soc) };
    }
    if (cmd === 147) {
      dalyState.variant = 'a5';
      dalyState.lastAt = now;
      return {
        remainingAh: round(u32be(frame, 8) * 0.001, 2),
        chargeMosState: u8(frame, 5) !== 0,
        dischargeMosState: u8(frame, 6) !== 0
      };
    }
    if (cmd === 148) {
      dalyState.variant = 'a5';
      dalyState.lastAt = now;
      dalyState.cellCount = Math.min(u8(frame, 4), 64);
      dalyState.tempCount = Math.min(u8(frame, 5), 8);
      dalyState.cells = [];
      dalyState.temps = [];
      return {};
    }
    if (cmd === 149) {
      var page = Math.max(u8(frame, 4), 1);
      for (var i = 0; i < 3; i++) {
        var index = (page - 1) * 3 + i;
        if (dalyState.cellCount > 0 && index >= dalyState.cellCount) continue;
        var v = u16be(frame, i * 2 + 5) * 0.001;
        if (!(v >= 0.5 && v <= 6)) continue;
        while (dalyState.cells.length <= index) dalyState.cells.push(null);
        dalyState.cells[index] = round(v, 3);
      }
      dalyState.variant = 'a5';
      dalyState.lastAt = now;
      return hudCells({}, dalyState.cells.filter(function (x) { return x != null; }));
    }
    if (cmd === 150) {
      var tpage = Math.max(u8(frame, 4), 1);
      for (var j = 0; j < 7; j++) {
        var slot = (tpage - 1) * 7 + j;
        if (dalyState.tempCount > 0 && slot >= dalyState.tempCount) continue;
        var raw = u8(frame, j + 5);
        if (raw === 0) continue;
        var t = raw - 40;
        if (!(t >= -60 && t <= 150)) continue;
        while (dalyState.temps.length <= slot) dalyState.temps.push(null);
        dalyState.temps[slot] = round(t, 1);
      }
      dalyState.variant = 'a5';
      dalyState.lastAt = now;
      var temps = dalyState.temps.filter(function (x) { return x != null; });
      // 原版把 c1344e.k/l 填成排序后的前两个温度，merge 用 l 当电池温度
      return hudTemps({}, temps, temps.length > 1 ? temps[1] : null);
    }
    return {};
  }

  function dalyParseD2(frame) {
    var len = u8(frame, 2);
    if (!(len >= 124 && len <= 160)) return {};
    var cellCount = Math.min(u16be(frame, 101), 64);
    if (cellCount <= 0) return {};
    var cells = [];
    for (var i = 0; i < cellCount; i++) {
      var v = u16be(frame, i * 2 + 3) * 0.001;
      if (v >= 0.5 && v <= 6) cells.push(round(v, 3));
    }
    var tempCount = Math.min(u16be(frame, 103), 8);
    var temps = [];
    for (var j = 0; j < tempCount; j++) {
      var t = u16be(frame, j * 2 + 67) - 40;
      if (t >= -60 && t <= 150) temps.push(round(t, 1));
    }
    var voltage = u16be(frame, 83) * 0.1;
    var current = (u16be(frame, 85) - 30000) * 0.1;
    var soc = u16be(frame, 87) * 0.1;
    if (!(voltage >= 5 && voltage <= 1000) || !(soc >= 0 && soc <= 100)) return {};
    dalyState.variant = 'd2';
    dalyState.lastAt = Date.now();
    var metrics = hudCells({}, cells);
    metrics.voltageV = round(voltage, 2);
    metrics.currentA = round(current, 2);
    metrics.socPct = Math.round(soc);
    metrics.remainingAh = round(u16be(frame, 99) * 0.1, 2);
    // 原版：长度 160 的帧在 135 处还有 MOS 温度
    if (len === 160) metrics.mosC = round(u16be(frame, 135) - 40, 1);
    hudTemps(metrics, temps, temps.length > 1 ? temps[1] : null);
    metrics.chargeMosState = u16be(frame, 109) !== 0;
    metrics.dischargeMosState = u16be(frame, 111) !== 0;
    metrics.equilibriumState = u16be(frame, 107) !== 0;
    return metrics;
  }

  // P81 系列：寄存器 i 在 3 + 2i；状态寄存器 i 在 3 + 2(i-65)
  function dalyP81Register(frame, index) { return u16be(frame, index * 2 + 3); }
  function dalyP81StatusRegister(frame, index) { return u16be(frame, (index - 65) * 2 + 3); }

  function dalyP81Temp(raw) {
    if (raw === 0 || raw === 255) return null;
    var t = raw - 40;
    return (t >= -60 && t <= 150) ? round(t, 1) : null;
  }

  function dalyParseP81Cells(frame) {
    var count = Math.min(dalyP81Register(frame, 60), 48);
    if (count <= 0) return {};
    var cells = [];
    for (var i = 0; i < count; i++) {
      var v = dalyP81Register(frame, i) * 0.001;
      if (v >= 0.5 && v <= 6) cells.push(round(v, 3));
    }
    var tempCount = Math.min(dalyP81Register(frame, 61), 8);
    var temps = [];
    for (var j = 0; j < tempCount; j++) {
      var t = dalyP81Temp(dalyP81Register(frame, j + 48));
      if (t != null) temps.push(t);
    }
    var voltage = dalyP81Register(frame, 56) * 0.1;
    var current = (dalyP81Register(frame, 57) - 30000) * 0.1;
    var soc = dalyP81Register(frame, 58) * 0.1;
    if (!(voltage >= 5 && voltage <= 1000) || !(soc >= 0 && soc <= 100)) return {};
    dalyState.variant = 'p81';
    dalyState.lastAt = Date.now();
    var metrics = hudCells({ voltageV: round(voltage, 2), currentA: round(current, 2), socPct: Math.round(soc) }, cells);
    return hudTemps(metrics, temps);
  }

  function dalyParseP81Status(frame) {
    var mos = dalyP81Temp(dalyP81StatusRegister(frame, 90));
    var battery = dalyP81Temp(dalyP81StatusRegister(frame, 67));
    var remaining = dalyP81StatusRegister(frame, 75) * 0.1;
    var balance = dalyP81StatusRegister(frame, 77) !== 0;
    dalyState.variant = 'p81';
    dalyState.lastAt = Date.now();
    var metrics = {};
    if (remaining >= 0 && remaining <= 100000) metrics.remainingAh = round(remaining, 2);
    if (battery != null) metrics.batteryC = battery;
    if (mos != null) metrics.mosC = mos;
    var list = [];
    if (battery != null) list.push(battery);
    if (mos != null) list.push(mos);
    if (list.length) {
      metrics.temperaturesC = list;
      metrics.temperatureValid = list.map(function () { return true; });
    }
    metrics.chargeMosState = dalyP81StatusRegister(frame, 82) !== 0;
    metrics.dischargeMosState = dalyP81StatusRegister(frame, 83) !== 0;
    metrics.equilibriumState = balance;
    return metrics;
  }

  function dalyParseP81Capacity(frame) {
    var capacity = u32be(frame, 21) * 0.001;
    var backup = u32be(frame, 25) * 0.001;
    if (!(capacity > 0) || capacity > 100000) capacity = backup;
    if (!(capacity > 0) || capacity > 100000) return {};
    dalyState.variant = 'p81';
    dalyState.lastAt = Date.now();
    return { capacityAh: round(capacity, 2) };
  }

  function parseDaly(frame) {
    var head = u8(frame, 0);
    var fn = u8(frame, 1);
    // 0x06 / 0x10 写寄存器应答：只说明初始化通道通了，没有指标
    if (head !== 0xA5 && (fn === 6 || fn === 16)) {
      dalyState.lastAt = Date.now();
      return {};
    }
    if (head === 0xA5) return dalyParseA5(frame);
    if (head === 210 && fn === 3) return dalyParseD2(frame);
    if ((head === 81 || head === 129) && fn === 3) {
      var sub = u8(frame, 2);
      if (sub === 128) return dalyParseP81Cells(frame);
      if (sub === 124) return dalyParseP81Status(frame);
      if (sub === 162) return dalyParseP81Capacity(frame);
    }
    return {};
  }

  // ---------------------------------------------------------------- 彦阳（YYBMS）
  // 标准 Modbus 读帧：<slave> 03 <len> <载荷…> <crcLo> <crcHi>；先扫地址再按 0x3F/4 寄存器的 8 字节识别 A/B 协议
  var yybmsState = {
    variant: 'unknown', slave: 1, slaveResolved: false, step: 0, lastAt: 0,
    aCellCount: 0, cells: [], bCellCount: 0, mosTempCount: 0, balanceTempCount: 0, layoutKnown: false
  };

  function yybmsReset() {
    yybmsState.variant = 'unknown';
    yybmsState.slave = 1;
    yybmsState.slaveResolved = false;
    yybmsState.step = 0;
    yybmsState.lastAt = 0;
    yybmsState.aCellCount = 0;
    yybmsState.cells = [];
    yybmsState.bCellCount = 0;
    yybmsState.mosTempCount = 0;
    yybmsState.balanceTempCount = 0;
    yybmsState.layoutKnown = false;
  }

  // 原版 ProtocolCommandsKt.buildYybmsReadCommand：CRC 低字节在前
  function yybmsReadCommand(slave, start, count) {
    var frame = new Uint8Array(8);
    frame[0] = slave & 0xFF;
    frame[1] = 0x03;
    frame[2] = (start >>> 8) & 0xFF;
    frame[3] = start & 0xFF;
    frame[4] = (count >>> 8) & 0xFF;
    frame[5] = count & 0xFF;
    var crc = crc16Modbus(frame, 6);
    frame[6] = crc & 0xFF;
    frame[7] = (crc >>> 8) & 0xFF;
    return frame;
  }

  function yybmsValidSlave(addr) { return addr >= 1 && addr < 248; }

  function yybmsCommandList() {
    var addr = yybmsValidSlave(yybmsState.slave) ? yybmsState.slave : 1;
    var list = [yybmsReadCommand(addr, 63, 4)];
    if (yybmsState.variant === 'a') {
      list.push(yybmsReadCommand(addr, 1, 47));
      list.push(yybmsReadCommand(addr, 48, 42));
      list.push(yybmsReadCommand(addr, 90, 22));
    } else if (yybmsState.variant === 'b') {
      list.push(yybmsReadCommand(addr, 1, 79));
      list.push(yybmsReadCommand(addr, 80, 80));
    } else if (!yybmsState.slaveResolved) {
      list.unshift(yybmsReadCommand(0, 0, 1));
    }
    return list;
  }

  // 每 600ms 推进 2 帧；8 秒没有可用帧就退回地址扫描 + 协议重新识别
  function buildYybmsPoll() {
    var now = Date.now();
    if (yybmsState.lastAt && now - yybmsState.lastAt > 8000) {
      yybmsState.variant = 'unknown';
      yybmsState.slaveResolved = false;
      yybmsState.aCellCount = 0;
      yybmsState.cells = [];
      yybmsState.layoutKnown = false;
      yybmsState.step = 0;
      yybmsState.lastAt = now;
    }
    var list = yybmsCommandList();
    if (!list.length) return [];
    var out = [];
    var take = Math.min(2, list.length);
    for (var i = 0; i < take; i++) {
      out.push(list[yybmsState.step % list.length]);
      yybmsState.step += 1;
    }
    return out;
  }

  // 原版 YybmsProtocol.Companion.isReadFrame
  function yybmsReadFrameOk(frame) {
    if (frame.length < 5 || u8(frame, 1) !== 3) return false;
    var count = u8(frame, 2);
    if (frame.length !== count + 5 || count + 5 > 260) return false;
    var at = count + 3;
    return crc16Modbus(frame, at) === (((u8(frame, at + 1) << 8) | u8(frame, at)) & 0xFFFF);
  }

  function extractYybms(buffer) {
    var items = [];
    var offset = 0;
    while (buffer.length - offset >= 5) {
      if (u8(buffer, offset + 1) !== 3) { offset += 1; continue; }
      var total = u8(buffer, offset + 2) + 5;
      if (total < 5 || total >= 261) { offset += 1; continue; }
      if (buffer.length - offset < total) break;
      var frame = buffer.slice(offset, offset + total);
      if (!yybmsReadFrameOk(frame)) { offset += 1; continue; }
      items.push(frame);
      offset += total;
    }
    return { items: items, rest: buffer.slice(offset) };
  }

  function yybmsDetectSlave(frame) {
    if (frame.length !== 7 || u8(frame, 2) !== 2) return null;
    if (u8(frame, 3) === 0 && u8(frame, 0) === u8(frame, 4) && yybmsValidSlave(u8(frame, 4))) return u8(frame, 4);
    if (u8(frame, 0) === u8(frame, 3) && yybmsValidSlave(u8(frame, 3))) return u8(frame, 3);
    return null;
  }

  // 原版 YybmsProtocol.resetVariant
  function yybmsResetVariant() {
    yybmsState.aCellCount = 0;
    yybmsState.cells = [];
    yybmsState.variant = 'unknown';
    yybmsState.bCellCount = 0;
    yybmsState.mosTempCount = 0;
    yybmsState.balanceTempCount = 0;
    yybmsState.layoutKnown = false;
  }

  function yybmsSetVariant(variant) {
    if (yybmsState.variant === variant) return;
    yybmsResetVariant();
    yybmsState.variant = variant;
  }

  function yybmsRememberSlave(addr, mayReset) {
    if (!yybmsValidSlave(addr)) return;
    var changed = addr !== yybmsState.slave;
    yybmsState.slave = addr;
    yybmsState.slaveResolved = true;
    if (changed && mayReset) yybmsResetVariant();
  }

  function yybmsTemperature(raw) {
    if (raw === 0 || raw === 166) return null;
    var t = raw - 40;
    return (t >= -60 && t <= 150) ? t : null;
  }

  function yybmsResolveCapacity(primary, backup) {
    if (primary > 0 && primary < 5000) return primary;
    if (backup > 0 && backup < 5000) return backup;
    return null;
  }

  // 原版 readBSoc：i16 按 2.5 取整后 ×0.4
  function yybmsBSoc(raw) {
    var v = raw;
    if (v & 0x80) v -= 256;
    var scaled = v * 2.5;
    if (isFinite(scaled)) scaled = scaled > 0 ? Math.floor(scaled) : Math.ceil(scaled);
    return scaled * 0.4;
  }

  function yybmsCells() { return yybmsState.cells.filter(function (x) { return x != null; }); }

  function yybmsStoreCell(index, value) {
    if (!(value >= 0.5 && value <= 6)) return;
    while (yybmsState.cells.length <= index) yybmsState.cells.push(null);
    yybmsState.cells[index] = round(value, 3);
  }

  function yybmsParseA1(payload) {
    var cellCount = Math.min(u8(payload, 12), 25);
    var tempCount = Math.min(u8(payload, 13), 4);
    yybmsState.aCellCount = cellCount;
    yybmsState.cells = [];
    var limit = Math.min(cellCount, 18);
    for (var i = 0; i < limit; i++) yybmsStoreCell(i, u16be(payload, i * 2 + 44) * 0.001);
    var voltage = u32WordSwap(payload, 22) * 0.001;
    var current = i16be(payload, 26) * 0.01;
    var soc = u16be(payload, 38) * 0.4;
    var capacity = yybmsResolveCapacity(u16be(payload, 42) * 0.1, u16be(payload, 40) * 0.1);
    var sensors = [81, 80, 83, 82];
    var temps = [];
    for (var k = 0; k < tempCount; k++) {
      var t = yybmsTemperature(u8(payload, sensors[k]));
      if (t != null) temps.push(round(t, 1));
    }
    yybmsState.lastAt = Date.now();
    var metrics = {};
    if (voltage >= 5 && voltage <= 1000) metrics.voltageV = round(voltage, 2);
    if (Math.abs(current) <= 2000) metrics.currentA = round(current, 2);
    if (soc >= 0 && soc <= 100) metrics.socPct = Math.round(soc);
    if (capacity != null) {
      metrics.capacityAh = round(capacity, 2);
      if (soc >= 0 && soc <= 100) metrics.remainingAh = round(soc / 100 * capacity, 2);
    }
    hudCells(metrics, yybmsCells());
    hudTemps(metrics, temps);
    var cycles = u32WordSwap(payload, 18);
    if (cycles > 0 && cycles <= 100000) metrics.cycles = cycles;
    return metrics;
  }

  function yybmsParseA2(payload) {
    var count = yybmsState.aCellCount;
    if (count >= 19) {
      var limit = Math.min(count, 25);
      for (var i = 18; i < limit; i++) yybmsStoreCell(i, u16be(payload, (i - 18) * 2 + 40) * 0.001);
    }
    var alarm = u16be(payload, 36);
    var status = u8(payload, 38);
    var soc = u8(payload, 80);
    yybmsState.lastAt = Date.now();
    var metrics = {};
    hudCells(metrics, yybmsCells());
    if (alarm !== 0) metrics.protectionBits = String(alarm);
    if (soc >= 0 && soc <= 100) metrics.socPct = soc;
    metrics.chargeMosState = (status & 16) !== 0;
    metrics.dischargeMosState = (status & 1) !== 0;
    return metrics;
  }

  function yybmsParseA3(payload) {
    yybmsState.lastAt = Date.now();
    return { dischargeMosState: u32WordSwap(payload, 40) !== 0 };
  }

  function yybmsParseB1(payload) {
    var voltage = u32le(payload, 150) / 1000;
    var current = i16le(payload, 154) / 100;
    if (!(voltage >= 5 && voltage <= 1000) || Math.abs(current) > 2000) return {};
    yybmsState.bCellCount = clamp(u8(payload, 148), 0, 25);
    yybmsState.mosTempCount = clamp(u8(payload, 104), 0, 1);
    yybmsState.balanceTempCount = clamp(u8(payload, 105), 0, 1);
    yybmsState.layoutKnown = true;
    yybmsState.lastAt = Date.now();
    var metrics = { voltageV: round(voltage, 2), currentA: round(current, 2) };
    var cycles = u32le(payload, 140);
    if (cycles > 0 && cycles <= 100000) metrics.cycles = cycles;
    return metrics;
  }

  function yybmsParseB2(payload) {
    var count = yybmsState.bCellCount > 0 ? yybmsState.bCellCount : 25;
    var cells = [];
    for (var i = 0; i < count; i++) {
      var v = u16le(payload, i * 2 + 2) * 0.001;
      if (v >= 0.5 && v <= 6) cells.push(round(v, 3));
    }
    var temps = [];
    for (var j = 66; j < 68; j++) {
      var t = yybmsTemperature(u8(payload, j));
      if (t != null) temps.push(round(t, 1));
    }
    for (var k = 68; k < 74; k++) {
      if (u8(payload, k) === 0) continue;
      var t2 = yybmsTemperature(u8(payload, k));
      if (t2 != null) temps.push(round(t2, 1));
    }
    var mos = (!yybmsState.layoutKnown || yybmsState.mosTempCount === 1) ? yybmsTemperature(u8(payload, 64)) : null;
    var balance = (!yybmsState.layoutKnown || yybmsState.balanceTempCount === 1) ? yybmsTemperature(u8(payload, 65)) : null;
    var soc = yybmsBSoc(u8(payload, 80));
    var capacity = yybmsResolveCapacity(u16le(payload, 76) / 10, u16le(payload, 78) / 10);
    var status = u32le(payload, 144);
    // 原版 B1/B2 的电流没做量纲换算，这里按 0.01A 还原（与 B1 的 /100 一致）
    var current = i16le(payload, 0) / 100;
    yybmsState.lastAt = Date.now();
    var metrics = {};
    if (soc >= 0 && soc <= 100) metrics.socPct = Math.round(soc);
    if (capacity != null) {
      metrics.capacityAh = round(capacity, 2);
      if (soc >= 0 && soc <= 100) metrics.remainingAh = round(soc / 100 * capacity, 2);
    }
    if (Math.abs(current) <= 2000) metrics.currentA = round(current, 2);
    if (mos != null) metrics.mosC = round(mos, 1);
    hudCells(metrics, cells);
    hudTemps(metrics, temps, balance != null ? round(balance, 1) : null);
    metrics.chargeMosState = (status & 2) === 0;
    metrics.dischargeMosState = (status & 1) === 0;
    metrics.equilibriumState = u32le(payload, 118) === 0;
    return metrics;
  }

  function parseYybms(frame) {
    if (!yybmsReadFrameOk(frame)) return null;
    var count = u8(frame, 2);
    var payload = frame.slice(3, count + 3);
    if (count === 2) {
      var slave = yybmsDetectSlave(frame);
      if (slave == null) return null;
      yybmsRememberSlave(slave, true);
      return {};
    }
    yybmsRememberSlave(u8(frame, 0), false);
    if (count === 8) {
      // 0x4D444253（"MDBS"）代表 B 协议，其余按 A 协议
      yybmsSetVariant(u32le(payload, 0) === 0x4D444253 ? 'b' : 'a');
      return {};
    }
    if (yybmsState.variant === 'a') {
      if (count === 94) return yybmsParseA1(payload);
      if (count === 84) return yybmsParseA2(payload);
      if (count === 44) return yybmsParseA3(payload);
    } else if (yybmsState.variant === 'b') {
      if (count === 158) return yybmsParseB1(payload);
      if (count === 160) return yybmsParseB2(payload);
    }
    return {};
  }

  // ---------------------------------------------------------------- 明唐（MTXNY）
  // 文本指令 stateread，模块回一段 TLV（<reg u16be> <len u8> <值>），以 "[END]" 分隔
  var MTXNY_END = [91, 69, 78, 68, 93];
  var mtxnyState = { lastAt: 0 };

  function mtxnyReset() { mtxnyState.lastAt = 0; }

  function buildMtxnyPoll() { return [fromHex('737461746572656164')]; }

  function extractMtxny(buffer) {
    var items = [];
    var offset = 0;
    while (true) {
      var idx = indexOfBytes(buffer, offset, MTXNY_END);
      if (idx < 0) break;
      if (idx > offset) items.push(buffer.slice(offset, idx));
      offset = idx + MTXNY_END.length;
    }
    return { items: items, rest: buffer.slice(offset) };
  }

  function mtxnyStatusFrame(frame) {
    var len = frame.length;
    if (len < 4 || len > 8192) return null;
    if (u8(frame, 0) === 0xD1) return { type: 'D1', offset: 1 };
    if (u8(frame, 0) === 0xE1 && len >= 10 && u8(frame, 1) === 0x11 && u8(frame, 2) === 0 && u8(frame, 3) === 2 && u16be(frame, 4) + 1 === len) {
      return { type: 'E1', offset: 6 };
    }
    return null;
  }

  function mtxnyTlvs(frame, from, to) {
    var map = {};
    var at = from;
    while (at < to) {
      var next = at + 3;
      if (next > to) return null;
      var key = u16be(frame, at);
      var size = u8(frame, at + 2);
      at = next + size;
      if (at > to) return null;
      map[key] = frame.slice(next, at);
    }
    return map;
  }

  function mtxnyReadUnsigned(b) {
    if (!b || !b.length) return null;
    if (b.length === 1) return u8(b, 0);
    if (b.length === 2) return u16be(b, 0);
    if (b.length >= 4) return u32be(b, 0);
    return null;
  }

  function mtxnyReadSigned(b) {
    if (!b || !b.length) return null;
    if (b.length === 1) { var v = u8(b, 0); return v >= 128 ? v - 256 : v; }
    if (b.length === 2) return i16be(b, 0);
    if (b.length >= 4) return i32be(b, 0);
    return null;
  }

  // 原版 readSignMagnitude：最高位是符号，其余位是绝对值
  function mtxnyReadSignMagnitude(b) {
    if (!b || !b.length) return null;
    var raw = mtxnyReadUnsigned(b);
    if (raw == null) return null;
    var bits = Math.min(b.length, 4) * 8;
    var sign = bits === 32 ? 2147483648 : Math.pow(2, bits - 1);
    var magnitude = bits === 32 ? (raw & 2147483647) : (raw % sign);
    return raw >= sign ? -magnitude : magnitude;
  }

  function mtxnyScaleCurrent(raw, bytes, scale) {
    if (raw == null) return null;
    var unit = (bytes && bytes.length >= 4) ? 0.001 : scale;
    return raw * unit;
  }

  function mtxnyCombineCurrent(charge, discharge) {
    if (charge == null && discharge == null) return null;
    return (discharge == null ? 0 : discharge) - (charge == null ? 0 : charge);
  }

  function mtxnyScalePackVoltage(raw, reference) {
    if (raw == null) return null;
    var candidates = [raw * 0.01, raw * 0.1, raw * 0.001].filter(function (v) { return v >= 5 && v <= 1000; });
    if (!candidates.length) return null;
    if (!(reference >= 5)) return candidates[0];
    var best = candidates[0];
    for (var i = 1; i < candidates.length; i++) {
      if (Math.abs(candidates[i] - reference) < Math.abs(best - reference)) best = candidates[i];
    }
    return best;
  }

  function mtxnyScaleTemperature(raw) {
    if (raw == null) return null;
    return (raw < -8000 || raw > 20000) ? raw : raw * 0.01;
  }

  function mtxnyTemperature(value) {
    if (value == null) return null;
    return (value >= -80 && value <= 200) ? round(value, 1) : null;
  }

  function mtxnyParseCells(b, count) {
    if (!b || b.length < 2) return [];
    var available = Math.floor(b.length / 2);
    var limit = (count == null || count <= 0) ? Math.min(64, available) : Math.min(count, Math.min(64, available));
    var cells = [];
    for (var i = 0; i < limit; i++) {
      var raw = u16be(b, i * 2);
      var v = raw >= 1500 ? raw / 1000 : raw / 100;
      if (v >= 0.5 && v <= 6) cells.push(round(v, 3));
    }
    return cells;
  }

  // 原版 scaleCurrentMagnitude：先按量纲换算再取绝对值
  function mtxnyCurrentMagnitude(b, scale) {
    var value = mtxnyScaleCurrent(mtxnyReadSigned(b), b, scale);
    return value == null ? null : Math.abs(value);
  }

  function mtxnyParseHard(tlvs) {
    var voltage = mtxnyScaleNumber(mtxnyReadSignMagnitude(tlvs[3]), 0.01);
    var current = mtxnyCombineCurrent(mtxnyCurrentMagnitude(tlvs[4], 0.01), mtxnyCurrentMagnitude(tlvs[5], 0.01));
    var temperature = mtxnyTemperature(mtxnyScaleTemperature(mtxnyReadSignMagnitude(tlvs[15])));
    var capacityRaw = mtxnyReadUnsigned(tlvs[16]);
    var capacity = mtxnyScaleCapacity(capacityRaw, (tlvs[16] && tlvs[16].length >= 4) ? 0.001 : 0.01);
    var soc = mtxnyReadUnsigned(tlvs[18]);
    var metrics = {};
    if (voltage != null && voltage >= 5 && voltage <= 1000) metrics.voltageV = round(voltage, 2);
    if (current != null && Math.abs(current) <= 3000) metrics.currentA = round(current, 2);
    if (soc != null && soc >= 0 && soc <= 100) metrics.socPct = soc;
    if (capacity != null && capacity >= 0 && capacity <= 100000) metrics.capacityAh = round(capacity, 2);
    if (metrics.socPct != null && metrics.capacityAh != null) metrics.remainingAh = round(metrics.socPct * metrics.capacityAh / 100, 2);
    if (temperature != null) hudTemps(metrics, [temperature]);
    return metrics;
  }

  function mtxnyScaleNumber(raw, scale) {
    return raw == null ? null : raw * scale;
  }

  function mtxnyScaleCapacity(raw, scale) {
    return raw == null ? null : raw * scale;
  }

  function mtxnyParseSoft(tlvs) {
    var cells = mtxnyParseCells(tlvs[4], mtxnyReadUnsigned(tlvs[3]));
    var cellsTotal = 0;
    for (var i = 0; i < cells.length; i++) cellsTotal += cells[i];
    var voltage = mtxnyScalePackVoltage(mtxnyReadSigned(tlvs[10]), cellsTotal);
    var current = mtxnyCombineCurrent(mtxnyCurrentMagnitude(tlvs[13], 0.001), mtxnyCurrentMagnitude(tlvs[15], 0.001));
    var soc = mtxnyReadUnsigned(tlvs[38]);
    var capacity = mtxnyScaleCapacity(mtxnyReadUnsigned(tlvs[36]), 0.001);
    var remaining = mtxnyScaleCapacity(mtxnyReadUnsigned(tlvs[37]), 0.001);
    var mos = mtxnyTemperature(mtxnyScaleTemperature(mtxnyReadSigned(tlvs[27])));
    var temps = [];
    var keys = [28, 29, 30, 31];
    for (var k = 0; k < keys.length; k++) {
      var t = mtxnyTemperature(mtxnyScaleTemperature(mtxnyReadSigned(tlvs[keys[k]])));
      if (t != null) temps.push(t);
    }
    var alarm = mtxnyReadUnsigned(tlvs[170]);
    var metrics = {};
    if (voltage != null && voltage >= 5 && voltage <= 1000) metrics.voltageV = round(voltage, 2);
    if (current != null && Math.abs(current) <= 3000) metrics.currentA = round(current, 2);
    if (soc != null && soc >= 0 && soc <= 100) metrics.socPct = soc;
    if (capacity != null && capacity >= 0 && capacity <= 100000) metrics.capacityAh = round(capacity, 2);
    if (remaining != null && remaining >= 0 && remaining <= 100000) metrics.remainingAh = round(remaining, 2);
    if (mos != null) metrics.mosC = mos;
    if (alarm != null && alarm !== 0) metrics.protectionBits = String(alarm);
    if (mtxnyReadUnsigned(tlvs[24]) != null) metrics.dischargeMosState = mtxnyReadUnsigned(tlvs[24]) !== 0;
    hudCells(metrics, cells);
    hudTemps(metrics, temps, mos);
    return metrics;
  }

  function parseMtxny(frame) {
    var status = mtxnyStatusFrame(frame);
    if (!status) return {};
    var tlvs = mtxnyTlvs(frame, status.offset, frame.length);
    if (!tlvs) return {};
    mtxnyState.lastAt = Date.now();
    return status.type === 'D1' ? mtxnyParseHard(tlvs) : mtxnyParseSoft(tlvs);
  }

  // ---------------------------------------------------------------- 峰锐（FENGRUI）
  // 请求 55 03 0000 0025（37 个寄存器，应答固定 79 字节），CRC16-Modbus 低字节在前
  var fengruiState = { lastAt: 0 };

  function fengruiReset() { fengruiState.lastAt = 0; }

  // 原版 FengruiProtocol.snapshotCommand
  function fengruiCommand() {
    var frame = new Uint8Array(8);
    frame[0] = 0x55;
    frame[1] = 0x03;
    frame[2] = 0x00;
    frame[3] = 0x00;
    frame[4] = 0x00;
    frame[5] = 0x25;
    var crc = crc16Modbus(frame, 6);
    frame[6] = crc & 0xFF;
    frame[7] = (crc >>> 8) & 0xFF;
    return frame;
  }

  function buildFengruiPoll() { return [fengruiCommand()]; }

  function extractFengrui(buffer) {
    var items = [];
    var offset = 0;
    while (buffer.length - offset >= 79) {
      if (!(u8(buffer, offset) === 0x55 && u8(buffer, offset + 1) === 0x03 && u8(buffer, offset + 2) === 74)) {
        offset += 1;
        continue;
      }
      var frame = buffer.slice(offset, offset + 79);
      if (crc16Modbus(frame, 77) !== (((u8(frame, 77) | (u8(frame, 78) << 8))) & 0xFFFF)) {
        offset += 1;
        continue;
      }
      items.push(frame);
      offset += 79;
    }
    return { items: items, rest: buffer.slice(offset) };
  }

  function fengruiRegister(frame, index) { return u16be(frame, index * 2 + 3); }

  function parseFengrui(frame) {
    if (frame.length !== 79) return null;
    if (!(u8(frame, 0) === 0x55 && u8(frame, 1) === 0x03 && u8(frame, 2) === 74)) return null;
    var soc = clamp(fengruiRegister(frame, 0), 0, 100);
    var voltage = fengruiRegister(frame, 1) / 100;
    var temperature = fengruiRegister(frame, 2) / 100;
    var cellCount = fengruiRegister(frame, 3);
    var capacity = fengruiRegister(frame, 4) / 100;
    var currentRaw = fengruiRegister(frame, 9);
    if (currentRaw > 300000) currentRaw = i16be(frame, 21);
    var current = currentRaw / 100;
    fengruiState.lastAt = Date.now();
    var metrics = {};
    if (voltage >= 5 && voltage <= 220) metrics.voltageV = round(voltage, 2);
    if (current >= -3000 && current <= 3000) metrics.currentA = round(current, 2);
    metrics.socPct = Math.round(soc);
    if (capacity >= 0 && capacity <= 5000) {
      metrics.capacityAh = round(capacity, 2);
      metrics.remainingAh = round(capacity * soc / 100, 2);
    }
    if (temperature >= -80 && temperature <= 200) metrics.batteryC = round(temperature, 1);
    if (cellCount >= 1 && cellCount < 65) metrics.cellCount = cellCount;
    return metrics;
  }

  // ---------------------------------------------------------------- 华集源（HUAJIYUAN）
  // 三种固件：LJA（7D/7E … 0D，寄存器读）、LJB（7B <cmd> 00 7D，命令读）、LK8625（复用保锂安帧）
  var huajiyuanState = { variant: 'unknown', ljaSeries: 0, ljbSeries: 0, booted: false, step: 0, lastAt: 0 };

  // 当前协商到的服务 UUID（3A3B 判定要用；跟着链路走，不随固件状态重置）
  function huajiyuanServiceUuid() {
    var params = link.params;
    return params ? (params.notifyService || params.service || '') : '';
  }

  // 原版 Huajiyuan3a3b 判定：服务 UUID 命中 3A3B 通道，或设备名（大写）含 LK8625 / HJY
  var HUAJIYUAN_3A3B_SERVICES = [
    '00010203-0405-0607-0809-0a0b0c0dffe0',
    '0000fee7-0000-1000-8000-00805f9b34fb'
  ];

  function huajiyuanIs3a3b(name, serviceUuid) {
    var uuid = String(serviceUuid || '').replace(/^\s+|\s+$/g, '').toLowerCase();
    for (var i = 0; i < HUAJIYUAN_3A3B_SERVICES.length; i++) {
      if (uuid === HUAJIYUAN_3A3B_SERVICES[i]) return true;
    }
    var text = String(name || '').replace(/^\s+|\s+$/g, '').toUpperCase();
    return text.indexOf('LK8625') >= 0 || text.indexOf('HJY') >= 0;
  }

  function huajiyuanReset() {
    huajiyuanState.variant = 'unknown';
    huajiyuanState.ljaSeries = 0;
    huajiyuanState.ljbSeries = 0;
    huajiyuanState.booted = false;
    huajiyuanState.step = 0;
    huajiyuanState.lastAt = 0;
  }

  function huajiyuanVariantFromName(name) {
    if (huajiyuanIs3a3b(name, '')) return 'lk8625';
    var text = String(name || '').toUpperCase();
    if (text.indexOf('LJA') >= 0) return 'lja';
    if (text.indexOf('LJB') >= 0) return 'ljb';
    return 'unknown';
  }

  // 原版 HuajiyuanProtocol.bootstrapCommand：LJA 上电发 17 个 0xFF
  function huajiyuanBootstrap() {
    var frame = new Uint8Array(17);
    for (var i = 0; i < 17; i++) frame[i] = 0xFF;
    return frame;
  }

  // 原版 Companion.ljaRead：7D 00 08 | 01 03 <reg> <count> | crcLo crcHi | 0D
  function huajiyuanLjaRead(reg, count) {
    var body = new Uint8Array([0x01, 0x03, (reg >>> 8) & 0xFF, reg & 0xFF, (count >>> 8) & 0xFF, count & 0xFF]);
    var crc = crc16Modbus(body, 6);
    var frame = new Uint8Array(12);
    frame[0] = 0x7D;
    frame[1] = 0x00;
    frame[2] = 0x08;
    frame.set(body, 3);
    frame[9] = crc & 0xFF;
    frame[10] = (crc >>> 8) & 0xFF;
    frame[11] = 0x0D;
    return frame;
  }

  function huajiyuanLjbRead(cmd) { return new Uint8Array([0x7B, cmd & 0xFF, 0x00, 0x7D]); }

  function buildHuajiyuanPoll(tick) {
    if (huajiyuanState.variant === 'unknown') {
      var device = findDevice(st.selectedId);
      // 原版 3A3B 判定：服务 UUID 命中优先（整体委托保锂安），其次才看名字里的 LK8625 / HJY
      if (huajiyuanIs3a3b('', huajiyuanServiceUuid())) {
        huajiyuanState.variant = 'lk8625';
      } else {
        var guess = huajiyuanVariantFromName(device ? device.name : '');
        if (guess !== 'unknown') huajiyuanState.variant = guess;
      }
    }
    var variant = huajiyuanState.variant;
    if (variant === 'lja') {
      var list = [];
      if (!huajiyuanState.booted) {
        huajiyuanState.booted = true;
        list.push(huajiyuanBootstrap());
      }
      list.push(huajiyuanLjaRead(1024, 25));
      list.push(huajiyuanLjaRead(10240, 32));
      list.push(huajiyuanLjaRead(10272, 11));
      return list;
    }
    if (variant === 'ljb') return [huajiyuanLjbRead(1), huajiyuanLjbRead(2), huajiyuanLjbRead(3)];
    if (variant === 'lk8625') {
      var regs = [30, 9, 31, 32];
      return [baolianCommand(regs[tick % regs.length])];
    }
    return [];
  }

  function huajiyuanLjaOk(frame) {
    if (frame.length < 8) return false;
    var head = u8(frame, 0);
    if (!(head === 0x7D || head === 0x7E)) return false;
    if (u8(frame, frame.length - 1) !== 0x0D) return false;
    if (u16be(frame, 1) + 4 !== frame.length) return false;
    var body = frame.slice(3, frame.length - 3);
    return crc16Modbus(body, body.length) === u16le(frame, frame.length - 3);
  }

  // 按缓冲区里最近的帧头判定固件（7B 是 LJB，7D/7E 是 LJA）
  function huajiyuanSniff(buffer) {
    for (var i = 0; i < buffer.length && i < 64; i++) {
      var b = u8(buffer, i);
      if (b === 0x7B) return 'ljb';
      if (b === 0x7D || b === 0x7E) return 'lja';
    }
    return '';
  }

  function extractHuajiyuan(buffer) {
    if (huajiyuanState.variant === 'unknown' && huajiyuanIs3a3b('', huajiyuanServiceUuid())) {
      huajiyuanState.variant = 'lk8625';
    }
    if (huajiyuanState.variant === 'lk8625' || hasBaolianHeader(buffer, 0)) {
      huajiyuanState.variant = 'lk8625';
      var bao = extractBaolian(buffer);
      var list = [];
      for (var i = 0; i < bao.items.length; i++) list.push({ kind: 'lk8625', raw: bao.items[i] });
      return { items: list, rest: bao.rest };
    }
    // 固件判定以实际帧头为准，避免设备名与实际固件不一致时卡在错误的解析分支
    var sniffed = huajiyuanSniff(buffer);
    if (sniffed && sniffed !== huajiyuanState.variant) huajiyuanState.variant = sniffed;
    var items = [];
    var offset = 0;
    if (huajiyuanState.variant === 'ljb') {
      while (true) {
        var startB = -1;
        for (var j = offset; j < buffer.length; j++) {
          if (u8(buffer, j) === 0x7B) { startB = j; break; }
        }
        if (startB < 0) { offset = buffer.length; break; }
        offset = startB;
        if (buffer.length - offset < 4) break;
        var totalB = u8(buffer, offset + 2) + 4;
        if (totalB < 4 || totalB >= 513) { offset += 1; continue; }
        if (buffer.length - offset < totalB) break;
        var frameB = buffer.slice(offset, offset + totalB);
        if (u8(frameB, totalB - 1) !== 0x7D) { offset += 1; continue; }
        items.push({ kind: 'ljb', raw: frameB });
        offset += totalB;
      }
      return { items: items, rest: buffer.slice(offset) };
    }
    while (true) {
      var startA = -1;
      for (var k = offset; k + 1 < buffer.length; k++) {
        var h = u8(buffer, k);
        if (h === 0x7D || h === 0x7E) { startA = k; break; }
      }
      if (startA < 0) { offset = buffer.length; break; }
      offset = startA;
      if (buffer.length - offset < 4) break;
      var totalA = u16be(buffer, offset + 1) + 4;
      if (totalA < 8 || totalA >= 513) { offset += 1; continue; }
      if (buffer.length - offset < totalA) break;
      var frameA = buffer.slice(offset, offset + totalA);
      if (!huajiyuanLjaOk(frameA)) { offset += 1; continue; }
      items.push({ kind: 'lja', raw: frameA });
      offset += totalA;
    }
    return { items: items, rest: buffer.slice(offset) };
  }

  function huajiyuanParseCells(p, series) {
    var available = Math.floor(p.length / 2);
    var limit = Math.min(series > 0 ? series : available, 64);
    var cells = [];
    for (var i = 0; i < limit; i++) {
      var v = u16be(p, i * 2) / 1000;
      if (v >= 0.5 && v <= 6) cells.push(round(v, 3));
    }
    var metrics = {};
    var count = series > 0 ? series : cells.length;
    if (cells.length >= 2) {
      metrics.cells = cells;
      metrics.cellDeltaV = round(Math.max.apply(null, cells) - Math.min.apply(null, cells), 3);
    }
    if (count > 0) metrics.cellCount = count;
    return metrics;
  }

  function huajiyuanParseLjaRealtime(p) {
    var series = u16be(p, 0);
    if (series >= 1 && series < 65) huajiyuanState.ljaSeries = series;
    var voltage = u16be(p, 6) / 100;
    var current = i16be(p, 8) / 100;
    var mosTemp = i16be(p, 12) / 10;
    var temps = [];
    var pair = [i16be(p, 14) / 10, i16be(p, 16) / 10];
    for (var i = 0; i < pair.length; i++) {
      if (pair[i] >= -80 && pair[i] <= 200) temps.push(round(pair[i], 1));
    }
    var cellMax = u16be(p, 18) / 1000;
    var cellMin = u16be(p, 20) / 1000;
    var soc = u16be(p, 22) / 10;
    var soh = u16be(p, 24) / 10;
    var cycles = u32be(p, 26);
    var remaining = u32be(p, 30) / 100;
    var capacity = u32be(p, 34) / 100;
    huajiyuanState.lastAt = Date.now();
    var metrics = {};
    if (voltage >= 5 && voltage <= 300) metrics.voltageV = round(voltage, 2);
    if (Math.abs(current) <= 3000) metrics.currentA = round(current, 2);
    if (soc >= 0 && soc <= 100) metrics.socPct = Math.round(soc);
    if (remaining >= 0.01 && remaining <= 5000) metrics.remainingAh = round(remaining, 2);
    if (capacity >= 0.01 && capacity <= 5000) metrics.capacityAh = round(capacity, 2);
    if (soh >= 0 && soh <= 100) metrics.sohPct = round(soh, 1);
    if (mosTemp >= -80 && mosTemp <= 200) metrics.mosC = round(mosTemp, 1);
    if (cycles > 0 && cycles <= 10000000) metrics.cycles = cycles;
    if (series >= 1 && series < 65) metrics.cellCount = series;
    if (cellMax > 0 && cellMin > 0 && cellMax >= cellMin) metrics.cellDeltaV = round(cellMax - cellMin, 3);
    hudTemps(metrics, temps);
    return metrics;
  }

  function huajiyuanParseLjaTemps(p) {
    var temps = [];
    for (var i = 0; i + 1 < p.length && temps.length < 16; i += 2) {
      var t = (i16be(p, i) / 10) - 273.15;
      if (t >= -80 && t <= 200) temps.push(round(t, 1));
    }
    huajiyuanState.lastAt = Date.now();
    return hudTemps({}, temps);
  }

  function huajiyuanParseLjbRealtime(p) {
    if (p.length < 32) return {};
    var series = u16be(p, 0);
    if (series >= 1 && series < 65) huajiyuanState.ljbSeries = series;
    var voltage = u16be(p, 2) / 100;
    var current = i16be(p, 10) / 100;
    var remaining = u16be(p, 12) / 100;
    var capacity = u16be(p, 14) / 100;
    var temps = [];
    var pair = [i16be(p, 4) / 10, i16be(p, 6) / 10];
    for (var i = 0; i < pair.length; i++) {
      if (pair[i] >= -80 && pair[i] <= 200) temps.push(round(pair[i], 1));
    }
    var mosTemp = i16be(p, 8) / 10;
    var status = u16be(p, 24);
    var protection = u16be(p, 26);
    var cycles = u16be(p, 20);
    var soh = u16be(p, 30);
    huajiyuanState.lastAt = Date.now();
    var metrics = {};
    if (voltage >= 5 && voltage <= 300) metrics.voltageV = round(voltage, 2);
    if (Math.abs(current) <= 3000) metrics.currentA = round(current, 2);
    if (capacity > 0 && remaining >= 0 && remaining <= capacity) metrics.socPct = Math.round(remaining / capacity * 100);
    if (remaining >= 0 && remaining <= 5000) metrics.remainingAh = round(remaining, 2);
    if (capacity >= 0.01 && capacity <= 5000) metrics.capacityAh = round(capacity, 2);
    if (soh >= 0 && soh <= 100) metrics.sohPct = round(soh, 1);
    if (mosTemp >= -80 && mosTemp <= 200) metrics.mosC = round(mosTemp, 1);
    if (cycles > 0 && cycles <= 100000) metrics.cycles = cycles;
    if (series >= 1 && series < 65) metrics.cellCount = series;
    if (protection !== 0) metrics.protectionBits = String(protection);
    metrics.chargeMosState = (status & 4) !== 0;
    metrics.dischargeMosState = (status & 8) !== 0;
    hudTemps(metrics, temps);
    return metrics;
  }

  function huajiyuanParseLjbTemps(p) {
    var temps = [];
    for (var i = 0; i + 1 < p.length && temps.length < 16; i += 2) {
      var t = (u16be(p, i) / 10) - 273.1;
      if (t >= -80 && t <= 200) temps.push(round(t, 1));
    }
    huajiyuanState.lastAt = Date.now();
    return hudTemps({}, temps);
  }

  function parseHuajiyuan(frame) {
    if (!frame || !frame.raw) return null;
    if (frame.kind === 'lk8625') return parseBaolian(frame.raw);
    var raw = frame.raw;
    if (frame.kind === 'ljb') {
      var data = raw.slice(3, raw.length - 1);
      var kind = u8(raw, 1);
      if (kind === 1) return huajiyuanParseLjbRealtime(data);
      if (kind === 2) {
        var metrics = huajiyuanParseCells(data, huajiyuanState.ljbSeries);
        if (huajiyuanState.ljbSeries === 0 && metrics.cellCount) huajiyuanState.ljbSeries = metrics.cellCount;
        return metrics;
      }
      if (kind === 3) return huajiyuanParseLjbTemps(data);
      return {};
    }
    if (!huajiyuanLjaOk(raw)) return null;
    if (u8(raw, 4) !== 3) return {};
    var payload = raw.slice(5, raw.length - 3);
    if (!payload.length || u8(payload, 0) !== payload.length - 1) return {};
    var body = payload.slice(1);
    if (body.length === 22) return huajiyuanParseLjaTemps(body);
    if (body.length === 50) return huajiyuanParseLjaRealtime(body);
    if (body.length === 64) {
      var cells = huajiyuanParseCells(body, huajiyuanState.ljaSeries);
      if (huajiyuanState.ljaSeries === 0 && cells.cellCount) huajiyuanState.ljaSeries = cells.cellCount;
      return cells;
    }
    return {};
  }

  // ---------------------------------------------------------------- 天能（TIANNENG）
  // <addr> 03 / 0x95 002F = 实时段（48 个寄存器），0x39 0004 = 容量段；先 01/ FE 两个地址试探
  var tiannengState = { address: -1, capacity: 0, lastAt: 0 };

  function tiannengReset() {
    tiannengState.address = -1;
    tiannengState.capacity = 0;
    tiannengState.lastAt = 0;
  }

  // 原版 Companion.readCommand：CRC 低字节在前
  function tiannengReadCommand(addr, reg, count) {
    var frame = new Uint8Array(8);
    frame[0] = addr & 0xFF;
    frame[1] = 0x03;
    frame[2] = (reg >>> 8) & 0xFF;
    frame[3] = reg & 0xFF;
    frame[4] = (count >>> 8) & 0xFF;
    frame[5] = count & 0xFF;
    var crc = crc16Modbus(frame, 6);
    frame[6] = crc & 0xFF;
    frame[7] = (crc >>> 8) & 0xFF;
    return frame;
  }

  function buildTiannengPoll() {
    if (!(tiannengState.address >= 1 && tiannengState.address <= 254)) {
      return [tiannengReadCommand(1, 149, 48), tiannengReadCommand(254, 149, 48)];
    }
    return [tiannengReadCommand(tiannengState.address, 149, 48), tiannengReadCommand(tiannengState.address, 57, 4)];
  }

  // 原版 Companion.isValid
  function tiannengValid(frame) {
    if (frame.length < 13) return false;
    if (!(u8(frame, 0) >= 1 && u8(frame, 0) <= 254)) return false;
    if (u8(frame, 1) !== 3) return false;
    if (frame.length !== u8(frame, 10) + 13) return false;
    return crc16Modbus(frame, frame.length - 2) === u16le(frame, frame.length - 2);
  }

  function extractTianneng(buffer) {
    var items = [];
    var rest = buffer;
    while (rest.length >= 13) {
      var start = -1;
      for (var i = 0; i + 1 < rest.length; i++) {
        var addr = u8(rest, i);
        if (addr >= 1 && addr <= 254 && u8(rest, i + 1) === 3) { start = i; break; }
      }
      if (start < 0) { rest = rest.slice(Math.max(0, rest.length - 1)); break; }
      if (start > 0) rest = rest.slice(start);
      if (rest.length < 13) break;
      var total = u8(rest, 10) + 13;
      if (total < 13 || total >= 321) { rest = rest.slice(1); continue; }
      if (rest.length < total) break;
      var frame = rest.slice(0, total);
      if (!tiannengValid(frame)) { rest = rest.slice(1); continue; }
      items.push(frame);
      rest = rest.slice(total);
    }
    return { items: items, rest: rest };
  }

  // 原版 Companion.statusBit：位序从高到低
  function tiannengStatusBit(word, index) {
    var shift = 15 - index;
    if (shift < 0 || shift >= 16) return false;
    return (word & (1 << shift)) !== 0;
  }

  function tiannengParseCapacity(p) {
    if (p.length < 8) return {};
    var remaining = u16be(p, 0) / 100;
    var capacity = u16be(p, 2) / 100;
    var cycles = u16be(p, 6);
    tiannengState.lastAt = Date.now();
    var metrics = {};
    if (remaining >= 0 && remaining <= 5000) metrics.remainingAh = round(remaining, 2);
    if (capacity >= 0.01 && capacity <= 5000) {
      metrics.capacityAh = round(capacity, 2);
      tiannengState.capacity = capacity;
    }
    if (cycles > 0 && cycles <= 100000) metrics.cycles = cycles;
    return metrics;
  }

  function tiannengParseRealtime(p) {
    if (p.length < 96) return {};
    var status = u16be(p, 0);
    var current = i16be(p, 2) / 100;
    if (tiannengStatusBit(status, 12)) current = Math.abs(current);
    else if (tiannengStatusBit(status, 14)) current = -Math.abs(current);
    var cellCount = Math.min(u16be(p, 16), 24);
    var tempCount = Math.min(u16be(p, 18), 8);
    // 单体电压被拆成 20..60 与 88..96 两段，先拼起来再按 2 字节取值
    var combined = concatBytes(p.slice(20, 60), p.slice(88, 96));
    var cells = [];
    for (var i = 0; i < cellCount; i++) {
      if (i * 2 + 1 >= combined.length) break;
      var v = u16be(combined, i * 2) / 1000;
      if (v >= 0.5 && v <= 6) cells.push(round(v, 3));
    }
    var temps = [];
    for (var j = 0; j < tempCount; j++) {
      var at = j * 2 + 60;
      if (at + 1 >= 76) break;
      var t = (i16be(p, at) - 2731) / 10;
      if (t >= -80 && t <= 200) temps.push(round(t, 1));
    }
    var voltage = u16be(p, 14) / 100;
    var soc = u16be(p, 4);
    var soh = u16be(p, 6);
    var alarm = u16be(p, 12);
    tiannengState.lastAt = Date.now();
    var metrics = {};
    if (voltage >= 5 && voltage <= 300) metrics.voltageV = round(voltage, 2);
    if (Math.abs(current) <= 3000) metrics.currentA = round(current, 2);
    if (soc >= 0 && soc <= 100) metrics.socPct = soc;
    if (soh >= 0 && soh <= 100) metrics.sohPct = soh;
    hudCells(metrics, cells);
    if (cellCount > 0) metrics.cellCount = cellCount;
    hudTemps(metrics, temps);
    metrics.chargeMosState = tiannengStatusBit(status, 15);
    metrics.dischargeMosState = tiannengStatusBit(status, 13);
    metrics.equilibriumState = tiannengStatusBit(status, 10);
    // 原版把三组告警字翻成标签列表，这里折算成保护位字串交给界面
    var alarmWord = alarm !== 0 ? alarm : u16be(p, 8);
    if (alarmWord !== 0) metrics.protectionBits = String(alarmWord);
    if (tiannengState.capacity > 0 && soc >= 0 && soc <= 100) {
      metrics.remainingAh = round(tiannengState.capacity * soc / 100, 2);
    }
    return metrics;
  }

  function parseTianneng(frame) {
    if (!tiannengValid(frame)) return null;
    tiannengState.address = u8(frame, 0);
    var count = u8(frame, 10);
    var payload = frame.slice(11, 11 + count);
    var reg = u16be(frame, 2);
    var size = u16be(frame, 4);
    if (reg === 149 && size === 48) return tiannengParseRealtime(payload);
    if (reg === 57 && size === 4) return tiannengParseCapacity(payload);
    return {};
  }

  // ---------------------------------------------------------------- 陆行（LUXING EM02 电量计）
  // 请求：01 03 <起址Hi> <起址Lo> 00 <数量> <crcLo> <crcHi>；应答：01 03 <len> 载荷 …，CRC16 多项式 0xA001
  var LUX_START = [4092, 4200, 4152];
  var LUX_BYTES = [108, 90, 96];
  var LUX_BRANDS = ['', '彦阳', '蚂蚁', '嘉佰达', '极空', '超力源', '达锂', '小哈个人', '陆行电量计', '蓝宝', '蓝宝（带天线）', '黑蛇精灵', '明唐', '小哈换电', '电岭', '锋锐', '比亚迪', '亿纬', '超威', '天能', '闪充', '佰铭城', '黄金锂电', '华集源', '弗铭', '星恒', '新途', '', '优旦', '中船海为', '克林', '乐充', '澄芯', '新能安', '美顺'];
  var luxState = {
    pending: -1, sentAt: 0, allowAux: false,
    nextRelay: 0, nextCycles: 0,
    cycles: null, cyclesUntil: 0,
    brand: '', name: '', reverse: false
  };

  function luxingReset() {
    luxState.pending = -1;
    luxState.sentAt = 0;
    luxState.allowAux = false;
    luxState.nextRelay = 0;
    luxState.nextCycles = 0;
    luxState.cycles = null;
    luxState.cyclesUntil = 0;
    luxState.brand = '';
    luxState.name = '';
  }

  function luxingCrc(bytes, length) {
    var crc = 0xFFFF;
    for (var i = 0; i < length; i++) {
      crc ^= bytes[i] & 0xFF;
      for (var b = 0; b < 8; b++) {
        crc = ((crc & 1) === 0 ? 0 : 0xA001) ^ (crc >>> 1);
      }
    }
    return crc & 0xFFFF;
  }

  function luxingRequest(index) {
    var start = LUX_START[index];
    var count = LUX_BYTES[index] / 2;
    var frame = new Uint8Array(8);
    frame[0] = 0x01; frame[1] = 0x03;
    frame[2] = (start >>> 8) & 0xFF; frame[3] = start & 0xFF;
    frame[4] = 0; frame[5] = count & 0xFF;
    var crc = luxingCrc(frame, 6);
    frame[6] = crc & 0xFF; frame[7] = (crc >>> 8) & 0xFF;
    return frame;
  }

  function buildLuxingPoll() {
    var now = Date.now();
    if (luxState.pending >= 0) {
      if (now - luxState.sentAt < 1500) return [];
      luxState.pending = -1;
      luxState.allowAux = false;
      if (now >= luxState.nextRelay) luxState.nextRelay = now + 2000;
    }
    var index = 0;
    if (luxState.allowAux) {
      luxState.allowAux = false;
      if (now >= luxState.nextRelay) index = 1;
      else if (now >= luxState.nextCycles) index = 2;
    }
    luxState.pending = index;
    luxState.sentAt = now;
    return [luxingRequest(index)];
  }

  function extractLuxing(buffer) {
    var items = [];
    var offset = 0;
    while (buffer.length - offset >= 2) {
      if (buffer[offset] !== 0x01) { offset += 1; continue; }
      var total;
      if (u8(buffer, offset + 1) === 131) {
        total = 5;
      } else if (u8(buffer, offset + 1) === 3) {
        if (buffer.length - offset < 3) break;
        var declared = u8(buffer, offset + 2);
        if (declared !== LUX_BYTES[0] && declared !== LUX_BYTES[1] && declared !== LUX_BYTES[2]) {
          offset += 1;
          continue;
        }
        total = declared + 5;
      } else {
        offset += 1;
        continue;
      }
      if (buffer.length - offset < total) break;
      var raw = buffer.slice(offset, offset + total);
      if (u8(raw, 1) === 131 || luxingCrc(raw, total - 2) === u16le(raw, total - 2)) {
        items.push({ kind: u8(raw, 2), bytes: raw });
        offset += total;
      } else {
        offset += 1;
      }
    }
    return { items: items, rest: buffer.slice(offset) };
  }

  function luxingTemp(value) {
    return value > 0 ? value - 40 : null;
  }

  function parseLuxing(frame) {
    if (!frame || !frame.bytes) return null;
    var b = frame.bytes;
    if (u8(b, 1) === 131) return {};
    luxState.pending = -1;
    if (frame.kind === 90) {
      var brandIndex = u8(b, 53);
      luxState.brand = brandIndex < LUX_BRANDS.length && brandIndex !== 8 ? LUX_BRANDS[brandIndex] : '';
      var name = '';
      for (var i = 54; i < 87 && i < b.length; i++) {
        var c = u8(b, i);
        if (c < 32 || c > 126) break;
        name += String.fromCharCode(c);
      }
      luxState.name = name.replace(/^\s+|\s+$/g, '');
      luxState.nextRelay = Date.now() + 8000;
      return {};
    }
    if (frame.kind === 96) {
      var rawCycles = u16le(b, 3);
      luxState.cycles = rawCycles === 65535 ? null : rawCycles;
      luxState.nextCycles = Date.now() + 30000;
      luxState.cyclesUntil = Date.now() + 90000;
      return luxState.cycles === null ? {} : { cycles: luxState.cycles };
    }
    if (frame.kind !== 108) return {};

    var cellCount = u8(b, 3);
    var tempCount = u8(b, 10);
    var soc = u8(b, 109);
    var voltageMv = i32le(b, 25);
    var currentRaw = i32le(b, 29);
    if (cellCount > 30 || tempCount > 16 || u8(b, 5) > 8 || u8(b, 7) > 8 || soc > 100) return null;
    if (voltageMv < 5000 || voltageMv > 650000 || Math.abs(currentRaw) > 1000000) return null;

    var cells = [];
    for (var k = 0; k < cellCount; k++) {
      var mv = u16le(b, 33 + k * 2);
      if (mv > 500 && mv < 5500) cells.push(round(mv / 1000, 3));
    }
    var temps = [];
    var valid = [];
    var limit = Math.min(tempCount, 8);
    for (var t = 0; t < limit; t++) {
      var tv = luxingTemp(u8(b, 11 + t));
      temps.push(tv);
      valid.push(tv !== null);
    }
    var batteryC = null;
    for (var m = 0; m < temps.length; m++) {
      if (temps[m] === null) continue;
      if (batteryC === null || temps[m] > batteryC) batteryC = temps[m];
    }
    var mosC = u8(b, 5) === 0 ? null : luxingTemp(u8(b, 6));
    if (batteryC === null && mosC !== null) batteryC = mosC;
    var rawCapacity = u16le(b, 105);
    if (rawCapacity === 65535 || rawCapacity === 0) rawCapacity = u16le(b, 107);
    var capacityAh = rawCapacity > 0 && rawCapacity <= 20000 ? rawCapacity / 10 : 0;
    var metrics = {
      voltageV: round(voltageMv / 1000, 2),
      currentA: round((luxState.reverse ? currentRaw : -currentRaw) / 100, 2),
      socPct: soc,
      capacityAh: capacityAh > 0 ? round(capacityAh, 2) : null,
      remainingAh: capacityAh > 0 ? round(soc * capacityAh / 100, 2) : null,
      cells: cells,
      cellCount: cells.length,
      cellDeltaV: cells.length > 1 ? round(Math.max.apply(null, cells) - Math.min.apply(null, cells), 3) : 0,
      temperaturesC: temps,
      temperatureValid: valid,
      batteryC: batteryC,
      mosC: mosC
    };
    if (luxState.cycles !== null && Date.now() < luxState.cyclesUntil) metrics.cycles = luxState.cycles;
    return metrics;
  }

  // ---------------------------------------------------------------- 通用 BMS（TYBMS）
  // 原版 TyBmsAdapter 有 7 个通道档位：orig/xd（0x8900 服务，靠读 8902~8907 特征取数）、
  // gx（黄金锂电 B5A3，写订阅后被动收）、gx-jbd（黄金锂电 JBD，DD 帧 read(3) → read(4)）、
  // fm（星光 FFE0 的 NW 帧）、add（FFB0/FFE0/FFF0 轮询 4 帧）、auto（构造里 mode 默认 "add"，等价于 add）。
  // WebView 桥只有 write + notify、没有 GATT 特征读，所以这里移植 add、gx、gx-jbd、fm 四档：
  // 上电先按 add 轮询，同时每 5 拍补发一帧 gx 订阅，收到哪一档的报文就锁定该档；
  // gx 档收到首字节 0xDD 的帧即转 gx-jbd 子档（原版 gxJbdCollector）。
  // orig/xd 需要特征读，桥内不可达；fm 的 parseFm 在 1.0.8 里依旧反编译失败（jadx 只剩壳），
  // 这里只按 NW 定长帧切分并整帧丢弃，不发指标。
  var TYB_ADD_FRAMES = [
    // 0x0000 起 29 个寄存器：主状态，应答字节数 0x3A（58）
    [0x01, 0x03, 0x00, 0x00, 0x00, 0x1D, 0x85, 0xC3],
    // 0x03E8 起 12 个寄存器：附加信息，原版 parseAdd 不解析
    [0x01, 0x03, 0x03, 0xE8, 0x00, 0x0C, 0xC5, 0xBF],
    // 读 52 个线圈：告警位，应答字节数 0x07
    [0x01, 0x01, 0x00, 0x00, 0x00, 0x34, 0x3D, 0xDD],
    // 后加模块探测帧（非 Modbus，原版原样轮播）
    [0xEF, 0x01, 0x83, 0x04, 0x00, 0x02, 0x00, 0x3B, 0xFF, 0x3B, 0x16]
  ];
  // 原版 addNextAt = now + PerformanceMode.pollMs(1000, 400)
  var TYB_ADD_INTERVAL = 1000;
  // 原版 GX_SUBSCRIBE = 06 10 0B 00 03 31 10 53 CC 17，净载荷为 31 10 53
  var TYB_GX_PAYLOAD = [0x31, 0x10, 0x53];
  var TYB_GX_INTERVAL = 4000;
  // 自动识别阶段每 5 拍（3s）补发一次 gx 订阅，命中后即锁定 gx 档
  var TYB_GX_PROBE_EVERY = 5;
  var TYB_CELL_MAX = 36; // 原版 gxCellMv[36]
  // 原版 FM_FRAME = 4E 57 00 13 00 00 00 00 06 03 00 00 00 00 00 00 68 00 00 01 29
  var TYB_FM_FRAME = [0x4E, 0x57, 0x00, 0x13, 0x00, 0x00, 0x00, 0x00, 0x06, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x68, 0x00, 0x00, 0x01, 0x29];
  // 原版 fmNextAt = now + PerformanceMode.pollMs(2500, 400)
  var TYB_FM_INTERVAL = 2500;
  // 原版没有「add 无应答自动试 fm」；桥里没有子档选择，add 档 20 秒收不到任何报文才补发 fm 探测帧
  var TYB_FM_AFTER_MS = 20000;
  // 原版 gx-jbd：一条请求 5 秒无应答即 gxJbdInvalidate
  var TYB_GX_JBD_TIMEOUT = 5000;

  var tybState = {
    mode: 'auto', // auto | add | gx | gx-jbd | fm
    startedAt: 0,
    lastRxAt: 0,
    addIndex: 0,
    addNextAt: 0,
    gxNextSubAt: 0,
    gxLastRxAt: 0,
    fmNextAt: 0,
    gxJbdRequest: 3,
    gxJbdAwaiting: 0,
    gxJbdRequestedAt: 0,
    gxJbdNextAt: 0,
    gxJbdBasic: null,
    alarms: 0,
    gxCells: [],
    gxGotRealtime: false,
    gxSoc: 0,
    gxRemain: 0,
    gxCapacity: 0,
    gxCycles: 0,
    gxChargeMos: null,
    gxDischargeMos: null
  };

  function tybEmptyCells() {
    var cells = [];
    for (var i = 0; i < TYB_CELL_MAX; i++) cells.push(null);
    return cells;
  }

  function tybmsReset() {
    tybState.mode = 'auto';
    tybState.startedAt = 0;
    tybState.lastRxAt = 0;
    tybState.addIndex = 0;
    tybState.addNextAt = 0;
    tybState.gxNextSubAt = 0;
    tybState.gxLastRxAt = 0;
    tybState.fmNextAt = 0;
    tybState.gxJbdRequest = 3;
    tybState.gxJbdAwaiting = 0;
    tybState.gxJbdRequestedAt = 0;
    tybState.gxJbdNextAt = 0;
    tybState.gxJbdBasic = null;
    tybState.alarms = 0;
    tybState.gxCells = tybEmptyCells();
    tybState.gxGotRealtime = false;
    tybState.gxSoc = 0;
    tybState.gxRemain = 0;
    tybState.gxCapacity = 0;
    tybState.gxCycles = 0;
    tybState.gxChargeMos = null;
    tybState.gxDischargeMos = null;
  }
  tybState.gxCells = tybEmptyCells();

  function tybBytes(list) {
    var out = new Uint8Array(list.length);
    for (var i = 0; i < list.length; i++) out[i] = list[i] & 0xFF;
    return out;
  }

  // 原版 gxBuildFrame：06 + 10 0B 00 03 + 载荷 + CRC16-Modbus（高字节在前）
  function tybGxRequest() {
    var body = new Uint8Array(4 + TYB_GX_PAYLOAD.length);
    body[0] = 0x10; body[1] = 0x0B; body[2] = 0x00; body[3] = 0x03;
    body.set(tybBytes(TYB_GX_PAYLOAD), 4);
    var crc = crc16Modbus(body, body.length);
    var frame = new Uint8Array(body.length + 3);
    frame[0] = 0x06;
    frame.set(body, 1);
    frame[body.length + 1] = (crc >>> 8) & 0xFF;
    frame[body.length + 2] = crc & 0xFF;
    return frame;
  }

  // 原版 gx-jbd 档取数：先 read(3) 拿基本状态，再 read(4) 拿单体，5 秒无应答即失效重来
  function tybGxJbdInvalidate(now) {
    tybState.gxJbdAwaiting = 0;
    tybState.gxJbdBasic = null;
    tybState.gxJbdRequest = 3;
    tybState.gxJbdNextAt = now + 1000;
  }

  function tybGxJbdPoll(now) {
    if (tybState.gxJbdAwaiting) {
      if (now - tybState.gxJbdRequestedAt < TYB_GX_JBD_TIMEOUT) return [];
      tybGxJbdInvalidate(now);
    }
    if (now < tybState.gxJbdNextAt) return [];
    tybState.gxJbdAwaiting = tybState.gxJbdRequest;
    tybState.gxJbdRequestedAt = now;
    return [jbdRead(tybState.gxJbdRequest)];
  }

  function buildTybmsPoll(tick) {
    var now = Date.now();
    if (!tybState.startedAt) tybState.startedAt = now;
    if (tybState.mode === 'gx-jbd') return tybGxJbdPoll(now);
    if (tybState.mode === 'fm') {
      if (now < tybState.fmNextAt) return [];
      tybState.fmNextAt = now + TYB_FM_INTERVAL;
      return [tybBytes(TYB_FM_FRAME)];
    }
    if (tybState.mode === 'gx') {
      // 原版：4s 内有来包就不打扰，空闲才补发订阅
      if (tybState.gxLastRxAt > 0 && now - tybState.gxLastRxAt < TYB_GX_INTERVAL) return [];
      if (now < tybState.gxNextSubAt) return [];
      tybState.gxNextSubAt = now + TYB_GX_INTERVAL;
      return [tybGxRequest()];
    }
    var frames = [];
    if (now >= tybState.addNextAt) {
      frames.push(tybBytes(TYB_ADD_FRAMES[tybState.addIndex]));
      tybState.addIndex = (tybState.addIndex + 1) % TYB_ADD_FRAMES.length;
      tybState.addNextAt = now + TYB_ADD_INTERVAL;
    }
    if (tybState.mode === 'auto' && tick % TYB_GX_PROBE_EVERY === 0 && now >= tybState.gxNextSubAt) {
      tybState.gxNextSubAt = now + TYB_GX_INTERVAL;
      frames.push(tybGxRequest());
    }
    // add/gx 长时间收不到任何报文时补发一次星光 FM 定长帧，收到 NW 帧后锁定 fm 档
    if (tybState.mode === 'auto' && !tybState.lastRxAt &&
        now - tybState.startedAt >= TYB_FM_AFTER_MS && now >= tybState.fmNextAt) {
      tybState.fmNextAt = now + TYB_FM_INTERVAL;
      frames.push(tybBytes(TYB_FM_FRAME));
    }
    return frames;
  }

  function extractTybms(buffer) {
    // gx 档收到首字节 0xDD 的帧：原版转黄金锂电 JBD 读取（read(3) → read(4)）
    if (tybState.mode !== 'add' && tybState.mode !== 'fm' && buffer.length && u8(buffer, 0) === 0xDD) {
      if (tybState.mode !== 'gx-jbd') {
        tybState.mode = 'gx-jbd';
        tybState.gxJbdAwaiting = 0;
        tybState.gxJbdRequest = 3;
        tybState.gxJbdBasic = null;
        tybState.gxJbdNextAt = Date.now();
      }
      var jbdOut = extractJbd(buffer);
      var jbdItems = [];
      for (var j = 0; j < jbdOut.items.length; j++) jbdItems.push({ kind: 'gx-jbd', frame: jbdOut.items[j] });
      return { items: jbdItems, rest: jbdOut.rest };
    }
    var items = [];
    var offset = 0;
    while (buffer.length - offset >= 2) {
      var head = u8(buffer, offset);
      // add 档应答：01 03 / 01 01，长度 = 3 + 字节数 + 2 字节 CRC（低字节在前）
      if (head === 0x01 && (u8(buffer, offset + 1) === 0x03 || u8(buffer, offset + 1) === 0x01)) {
        if (buffer.length - offset < 3) break;
        var declared = u8(buffer, offset + 2);
        var total = declared + 5;
        if (declared < 1 || total > 300) { offset += 1; continue; }
        if (buffer.length - offset < total) break;
        var raw = buffer.slice(offset, offset + total);
        if (crc16Modbus(raw, total - 2) === u16le(raw, total - 2)) {
          items.push({ kind: 'add', bytes: raw, reg: u8(raw, 1), size: declared });
          offset += total;
        } else {
          offset += 1;
        }
        continue;
      }
      // gx 档：原版 onBytes 直接把整包当一帧（不做重组），这里同样整包取用
      if (head === 0x06 && buffer.length - offset >= 5) {
        var cmd = u8(buffer, offset + 4);
        if (cmd < 1 || cmd > 3) { offset += 1; continue; }
        var need = cmd === 3 ? 8 : 26;
        if (buffer.length - offset < need) break;
        items.push({ kind: 'gx', bytes: buffer.slice(offset), cmd: cmd });
        offset = buffer.length;
        continue;
      }
      // fm 档应答：4E 57 <长度高> <长度低> … 尾字节固定，长度含 2 字节头（原版 appendFm 的 NW 定长帧）
      if (head === 0x4E && u8(buffer, offset + 1) === 0x57) {
        if (buffer.length - offset < 4) break;
        var fmTotal = u16be(buffer, offset + 2) + 2;
        if (fmTotal < 20 || fmTotal > 512) { offset += 1; continue; }
        if (buffer.length - offset < fmTotal) break;
        items.push({ kind: 'fm', bytes: buffer.slice(offset, offset + fmTotal) });
        offset += fmTotal;
        continue;
      }
      offset += 1;
    }
    return { items: items, rest: buffer.slice(offset) };
  }

  function parseTybms(frame) {
    if (!frame) return null;
    if (frame.kind === 'gx-jbd') return tybmsParseGxJbd(frame.frame);
    if (!frame.bytes) return null;
    tybState.lastRxAt = Date.now();
    if (frame.kind === 'gx') return tybmsParseGx(frame.bytes);
    if (frame.kind === 'fm') {
      // 原版 fm 档：parseFm 在 1.0.8 仍无法反编译，只切帧不出数
      tybState.mode = 'fm';
      return {};
    }
    if (frame.kind !== 'add') return null;
    tybState.mode = 'add';
    if (frame.size === 58) return tybmsParseAddStatus(frame.bytes);
    if (frame.size === 7) return tybmsParseAddAlarms(frame.bytes);
    return {}; // 12 寄存器附加帧等：原版 parseAdd 也不解析
  }

  // 黄金锂电 JBD 子档：reg 3 基本状态（顺带取循环次数）→ reg 4 单体电压后出快照
  // 原版 buildGxJbdSnapshot 反编译失败，这里复用本文件的 JBD 校验/组装
  function tybmsParseGxJbd(frame) {
    var now = Date.now();
    tybState.lastRxAt = now;
    if (!frame || frame.status !== 0) {
      tybGxJbdInvalidate(now);
      return null;
    }
    if (tybState.gxJbdAwaiting && frame.reg !== tybState.gxJbdAwaiting) return null;
    if (tybState.gxJbdAwaiting && now - tybState.gxJbdRequestedAt >= TYB_GX_JBD_TIMEOUT) {
      tybGxJbdInvalidate(now);
      return null;
    }
    tybState.gxJbdAwaiting = 0;
    if (frame.reg === 3) {
      var basic = jbdBasic(frame.payload);
      if (!basic) {
        tybGxJbdInvalidate(now);
        return null;
      }
      tybState.gxJbdBasic = basic;
      tybState.gxCycles = basic.cycles > 0 && basic.cycles <= 100000 ? basic.cycles : 0;
      tybState.gxJbdRequest = 4;
      tybState.gxJbdNextAt = now;
      return {
        capacityAh: basic.capacity > 0 ? round(basic.capacity, 2) : null,
        cycles: tybState.gxCycles > 0 ? tybState.gxCycles : null
      };
    }
    if (frame.reg === 4) {
      var payload = frame.payload;
      var cells = [];
      if (payload.length >= 2 && payload.length <= 128 && payload.length % 2 === 0) {
        for (var i = 0; i < payload.length; i += 2) cells.push(u16be(payload, i) / 1000);
      }
      var metrics = jbdMetrics(tybState.gxJbdBasic, cells);
      tybState.gxJbdBasic = null;
      tybState.gxJbdRequest = 3;
      tybState.gxJbdNextAt = now + 1000;
      return metrics;
    }
    return null;
  }

  // 原版 tempValue：>100 表示负温（100 - 值）
  function tybTempValue(value) { return value > 100 ? 100 - value : value; }

  function tybTempValid(value) { return value >= -50 && value <= 150; }

  function tybMaxTemp(first, second) {
    var best = null;
    var list = [first, second];
    for (var i = 0; i < list.length; i++) {
      if (!tybTempValid(list[i])) continue;
      if (best === null || list[i] > best) best = list[i];
    }
    return best;
  }

  // add 档主状态帧：01 03 3A + 29 个寄存器（大端），单体电压从偏移 21 起
  function tybmsParseAddStatus(b) {
    if (b.length < 21) return null;
    var cellCount = u16be(b, 5);
    if (!(cellCount > 0 && cellCount <= 32)) return null;
    var soc = clamp(u16be(b, 7), 0, 100);
    var voltage = u16be(b, 3) / 100;
    var remain = u16be(b, 9) / 100;
    var soh = u16be(b, 11);
    var current = i16be(b, 13) / 100;
    var temps = [tybTempValue(u16be(b, 15)), tybTempValue(u16be(b, 17)), tybTempValue(u16be(b, 19))];
    var cells = [];
    for (var i = 0; i < cellCount; i++) {
      var at = 21 + i * 2;
      if (at + 2 > b.length) break;
      var mv = u16be(b, at);
      if (mv > 0 && mv < 5000) cells.push(round(mv / 1000, 3));
    }
    if (!cells.length) return null;
    var capacity = soc > 0 ? (100 * remain) / soc : 0;
    if (!(capacity >= 0 && capacity <= 2000)) capacity = 0;
    var metrics = {
      voltageV: round(voltage, 2),
      currentA: round(current, 2),
      socPct: soc,
      remainingAh: round(remain, 2),
      capacityAh: round(capacity, 2),
      cells: cells,
      cellCount: cells.length,
      cellDeltaV: round(Math.max.apply(null, cells) - Math.min.apply(null, cells), 3),
      temperaturesC: temps,
      temperatureValid: [tybTempValid(temps[0]), tybTempValid(temps[1]), tybTempValid(temps[2])],
      batteryC: tybMaxTemp(temps[0], temps[1]),
      mosC: temps[2],
      protectionBits: String(tybState.alarms)
    };
    if (soh > 0 && soh <= 100) metrics.sohPct = soh;
    return metrics;
  }

  // add 档告警帧：01 01 07 + 7 个线圈字节（原版 parseAdd 的 0x07 分支），只更新告警位
  function tybmsParseAddAlarms(b) {
    if (b.length < 10) return null;
    var low = u8(b, 3);
    var high = u8(b, 4);
    var bits = 0;
    if (low & 0x04) bits |= 1;
    if (low & 0x08) bits |= 2;
    if (low & 0x10) bits |= 4;
    if (low & 0x20) bits |= 8;
    if (low & 0x40) bits |= 16;
    if (low & 0x80) bits |= 32;
    if (high & 0x01) bits |= 64;
    if (high & 0x02) bits |= 128;
    if (high & 0x04) bits |= 256;
    if ((high & 0xF0) || u8(b, 5) || u8(b, 6)) bits |= 512;
    if (u8(b, 7) || u8(b, 8) || u8(b, 9)) bits |= 1024;
    tybState.alarms = bits;
    return {}; // 等主状态帧再出数
  }

  function tybGxCells() {
    var cells = [];
    for (var i = 0; i < tybState.gxCells.length; i++) {
      if (tybState.gxCells[i] == null) continue;
      cells.push(round(tybState.gxCells[i], 3));
    }
    return cells;
  }

  // gx 档（黄金锂电 B5A3）：应答第 4 字节是命令，1=单体分页 / 2=实时 / 3=固件版本
  function tybmsParseGx(b) {
    if (b.length < 5) return null;
    var cmd = u8(b, 4);
    tybState.gxLastRxAt = Date.now();
    tybState.mode = 'gx';
    if (cmd === 3) return {}; // 固件版本，原版只留字符串
    if (cmd === 2) {
      if (b.length < 26) return null;
      var voltage = u16be(b, 22) / 10;
      var rawSoc = u8(b, 21) / 2;
      if (!(voltage > 0 && voltage <= 500) || rawSoc < 0 || rawSoc > 100.5) return null;
      var soc = clamp(Math.round(rawSoc), 0, 100);
      var current = u16be(b, 24) / 100 - 300;
      if (Math.abs(current) < 1e-9) current = 0;
      var remain = u16be(b, 8) / 100;
      var batteryC = u8(b, 19) - 40;
      var mosC = u8(b, 18) - 40;
      var capacity = tybState.gxCapacity;
      if (soc > 0 && remain > 0) {
        var calc = (100 * remain) / soc;
        if (calc > 0 && calc <= 2000) capacity = calc;
      } else if (st.ratedAh > 0) {
        capacity = st.ratedAh; // 原版：算不出时退回额定容量
      }
      tybState.gxGotRealtime = true;
      tybState.gxSoc = soc;
      tybState.gxRemain = remain;
      tybState.gxCapacity = capacity;
      var cycles = u16be(b, 12);
      if (cycles > 0 && cycles <= 100000) tybState.gxCycles = cycles;
      var realtime = {
        voltageV: round(voltage, 2),
        currentA: round(current, 2),
        socPct: soc,
        remainingAh: round(remain, 2),
        capacityAh: round(capacity, 2),
        batteryC: batteryC,
        mosC: mosC,
        temperaturesC: [batteryC, mosC],
        temperatureValid: [tybTempValid(batteryC), tybTempValid(mosC)]
      };
      if (tybState.gxCycles > 0) realtime.cycles = tybState.gxCycles;
      var known = tybGxCells();
      if (known.length) {
        realtime.cells = known;
        realtime.cellCount = known.length;
        realtime.cellDeltaV = round(Math.max.apply(null, known) - Math.min.apply(null, known), 3);
      }
      if (tybState.gxChargeMos !== null) realtime.chargeMosState = tybState.gxChargeMos;
      if (tybState.gxDischargeMos !== null) realtime.dischargeMosState = tybState.gxDischargeMos;
      return realtime;
    }
    if (b.length < 34) return null;
    var page = u8(b, 6) & 0x0F;
    if (page > 8) return null;
    for (var i = 0; i < 4; i++) {
      var mv = u16be(b, 26 + i * 2);
      tybState.gxCells[page * 4 + i] = (mv > 0 && mv < 5000) ? mv / 1000 : null;
    }
    if (page === 0) {
      var flags = u8(b, 15);
      // 原版：位为 0 表示 MOS 闭合
      tybState.gxChargeMos = ((flags >> 5) & 1) === 0;
      tybState.gxDischargeMos = ((flags >> 4) & 1) === 0;
      var pageCycles = u16be(b, 21);
      if (pageCycles > 0 && pageCycles <= 100000) tybState.gxCycles = pageCycles;
      if (!tybState.gxGotRealtime) {
        var pageSoc = clamp(Math.round(u8(b, 13) / 2), 0, 100);
        tybState.gxSoc = pageSoc;
        if (b.length >= 43) {
          var pageRemain = u16be(b, 41) / 100;
          tybState.gxRemain = pageRemain;
          if (pageSoc > 0 && pageRemain > 0) {
            var pageCapacity = (pageRemain * 100) / pageSoc;
            if (pageCapacity > 0 && pageCapacity <= 2000) tybState.gxCapacity = pageCapacity;
          }
        }
      }
    }
    var cells = tybGxCells();
    var metrics = {};
    if (cells.length) {
      metrics.cells = cells;
      metrics.cellCount = cells.length;
      metrics.cellDeltaV = round(Math.max.apply(null, cells) - Math.min.apply(null, cells), 3);
    }
    if (tybState.gxChargeMos !== null) metrics.chargeMosState = tybState.gxChargeMos;
    if (tybState.gxDischargeMos !== null) metrics.dischargeMosState = tybState.gxDischargeMos;
    if (tybState.gxCycles > 0) metrics.cycles = tybState.gxCycles;
    if (!tybState.gxGotRealtime) {
      if (tybState.gxSoc > 0) metrics.socPct = tybState.gxSoc;
      if (tybState.gxRemain > 0) metrics.remainingAh = round(tybState.gxRemain, 2);
      if (tybState.gxCapacity > 0) metrics.capacityAh = round(tybState.gxCapacity, 2);
    }
    return metrics;
  }

  // ---------------------------------------------------------------- 德派（DEPAI TLV）
  // 原版 DepaiAdapter：请求是 19 字节定长帧（16 字节帧头 + 1 条 3 字节 TLV 头），
  // 应答帧 = 16 字节帧头（byte[0]=0x01 同步、byte[12..15]=载荷长度 LE32、byte[8..11]=校验）
  // + 若干条 TLV（类型 / 单元素字节数 / 元素个数）。校验 = roll(12..帧尾) ^ roll(0..8)，
  // roll 是逐字节累加后循环左移 1 位（Integer.rotateLeft）。
  // 设备把电压/电流/温度拆在不同帧里，5 秒窗口内跨帧合并达标后才出一次快照。
  var DEPAI_HEADER = 16;
  var DEPAI_MAX_PAYLOAD = 8176;
  var DEPAI_HOME = 0;
  var DEPAI_MESSAGE = 6;
  var DEPAI_BATTERY = 17;
  var DEPAI_DEVICE = 32;
  // 上电先按 设备信息 → 电池信息 → 首页 的顺序各要一帧（原版 INITIAL）
  var DEPAI_INITIAL = [DEPAI_DEVICE, DEPAI_BATTERY, DEPAI_HOME];

  var depaiState = {
    running: false,
    initial: 0,
    nextWrite: 0,
    nextHome: 0,
    nextBattery: 0,
    nextMessage: 0,
    lastProbe: 0,
    lastSample: 0,
    reading: null
  };

  // 原版 DepaiAdapter.Reading：跨帧累积的读数，各字段带自己的时间戳
  function depaiReading() {
    return {
      alarms: 0,
      balance: null,
      capacity: 0,
      cells: [],
      cellsAt: -5000,
      chargeMos: null,
      current: 0,
      currentAt: -5000,
      cycles: null,
      dischargeMos: null,
      estimated: 0,
      mos: null,
      newCurrent: false,
      newVoltage: false,
      series: 0,
      soc: 0,
      socAt: -15000,
      temperatures: [],
      totalAt: -5000,
      voltage: 0
    };
  }

  function depaiReset() {
    depaiState.running = false;
    depaiState.initial = 0;
    depaiState.nextWrite = 0;
    depaiState.nextHome = 0;
    depaiState.nextBattery = 0;
    depaiState.nextMessage = 0;
    depaiState.lastProbe = 0;
    depaiState.lastSample = 0;
    depaiState.reading = depaiReading();
  }
  depaiReset();

  // 原版 start(now)：首帧 200ms 后放行，重探时间点回拨 5 秒
  function depaiStart(now) {
    depaiReset();
    depaiState.running = true;
    depaiState.lastSample = now;
    depaiState.lastProbe = now - 5000;
    depaiState.nextWrite = now + 200;
  }

  // 原版 roll：逐字节累加后 Integer.rotateLeft(x, 1)
  function depaiRoll(bytes, from, to) {
    var acc = 0;
    for (var i = from; i < to; i++) {
      var sum = (acc + (bytes[i] & 0xFF)) | 0;
      acc = (sum << 1) | (sum >>> 31);
    }
    return acc;
  }

  // 原版 checksum(bytes, start, end)：帧尾段（含长度与载荷）^ 帧头段
  function depaiChecksum(bytes, start, end) {
    return (depaiRoll(bytes, start + 12, end) ^ depaiRoll(bytes, start, start + 8)) | 0;
  }

  // 原版 nextRequest 的组帧：16 字节帧头 + 1 条 (类型, 0, 0) 的 TLV 头
  function depaiRequest(kind) {
    var frame = new Uint8Array(DEPAI_HEADER + 3);
    frame[0] = 1;
    frame[2] = 2;
    frame[12] = 3;
    frame[16] = kind & 0xFF;
    var check = depaiChecksum(frame, 0, frame.length);
    for (var i = 0; i < 4; i++) frame[8 + i] = (check >>> (i * 8)) & 0xFF;
    return frame;
  }

  // 原版 nextRequest：每 200ms 只放一帧；上电三连之后按 首页 1.5s / 电池 6s / 消息 6s 轮询
  function buildDepaiPoll() {
    var now = Date.now();
    if (!depaiState.running) depaiStart(now);
    if (now < depaiState.nextWrite) return [];
    // 10 秒没出过快照且距上次重探 15 秒：清缓冲与读数，重走一轮上电请求
    if (now - depaiState.lastSample >= 10000 && now - depaiState.lastProbe >= 15000) {
      link.buffer = new Uint8Array(0);
      depaiState.initial = 0;
      depaiState.reading = depaiReading();
      depaiState.lastProbe = now;
    }
    var kind;
    if (depaiState.initial < DEPAI_INITIAL.length) {
      kind = DEPAI_INITIAL[depaiState.initial];
      depaiState.initial += 1;
      if (kind === DEPAI_HOME) depaiState.nextMessage = now + 750;
    } else if (now >= depaiState.nextHome) {
      kind = DEPAI_HOME;
    } else if (now >= depaiState.nextBattery) {
      kind = DEPAI_BATTERY;
    } else if (now >= depaiState.nextMessage) {
      kind = DEPAI_MESSAGE;
    } else {
      return [];
    }
    depaiState.nextWrite = now + 200;
    if (kind === DEPAI_HOME) depaiState.nextHome = now + 1500;
    if (kind === DEPAI_BATTERY) depaiState.nextBattery = now + 6000;
    if (kind === DEPAI_MESSAGE) depaiState.nextMessage = now + 6000;
    return [depaiRequest(kind)];
  }

  // 原版 drain：0x01 同步 + 16 字节帧头，长度越界/校验不符的帧整帧丢弃
  function extractDepai(buffer) {
    var items = [];
    var offset = 0;
    while (buffer.length - offset >= DEPAI_HEADER) {
      if (buffer[offset] !== 0x01) { offset += 1; continue; }
      var length = i32le(buffer, offset + 12);
      if (length < 0 || length > DEPAI_MAX_PAYLOAD) { offset += 1; continue; }
      var total = DEPAI_HEADER + length;
      if (buffer.length - offset < total) break;
      var raw = buffer.slice(offset, offset + total);
      if (depaiChecksum(raw, 0, total) !== i32le(raw, 8)) { offset += 1; continue; }
      items.push({ bytes: raw });
      offset += total;
    }
    return { items: items, rest: buffer.slice(offset) };
  }

  // 德派服务 UUID：原版 BleChannel.depaiService 的 ^0+ff[0-9a-f]，
  // 4 位短 UUID 先补成 128 位标准形式再比（归一化后统一大写）
  function depaiServiceUuid(uuid) {
    var value = normalizeUuid(uuid);
    if (!value) return false;
    if (value.length === 4) value = '0000' + value;
    return /^0+FF[0-9A-F]/.test(value);
  }

  // 原版 BleTransport.selectChannel 的 depai 分支：命中 FFxx 服务后，
  // 该服务里首个可写特征做写入、首个可通知特征做通知（找不到可写就用可通知的写）
  function pickDepaiChannel(list) {
    for (var i = 0; i < list.length; i++) {
      var service = list[i].service;
      if (!depaiServiceUuid(service)) continue;
      var write = null;
      var notify = null;
      for (var j = 0; j < list.length; j++) {
        if (!matchUuid(list[j].service, service)) continue;
        if (!write && list[j].write) write = list[j];
        if (!notify && list[j].notify) notify = list[j];
      }
      if (!write) write = notify;
      if (write && notify) return channelOf(write, notify, 'depai');
    }
    return null;
  }

  // 原版 number = Float.intBitsToFloat(le32)
  var depaiFloatView = new DataView(new ArrayBuffer(4));
  function depaiNumber(b, at) {
    depaiFloatView.setUint32(0, u32le(b, at), true);
    return depaiFloatView.getFloat32(0, true);
  }

  // 原版 Delta：一条应答帧解出来的增量（cells/temperatures 与原版一样是定长槽）
  function depaiSlots(size) {
    var out = [];
    for (var i = 0; i < size; i++) out.push(0);
    return out;
  }

  function depaiDelta() {
    return {
      alarms: 0,
      mask: 0,
      count: 0,
      probes: 0,
      series: 0,
      cells: depaiSlots(64),
      temperatures: depaiSlots(32),
      balance: null,
      capacity: null,
      charge: null,
      chargeMos: null,
      cycles: null,
      discharge: null,
      dischargeMos: null,
      estimated: null,
      mos: null,
      soc: null,
      total: null
    };
  }

  function depaiProtection(delta, bit, on) {
    var flag = 1 << bit;
    delta.mask = delta.mask | flag;
    delta.alarms = on ? (delta.alarms | flag) : (delta.alarms & ~flag);
  }

  // 原版 battery(delta, sub, 值偏移, 可用字节数)：type 12 的信息体
  function depaiBattery(delta, b, sub, at, size) {
    var number;
    if (sub !== 1) {
      if (sub === 7) {
        if (size < 2) return false;
        delta.series = u8(b, at) | (u8(b, at + 1) << 8);
        return delta.series > 0 && delta.series <= 64;
      }
      if (sub === 3) {
        if (size >= 4 && i32le(b, at) >= 0) delta.cycles = i32le(b, at);
        return true;
      }
      if (sub === 4 || sub === 5 || sub === 12 || sub === 13) {
        if (size < 1) return false;
        var on = u8(b, at) !== 0;
        if (sub === 4) delta.chargeMos = on ? 1 : 0;
        else if (sub === 5) delta.dischargeMos = on ? 1 : 0;
        else depaiProtection(delta, sub - 10, on);
        return true;
      }
      if (sub === 25) {
        if (size < 4) return false;
        number = depaiNumber(b, at);
        delta.soc = number;
        return number >= 0 && number <= 1;
      }
      if (sub === 26) {
        if (size >= 4) {
          number = depaiNumber(b, at);
          if (number > 0 && number <= 1000) delta.total = number;
        }
        return true;
      }
      return true;
    }
    if (size >= 4) {
      number = depaiNumber(b, at);
      if (number > 0 && number <= 2000) {
        if (sub === 1) delta.capacity = number;
        else delta.estimated = number;
      }
    }
    return true;
  }

  // 原版 decode：TLV 逐条解析，返回 null 表示信息体或数据异常（整帧丢弃）
  function depaiDecode(payload) {
    var delta = depaiDelta();
    var total = payload.length;
    var at = 0;
    while (at < total) {
      if (total - at < 3) {
        // 尾巴不足一条 TLV 头：原版要求剩余字节全为 0
        while (at < total) {
          if (payload[at] !== 0) return null;
          at += 1;
        }
        break;
      }
      var type = u8(payload, at);
      var size = u8(payload, at + 1);
      var count = u8(payload, at + 2);
      at += 3;
      if (size === 0 ? count > 0 : count * size > total - at) return null;
      for (var k = 0; k < count; k++) {
        if (type === 1) {
          // 单体电压：每元素 4 字节 float32，0.5~5.5V 之外整帧判错
          if (size !== 4 || delta.count === delta.cells.length) return null;
          var cell = depaiNumber(payload, at);
          if (!(cell >= 0.5 && cell <= 5.5)) return null;
          delta.cells[delta.count] = cell;
          delta.count += 1;
        } else if (type === 2 && u8(payload, at) <= 1) {
          // 电流：sub 0 充电 / sub 1 放电
          if (size < 5) return null;
          var ampere = depaiNumber(payload, at + 1);
          if (!(ampere >= 0 && ampere <= 10000)) return null;
          if (u8(payload, at) === 0) delta.charge = ampere;
          else delta.discharge = ampere;
        } else if (type === 3 && u8(payload, at) <= 1) {
          // 温度：sub 1 是 MOS 温度，其余按顺序进温感数组
          if (size < 5) return null;
          var celsius = depaiNumber(payload, at + 1);
          if (celsius >= -50 && celsius <= 150) {
            if (u8(payload, at) === 1) delta.mos = celsius;
            else if (delta.probes < delta.temperatures.length) {
              delta.temperatures[delta.probes] = celsius;
              delta.probes += 1;
            }
          }
        } else if (type === 6 && u8(payload, at) === 0 && size >= 2) {
          // 均衡状态：0/1 有效，2 表示不支持
          if (u8(payload, at + 1) <= 2) delta.balance = u8(payload, at + 1) === 1 ? 1 : 0;
        } else if (type === 9 && size >= 2) {
          // 保护位：sub 2~11 → 位 0~9，sub 40 → 位 10，sub 42 → 位 11
          var bit = u8(payload, at) === 40 ? 10
            : (u8(payload, at) === 42 ? 11
              : (u8(payload, at) >= 2 && u8(payload, at) <= 11 ? u8(payload, at) - 2 : -1));
          if (bit >= 0) depaiProtection(delta, bit, u8(payload, at + 1) !== 0);
        } else if (type === 10 && u8(payload, at) === 7 && size >= 5) {
          if (i32le(payload, at + 1) >= 0) delta.cycles = i32le(payload, at + 1);
        } else if (type === 12) {
          if (!depaiBattery(delta, payload, u8(payload, at), at + 1, size - 1)) return null;
        }
        at += size;
      }
    }
    return delta;
  }

  // 原版 merge：跨帧累积 → 达标后出一次快照
  function depaiMerge(delta) {
    var now = Date.now();
    var r = depaiState.reading;
    if (!r) {
      r = depaiReading();
      depaiState.reading = r;
    }
    if (delta.series > 0) r.series = delta.series;
    if (delta.capacity !== null) r.capacity = delta.capacity;
    if (delta.estimated !== null) r.estimated = delta.estimated;
    if (delta.soc !== null) {
      r.soc = delta.soc;
      r.socAt = now;
    }
    if (delta.mos !== null) r.mos = delta.mos;
    if (delta.probes > 0) r.temperatures = delta.temperatures.slice(0, delta.probes);
    if (delta.chargeMos !== null) r.chargeMos = delta.chargeMos;
    if (delta.dischargeMos !== null) r.dischargeMos = delta.dischargeMos;
    if (delta.balance !== null) r.balance = delta.balance;
    if (delta.cycles !== null) r.cycles = delta.cycles;
    r.alarms = (r.alarms & ~delta.mask) | delta.alarms;
    if (delta.charge !== null || delta.discharge !== null) {
      var charge = delta.charge === null ? 0 : delta.charge;
      var discharge = delta.discharge === null ? 0 : delta.discharge;
      if (charge <= discharge) charge = -discharge;
      r.current = charge;
      r.currentAt = now;
      r.newCurrent = true;
    }
    if (delta.count > 0) {
      r.cells = delta.cells.slice(0, delta.count);
      r.cellsAt = now;
      r.newVoltage = true;
    }
    if (delta.total !== null) {
      r.voltage = delta.total;
      r.totalAt = now;
      r.newVoltage = true;
    }
    // 电压 + 电流要凑在 5 秒内、SOC 15 秒内有效，才允许出数
    if (!r.newVoltage || !r.newCurrent) return {};
    if (now - r.currentAt >= 5000 || now - r.socAt >= 15000) return {};
    var useCells = now - r.cellsAt < 5000 && r.cells.length > 0 && (r.series === 0 || r.series === r.cells.length);
    var total = now - r.totalAt < 5000 ? r.voltage : 0;
    var voltage = total;
    if (useCells) {
      voltage = 0;
      for (var i = 0; i < r.cells.length; i++) voltage += r.cells[i];
    }
    if (!(voltage > 0)) return {};
    r.newCurrent = false;
    r.newVoltage = false;
    var rated = st.ratedAh > 1 && st.ratedAh <= 2000 ? st.ratedAh : 0;
    var capacity = r.capacity > 0 ? r.capacity : (r.estimated > 0 ? r.estimated : rated);
    depaiState.lastSample = now;
    return depaiMetrics(r, voltage, capacity, useCells);
  }

  // 对应原版 sink.sample(new BmsSnapshot("DEPAI", "depai_tlv", ...))
  function depaiMetrics(r, voltage, capacity, useCells) {
    var cells = [];
    if (useCells) {
      for (var i = 0; i < r.cells.length; i++) cells.push(round(r.cells[i], 3));
    }
    var temps = [];
    var valid = [];
    var batteryC = null;
    for (var t = 0; t < r.temperatures.length; t++) {
      var v = r.temperatures[t];
      var ok = isFinite(v) && v >= -50 && v <= 150;
      temps.push(isFinite(v) ? round(v, 1) : null);
      valid.push(ok);
      if (ok && (batteryC === null || v > batteryC)) batteryC = round(v, 1);
    }
    var metrics = {
      voltageV: round(voltage, 2),
      currentA: round(r.current, 2),
      remainingAh: round(capacity * r.soc, 2),
      capacityAh: round(capacity, 2),
      socPct: Math.round(r.soc * 100),
      batteryC: batteryC,
      cells: cells,
      cellCount: cells.length,
      cellDeltaV: cells.length ? round(Math.max.apply(null, cells) - Math.min.apply(null, cells), 3) : 0,
      temperaturesC: temps,
      temperatureValid: valid,
      protectionBits: String(r.alarms)
    };
    if (r.mos !== null) metrics.mosC = round(r.mos, 1);
    if (r.chargeMos !== null) metrics.chargeMosState = r.chargeMos !== 0;
    if (r.dischargeMos !== null) metrics.dischargeMosState = r.dischargeMos !== 0;
    if (r.balance !== null) metrics.equilibriumState = r.balance !== 0;
    if (r.cycles !== null) metrics.cycles = r.cycles;
    return metrics;
  }

  function parseDepai(frame) {
    if (!frame || !frame.bytes) return null;
    var delta = depaiDecode(frame.bytes.slice(DEPAI_HEADER));
    if (!delta) return null;
    return depaiMerge(delta);
  }

  // ---------------------------------------------------------------- 比亚迪（BYD F403）
  // 原版 BydAdapter：请求和应答都是 ASCII 十六进制字符串，一页 124 字节由三块拼成
  //   块0 60 字节 → page 0..59，块1 59 字节 → page 60..118，块2 5 字节 → page 119..123
  // 帧 = F4 03 <块长> <块长字节载荷> <CRC16-Modbus 低字节> <高字节>，CRC 覆盖前「块长+3」字节
  // 时序：块间 280ms、整页收齐 1000ms 后再起；单块超时 2600ms，失败 400ms 重试，
  //       连续两次失败回到块 0 并等 2500ms 重新同步整页（PerformanceMode 关档取值）
  var BYD_PAGE_SIZE = 124;
  var BYD_BLOCK_COUNTS = [60, 59, 5];
  var BYD_BLOCK_OFFSETS = [0, 60, 119];
  var BYD_HEADER_NIBBLES = [0xF, 0x4, 0x0, 0x3];
  var BYD_REQUESTS = ['F40310003C9445', 'F403103C3BC487', 'F40310770573A7'];
  var BYD_BLOCK_TIMEOUT_MS = 2600;
  var BYD_RETRY_DELAY_MS = 400;
  var BYD_RESYNC_DELAY_MS = 2500;
  var BYD_BLOCK_GAP_MS = 280;
  var BYD_PAGE_GAP_MS = 1000;

  var bydState = {
    active: false,
    pending: false,
    block: 0,
    attempts: 0,
    requestedAt: 0,
    nextAt: 0,
    page: new Uint8Array(BYD_PAGE_SIZE)
  };

  function bydReset() {
    bydState.active = false;
    bydState.pending = false;
    bydState.block = 0;
    bydState.attempts = 0;
    bydState.requestedAt = 0;
    bydState.nextAt = 0;
    for (var i = 0; i < bydState.page.length; i++) bydState.page[i] = 0;
  }

  // 原版 BydAdapter.named：^FD[0-9A-F]{6,} 或者名字里带 BYD / 6445 / 比亚迪 / 亚迪
  function bydNamed(name) {
    var text = String(name == null ? '' : name).replace(/^\s+|\s+$/g, '');
    if (!text) return false;
    if (/^FD[0-9A-F]{6,}/i.test(text)) return true;
    var upper = text.toUpperCase();
    return upper.indexOf('BYD') >= 0 || upper.indexOf('6445') >= 0 ||
      text.indexOf('比亚迪') >= 0 || text.indexOf('亚迪') >= 0;
  }

  // 原版 BydAdapter.nusService：服务 UUID 等于 6E400001… 或以 6e40 开头
  function bydNusService(services) {
    var list = services || [];
    for (var i = 0; i < list.length; i++) {
      var uuid = normalizeUuid(list[i] && (list[i].service || list[i].uuid || ''));
      if (uuid && uuid.indexOf('6E40') === 0) return true;
    }
    return false;
  }

  // 原版 BydAdapter.crc16Modbus：初值 0xFFFF，多项式 0xA001
  function bydCrc16(bytes, length) {
    var crc = 0xFFFF;
    for (var i = 0; i < length; i++) {
      crc ^= bytes[i] & 0xFF;
      for (var b = 0; b < 8; b++) {
        crc = ((crc & 1) === 0 ? 0 : 0xA001) ^ (crc >>> 1);
      }
    }
    return crc & 0xFFFF;
  }

  // 原版 hexDigit：只认 0-9 / A-F / a-f，其余字符当分隔符
  function bydNibble(code) {
    if (code >= 0x30 && code <= 0x39) return code - 0x30;
    if (code >= 0x41 && code <= 0x46) return code - 0x37;
    if (code >= 0x61 && code <= 0x66) return code - 0x57;
    return -1;
  }

  // 原版 REQUESTS：请求字符串按 US_ASCII 直接写出去（每帧 14 字节字符）
  function bydRequest(index) {
    var text = BYD_REQUESTS[index];
    var frame = new Uint8Array(text.length);
    for (var i = 0; i < text.length; i++) frame[i] = text.charCodeAt(i) & 0xFF;
    return frame;
  }

  // 原版 nextRequest：同一时刻只等一块；超时按 failBlock 重试/重同步
  function buildBydPoll() {
    var now = Date.now();
    if (!bydState.active) {
      bydState.active = true;
      bydState.pending = false;
      bydState.block = 0;
      bydState.attempts = 0;
      bydState.nextAt = now;
    }
    if (bydState.pending) {
      if (now - bydState.requestedAt < BYD_BLOCK_TIMEOUT_MS) return [];
      bydFailBlock(now);
      return [];
    }
    if (now < bydState.nextAt) return [];
    bydState.pending = true;
    bydState.requestedAt = now;
    return [bydRequest(bydState.block)];
  }

  // 原版 failBlock：前两次 400ms 后重试同一块，第三次回到块 0 等 2500ms 整页重同步
  function bydFailBlock(now) {
    bydState.pending = false;
    bydState.attempts += 1;
    if (bydState.attempts < 3) {
      bydState.nextAt = now + BYD_RETRY_DELAY_MS;
      return;
    }
    bydState.attempts = 0;
    bydState.block = 0;
    bydState.nextAt = now + BYD_RESYNC_DELAY_MS;
  }

  // 原版 onBytes 的字符流清洗：按 F4 03 <长度> 找帧头，攒够「块长+5」字节后交给 parse 验 CRC
  function extractByd(buffer) {
    var items = [];
    var offset = 0;
    while (offset + 6 <= buffer.length) {
      var header = true;
      for (var h = 0; h < 4; h++) {
        if (bydNibble(u8(buffer, offset + h)) !== BYD_HEADER_NIBBLES[h]) { header = false; break; }
      }
      if (!header) { offset += 1; continue; }
      var hi = bydNibble(u8(buffer, offset + 4));
      var lo = bydNibble(u8(buffer, offset + 5));
      if (hi < 0 || lo < 0) { offset += 1; continue; }
      var count = (hi << 4) | lo;
      if (count !== BYD_BLOCK_COUNTS[0] && count !== BYD_BLOCK_COUNTS[1] && count !== BYD_BLOCK_COUNTS[2]) {
        offset += 1;
        continue;
      }
      var total = count + 5;
      if (buffer.length - offset < total * 2) break;
      var bytes = new Uint8Array(total);
      var broken = false;
      for (var i = 0; i < total; i++) {
        var n1 = bydNibble(u8(buffer, offset + i * 2));
        var n2 = bydNibble(u8(buffer, offset + i * 2 + 1));
        if (n1 < 0 || n2 < 0) { broken = true; break; }
        bytes[i] = (n1 << 4) | n2;
      }
      if (broken) { offset += 1; continue; }
      items.push({
        kind: count,
        bytes: bytes,
        crcOk: bydCrc16(bytes, count + 3) === ((bytes[count + 3] & 0xFF) | ((bytes[count + 4] & 0xFF) << 8))
      });
      offset += total * 2;
    }
    return { items: items, rest: buffer.slice(offset) };
  }

  // 原版 onBytes 的收块逻辑：只有当前正在等的那一块会计入 page，乱序块直接丢
  function parseByd(frame) {
    if (!frame || !frame.bytes) return null;
    if (!bydState.active || !bydState.pending) return {};
    var now = Date.now();
    if (!frame.crcOk) {
      bydFailBlock(now);
      return null;
    }
    var count = frame.kind;
    if (count !== BYD_BLOCK_COUNTS[bydState.block]) return {};
    var index = bydState.block;
    bydState.page.set(frame.bytes.slice(3, 3 + count), BYD_BLOCK_OFFSETS[index]);
    bydState.pending = false;
    bydState.attempts = 0;
    bydState.block = index + 1;
    if (bydState.block >= BYD_BLOCK_COUNTS.length) {
      bydState.block = 0;
      bydState.nextAt = now + BYD_PAGE_GAP_MS;
      return bydParsePage();
    }
    bydState.nextAt = now + BYD_BLOCK_GAP_MS;
    return {};
  }

  // 原版 parsePage：page 偏移 20 总压、48 SOC、24/26 双电流、28/30/32 温度、
  // 50 SOH、52 剩余容量、56 额定容量、60 循环、63 串数、68 起为单体电压
  function bydParsePage() {
    var page = bydState.page;
    var voltage = u16le(page, 20) / 100;
    var series = u8(page, 63);
    if (series < 1 || series > 24 || voltage < 1 || voltage > 200) return null;
    var cells = [];
    for (var i = 0; i < series; i++) {
      var mv = u16le(page, 68 + i * 2);
      if (mv >= 1 && mv <= 6000) cells.push(round(mv / 1000, 3));
    }
    var socRaw = u16le(page, 48);
    var soc = socRaw > 1000 ? 0 : socRaw / 10;
    var current = i16le(page, 24) / 100;
    var currentAlt = i16le(page, 26) / 100;
    // 原版：两路电流相差 ≤2A 或主路绝对值不大于备路时取两者均值
    if (Math.abs(current - currentAlt) <= 2 || Math.abs(current) <= Math.abs(currentAlt)) {
      current = (current + currentAlt) / 2;
    }
    var temps = [];
    var valid = [];
    var offsets = [28, 30, 32];
    for (var t = 0; t < offsets.length; t++) {
      var temp = u16le(page, offsets[t]) / 10;
      if (temp !== 0 && temp >= -40 && temp <= 120) {
        temps.push(round(temp, 1));
        valid.push(true);
      }
    }
    var batteryC = null;
    for (var m = 0; m < temps.length; m++) {
      if (batteryC === null || temps[m] > batteryC) batteryC = temps[m];
    }
    // 原版 PackCapacity.rated(界面额定, 帧内额定)：界面设置优先，其次帧内（1~2000Ah 才算）
    var reportedCapacity = u16le(page, 56) / 1000;
    var rated = 0;
    if (st.ratedAh > 1 && st.ratedAh <= 2000) rated = st.ratedAh;
    else if (reportedCapacity > 1 && reportedCapacity <= 2000) rated = reportedCapacity;
    // 剩余容量：先用 SOC×额定，帧内剩余与它相差不大时改用帧内值
    var remaining = rated > 0 ? soc * rated / 100 : 0;
    var reportedRemaining = u32le(page, 52) / 1000;
    if (rated > 0 && reportedRemaining > 0 && reportedRemaining <= rated * 1.02 &&
      Math.abs(reportedRemaining - remaining) < Math.max(2, rated * 0.12)) {
      remaining = reportedRemaining;
    }
    var metrics = {
      voltageV: round(voltage, 2),
      currentA: round(current, 2),
      socPct: Math.max(0, Math.min(100, Math.round(soc))),
      remainingAh: round(remaining, 2),
      capacityAh: round(rated, 2),
      batteryC: batteryC,
      cells: cells,
      cellCount: cells.length,
      cellDeltaV: cells.length ? round(Math.max.apply(null, cells) - Math.min.apply(null, cells), 3) : 0,
      temperaturesC: temps,
      temperatureValid: valid,
      cycles: u16le(page, 60)
    };
    // 原版 SOH 取 50 处（0.1%）；反编译的三元条件被还原成恒空，这里按原意只认 0 < 值 ≤ 100
    var soh = u16le(page, 50) / 10;
    if (soh > 0 && soh <= 100) metrics.sohPct = round(soh, 1);
    return metrics;
  }

  // ---------------------------------------------------------------- 电岭（DIANLING dl_fc17）
  // 原版 DianlingAdapter：私有帧 + secp256k1 ECDH 握手 + AES-128-CBC（NoPadding，末块补 0）业务帧
  //   帧 = <magic 2> <00 40> <fn> <序号 LE16> <01 00 01 00> <载荷长 LE16> <载荷> <和校验 LE16>
  //   主机→设备明文 magic A5 5A，设备→主机明文 magic 5A A5；加密后整帧（含帧头与校验）都是密文
  //   握手 fn 0：载荷是 64 字节未压缩公钥 X||Y（不加密）；共享密钥 = ECDH 点乘结果的 X 坐标
  //   业务 fn 23（0x17）：载荷为空；密钥 = 共享密钥前 16 字节，IV = 共享密钥后 16 字节
  // 原版 reverse 是「计量方向」界面开关（MeterAdapter.detect 把它归到计量方向类），
  // 桥上暂按 false，电流取反与原版 decode(..., reverse=false) 的 !reverse 分支一致
  var DL_CIPHER_BYTES = 32;
  var DL_REQUEST_TIMEOUT_MS = 3000;
  var DL_READ_GAP_MS = 1000;

  var dlState = {
    privateKey: null,
    publicKey: null,
    secret: null,
    serial: 0,
    pending: -1,
    sentAt: 0,
    nextAt: 0,
    note: '',
    reverse: false,
    broken: false
  };

  function dianlingReset() {
    dlState.privateKey = null;
    dlState.publicKey = null;
    dlState.secret = null;
    dlState.serial = 0;
    dlState.pending = -1;
    dlState.sentAt = 0;
    dlState.nextAt = 0;
    dlState.note = '';
    dlState.broken = false;
  }

  function dianlingSay(text) {
    if (dlState.note === text) return;
    dlState.note = text;
    log('ble', text);
  }

  // 原版 DianlingAdapter.sum16：逐字节累加，16 位回绕
  function dianlingSum16(bytes, from, to) {
    var sum = 0;
    for (var i = from; i < to; i++) sum = (sum + (bytes[i] & 0xFF)) & 0xFFFF;
    return sum;
  }

  // 原版 DianlingAdapter.buildFrame：13 字节帧头 + 载荷 + 16 位和校验
  function dianlingFrame(fn, payload, serial, fromDevice) {
    var length = payload ? payload.length : 0;
    var frame = new Uint8Array(length + 15);
    frame[0] = fromDevice ? 0x5A : 0xA5;
    frame[1] = fromDevice ? 0xA5 : 0x5A;
    frame[2] = 0;
    frame[3] = 0x40;
    frame[4] = fn & 0xFF;
    frame[5] = serial & 0xFF;
    frame[6] = (serial >>> 8) & 0xFF;
    frame[7] = 1;
    frame[8] = 0;
    frame[9] = 1;
    frame[10] = 0;
    frame[11] = length & 0xFF;
    frame[12] = (length >>> 8) & 0xFF;
    var i;
    if (length > 0) {
      if (fromDevice || length > 4) {
        frame.set(payload, 13);
      } else {
        // 原版：4 字节以内的短载荷且主机方向时按倒序填
        for (i = 0; i < length; i++) frame[13 + i] = payload[length - 1 - i];
      }
    }
    var sum = dianlingSum16(frame, 0, length + 13);
    frame[length + 13] = sum & 0xFF;
    frame[length + 14] = (sum >>> 8) & 0xFF;
    return frame;
  }

  // ---- AES-128/CBC/NoPadding（原版 Cipher.getInstance("AES/CBC/NoPadding")）----
  var dlAesBoxes = null;

  function dlRotl8(value, shift) {
    return ((value << shift) | (value >>> (8 - shift))) & 0xFF;
  }

  function dlXtime(value) {
    return ((value << 1) ^ ((value & 0x80) ? 0x1B : 0)) & 0xFF;
  }

  function dlMul8(a, b) {
    var product = 0;
    var x = a & 0xFF;
    var y = b & 0xFF;
    for (var i = 0; i < 8; i++) {
      if (y & 1) product ^= x;
      x = dlXtime(x);
      y >>= 1;
    }
    return product & 0xFF;
  }

  // 按 GF(2^8) 逆元 + 仿射变换现场生成 S 盒，避免手抄 256 项常量
  function dianlingAesTables() {
    if (dlAesBoxes) return dlAesBoxes;
    var sbox = new Uint8Array(256);
    var inverse = new Uint8Array(256);
    var p = 1;
    var q = 1;
    do {
      p = (p ^ (p << 1) ^ ((p & 0x80) ? 0x1B : 0)) & 0xFF;
      q ^= q << 1; q ^= q << 2; q ^= q << 4; q &= 0xFF;
      if (q & 0x80) q ^= 0x09;
      sbox[p] = (q ^ dlRotl8(q, 1) ^ dlRotl8(q, 2) ^ dlRotl8(q, 3) ^ dlRotl8(q, 4)) ^ 0x63;
    } while (p !== 1);
    sbox[0] = 0x63;
    for (var i = 0; i < 256; i++) inverse[sbox[i] & 0xFF] = i;
    dlAesBoxes = { sbox: sbox, inverse: inverse };
    return dlAesBoxes;
  }

  function dianlingAesRoundKeys(key) {
    var sbox = dianlingAesTables().sbox;
    var w = new Uint8Array(176);
    w.set(key.slice(0, 16), 0);
    var rcon = 1;
    for (var i = 16; i < 176; i += 4) {
      var t0 = w[i - 4], t1 = w[i - 3], t2 = w[i - 2], t3 = w[i - 1];
      if (i % 16 === 0) {
        var head = t0;
        t0 = sbox[t1] ^ rcon;
        t1 = sbox[t2];
        t2 = sbox[t3];
        t3 = sbox[head];
        rcon = dlXtime(rcon);
      }
      w[i] = w[i - 16] ^ t0;
      w[i + 1] = w[i - 15] ^ t1;
      w[i + 2] = w[i - 14] ^ t2;
      w[i + 3] = w[i - 13] ^ t3;
    }
    return w;
  }

  function dianlingAesEncryptBlock(input, inAt, w, out, outAt) {
    var sbox = dianlingAesTables().sbox;
    var s = new Uint8Array(16);
    var i, round;
    for (i = 0; i < 16; i++) s[i] = input[inAt + i] ^ w[i];
    for (round = 1; round <= 10; round++) {
      for (i = 0; i < 16; i++) s[i] = sbox[s[i]];
      var t = s.slice(0);
      s[1] = t[5]; s[5] = t[9]; s[9] = t[13]; s[13] = t[1];
      s[2] = t[10]; s[6] = t[14]; s[10] = t[2]; s[14] = t[6];
      s[3] = t[15]; s[7] = t[3]; s[11] = t[7]; s[15] = t[11];
      if (round !== 10) {
        for (var c = 0; c < 4; c++) {
          var a0 = s[c * 4], a1 = s[c * 4 + 1], a2 = s[c * 4 + 2], a3 = s[c * 4 + 3];
          s[c * 4] = dlMul8(a0, 2) ^ dlMul8(a1, 3) ^ a2 ^ a3;
          s[c * 4 + 1] = a0 ^ dlMul8(a1, 2) ^ dlMul8(a2, 3) ^ a3;
          s[c * 4 + 2] = a0 ^ a1 ^ dlMul8(a2, 2) ^ dlMul8(a3, 3);
          s[c * 4 + 3] = dlMul8(a0, 3) ^ a1 ^ a2 ^ dlMul8(a3, 2);
        }
      }
      for (i = 0; i < 16; i++) s[i] ^= w[round * 16 + i];
    }
    for (i = 0; i < 16; i++) out[outAt + i] = s[i];
  }

  function dianlingAesDecryptBlock(input, inAt, w, out, outAt) {
    var inverse = dianlingAesTables().inverse;
    var s = new Uint8Array(16);
    var i, round;
    for (i = 0; i < 16; i++) s[i] = input[inAt + i] ^ w[160 + i];
    for (round = 9; round >= 1; round--) {
      var t = s.slice(0);
      s[1] = t[13]; s[5] = t[1]; s[9] = t[5]; s[13] = t[9];
      s[2] = t[10]; s[6] = t[14]; s[10] = t[2]; s[14] = t[6];
      s[3] = t[7]; s[7] = t[11]; s[11] = t[15]; s[15] = t[3];
      for (i = 0; i < 16; i++) s[i] = inverse[s[i]];
      for (i = 0; i < 16; i++) s[i] ^= w[round * 16 + i];
      for (var c = 0; c < 4; c++) {
        var a0 = s[c * 4], a1 = s[c * 4 + 1], a2 = s[c * 4 + 2], a3 = s[c * 4 + 3];
        s[c * 4] = dlMul8(a0, 14) ^ dlMul8(a1, 11) ^ dlMul8(a2, 13) ^ dlMul8(a3, 9);
        s[c * 4 + 1] = dlMul8(a0, 9) ^ dlMul8(a1, 14) ^ dlMul8(a2, 11) ^ dlMul8(a3, 13);
        s[c * 4 + 2] = dlMul8(a0, 13) ^ dlMul8(a1, 9) ^ dlMul8(a2, 14) ^ dlMul8(a3, 11);
        s[c * 4 + 3] = dlMul8(a0, 11) ^ dlMul8(a1, 13) ^ dlMul8(a2, 9) ^ dlMul8(a3, 14);
      }
    }
    var last = s.slice(0);
    s[1] = last[13]; s[5] = last[1]; s[9] = last[5]; s[13] = last[9];
    s[2] = last[10]; s[6] = last[14]; s[10] = last[2]; s[14] = last[6];
    s[3] = last[7]; s[7] = last[11]; s[11] = last[15]; s[15] = last[3];
    for (i = 0; i < 16; i++) out[outAt + i] = inverse[s[i]] ^ w[i];
  }

  // 原版 DianlingAdapter.crypt：加密时补 0 到 16 字节对齐，解密时要求密文按块对齐
  function dianlingCrypt(bytes, secret, encrypt) {
    if (!secret || secret.length !== DL_CIPHER_BYTES || !bytes || !bytes.length || bytes.length > 160) return null;
    var data = bytes;
    var i;
    if (encrypt) {
      var pad = (16 - (data.length & 15)) & 15;
      if (pad > 0) {
        var padded = new Uint8Array(data.length + pad);
        padded.set(data, 0);
        data = padded;
      }
    } else if ((data.length & 15) !== 0) {
      return null;
    }
    var w = dianlingAesRoundKeys(secret.slice(0, 16));
    var chain = secret.slice(16, 32);
    var out = new Uint8Array(data.length);
    var block = new Uint8Array(16);
    for (var at = 0; at < data.length; at += 16) {
      if (encrypt) {
        for (i = 0; i < 16; i++) block[i] = data[at + i] ^ chain[i];
        dianlingAesEncryptBlock(block, 0, w, out, at);
        chain = out.slice(at, at + 16);
      } else {
        dianlingAesDecryptBlock(data, at, w, block, 0);
        for (i = 0; i < 16; i++) out[at + i] = block[i] ^ chain[i];
        chain = data.slice(at, at + 16);
      }
    }
    return out;
  }

  // ---- secp256k1（原版内嵌 Secp256k1，曲线参数与点乘结果一致；桥里用 BigInt 实现）----
  var dlCurve = null;

  function dianlingCurve() {
    if (dlCurve) return dlCurve;
    if (typeof BigInt !== 'function') return null;
    try {
      var big = BigInt;
      dlCurve = {
        p: big('0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F'),
        n: big('0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141'),
        gx: big('0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798'),
        gy: big('0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8'),
        zero: big(0),
        one: big(1),
        two: big(2),
        three: big(3),
        seven: big(7)
      };
    } catch (e) {
      dlCurve = null;
    }
    return dlCurve;
  }

  function dlFromBig(bytes) {
    var text = '';
    for (var i = 0; i < bytes.length; i++) text += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    return BigInt('0x' + (text || '0'));
  }

  // 原版 Secp256k1.toFixed32：大端定长 32 字节
  function dlToFixed32(value) {
    var text = value.toString(16);
    while (text.length < 64) text = '0' + text;
    if (text.length > 64) text = text.slice(text.length - 64);
    var out = new Uint8Array(32);
    for (var i = 0; i < 32; i++) out[i] = parseInt(text.substr(i * 2, 2), 16);
    return out;
  }

  function dlMod(a, m) {
    var rest = a % m;
    return rest < 0 ? rest + m : rest;
  }

  // 模逆（扩展欧几里得）：WebView 的 BigInt 没有 modInverse
  function dlInverse(a, m) {
    var curve = dianlingCurve();
    // 不变式：low ≡ x0·a、high ≡ x1·a (mod m)，low 递降到 1 时 x0 就是逆元
    var low = dlMod(a, m);
    var high = m;
    var x0 = curve.one;
    var x1 = curve.zero;
    while (low > curve.one) {
      var q = high / low;
      var left = high - q * low;
      high = low;
      low = left;
      var step = x1 - q * x0;
      x1 = x0;
      x0 = step;
    }
    return dlMod(x0, m);
  }

  function dlPointDouble(point) {
    var curve = dianlingCurve();
    var p = curve.p;
    if (!point || point.y === curve.zero) return null;
    var slope = dlMod(curve.three * point.x * point.x * dlInverse(curve.two * point.y, p), p);
    var x = dlMod(slope * slope - curve.two * point.x, p);
    return { x: x, y: dlMod(slope * (point.x - x) - point.y, p) };
  }

  function dlPointAdd(a, b) {
    var curve = dianlingCurve();
    var p = curve.p;
    if (!a) return b;
    if (!b) return a;
    if (a.x === b.x) {
      if (dlMod(a.y + b.y, p) === curve.zero) return null;
      return dlPointDouble(a);
    }
    var slope = dlMod((b.y - a.y) * dlInverse(b.x - a.x, p), p);
    var x = dlMod(slope * slope - a.x - b.x, p);
    return { x: x, y: dlMod(slope * (a.x - x) - a.y, p) };
  }

  function dlPointMul(scalar, point) {
    var curve = dianlingCurve();
    var result = null;
    var addend = point;
    var k = scalar;
    while (k > curve.zero) {
      if (k % curve.two === curve.one) result = dlPointAdd(result, addend);
      addend = dlPointDouble(addend);
      k = k / curve.two;
    }
    return result;
  }

  // 原版 Secp256k1.isOnCurve / isValidPublicKey：64 字节 X||Y，且必须在曲线上
  function dianlingOnCurve(publicKey) {
    var curve = dianlingCurve();
    if (!curve || !publicKey || publicKey.length !== 64) return false;
    var x = dlFromBig(publicKey.slice(0, 32));
    var y = dlFromBig(publicKey.slice(32, 64));
    if (x >= curve.p || y >= curve.p) return false;
    return dlMod(y * y, curve.p) === dlMod(x * x * x + curve.seven, curve.p);
  }

  function dianlingRandom(bytes) {
    var seed = Date.now() & 0x7FFFFFFF;
    for (var i = 0; i < bytes.length; i++) {
      seed = (seed * 1103515245 + 12345) & 0x7FFFFFFF;
      bytes[i] = (Math.floor(Math.random() * 256) ^ ((seed >>> 16) & 0xFF)) & 0xFF;
    }
  }

  // 原版 Secp256k1.generateKeyPair(null)：随机私钥 + 公钥 X||Y
  function dianlingGenerateKeyPair() {
    var curve = dianlingCurve();
    if (!curve) return false;
    var key = new Uint8Array(32);
    for (var attempt = 0; attempt < 64; attempt++) {
      dianlingRandom(key);
      var scalar = dlFromBig(key);
      if (scalar <= curve.zero || scalar >= curve.n) continue;
      var point = dlPointMul(scalar, { x: curve.gx, y: curve.gy });
      if (!point) continue;
      var publicKey = new Uint8Array(64);
      publicKey.set(dlToFixed32(point.x), 0);
      publicKey.set(dlToFixed32(point.y), 32);
      dlState.privateKey = key;
      dlState.publicKey = publicKey;
      return true;
    }
    return false;
  }

  // 原版 Secp256k1.sharedSecret：取点乘结果的 X 坐标做 32 字节共享密钥
  function dianlingSharedSecret(peer) {
    var curve = dianlingCurve();
    if (!curve || !dlState.privateKey || !dianlingOnCurve(peer)) return null;
    var point = dlPointMul(dlFromBig(dlState.privateKey), {
      x: dlFromBig(peer.slice(0, 32)),
      y: dlFromBig(peer.slice(32, 64))
    });
    if (!point) return null;
    var secret = dlToFixed32(point.x);
    for (var i = 0; i < secret.length; i++) {
      if (secret[i] !== 0) return secret;
    }
    return null;
  }

  // 原版 nextRequest：未握手时发公钥（fn 0，明文），握手后发 fn 23（整帧加密）
  function buildDianlingPoll() {
    if (dlState.broken) return [];
    var now = Date.now();
    if (dlState.pending >= 0) {
      // 原版 REQUEST_TIMEOUT_MS：3 秒没回就放弃这一拍，下一拍重发
      if (now - dlState.sentAt < DL_REQUEST_TIMEOUT_MS) return [];
      dlState.pending = -1;
      dianlingSay(dlState.secret ? '电岭 · 实时读取超时' : '电岭 · 本地握手超时');
    }
    if (now < dlState.nextAt) return [];
    if (!dlState.secret && !dlState.privateKey && !dianlingGenerateKeyPair()) {
      dlState.broken = true;
      dianlingSay('电岭 · 加密会话初始化失败');
      return [];
    }
    dlState.serial = (dlState.serial + 1) & 0xFFFF;
    var fn = dlState.secret ? 23 : 0;
    var frame = dianlingFrame(fn, fn === 0 ? dlState.publicKey : new Uint8Array(0), dlState.serial, false);
    if (fn !== 0) {
      frame = dianlingCrypt(frame, dlState.secret, true);
      if (!frame) return [];
    }
    dlState.pending = fn;
    dlState.sentAt = now;
    dlState.nextAt = 0;
    dianlingSay(fn === 0 ? '电岭 · 正在握手' : '电岭 · 读取实时数据');
    return [frame];
  }

  // 帧同步：握手阶段收明文（magic 5A A5），握手后按 16 字节块先解密再验帧头与和校验
  function extractDianling(buffer) {
    var items = [];
    var offset = 0;
    // 原版 onBytes 在没发出请求时直接丢包
    if (dlState.pending < 0) return { items: items, rest: new Uint8Array(0) };
    if (!dlState.secret) {
      while (buffer.length - offset >= 13) {
        if (!(u8(buffer, offset) === 0x5A && u8(buffer, offset + 1) === 0xA5 &&
              u8(buffer, offset + 2) === 0x00 && u8(buffer, offset + 3) === 0x40)) {
          offset += 1;
          continue;
        }
        var total = u16le(buffer, offset + 11) + 15;
        if (total > 160) { offset += 1; continue; }
        if (buffer.length - offset < total) break;
        var plain = buffer.slice(offset, offset + total);
        if (dianlingSum16(plain, 0, total - 2) !== u16le(plain, total - 2)) { offset += 1; continue; }
        items.push({ secure: false, bytes: plain });
        offset += total;
      }
      return { items: items, rest: buffer.slice(offset) };
    }
    while (buffer.length - offset >= 16) {
      var avail = buffer.length - offset;
      var chunk = buffer.slice(offset, offset + (avail - (avail & 15)));
      var opened = dianlingCrypt(chunk, dlState.secret, false);
      if (!opened || opened.length < 15 ||
          !(u8(opened, 0) === 0x5A && u8(opened, 1) === 0xA5 && u8(opened, 2) === 0x00 && u8(opened, 3) === 0x40)) {
        offset += 16;
        continue;
      }
      var length = u16le(opened, 11) + 15;
      if (length > 160) { offset += 16; continue; }
      var need = Math.floor((length + 15) / 16) * 16;
      if (chunk.length < need) break;
      var frame = opened.slice(0, length);
      if (dianlingSum16(frame, 0, length - 2) !== u16le(frame, length - 2)) { offset += 16; continue; }
      items.push({ secure: true, bytes: frame });
      offset += need;
    }
    return { items: items, rest: buffer.slice(offset) };
  }

  // 原版 handleFrame：功能码/序号不一致即丢；握手回包算共享密钥，业务回包按 decode 出数
  function parseDianling(item) {
    if (!item || !item.bytes) return null;
    var frame = item.bytes;
    if (dlState.pending < 0) return null;
    var fn = u8(frame, 4);
    if (fn !== dlState.pending) return null;
    if (u16le(frame, 5) !== dlState.serial || u16le(frame, 7) !== 1 || u16le(frame, 9) !== 1) {
      dlState.pending = -1;
      dianlingSay('电岭 · 回复序号不匹配');
      return null;
    }
    var content = frame.slice(13, frame.length - 2);
    if (fn === 0) {
      var secret = dianlingSharedSecret(content);
      dlState.pending = -1;
      dlState.privateKey = null;
      dlState.publicKey = null;
      if (!secret) {
        dianlingSay('电岭 · 握手公钥无效');
        return null;
      }
      dlState.secret = secret;
      dlState.nextAt = 0;
      dianlingSay('电岭 · 握手成功');
      return {};
    }
    var metrics = dianlingDecode(content, dlState.reverse);
    dlState.pending = -1;
    if (!metrics) {
      dianlingSay('电岭 · 实时数据布局或范围异常');
      return null;
    }
    dlState.nextAt = Date.now() + DL_READ_GAP_MS;
    dianlingSay('电岭 DL · 只读');
    return metrics;
  }

  // 原版 DianlingAdapter.decode：容量/剩余、SOC、电流、单体、温度，宽布局（32 字节前缀）另有名字与循环
  function dianlingDecode(content, reverse) {
    var length = content.length;
    if (length < 46 || length > 145) return null;
    // 原版：≥78 字节时首位可打印且前 32 字节都是可打印/0，就当作带 ASCII 名字的宽布局
    var named = length >= 78 && u8(content, 0) >= 32 && u8(content, 0) <= 126;
    var n;
    if (named) {
      for (n = 0; n < 32; n++) {
        var code = u8(content, n);
        if (code !== 0 && (code < 32 || code > 126)) { named = false; break; }
      }
    }
    var wide = length >= 142 || named;
    var base = wide ? 32 : 0;
    var dataAt = wide ? 78 : 46;
    if (length < dataAt) return null;

    var cellCount = u8(content, base + 1);
    var tempCount = u8(content, base + 20);
    if (cellCount < 1 || cellCount > 32 || length < cellCount * 2 + dataAt) return null;
    if (tempCount > 9) tempCount = 9;

    var voltage = u16le(content, base + 10) / 10;
    if (!(voltage > 0 && voltage <= 650)) return null;
    var current = i16le(content, base + 12) / 10;
    if (!reverse) current = -current;
    if (Math.abs(current) < 1e-9) current = 0;

    var capacity = dianlingCapacity(u32le(content, base + 2));
    var remaining = dianlingCapacity(u32le(content, base + 6));

    var soc = u16le(content, base + 18);
    if (soc > 100) {
      if (capacity <= 0) return null;
      soc = clamp(Math.round(remaining * 100 / capacity), 0, 100);
    }
    // 原版 PackCapacity.rated(界面额定, 0)：帧内容量为 0 时用界面额定值兜底
    var rated = st.ratedAh > 1 && st.ratedAh <= 2000 ? st.ratedAh : 0;
    if (!(capacity > 0) && rated > 0) {
      if (!(remaining > 0)) remaining = soc * rated / 100;
      capacity = rated;
    }

    var cells = [];
    for (n = 0; n < cellCount; n++) {
      var raw = u16le(content, dataAt + n * 2);
      if (raw === 0 || raw === 0xFFFF) continue;
      var mv = raw > 10000 ? Math.round(raw / 13.4) : raw;
      if (mv >= 500 && mv <= 6000) cells.push(round(mv / 1000, 3));
    }
    // 原版 MeterInfo.completeCells：所有槽都落在 0.5~5.5V 才整体出数
    var complete = cells.length === cellCount;
    var metrics = {
      voltageV: round(voltage, 2),
      currentA: round(current, 2),
      socPct: soc,
      capacityAh: round(capacity, 2),
      remainingAh: round(remaining, 2),
      protectionBits: '0',
      cells: complete ? cells : [],
      cellCount: complete ? cells.length : 0,
      cellDeltaV: complete && cells.length > 1 ? round(Math.max.apply(null, cells) - Math.min.apply(null, cells), 3) : null
    };

    var temps = [];
    var valid = [];
    var hottest = null;
    for (n = 0; n < tempCount; n++) {
      var cell = content[base + 21 + n];
      var temp = cell > 127 ? cell - 256 : cell;
      var ok = temp >= -50 && temp <= 120;
      temps.push(ok ? temp : null);
      valid.push(ok);
      if (ok && (hottest === null || temp > hottest)) hottest = temp;
    }
    metrics.temperaturesC = temps;
    metrics.temperatureValid = valid;
    metrics.batteryC = hottest;

    if (wide) {
      var cycles = u32le(content, 74);
      if (cycles !== 0xFFFFFFFF && cycles <= 100000) metrics.cycles = cycles;
    }
    return metrics;
  }

  // 原版 decode 的容量换算：0xFFFFFFFF 视为空，超出 0~2000Ah 一律按 0
  function dianlingCapacity(raw) {
    var value = raw === 0xFFFFFFFF ? 0 : raw / 10;
    if (value < 0 || value > 2000) value = 0;
    return value;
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
    // 静止死区：人站着时 GPS 速度会在 0~1 km/h 抖动，低于 2.5 km/h 一律按 0 显示
    if (speedFilter.ema < 2.5) speedFilter.ema = 0;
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
      case 'ble_scan_started':
        // 流式扫描开始：清空上一轮结果，供页面渲染扫描弹层
        st.scan = { active: true, devices: [] };
        deliver(ev);
        break;
      case 'ble_scan_result':
        if (!st.scan) st.scan = { active: true, devices: [] };
        var scanId = String(data.id || '');
        if (scanId) {
          var scanSeen = false;
          for (var si = 0; si < st.scan.devices.length; si++) {
            if (st.scan.devices[si].id === scanId) {
              st.scan.devices[si] = { id: scanId, name: String(data.name || ''), rssi: Number(data.rssi) || 0 };
              scanSeen = true;
              break;
            }
          }
          if (!scanSeen) st.scan.devices.push({ id: scanId, name: String(data.name || ''), rssi: Number(data.rssi) || 0 });
        }
        deliver(ev);
        break;
      case 'ble_scan_done':
        if (!st.scan) st.scan = { active: false, devices: [] };
        st.scan.active = false;
        st.scan.count = st.scan.devices.length;
        deliver(ev);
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
