/*
    Description: Unit tests for backupFile.js and buildJobDoc (deviceIngest.js)
    Run: npm test   (or: node test/backupFile.test.js)
    Expected payloads come from the firmware's host test
    (i52_firmware test/host/test_backup_format.cpp, rebuild() checks).
*/

const assert = require('node:assert/strict');
const { isBackupFile, checkBackupFile, unpackBackupFile } = require('../backupFile');
const { buildJobDoc } = require('../deviceIngest');

let failures = 0;
function test(name, fn) {
    try {
        fn();
        console.log('ok   ' + name);
    } catch (e) {
        failures++;
        console.log('FAIL ' + name);
        console.log(e.message);
    }
}

// Unpacks a file given as text, as the API receives it, and serializes each payload
function unpackText(text) {
    const body = JSON.parse(text);
    assert.equal(checkBackupFile(body), null);
    return unpackBackupFile(body).map((p) => JSON.stringify(p));
}

/////////////////////////////////////////////////////////////
// Unpacking, against the firmware's rebuild()
/////////////////////////////////////////////////////////////
test('one entry: o back to ts, id first, backup last (firmware test line 207)', () => {
    const out = unpackText('{"id":"39c18","hw":204,"fw":113,"ts":1794418200,"bkpCnt":1,"v":{"0":{"v":{"rssi":[{"rs":-31,"o":0}]}}}}');
    assert.deepEqual(out, ['{"id":"39c18","v":{"rssi":[{"rs":-31,"ts":1794418200}]},"backup":true}']);
});

test('entry with a non-reading key and empty v (firmware test line 247)', () => {
    const out = unpackText('{"id":"39c18","hw":204,"fw":113,"ts":1794418133,"bkpCnt":2,"v":{"0":{"v":{"rssi":[{"rs":-20,"o":0}]}},"501":{"rst":1,"v":{}}}}');
    assert.equal(out[1], '{"id":"39c18","rst":1,"v":{},"backup":true}');
});

test('merged entry with several sensors (firmware test line 267)', () => {
    const out = unpackText('{"id":"39c18","hw":204,"fw":113,"ts":1794418133,"bkpCnt":1,"v":{"0":{"v":{"rssi":[{"rs":-20,"o":0},{"rs":-21,"o":0}],"tprh0":[{"t":70,"h":40,"o":7}]}}}}');
    assert.deepEqual(out, ['{"id":"39c18","v":{"rssi":[{"rs":-20,"ts":1794418133},{"rs":-21,"ts":1794418133}],"tprh0":[{"t":70,"h":40,"ts":1794418140}]},"backup":true}']);
});

test('ts takes the position of o inside a reading', () => {
    const out = unpackText('{"id":"39c18","ts":1000,"bkpCnt":1,"v":{"0":{"v":{"tprh0":[{"t":74,"o":5,"h":18}]}}}}');
    assert.equal(out[0], '{"id":"39c18","v":{"tprh0":[{"t":74,"ts":1005,"h":18}]},"backup":true}');
});

test('entry keys in payload order (hw, fw, rst, cfg, v)', () => {
    const out = unpackText('{"id":"39c18","ts":1000,"bkpCnt":1,"v":{"0":{"rst":1,"pn":"PLUS","hw":106,"fw":120,"v":{"rssi":[{"rs":-50,"o":0}]},"cfg":{"id":"a1b2c","ts":990,"stat":1}}}}');
    assert.equal(out[0], '{"id":"39c18","rst":1,"pn":"PLUS","hw":106,"fw":120,"v":{"rssi":[{"rs":-50,"ts":1000}]},"cfg":{"id":"a1b2c","ts":990,"stat":1},"backup":true}');
});

test('out-of-order and negative offsets come out oldest first', () => {
    const out = unpackText('{"id":"39c18","ts":1000,"bkpCnt":4,"v":{"0":{"v":{"a":[{"x":1,"o":0}]}},"300":{"v":{"a":[{"x":2,"o":300}]}},"150":{"v":{"a":[{"x":3,"o":150}]}},"-12":{"v":{"a":[{"x":4,"o":-12}]}}}}');
    assert.deepEqual(out.map((p) => JSON.parse(p).v.a[0].ts), [988, 1000, 1150, 1300]);
});

test('readings without o and non-array values are copied as they are', () => {
    const out = unpackText('{"id":"39c18","ts":1000,"bkpCnt":1,"v":{"0":{"v":{"a":[{"x":1},5,{"x":2,"o":1}],"b":7}}}}');
    assert.equal(out[0], '{"id":"39c18","v":{"a":[{"x":1},5,{"x":2,"ts":1001}],"b":7},"backup":true}');
});

test('the file is not changed by unpacking', () => {
    const body = JSON.parse('{"id":"39c18","ts":1000,"bkpCnt":1,"v":{"0":{"v":{"a":[{"x":1,"o":3}]}}}}');
    const before = JSON.stringify(body);
    unpackBackupFile(body);
    assert.equal(JSON.stringify(body), before);
});

test('re-serializing an out-of-order file changes its bytes (why the CRC uses the raw body)', () => {
    const text = '{"id":"39c18","ts":1000,"bkpCnt":2,"v":{"300":{"v":{}},"150":{"v":{}}}}';
    assert.notEqual(JSON.stringify(JSON.parse(text)), text);
});

/////////////////////////////////////////////////////////////
// Detection
/////////////////////////////////////////////////////////////
test('isBackupFile: backup file', () => {
    assert.equal(isBackupFile({ id: '39c18', ts: 1000, bkpCnt: 1, v: { '0': {} } }), true);
});

test('isBackupFile: live payloads, with and without bkpCnt', () => {
    assert.equal(isBackupFile({ id: '39c18', bkpCnt: 3, v: { rssi: [{ rs: -30, ts: 1000 }] } }), false);
    assert.equal(isBackupFile({ id: '39c18', v: { rssi: [{ rs: -30, ts: 1000 }] }, ctrl: [{ id: 'a1b2c', ts: 1000, stat: 1 }] }), false);
});

test('isBackupFile: not a number, not an object', () => {
    assert.equal(isBackupFile({ id: '39c18', ts: '1000', v: {} }), false);
    assert.equal(isBackupFile(null), false);
    assert.equal(isBackupFile('text'), false);
    assert.equal(isBackupFile([]), false);
});

/////////////////////////////////////////////////////////////
// Checks
/////////////////////////////////////////////////////////////
const valid = () => ({ id: '39c18', ts: 1000, bkpCnt: 1, v: { '0': { v: { a: [{ x: 1, o: 0 }] } } } });

test('checkBackupFile: valid file', () => {
    assert.equal(checkBackupFile(valid()), null);
});

test('checkBackupFile: each error', () => {
    const cases = [
        [(b) => { delete b.id; }, /missing id/],
        [(b) => { b.ts = 1000.5; }, /ts is not an integer/],
        [(b) => { b.v = []; }, /v is not an object/],
        [(b) => { b.v.abc = {}; }, /"abc" is not an integer/],
        [(b) => { b.v['5'] = [1]; }, /entry "5" is not an object/],
        [(b) => { b.v['0'].v = []; }, /has a v that is not an object/],
        [(b) => { delete b.v['0'].v; }, /has no v/],
        [(b) => { b.v['0'].ctrl = { id: 'a1b2c', ts: 1000, stat: 1 }; }, /ctrl that is not an array/],
        [(b) => { b.v['0'].v.a[0].o = 1.5; }, /o is not an integer/],
    ];
    for (const [change, message] of cases) {
        const body = valid();
        change(body);
        assert.match(String(checkBackupFile(body)), message);
    }
});

/////////////////////////////////////////////////////////////
// Job document
/////////////////////////////////////////////////////////////
test('buildJobDoc: same fields as the route built before', () => {
    const now = new Date('2026-12-15T22:00:00Z');
    const body = { id: '39c18', hw: 106, fw: 120, pn: 'PLUS', cfg: { a: 1 }, s: [1], v: { a: [] } };
    const doc = buildJobDoc('guid-39c18', body, now, '123');
    assert.deepEqual(Object.keys(doc), ['guid', 'hw', 'fw', 'pn', 'd', 'cfg', 's', 'v', 'body', 'length', 'now']);
    assert.equal(doc.guid, 'guid-39c18');
    assert.equal(doc.hw, 106);
    assert.equal(doc.d.getTime(), now.getTime());
    assert.equal(doc.body, body);
    assert.equal(doc.length, '123');
    assert.equal(doc.now, now);
});

test('buildJobDoc: backup adds backup: true, otherwise no backup key', () => {
    const now = new Date();
    assert.equal(buildJobDoc('g', { v: {} }, now, undefined, true).backup, true);
    assert.equal('backup' in buildJobDoc('g', { v: {} }, now, '10'), false);
});

if (failures) {
    console.log('\n' + failures + ' test(s) failed');
    process.exit(1);
}
console.log('\nAll tests passed');
