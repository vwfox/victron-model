/**
 * Registers the Victron devices with a DDSR broker (eclipse-fennec/emf.services).
 * Same scheme as shelly-model and zigbee-model:
 *
 * - contracts: every capability EClass of victron.ecore with state or operations
 *   becomes a ServiceInterface "victron.<Capability>"; its EOperations become
 *   ServiceOperations (none today: the model is read only), plus getState
 *   returning the capability itself;
 * - implementations: every device (Venus OS service) becomes a
 *   ServiceImplementation under its own provider, with a REST flavor pointing
 *   at this runtime's HTTP API.
 */
import {
  EResourceSetImpl, URI, XMIResourceFactory,
  type EClass, type EObject, type EOperation, type EPackage,
} from '@emfts/core';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { displayName, type VictronDevice } from './model.ts';
import { Bearer, fetchWithBearer } from './portal.ts';

const VERSION = '1.0.0';

export interface DdsrOptions {
  broker: string;
  advertisedHost: string;
  provider: string;
  requestor: string;
  /** Tokens for the broker (the portal's registry); none at a broker without sign-in. */
  bearer?: Bearer;
  /** Callers need a token of this issuer (and audience): a BearerTokenScheme on every REST flavor. */
  issuer?: string;
  audience?: string;
}

export class DdsrRegistration {
  private readonly services: EPackage;
  private readonly resourceSet = new EResourceSetImpl();
  private readonly published = new Map<string, string>();
  private contractsPosted = false;
  /** The Ecore text of victron.ecore, handed to the broker (PUT /models) and pinned in every contract. */
  private readonly payloadModel: string;
  /** Fingerprint the broker gave the payload model; undefined when it takes no models. */
  private modelFingerprint: string | undefined;

  private readonly victron: EPackage;
  private readonly options: DdsrOptions;
  private readonly bearer: Bearer;

  constructor(modelDir: string, victron: EPackage, options: DdsrOptions) {
    this.victron = victron;
    this.options = options;
    this.bearer = options.bearer ?? new Bearer(undefined);
    const resource = new XMIResourceFactory().createResource(URI.createURI('services.ecore'));
    this.resourceSet.getResources().add(resource);
    (resource as any).loadFromString(readFileSync(join(modelDir, 'services.ecore'), 'utf8'));
    this.services = resource.getContents().get(0) as EPackage;
    this.payloadModel = readFileSync(join(modelDir, 'victron.ecore'), 'utf8');
  }

  private create(className: string, values: Record<string, unknown>): EObject {
    const eClass = this.services.getEClassifier(className) as EClass;
    const obj = this.services.getEFactoryInstance().create(eClass);
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined || value === null) continue;
      const feature = eClass.getEStructuralFeature(name);
      if (!feature) throw new Error(`${className} has no feature ${name}`);
      if (feature.isMany()) for (const v of value as unknown[]) (obj.eGet(feature) as any).add(v);
      else if (feature.getEType()?.eClass().getName() === 'EEnum') {
        obj.eSet(feature, (feature.getEType() as any).getEEnumLiteral(value as string)?.getInstance?.() ?? (feature.getEType() as any).getEEnumLiteral(value as string));
      } else obj.eSet(feature, value);
    }
    return obj;
  }

  private documentation(element: any): string | undefined {
    return element.getEAnnotation?.('http://www.eclipse.org/emf/2002/GenModel')?.getDetails()?.getByKey('documentation') ?? undefined;
  }

  private capabilities(): EClass[] {
    const capability = this.victron.getEClassifier('Capability') as EClass;
    return (this.victron.getEClassifiers().toArray() as any[]).filter((c) => c.eClass().getName() === 'EClass'
      && c !== capability && c.getEAllSuperTypes().contains(capability)
      && (c.getEOperations().size() > 0 || c.getEAttributes().size() > 0)) as EClass[];
  }

  private contract(capability: EClass): EObject {
    const operations = (capability.getEOperations().toArray() as EOperation[]).map((op) => this.create('ServiceOperation', {
      name: op.getName(),
      description: this.documentation(op),
      parameters: (op.getEParameters().toArray() as any[]).map((p, index) => this.create('Parameter', {
        name: p.getName(), index, type: p.getEType()?.getName(), eType: p.getEType(),
      })),
    }));
    operations.push(this.create('ServiceOperation', {
      name: 'getState',
      description: `Current ${capability.getName()} state of the device.`,
      returnValue: this.create('Parameter', { name: 'state', type: capability.getName(), eType: capability }),
    }));
    // The contract pins the payload model its slots are typed with, so a consumer can fetch it (GET /models).
    const models = this.modelFingerprint
      ? [this.create('ModelReference', { nsURI: this.victron.getNsURI(), fingerprint: this.modelFingerprint })]
      : undefined;
    return this.create('ServiceInterface', {
      name: `victron.${capability.getName()}`, version: VERSION, description: this.documentation(capability), operations, models,
    });
  }

  private serialise(roots: EObject[]): string {
    const resource = new XMIResourceFactory().createResource(URI.createURI(`ddsr-${Date.now()}.xmi`));
    this.resourceSet.getResources().add(resource);
    for (const root of roots) resource.getContents().add(root);
    // The broker resolves packages by namespace URI, not by local file names.
    const xml = ((resource as any).saveToString() as string)
      .replaceAll(`"victron.ecore#`, `"${this.victron.getNsURI()}#`);
    this.resourceSet.getResources().remove(resource);
    return xml;
  }

  private async post(path: string, body: string): Promise<string> {
    const response = await fetchWithBearer(this.bearer, this.options.broker + path, {
      method: 'POST', body, headers: { 'content-type': 'application/xml', 'x-ddsr-requestor': this.options.requestor },
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status} ${text.slice(0, 300)}`);
    return text;
  }

  /** Registers one device (and, the first time, the contracts). Registering again replaces it. */
  async register(device: VictronDevice): Promise<string[]> {
    const capabilities = this.capabilities();
    if (!this.contractsPosted) {
      // The model first: the contracts pin its fingerprint. A broker without /models: no pin.
      this.modelFingerprint = await this.handInModel(this.payloadModel).catch((err) => {
        console.error(`/models: ${(err as Error).message}`);
        return undefined;
      });
      for (const capability of capabilities) await this.post('/catalog', this.serialise([this.contract(capability)]));
      this.contractsPosted = true;
    }
    const old = this.published.get(device.id);
    if (old) await this.post('/implementations/withdraw', old).catch(() => {});

    const eClass = device.object.eClass() as EClass;
    const get = (name: string): string | undefined => {
      const f = eClass.getEStructuralFeature(name);
      return f && device.object.eIsSet(f) ? String(device.object.eGet(f)) : undefined;
    };
    const offered = capabilities.filter((c) => eClass.getEAllSuperTypes().contains(c));
    const interfaces = offered.map((c) => this.contract(c));
    const operationFlavors = interfaces.flatMap((iface) => ((iface.eGet(iface.eClass().getEStructuralFeature('operations')!) as any).toArray() as EObject[])
      .map((op) => {
        const name = op.eGet(op.eClass().getEStructuralFeature('name')!) as string;
        return this.create('RestOperationFlavor', {
          name: `${iface.eGet(iface.eClass().getEStructuralFeature('name')!)}.${name}`,
          operation: op,
          method: name === 'getState' ? 'GET' : 'POST',
          path: name === 'getState' ? '' : `/${name}`,
          consumes: 'application/json', produces: 'application/json',
        });
      }));
    const implementation = this.create('ServiceImplementation', {
      name: displayName(device),
      version: VERSION,
      description: `${eClass.getName()} (${device.id})`,
      implementationId: `victron:${get('portalId')}:${device.id}`,
      serviceInterfaces: interfaces,
      flavors: [this.create('RestFlavor', {
        name: 'rest', kind: 'REST', host: this.options.advertisedHost, basePath: `/devices/${device.id}`, operationFlavors,
        securitySchemes: this.securitySchemes(),
      })],
      properties: [
        this.create('StringProperty', { name: 'ddsr.provider.lang', value: 'typescript' }),
        this.create('StringProperty', { name: 'victron.deviceId', value: device.id }),
        this.create('StringProperty', { name: 'victron.portalId', value: get('portalId') }),
        this.create('StringProperty', { name: 'victron.service', value: `com.victronenergy.${device.service}/${device.instance}` }),
        this.create('StringProperty', { name: 'victron.model', value: eClass.getName() }),
        ...(get('productName') ? [this.create('StringProperty', { name: 'victron.productName', value: get('productName') })] : []),
        ...(get('serial') ? [this.create('StringProperty', { name: 'victron.serial', value: get('serial') })] : []),
      ],
    });
    const provider = this.create('ServiceProvider', { name: `${this.options.provider}:${device.id}`, version: VERSION, implementations: [implementation] });
    const body = this.serialise([provider, ...interfaces]);
    await this.post('/implementations', body);
    this.published.set(device.id, body);
    return offered.map((c) => `victron.${c.getName()}`);
  }

  /** Behind the portal's gateway: callers bring a token of its sign-in, for this application. */
  private securitySchemes(): EObject[] | undefined {
    if (!this.options.issuer) return undefined;
    return [this.create('BearerTokenScheme', {
      name: 'portal', issuer: this.options.issuer, audiences: this.options.audience ? [this.options.audience] : undefined,
    })];
  }

  /** PUT /models: the broker keeps the Ecore and answers its fingerprint; undefined when it takes no models. */
  private async handInModel(ecore: string): Promise<string | undefined> {
    const response = await fetchWithBearer(this.bearer, `${this.options.broker}/models`, {
      method: 'PUT', body: ecore,
      headers: { 'content-type': 'application/xml', accept: 'text/plain', 'x-ddsr-requestor': this.options.requestor },
    });
    if (response.status === 404 || response.status === 405) return undefined;
    const text = await response.text();
    if (!response.ok) throw new Error(`HTTP ${response.status} ${text.slice(0, 300)}`);
    return text.trim();
  }

  async withdraw(): Promise<void> {
    const bodies = [...this.published.values()];
    this.published.clear();
    for (const body of bodies) await this.post('/implementations/withdraw', body).catch(() => {});
  }
}
