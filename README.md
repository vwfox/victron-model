# victron-model

A Victron Energy installation behind a GX device (Venus OS) as an Ecore model, plus a runtime that
follows it on the Venus OS MQTT broker and registers the devices with DDSR (eclipse-fennec/emf.services).
Same scheme as `../shelly-model` and `../zigbee-model`.

Installation at home: Venus OS v3.70 on a Raspberry Pi (192.168.60.192, VLAN 60, portal id
`b827eb78e0c8`), ESS with

| Venus OS service | device id       | device class        | capabilities                               |
|------------------|-----------------|---------------------|--------------------------------------------|
| `battery/1`      | `battery-1`     | `VictronBattery`    | Battery, BatteryCells, BatteryLimits       |
| `grid/30`        | `grid-30`       | `VictronGridMeter`  | GridMeter                                  |
| `pvinverter/50`  | `pvinverter-50` | `VictronPvInverter` | PvInverter                                 |
| `vebus/290`      | `vebus-290`     | `VictronVeBus`      | InverterCharger                            |
| `system/0`       | `system-0`      | `VictronSystem`     | EnergySystem                               |

(Daly 16S BMS through dbus-serialbattery, Carlo Gavazzi grid meter on RS485, Kostal Piko 5.5 through a
community driver, MultiPlus-II 48/5000/70-50.)

- `model/victron.ecore`: capabilities as abstract interfaces, device classes combine them through
  eSuperTypes. Units are in the documentation of each attribute. The binding is declared with
  `victron.mqtt` annotations: `topic` is the D-Bus path below `N/<portalId>/<service>/<instance>/`;
  several paths separated by `,` are added up (totals over the phases). The device class names the
  Venus OS service type in `victron.device` (key `service`). New device types need only a new class.
- `src/runtime/binding.ts`: generic, reads the annotations. A device is created from the first message
  of a known service. Payload `{"value": x}`; `null` unsets the attribute.
- `src/runtime/ddsr.ts`: contracts `victron.<Capability>` 1.0.0 (only `getState`), one implementation per
  device (`victron:<portalId>:<deviceId>`), REST flavor `DDSR_ADVERTISE` + `/devices/<deviceId>`.
  Registration starts 10 s after the first message, so that the names are known.

HTTP API (read only): `GET /devices`, `GET /devices/<id|customName|productName>`.

Test: `npm test`

## Read only

The runtime never writes to Venus OS. The binding refuses to publish anything except
`R/<portalId>/keepalive` (every 30 s; Venus OS stops publishing after 60 s without it). The first
keepalive asks for a full publish, later ones use `suppress-republish`. No settings on the GX device
were changed: MQTT on port 1883 was already enabled without authentication.

## Pi 3

Container `victron-runtime` from the Zigbee2MQTT image (Node 24, `mqtt` package in
`/app/node_modules`), code in `/opt/victron-model`, port 8092:

    docker run -d --name victron-runtime --restart unless-stopped -p 8092:8092 \
      -v /opt/victron-model:/opt/victron-model -w /opt/victron-model -e TZ=Europe/Berlin \
      -e MQTT_URL=mqtt://192.168.60.192:1883 \
      -e DDSR_BROKER=http://192.168.50.10:8887/ddsr/rest -e DDSR_ADVERTISE=http://192.168.50.10:8092 \
      --entrypoint node koenkk/zigbee2mqtt:latest --experimental-strip-types --no-warnings src/runtime/main.ts

## In the portal

The package `victron` of the catalogue github.com/vwfox/portal-catalog runs the image
`ghcr.io/vwfox/victron-bridge` (`./build-image.sh [--push]`, amd64 and arm64) in the portal's
network. `src/runtime/portal.ts`: with `DDSR_TOKEN_URI` the runtime fetches a client-credentials
token of the application's own client (`DDSR_CLIENT_ID`, secret in `DDSR_SECRET_FILE`) and sends it
with every call to the broker; a 401 fetches a new one. Every REST flavor carries a
`BearerTokenScheme` (`DDSR_ISSUER`, `DDSR_AUDIENCE`): callers come through the portal's gateway
(`DDSR_ADVERTISE` = `${registry.public}/victron/api`), which checks their token and
`victron.devices:read`. Without `DDSR_TOKEN_URI` nothing changes.

The MQTT client id is `victron-runtime-<hostname>-<pid>`: two runtimes at one GX device no longer
push each other off its broker.

## MQTT broker: sign-in and topic prefix

`mqtt-access.ts` (the same file in victron-model, shelly-model and ddsr-tasmota-bridge) reads how
the bridge reaches its broker. Without any of these settings it connects as before: anonymous,
without TLS, on the device's own topics.

| Variable | Meaning |
|---|---|
| `MQTT_URL` | broker; `mqtts://` for TLS |
| `MQTT_CLIENT_ID` | client id (default: the bridge's own with host name and pid) |
| `MQTT_USERNAME`, `MQTT_PASSWORD_FILE` (or `MQTT_PASSWORD`) | user name and password |
| `MQTT_CA_FILE` | CA the broker's certificate is checked against |
| `MQTT_CERT_FILE`, `MQTT_KEY_FILE` | client certificate and key (PEM), together |
| `MQTT_TOPIC_PREFIX` | put before every topic on the broker, e.g. `mqtt-proxy/zuhause/` |

The broker's certificate and host name are always checked; TLS files with an `mqtt://` address
are refused instead of sending in the clear. The code keeps working on the device's own topics:
the prefix is added when publishing and subscribing and taken off incoming topics, which outside
the prefix are ignored.

Meant for the portal's shared Mosquitto behind an MQTT proxy (a system that forwards the topics
of an external broker below a prefix of its own): there the portal hands over the certificate as
`/run/secrets/mqtt/mqtt-certificate`, `mqtt-key` and `mqtt-authority`, the address as `${mqtt.url}`.

## Not done / ideas

Write operations are deliberately not implemented. Possible later, as EOperations with a
`victron.mqtt` annotation that publishes `W/<portalId>/<service>/<instance>/<path>` `{"value": x}`:

- `InverterCharger.setMode(mode)` (`vebus/290/Mode`: 1 charger only, 2 inverter only, 3 on, 4 off)
- `InverterCharger.setInputCurrentLimit(ampere)` (`vebus/290/Ac/In/1/CurrentLimit`)
- ESS: mode and minimum SOC (`settings/0/Settings/CGwacs/Hub4Mode`, `.../BatteryLife/MinimumSocLimit`),
  grid setpoint (`settings/0/Settings/CGwacs/AcPowerSetPoint`), external control
  (`hub4/0/Overrides/...`), DynamicEss schedules
- GX relay (`system/0/SwitchableOutput/0/State`)

Not modelled: solar chargers (MPPT, `solarcharger`, none in this installation), tanks, temperature
sensors, generator, EV chargers, per-cell voltages, alarms, Modbus TCP (port 502 is open, not used).
