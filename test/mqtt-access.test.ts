// The broker access from the environment (mqtt-access.ts): the same test in victron-model,
// shelly-model and ddsr-tasmota-bridge.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, incoming, mqttAccessFromEnv, outgoing, topicPrefix } from '../src/runtime/mqtt-access.ts';

const defaults = { url: 'mqtt://broker:1883', clientId: 'bridge-1' };
const dir = mkdtempSync(join(tmpdir(), 'mqtt-access-'));
const file = (name: string, content: string) => {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
};

test('without settings: as before, anonymous, no TLS, no prefix', () => {
  const access = mqttAccessFromEnv({}, defaults);
  assert.equal(access.url, 'mqtt://broker:1883');
  assert.deepEqual(access.options, { clientId: 'bridge-1' });
  assert.equal(access.prefix, '');
  assert.equal(describe(access), 'mqtt://broker:1883 (anonymous)');
});

test('empty values count as unset', () => {
  const access = mqttAccessFromEnv({ MQTT_URL: '', MQTT_CLIENT_ID: '', MQTT_TOPIC_PREFIX: '', MQTT_CA_FILE: '', MQTT_PASSWORD: '' }, defaults);
  assert.equal(access.url, 'mqtt://broker:1883');
  assert.deepEqual(access.options, { clientId: 'bridge-1' });
});

test('client certificate as the portal hands it over', () => {
  const access = mqttAccessFromEnv({
    MQTT_URL: 'mqtts://app-mosquitto:8883',
    MQTT_CA_FILE: file('mqtt-authority', 'CA'),
    MQTT_CERT_FILE: file('mqtt-certificate', 'CERT'),
    MQTT_KEY_FILE: file('mqtt-key', 'KEY'),
    MQTT_CLIENT_ID: 'app-shelly',
    MQTT_TOPIC_PREFIX: 'mqtt-proxy/zuhause',
  }, defaults);
  assert.equal(access.options.clientId, 'app-shelly');
  assert.equal(String(access.options.ca), 'CA');
  assert.equal(String(access.options.cert), 'CERT');
  assert.equal(String(access.options.key), 'KEY');
  assert.equal(access.options.rejectUnauthorized, true);
  assert.equal(access.prefix, 'mqtt-proxy/zuhause/');
  assert.equal(describe(access), 'mqtts://app-mosquitto:8883 (client certificate, topics below mqtt-proxy/zuhause/)');
});

test('user and password: from a file, trimmed, never in the description', () => {
  const access = mqttAccessFromEnv({ MQTT_URL: 'mqtts://b:8883', MQTT_USERNAME: 'proxy', MQTT_PASSWORD_FILE: file('pw', 'geheim\n') }, defaults);
  assert.equal(access.options.username, 'proxy');
  assert.equal(access.options.password, 'geheim');
  assert.equal(describe(access), 'mqtts://b:8883 (user proxy, password)');
  assert.ok(!describe(mqttAccessFromEnv({ MQTT_URL: 'mqtt://u:geheim@b:1883' }, defaults)).includes('geheim'));
});

test('TLS files with an address in the clear are refused', () => {
  assert.throws(() => mqttAccessFromEnv({ MQTT_URL: 'mqtt://b:1883', MQTT_CA_FILE: file('ca', 'CA') }, defaults), /not TLS/);
});

test('certificate and key go together', () => {
  assert.throws(() => mqttAccessFromEnv({ MQTT_URL: 'mqtts://b:8883', MQTT_CERT_FILE: file('c', 'C') }, defaults), /go together/);
});

test('a missing file names the setting, not a content', () => {
  assert.throws(() => mqttAccessFromEnv({ MQTT_URL: 'mqtts://b:8883', MQTT_CA_FILE: join(dir, 'missing') }, defaults), /MQTT_CA_FILE: cannot read .*ENOENT/);
});

test('topic prefix: normalised, invalid ones refused', () => {
  assert.equal(topicPrefix('/a/b/'), 'a/b/');
  assert.equal(topicPrefix('a/b//'), 'a/b/');
  for (const bad of ['a/+/b', 'a/#', '$SYS', 'a//b', 'a/\u0001', 'x'.repeat(300)]) {
    assert.throws(() => topicPrefix(bad), /not a valid topic prefix/, bad);
  }
});

test('topics on the broker and back', () => {
  assert.equal(outgoing('p/x/', 'N/+/system/0/Serial'), 'p/x/N/+/system/0/Serial');
  assert.equal(incoming('p/x/', 'p/x/shellies/a/relay/0'), 'shellies/a/relay/0');
  assert.equal(incoming('p/x/', 'shellies/a/relay/0'), undefined);
  assert.equal(incoming('', 'shellies/a'), 'shellies/a');
  assert.equal(outgoing('', 'cmnd/t/POWER1'), 'cmnd/t/POWER1');
});
