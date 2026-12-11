/**
 * Generic Venus OS MQTT binding: reads the 'victron.mqtt' annotations of the
 * device class and maps topics N/<portalId>/<service>/<instance>/<path> to
 * attributes. Nothing in here knows a specific capability.
 *
 * Read only: the only message the binding publishes is the keepalive request
 * R/<portalId>/keepalive, which asks Venus OS to keep publishing values.
 */
import type { EAttribute, EClass } from '@emfts/core';
import { annotation, createDevice, type Models, type VictronDevice } from './model.ts';

export interface Publisher { (topic: string, payload: string): void }

interface AttributeBinding {
  attribute: EAttribute;
  /** Set when the attribute is the sum of several topics. */
  parts?: string[];
}

/** Topics the binding may publish. Everything else is refused (no W/ topics). */
export const ALLOWED_PUBLISH = /^R\/[^/]+\/keepalive$/;

export class Binding {
  readonly devices = new Map<string, VictronDevice>();
  portalId: string | undefined;
  /** Called after a new device has been created from its first message. */
  onDevice: (device: VictronDevice) => void = () => {};
  onChange: (device: VictronDevice, attribute: string, value: unknown) => void = () => {};
  /** Called once when the portal id is known. */
  onPortal: (portalId: string) => void = () => {};
  private readonly topics = new Map<EClass, Map<string, AttributeBinding[]>>();
  /** Last value of every part of a summed attribute, per device. */
  private readonly sums = new Map<string, Map<string, number>>();

  private readonly models: Models;
  private readonly publish: Publisher;

  constructor(models: Models, publish: Publisher, portalId?: string) {
    this.models = models;
    this.publish = (topic, payload) => {
      if (!ALLOWED_PUBLISH.test(topic)) throw new Error(`refused to publish ${topic}: the binding is read only`);
      publish(topic, payload);
    };
    this.portalId = portalId;
  }

  /** Venus OS service types the model knows; the runtime subscribes only to these. */
  services(): string[] {
    return [...this.models.classByService.keys()];
  }

  /**
   * Asks Venus OS to keep publishing. The first request (full = true) makes it
   * publish all values again; later ones only extend the keepalive.
   */
  keepalive(full: boolean): void {
    if (!this.portalId) return;
    this.publish(`R/${this.portalId}/keepalive`, full ? '' : '{"keepalive-options":["suppress-republish"]}');
  }

  /** Relative path -> attributes, per device class. */
  private bindings(device: VictronDevice): Map<string, AttributeBinding[]> {
    const eClass = device.object.eClass() as EClass;
    let map = this.topics.get(eClass);
    if (map) return map;
    map = new Map();
    for (const attribute of new Set(eClass.getEAllAttributes().toArray() as EAttribute[])) {
      const topic = annotation(attribute, 'victron.mqtt')?.get('topic');
      if (!topic) continue;
      const parts = topic.split(',').map((t) => t.trim()).filter(Boolean);
      const binding: AttributeBinding = { attribute, parts: parts.length > 1 ? parts : undefined };
      for (const part of parts) map.set(part, [...(map.get(part) ?? []), binding]);
    }
    this.topics.set(eClass, map);
    return map;
  }

  /** Handles one message from the Venus OS broker. */
  handle(topic: string, payload: string): void {
    const [kind, portalId, service, instance, ...rest] = topic.split('/');
    if (kind !== 'N' || !portalId || !service || !instance || rest.length === 0) return;
    if (!this.portalId) { this.portalId = portalId; this.onPortal(portalId); }
    if (portalId !== this.portalId) return;
    if (!this.models.classByService.has(service)) return;
    const path = rest.join('/');
    const id = `${service}-${instance}`;
    let device = this.devices.get(id);
    if (!device) {
      device = createDevice(this.models, portalId, service, instance)!;
      this.devices.set(id, device);
      this.onDevice(device);
    }
    const bindings = this.bindings(device).get(path);
    if (!bindings) return;
    let raw: unknown;
    try { raw = JSON.parse(payload)?.value; } catch { return; }
    for (const b of bindings) {
      if (b.parts) this.sum(device, b, path, raw);
      else this.set(device, b.attribute, raw);
    }
  }

  private sum(device: VictronDevice, b: AttributeBinding, path: string, raw: unknown): void {
    const key = `${device.id}/${b.attribute.getName()}`;
    let parts = this.sums.get(key);
    if (!parts) { parts = new Map(); this.sums.set(key, parts); }
    const n = Number(raw);
    if (raw === null || raw === undefined || Number.isNaN(n)) parts.delete(path); else parts.set(path, n);
    if (parts.size === 0) { this.set(device, b.attribute, null); return; }
    let total = 0;
    for (const v of parts.values()) total += v;
    this.set(device, b.attribute, Math.round(total * 1000) / 1000);
  }

  private set(device: VictronDevice, attribute: EAttribute, raw: unknown): void {
    const name = attribute.getName()!;
    const old = device.object.eIsSet(attribute) ? device.object.eGet(attribute) : undefined;
    if (raw === null || raw === undefined) {
      if (old === undefined) return;
      device.object.eUnset(attribute);
      this.onChange(device, name, undefined);
      return;
    }
    let value: unknown;
    switch (attribute.getEType()?.getName()) {
      case 'EBoolean': value = raw === true || raw === 1 || ['on', 'true', '1'].includes(String(raw).trim().toLowerCase()); break;
      case 'EInt': case 'ELong': value = Math.round(Number(raw)); break;
      case 'EDouble': case 'EFloat': value = Number(raw); break;
      default: value = typeof raw === 'object' ? JSON.stringify(raw) : String(raw);
    }
    if (typeof value === 'number' && Number.isNaN(value)) return;
    device.object.eSet(attribute, value);
    if (old !== value) this.onChange(device, name, value);
  }

  find(name: string): VictronDevice | undefined {
    if (this.devices.has(name)) return this.devices.get(name);
    for (const d of this.devices.values()) {
      for (const n of ['customName', 'productName']) {
        const f = d.object.eClass().getEStructuralFeature(n)!;
        if (d.object.eIsSet(f) && d.object.eGet(f) === name) return d;
      }
    }
    return undefined;
  }
}
