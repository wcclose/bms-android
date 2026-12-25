/* 蚂蚁（ANT）协议自测：v2 段式报文 + 老版 140 字节报文 */
const fs = require('fs');
const vm = require('vm');
const path = require('path').join(__dirname, '..', 'app', 'src', 'main', 'assets', 'web', 'native-bridge.js');
const source = fs.readFileSync(path, 'utf8');

const events = [];
const messages = [];
const sandbox = { console, setTimeout, setInterval, clearTimeout, clearInterval };
sandbox.window = {
  __BMS_ANDROID__: { version: '1.0.7', prefs: {} },
  AndroidHost: { post: (raw) => messages.push(JSON.parse(raw)) }
};
vm.createContext(sandbox);
vm.runInContext(source, sandbox, { filename: 'native-bridge.js' });
sandbox.window.onBmsNativeEvent = (raw) => events.push(JSON.parse(raw));
const emit = (type, data) => sandbox.window.__bmsAndroidEvent(JSON.stringify({ type, data }));

function lastSnapshot() {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type === 'snapshot') return events[i].data;
  }
  return null;
}
let passed = 0, failed = 0;
function check(label, actual, expected, tol) {
  const ok = tol == null ? actual === expected : Math.abs(Number(actual) - Number(expected)) <= tol;
  if (ok) { passed++; console.log(`  ok   ${label} = ${actual}`); }
  else { failed++; console.log(`  FAIL ${label} = ${actual} (期望 ${expected})`); }
}
function crc(b) {
  let c = 0xffff;
  for (const x of b) { c ^= x; for (let i = 0; i < 8; i++) { if (c & 1) c = (c >>> 1) ^ 0xa001; else c >>>= 1; } }
  return c & 0xffff;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- 构造蚂蚁 v2 实时状态报文（载荷 134 字节）
function buildAntV2() {
  const cells = 16, temps = 2;
  const payload = new Uint8Array(134);
  payload[2] = cells;
  payload[3] = temps;
  const tempAt = 28 + cells * 2;
  const statAt = tempAt + temps * 2;
  let sum = 0;
  for (let i = 0; i < cells; i++) {
    const mv = 3300 + (i % 3) * 3; // 3.300V / 3.303V / 3.306V
    payload[28 + i * 2] = mv & 0xff;
    payload[28 + i * 2 + 1] = (mv >> 8) & 0x1f;
    sum += mv / 1000;
  }
  payload[tempAt] = 25; payload[tempAt + 1] = 0;
  payload[tempAt + 2] = 26; payload[tempAt + 3] = 0;
  const u16 = (at, v) => { payload[at] = v & 0xff; payload[at + 1] = (v >> 8) & 0xff; };
  const u32 = (at, v) => { u16(at, v & 0xffff); u16(at + 2, (v >>> 16) & 0xffff); };
  u16(statAt, 30);                          // MOS 温度 30℃
  u16(statAt + 4, Math.round(sum * 100));   // 总压
  u16(statAt + 6, (-200) & 0xffff);         // 放电 20.0A（单位 0.1A）
  u16(statAt + 8, 85);                      // SOC 85%
  u16(statAt + 10, 98);                     // SOH 98%
  payload[statAt + 12] = 1;                 // 放电 MOS
  payload[statAt + 13] = 1;                 // 充电 MOS
  payload[statAt + 14] = 0;                 // 均衡
  u32(statAt + 16, 26000000);               // 容量 26.0Ah
  u32(statAt + 20, 22000000);               // 剩余 22.0Ah
  // 段封装
  const frame = Buffer.concat([
    Buffer.from([0x7e, 0xa1, 0x11, 0x00, 0x00, payload.length]),
    Buffer.from(payload),
    (() => { const c = crc(Buffer.concat([Buffer.from([0xa1, 0x11, 0x00, 0x00, payload.length]), Buffer.from(payload)])); return Buffer.from([c & 0xff, (c >> 8) & 0xff]); })(),
    Buffer.from([0xaa, 0x55])
  ]);
  return frame;
}

// ---- 构造蚂蚁老版报文（140 字节）
function buildAntLegacy() {
  const f = new Uint8Array(140);
  f[0] = 0xaa; f[1] = 0x55;
  const cells = 16;
  let sum = 0;
  for (let i = 0; i < cells; i++) {
    const mv = 3300 + i;
    f[6 + i * 2] = (mv >> 8) & 0xff;
    f[6 + i * 2 + 1] = mv & 0xff;
    sum += mv / 1000;
  }
  const u16be = (at, v) => { f[at] = (v >> 8) & 0xff; f[at + 1] = v & 0xff; };
  u16be(4, Math.round(sum * 10));
  f[70] = 0; f[71] = 0; f[72] = 0x00; f[73] = 0xc8;  // 电流 +20.0A（单位 0.1A）
  f[74] = 84;
  const u32be = (at, v) => { f[at] = (v >>> 24) & 0xff; f[at + 1] = (v >>> 16) & 0xff; f[at + 2] = (v >>> 8) & 0xff; f[at + 3] = v & 0xff; };
  u32be(75, 22000000);
  u32be(79, 26000000);
  f[91] = 0; f[92] = 30;    // MOS 温度
  f[93] = 0; f[94] = 26;    // 极柱温度
  f[95] = 0; f[96] = 25;
  f[97] = 0; f[98] = 27;
  f[103] = 1; f[104] = 1; f[105] = 0;
  f[123] = cells;
  let s = 0;
  for (let i = 4; i < 138; i++) s += f[i];
  f[138] = (s >> 8) & 0xff; f[139] = s & 0xff;
  return f;
}

(async () => {
  console.log('蚂蚁 ANT v2');
  emit('ble_state', { state: 'ready', message: '' });
  emit('ble_pick', { id: 'DEV-ANT', name: 'ANT@BLE24AAUB-7117' });
  await sleep(300);
  const connect = messages.filter((m) => m.action === 'ble_connect').length;
  check('连接时自动识别为蚂蚁协议', connect > 0, true);
  emit('ble_ready', { services: [{ service: '0000FFE0-0000-1000-8000-00805F9B34FB', characteristic: '0000FFE1-0000-1000-8000-00805F9B34FB', write: true, notify: true }] });
  await sleep(1200);
  const writes = messages.filter((m) => m.action === 'ble_write');
  check('已下发蚂蚁 v2 请求帧', writes.length > 0 && writes[0].payload.hex === '7EA1010000F55862AA55', true);
  emit('ble_data', { hex: buildAntV2().toString('hex') });
  await sleep(200);
  let snap = lastSnapshot();
  const b = snap && snap.bms ? snap.bms : {};
  check('connected', b.connected, true);
  check('vendor', b.vendor, 'ANT');
  check('voltageV', b.voltageV, 52.8, 0.1);
  check('currentA', b.currentA, -20, 0.05);
  check('socPct', b.socPct, 85);
  check('sohPct', b.sohPct, 98);
  check('cellCount', b.cellCount, 16);
  check('capacityAh', b.capacityAh, 26, 0.01);
  check('remainingAh', b.remainingAh, 22, 0.01);
  check('batteryC', b.batteryC, 26);
  check('mosC', b.mosC, 30);
  check('chargeMosState', b.chargeMosState, true);
  check('cellDeltaV', b.cellDeltaV, 0.006, 0.001);

  console.log('蚂蚁 ANT 老版回退');
  emit('ble_disconnect', {});
  await sleep(100);
  emit('ble_state', { state: 'ready', message: '' });
  emit('ble_ready', { services: [{ service: '0000FFE0-0000-1000-8000-00805F9B34FB', characteristic: '0000FFE1-0000-1000-8000-00805F9B34FB', write: true, notify: true }] });
  await sleep(3600); // 等 v2 超时切到兼容长度
  await sleep(3200); // 再超时切老版
  emit('ble_data', { hex: Buffer.from(buildAntLegacy()).toString('hex') });
  await sleep(200);
  snap = lastSnapshot();
  const b2 = snap && snap.bms ? snap.bms : {};
  check('老版 voltageV', b2.voltageV, 52.9, 0.1);
  check('老版 currentA', b2.currentA, 20, 0.05);
  check('老版 socPct', b2.socPct, 84);
  check('老版 cellCount', b2.cellCount, 16);
  check('老版 capacityAh', b2.capacityAh, 26, 0.01);

  console.log(`\n通过 ${passed} 项，失败 ${failed} 项`);
  process.exit(failed ? 1 : 0);
})();
