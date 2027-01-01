/**
 * How a bridge reaches its MQTT broker: the address, the sign-in and a topic prefix, all from
 * the environment. Without any of the settings below it connects as before: anonymous, without
 * TLS, on the device's own topics.
 *
 *   MQTT_URL             broker; mqtts:// for TLS
 *   MQTT_CLIENT_ID       client id (default: the bridge's own, with host name and pid)
 *   MQTT_USERNAME        user name
 *   MQTT_PASSWORD_FILE   file with the password (or MQTT_PASSWORD)
 *   MQTT_CA_FILE         CA certificate(s) the broker's certificate is checked against
 *   MQTT_CERT_FILE       client certificate (PEM), together with
 *   MQTT_KEY_FILE        its private key (PEM)
 *   MQTT_TOPIC_PREFIX    put before every topic, e.g. mqtt-proxy/zuhause/
 *
 * In the portal the shared Mosquitto hands over its access as files in /run/secrets/mqtt
 * (mqtt-certificate, mqtt-key, mqtt-authority) and the address as ${mqtt.url}; a forwarding
 * system (MQTT proxy) puts the device topics below a prefix of its own.
 *
 * The broker's certificate and host name are always checked: there is no setting to turn that
 * off. Files for TLS with an mqtt:// address are refused rather than silently sent in the clear.
 * An empty value counts as unset: the portal hands over a setting left empty as "".
 *
 * This file is the same in victron-model, shelly-model and ddsr-tasmota-bridge.
 */

import { readFileSync } from 'node:fs';

type Env = Record<string, string | undefined>;

export interface MqttAccess {
  url: string;
  /** Options for mqtt.connect. */
  options: Record<string, unknown>;
  /** The topic prefix, '' or ending in '/'. */
  prefix: string;
}

/** The broker and how to sign in there. Throws on settings that do not fit together. */
export function mqttAccessFromEnv(env: Env, defaults: { url: string; clientId: string }): MqttAccess {
  const get = (name: string) => env[name] || undefined;
  const file = (name: string) => {
    const path = get(name);
    if (!path) return undefined;
    try {
      return readFileSync(path);
    } catch (e) {
      throw new Error(`${name}: cannot read ${path} (${(e as NodeJS.ErrnoException).code ?? 'error'})`);
    }
  };
  const url = get('MQTT_URL') ?? defaults.url;
  const options: Record<string, unknown> = { clientId: get('MQTT_CLIENT_ID') ?? defaults.clientId };

  const username = get('MQTT_USERNAME');
  if (username) options.username = username;
  const passwordFile = file('MQTT_PASSWORD_FILE');
  const password = passwordFile ? passwordFile.toString().trim() : get('MQTT_PASSWORD');
  if (password) options.password = password;

  const ca = file('MQTT_CA_FILE');
  const cert = file('MQTT_CERT_FILE');
  const key = file('MQTT_KEY_FILE');
  if (!cert !== !key) throw new Error('MQTT_CERT_FILE and MQTT_KEY_FILE go together');
  if (ca) options.ca = ca;
  if (cert) { options.cert = cert; options.key = key; }
  const tls = /^(mqtts|wss):/i.test(url);
  if ((ca || cert) && !tls) throw new Error(`MQTT_URL ${url} is not TLS (mqtts://), but TLS files are set`);
  if (tls) options.rejectUnauthorized = true;

  return { url, options, prefix: topicPrefix(get('MQTT_TOPIC_PREFIX')) };
}

/** The prefix with a trailing '/', '' for none. Wildcards, $, control characters and empty levels are refused. */
export function topicPrefix(value: string | undefined): string {
  if (!value) return '';
  const prefix = value.replace(/^\/+/, '').replace(/\/*$/, '/');
  const levels = prefix.slice(0, -1).split('/');
  // eslint-disable-next-line no-control-regex
  if (levels.some((l) => l === '' || /[+#\u0000-\u001f\u007f]/.test(l)) || prefix.startsWith('$') || prefix.length > 200) {
    throw new Error(`MQTT_TOPIC_PREFIX ${JSON.stringify(value)} is not a valid topic prefix`);
  }
  return prefix;
}

/** The topic (or filter) on the broker for a topic of the device. */
export function outgoing(prefix: string, topic: string): string {
  return prefix + topic;
}

/** The topic of the device for a topic on the broker; undefined if it lies outside the prefix. */
export function incoming(prefix: string, topic: string): string | undefined {
  if (!topic.startsWith(prefix)) return undefined;
  return topic.slice(prefix.length);
}

/** The access for the log: the address and how it signs in, never a secret. */
export function describe(access: MqttAccess): string {
  const o = access.options;
  const how = [o.cert ? 'client certificate' : '', o.username ? `user ${String(o.username)}` : '', o.password ? 'password' : '']
    .filter(Boolean).join(', ') || 'anonymous';
  // a user and password written into the address stay out of the log
  return `${access.url.replace(/\/\/[^@/]*@/, '//…@')} (${how}${access.prefix ? `, topics below ${access.prefix}` : ''})`;
}
