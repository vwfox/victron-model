import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Binding } from '../src/runtime/binding.ts';
import { DdsrRegistration } from '../src/runtime/ddsr.ts';
import { displayName, loadModels } from '../src/runtime/model.ts';

const modelDir = join(import.meta.dirname, '../model');
const models = loadModels(modelDir);
const P = 'b827eb78e0c8';

function setup(portalId?: string) {
  const sent: [string, string][] = [];
  const binding = new Binding(models, (t, p) => sent.push([t, p]), portalId);
  const n = (path: string, value: unknown) => binding.handle(`N/${P}/${path}`, JSON.stringify({ value }));
  return { binding, sent, n };
}
const get = (binding: Binding, id: string, name: string) => {
  const o = binding.devices.get(id)!.object;
  const f = o.eClass().getEStructuralFeature(name)!;
  return o.eIsSet(f) ? o.eGet(f) : undefined;
};

test('the first message of a service creates the device class', () => {
  const { binding, n } = setup();
  n('battery/1/Soc', 14.5);
  n('battery/1/CustomName', 'SerialBattery(Daly)');
  n('grid/30/Ac/Power', 1795.2);
  n('vebus/290/ProductName', 'MultiPlus-II 48/5000/70-50');
  n('pvinverter/50/Ac/Power', 199);
  n('system/0/SystemType', 'ESS');
  n('settings/0/Settings/CGwacs/Hub4Mode', 1);
  assert.equal(binding.portalId, P);
  assert.deepEqual([...binding.devices.keys()], ['battery-1', 'grid-30', 'vebus-290', 'pvinverter-50', 'system-0']);
  assert.equal(binding.devices.get('battery-1')!.object.eClass().getName(), 'VictronBattery');
  assert.equal(binding.devices.get('vebus-290')!.object.eClass().getName(), 'VictronVeBus');
  assert.equal(get(binding, 'battery-1', 'soc'), 14.5);
  assert.equal(get(binding, 'battery-1', 'portalId'), P);
  assert.equal(displayName(binding.devices.get('battery-1')!), 'SerialBattery(Daly)');
  assert.equal(displayName(binding.devices.get('vebus-290')!), 'MultiPlus-II 48/5000/70-50');
  assert.equal(displayName(binding.devices.get('system-0')!), 'Venus OS GX');
});

test('values are converted to the attribute types, null unsets', () => {
  const { binding, n } = setup();
  n('battery/1/Io/AllowToCharge', 1);
  n('battery/1/System/NrOfCellsPerBattery', 16);
  n('battery/1/Dc/0/Temperature', 15.5);
  n('vebus/290/FirmwareVersion', 1366);
  n('vebus/290/Ac/ActiveIn/CurrentLimit', 10.0);
  assert.equal(get(binding, 'battery-1', 'allowToCharge'), true);
  assert.equal(get(binding, 'battery-1', 'cellCount'), 16);
  assert.equal(get(binding, 'vebus-290', 'firmwareVersion'), '1366');
  assert.equal(get(binding, 'vebus-290', 'acInputCurrentLimit'), 10);
  n('battery/1/Dc/0/Temperature', null);
  assert.equal(get(binding, 'battery-1', 'temperature'), undefined);
});

test('summed attributes add up the phases', () => {
  const { binding, n } = setup();
  n('system/0/Ac/Consumption/L1/Power', 1407.5);
  n('system/0/Ac/Consumption/L2/Power', 344.9);
  assert.equal(get(binding, 'system-0', 'consumptionPower'), 1752.4);
  n('system/0/Ac/Consumption/L3/Power', 10);
  n('system/0/Ac/Consumption/L2/Power', null);
  assert.equal(get(binding, 'system-0', 'consumptionPower'), 1417.5);
  n('system/0/Ac/PvOnOutput/L1/Power', 199);
  n('system/0/Ac/PvOnGrid/L1/Power', null);
  assert.equal(get(binding, 'system-0', 'pvPower'), 199);
});

test('messages of another portal and malformed topics are ignored', () => {
  const { binding } = setup(P);
  binding.handle('N/other/battery/1/Soc', '{"value":50}');
  binding.handle(`N/${P}/battery`, '{"value":50}');
  binding.handle(`W/${P}/battery/1/Soc`, '{"value":50}');
  binding.handle(`N/${P}/battery/1/Soc`, 'not json');
  assert.equal(binding.devices.size, 1);
  assert.equal(get(binding, 'battery-1', 'soc'), undefined);
});

test('keepalive is the only message the binding publishes', () => {
  const { binding, sent } = setup();
  binding.keepalive(true);
  assert.deepEqual(sent, []);
  binding.portalId = P;
  binding.keepalive(true);
  binding.keepalive(false);
  assert.deepEqual(sent, [
    [`R/${P}/keepalive`, ''],
    [`R/${P}/keepalive`, '{"keepalive-options":["suppress-republish"]}'],
  ]);
  assert.throws(() => (binding as any).publish(`W/${P}/vebus/290/Mode`, '{"value":4}'), /read only/);
});

test('the model has no operations and every device class has capabilities', () => {
  for (const c of models.victron.getEClassifiers().toArray() as any[]) {
    if (c.eClass().getName() === 'EClass') assert.equal(c.getEOperations().size(), 0, c.getName());
  }
  for (const [service, c] of models.classByService) {
    const caps = (c.getEAllSuperTypes().toArray() as any[]).filter((s) => s.isInterface() && s.getName() !== 'Capability');
    assert.ok(caps.length > 0, service);
  }
});

test('DDSR registration posts contracts and one implementation per device', async () => {
  const posts: [string, string][] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => { posts.push([url, init.body]); return new Response('ok'); }) as any;
  try {
    const { binding, n } = setup();
    n('battery/1/ProductName', 'SerialBattery(Daly)');
    n('battery/1/Soc', 14.5);
    const registration = new DdsrRegistration(modelDir, models.victron, {
      broker: 'http://broker', advertisedHost: 'http://pi:8092', provider: 'victron-runtime', requestor: 'victron-runtime',
    });
    const contracts = await registration.register(binding.devices.get('battery-1')!);
    assert.deepEqual(contracts, ['victron.Battery', 'victron.BatteryCells', 'victron.BatteryLimits']);
    const catalog = posts.filter(([u]) => u === 'http://broker/catalog');
    assert.equal(catalog.length, 7);
    const implementation = posts.find(([u]) => u === 'http://broker/implementations')![1];
    assert.match(implementation, /implementationId="victron:b827eb78e0c8:battery-1"/);
    assert.match(implementation, /name="SerialBattery\(Daly\)"/);
    assert.match(implementation, /basePath="\/devices\/battery-1"/);
    assert.match(implementation, /urn:victron-model:core:1.0#\/\/Battery/);
  } finally {
    globalThis.fetch = original;
  }
});
