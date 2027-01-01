/**
 * Victron runtime: follows a Victron installation on the MQTT broker of its
 * GX device (Venus OS), keeps one EObject per Venus OS service and serves
 * them over a small read-only HTTP API.
 *
 *   GET  /devices          all devices with their current state
 *   GET  /devices/<name>   one device
 *
 * <name> is the device id (<service>-<instance>, e.g. battery-1), the custom
 * name or the product name.
 *
 * Read only: the runtime never writes to Venus OS. It publishes only
 * R/<portalId>/keepalive, which asks Venus OS to keep publishing values.
 *
 * Environment:
 *   MQTT_URL           Venus OS broker        (default mqtt://192.168.60.192:1883)
 *   MQTT_TOPIC_PREFIX, MQTT_CA_FILE, MQTT_CERT_FILE, MQTT_KEY_FILE, MQTT_USERNAME, MQTT_PASSWORD_FILE …
 *                      prefix and sign-in at the broker, see mqtt-access.ts
 *   VICTRON_PORTAL_ID  VRM portal id          (default: taken from the first N/ message)
 *   MQTT_LIB           mqtt package directory (default /app/node_modules/mqtt, from the Zigbee2MQTT image)
 *   MODEL_DIR          model directory        (default ../../model)
 *   HTTP_PORT          default 8092
 *   DDSR_BROKER        broker REST root; when set, devices are registered there
 *   DDSR_ADVERTISE     base URL consumers use to reach this API (default http://<first non-local IPv4>:HTTP_PORT)
 *   LOG_CHANGES        set to 1 to log every value change
 *   DDSR_TOKEN_URI …   in the portal: the token of the application's own client, see portal.ts
 */
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { hostname, networkInterfaces } from 'node:os';
import type { EAttribute, EClass } from '@emfts/core';
import { Binding } from './binding.ts';
import { DdsrRegistration } from './ddsr.ts';
import { Bearer, portalFromEnv } from './portal.ts';
import { describe, incoming, mqttAccessFromEnv, outgoing } from './mqtt-access.ts';
import { displayName, loadModels, type VictronDevice } from './model.ts';

const root = new URL('../..', import.meta.url).pathname;
const env = (key: string, fallback: string): string => process.env[key] ?? fallback;
const modelDir = env('MODEL_DIR', join(root, 'model'));
const models = loadModels(modelDir);

/** Venus OS sends values only while it gets a keepalive at least every 60 s. */
const KEEPALIVE_INTERVAL = 30000;
/** Wait for the full publish after the first message so that names are known before registering. */
const REGISTER_DELAY = 10000;

const mqtt = createRequire(join(env('MQTT_LIB', '/app/node_modules/mqtt'), 'package.json'))('.');
// unique per host: in a container the pid is always 1, and two runtimes with one id push each other off the broker
const access = mqttAccessFromEnv(process.env, { url: 'mqtt://192.168.60.192:1883', clientId: `victron-runtime-${hostname()}-${process.pid}` });
const client = mqtt.connect(access.url, access.options);
// the binding sees the topics of Venus OS; the prefix is only on the broker (mqtt-access.ts)
const binding = new Binding(models, (topic, payload) => client.publish(outgoing(access.prefix, topic), payload), process.env.VICTRON_PORTAL_ID || undefined);

function state(device: VictronDevice): Record<string, unknown> {
  const eClass = device.object.eClass() as EClass;
  const values: Record<string, unknown> = {};
  for (const a of new Set(eClass.getEAllAttributes().toArray() as EAttribute[])) {
    if (device.object.eIsSet(a)) values[a.getName()!] = device.object.eGet(a);
  }
  return {
    name: displayName(device),
    model: eClass.getName(),
    capabilities: (eClass.getEAllSuperTypes().toArray() as EClass[])
      .filter((s) => s.getEPackage() === models.victron && s.isInterface() && s.getName() !== 'Capability').map((s) => s.getName()),
    state: values,
  };
}

// DDSR registration, retried per device until the broker takes it.
let registration: DdsrRegistration | null = null;
const port = Number(env('HTTP_PORT', '8092'));
if (process.env.DDSR_BROKER) {
  const access = portalFromEnv();
  const ip = Object.values(networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)?.address ?? 'localhost';
  registration = new DdsrRegistration(modelDir, models.victron, {
    broker: process.env.DDSR_BROKER, advertisedHost: env('DDSR_ADVERTISE', `http://${ip}:${port}`),
    provider: access?.clientId ?? 'victron-runtime', requestor: access?.clientId ?? 'victron-runtime',
    bearer: new Bearer(access), issuer: access?.issuer, audience: access?.audience,
  });
  if (access) console.log(`DDSR: registering as client ${access.clientId} at ${process.env.DDSR_BROKER}`);
}
const register = (device: VictronDevice): void => {
  if (!registration) return;
  registration.register(device)
    .then((contracts) => console.log(`DDSR: ${device.id} registered as "${displayName(device)}" (${contracts.join(', ')})`))
    .catch((e) => {
      console.warn(`DDSR registration of ${device.id} failed, retrying in 30 s: ${(e as Error).message}`);
      setTimeout(() => register(device), 30000);
    });
};

binding.onDevice = (device) => {
  console.log(`device: ${device.id} as ${device.object.eClass().getName()}`);
  setTimeout(() => register(device), REGISTER_DELAY);
};
if (process.env.LOG_CHANGES === '1') {
  binding.onChange = (device, attribute, value) => console.log(`${device.id}: ${attribute} = ${JSON.stringify(value)}`);
}
binding.onPortal = (portalId) => {
  console.log(`Venus OS portal id ${portalId}`);
  binding.keepalive(true);
};

let timer: NodeJS.Timeout | undefined;
client.on('connect', () => {
  console.log(`MQTT connected to ${describe(access)}`);
  // The serial of the system service is published without keepalive and gives the portal id.
  client.subscribe(outgoing(access.prefix, 'N/+/system/0/Serial'));
  for (const service of binding.services()) client.subscribe(outgoing(access.prefix, `N/${binding.portalId ?? '+'}/${service}/#`));
  binding.keepalive(true);
  clearInterval(timer);
  timer = setInterval(() => binding.keepalive(false), KEEPALIVE_INTERVAL);
});
client.on('error', (e: Error) => console.warn(`MQTT: ${e.message}`));
client.on('message', (topic: string, payload: Buffer) => {
  const own = incoming(access.prefix, topic);
  if (own !== undefined) binding.handle(own, payload.toString());
});

const server = createServer((req, res) => {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-methods', 'GET, OPTIONS');
  res.setHeader('access-control-allow-headers', 'content-type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  const reply = (status: number, body: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body, null, 1));
  };
  try {
    const parts = decodeURIComponent(new URL(req.url!, 'http://x').pathname).split('/').filter(Boolean);
    if (parts[0] !== 'devices') return reply(404, { error: 'not found' });
    if (req.method !== 'GET') return reply(405, { error: 'read only: Victron devices have no operations' });
    if (parts.length === 1) return reply(200, Object.fromEntries([...binding.devices.values()].map((d) => [d.id, state(d)])));
    const device = binding.find(parts[1]);
    if (!device) return reply(404, { error: `unknown device ${parts[1]}` });
    if (parts.length === 2) return reply(200, state(device));
    reply(404, { error: 'not found' });
  } catch (error) {
    reply(500, { error: (error as Error).message });
  }
});
server.listen(port, () => console.log(`HTTP API on port ${port}`));

const shutdown = async (): Promise<void> => {
  clearInterval(timer);
  await registration?.withdraw().catch(() => {});
  server.close();
  client.end();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
