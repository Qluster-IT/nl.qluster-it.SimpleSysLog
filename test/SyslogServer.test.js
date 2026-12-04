'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const dgram = require('node:dgram');
const { once } = require('node:events');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const net = require('node:net');
const test = require('node:test');
const vm = require('node:vm');
const Syslog = require('../lib/simple-syslog-server');

test('Syslog Server settings expose the allowed port range and default', () => {
  const manifest = require('../drivers/syslogserver/driver.compose.json');
  const port = manifest.settings.find(setting => setting.id === 'port');
  assert.deepEqual([port.min, port.max, port.value, port.step], [1024, 65535, 1514, 1]);
});

test('Syslog Server loads without the debug package', () => {
  const script = `
    const Module = require('node:module');
    const load = Module._load;
    Module._load = function(request, ...args) {
      if (request === 'debug') throw new Error('debug must not be required');
      return load.call(this, request, ...args);
    };
    const server = require(${JSON.stringify(require.resolve('../lib/simple-syslog-server'))});
    for (const transport of ['UDP', 'TCP']) server(transport).server.close();
  `;
  const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

for (const transport of ['UDP', 'TCP']) {
  test(`real Syslog Server loads and receives ${transport} messages`, { timeout: 5000 }, async t => {
    const server = Syslog(transport);
    await server.listen({ host: '127.0.0.1', port: 0 });
    t.after(() => server.close());
    const received = once(server.server, 'msg');
    const message = '<134>1 2026-12-04T10:00:00Z intercom Fasttel - - [meta sequenceId="1"] Doorbell\n';
    const port = server.server.address().port;
    if (transport === 'UDP') {
      const client = dgram.createSocket('udp4');
      t.after(() => client.close());
      await new Promise((resolve, reject) =>
        client.send(message, port, '127.0.0.1', error => error ? reject(error) : resolve()));
    } else {
      const client = net.createConnection({ host: '127.0.0.1', port });
      t.after(() => client.destroy());
      await once(client, 'connect');
      client.end(message);
    }
    const [entry] = await received;
    assert.equal(entry.msg.trim(), 'Doorbell');
    assert.equal(entry.hostname, 'intercom');
    assert.equal(entry.tag, 'Fasttel');
    assert.equal(entry.facilityCode, 16);
    assert.equal(entry.severityCode, 6);
  });
}

test('server device initializes and accepts protocol, port and appName settings', { timeout: 5000 }, async t => {
  const file = require.resolve('../drivers/syslogserver/device');
  const deviceRequire = createRequire(file);
  const deviceModule = { exports: {} };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    require: name => name === 'homey' ? { Device: class {} } : deviceRequire(name),
    module: deviceModule,
    console: { log() {}, warn() {}, error() {} }
  }, { filename: file });
  const device = new deviceModule.exports();
  let settings = { transport: 'tcp', port: 0, appName: 'Server', log_syslogs: true };
  device.getSettings = () => settings;
  device.homey = { app: { Loggers: [] } };
  t.after(() => device.server.close());
  await device.onInit();
  const initialPort = device.server.server.address().port;
  for (const changes of [
    { transport: 'udp', port: initialPort },
    { appName: 'Intercom' }
  ]) {
    const newSettings = { ...settings, ...changes };
    await device.onSettings({ oldSettings: settings, newSettings, changedKeys: Object.keys(changes) });
    assert.equal(device.listening, true);
    assert.equal(device.settings.appName, newSettings.appName);
    assert.equal(device.server.server instanceof dgram.Socket, newSettings.transport === 'udp');
    if (newSettings.port) assert.equal(device.server.server.address().port, newSettings.port);
    settings = newSettings;
  }
});

test('server port setting rejects privileged and invalid ports without restarting', async () => {
  const file = require.resolve('../drivers/syslogserver/device');
  const deviceRequire = createRequire(file);
  const deviceModule = { exports: {} };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    require: name => name === 'homey' ? { Device: class {} } : deviceRequire(name),
    module: deviceModule
  }, { filename: file });
  const device = new deviceModule.exports();
  device.homey = { __: key => key };
  const starts = [];
  device.startSysLogServer = async settings => starts.push(settings);
  const oldSettings = { port: 514, appName: 'old' };
  for (const port of [0, 1, 514, 1023, 65536, 1024.5, '1514', null]) {
    await assert.rejects(device.onSettings({
      oldSettings, newSettings: { ...oldSettings, port }, changedKeys: ['port']
    }), /errors\.syslogServerPort/);
  }
  assert.equal(starts.length, 0);
  for (const port of [1024, 1514, 65535]) {
    await device.onSettings({ oldSettings, newSettings: { ...oldSettings, port }, changedKeys: ['port'] });
  }
  await device.onSettings({
    oldSettings, newSettings: { ...oldSettings, appName: 'new' }, changedKeys: ['appName']
  });
  assert.deepEqual(starts.map(settings => settings.port), [1024, 1514, 65535, 514]);
});
