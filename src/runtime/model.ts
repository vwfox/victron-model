/**
 * Loads victron.ecore and creates one dynamic EObject per Venus OS service.
 *
 * Devices are not configured: they are created when the first message of a
 * service arrives, and the device class is the one whose 'victron.device'
 * annotation names the service type (battery, grid, vebus, ...).
 */
import { EResourceSetImpl, URI, type EClass, type EObject, type EPackage } from '@emfts/core';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface VictronDevice {
  /** <service>-<instance>, e.g. battery-1. */
  id: string;
  service: string;
  instance: string;
  object: EObject;
}

export interface Models {
  victron: EPackage;
  /** Device classes by Venus OS service type (e.g. battery). */
  classByService: Map<string, EClass>;
}

export function annotation(element: any, source: string): Map<string, string> | undefined {
  const details = element.getEAnnotation?.(source)?.getDetails();
  if (!details) return undefined;
  return new Map((details.keys() as string[]).map((k) => [k, details.getByKey(k) as string]));
}

export function loadModels(modelDir: string): Models {
  const resourceSet = new EResourceSetImpl();
  const resource = resourceSet.createResource(URI.createURI('victron.ecore'));
  (resource as any).loadFromString(readFileSync(join(modelDir, 'victron.ecore'), 'utf8'));
  const victron = resource.getContents().get(0) as EPackage;
  const classByService = new Map<string, EClass>();
  for (const c of victron.getEClassifiers().toArray() as any[]) {
    const service = annotation(c, 'victron.device')?.get('service');
    if (service) classByService.set(service, c);
  }
  return { victron, classByService };
}

export function createDevice(models: Models, portalId: string, service: string, instance: string): VictronDevice | undefined {
  const eClass = models.classByService.get(service);
  if (!eClass) return undefined;
  const id = `${service}-${instance}`;
  const object = models.victron.getEFactoryInstance().create(eClass);
  object.eSet(eClass.getEStructuralFeature('deviceId')!, id);
  object.eSet(eClass.getEStructuralFeature('portalId')!, portalId);
  return { id, service, instance, object };
}

/** Display name: custom name, else product name, else the 'name' of the device class annotation, else id. */
export function displayName(device: VictronDevice): string {
  const eClass = device.object.eClass();
  for (const name of ['customName', 'productName']) {
    const f = eClass.getEStructuralFeature(name);
    const v = f && device.object.eIsSet(f) ? String(device.object.eGet(f)) : '';
    if (v) return v;
  }
  return annotation(eClass, 'victron.device')?.get('name') ?? device.id;
}
