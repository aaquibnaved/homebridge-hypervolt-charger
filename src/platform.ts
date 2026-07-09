import {
  API,
  APIEvent,
  Characteristic,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  PlatformConfig,
  Service,
} from 'homebridge';

import { PLATFORM_NAME, PLUGIN_NAME } from './settings';
import { HypervoltClient, HypervoltCharger } from './hypervoltClient';
import {
  HypervoltOutletAccessory,
  HypervoltLockAccessory,
  HypervoltChargingSensorAccessory,
} from './chargerAccessory';

export interface HypervoltPlatformConfig extends PlatformConfig {
  email?: string;
  password?: string;
  chargerId?: string;
  exposeLock?: boolean;
  exposeChargingSensor?: boolean;
}

export class HypervoltPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service = this.api.hap.Service;
  public readonly Characteristic: typeof Characteristic = this.api.hap.Characteristic;

  private readonly accessories: PlatformAccessory[] = [];
  private readonly clients: HypervoltClient[] = [];

  constructor(
    public readonly log: Logging,
    public readonly config: HypervoltPlatformConfig,
    public readonly api: API,
  ) {
    if (!config.email || !config.password) {
      this.log.error('Missing "email" and/or "password" in config — plugin will not start.');
      return;
    }

    this.api.on(APIEvent.DID_FINISH_LAUNCHING, () => {
      this.discoverDevices().catch((err) => {
        this.log.error('Failed to discover Hypervolt chargers:', String(err));
      });
    });

    this.api.on(APIEvent.SHUTDOWN, () => {
      this.clients.forEach((c) => c.close());
    });
  }

  /** Restore accessories from the cache on startup. */
  configureAccessory(accessory: PlatformAccessory): void {
    this.log.info('Restoring cached accessory:', accessory.displayName);
    this.accessories.push(accessory);
  }

  private async discoverDevices(): Promise<void> {
    const client = new HypervoltClient(this.config.email!, this.config.password!, this.log);
    const chargers = await client.listChargers();

    if (chargers.length === 0) {
      this.log.warn('No chargers found on this Hypervolt account.');
      return;
    }

    let targets = chargers;
    if (this.config.chargerId) {
      targets = chargers.filter((c) => c.id === this.config.chargerId);
      if (targets.length === 0) {
        this.log.warn(`Configured chargerId "${this.config.chargerId}" not found. Available: `
          + chargers.map((c) => c.id).join(', '));
        return;
      }
    }

    // One client owns discovery/auth; if we expose exactly one charger, reuse it.
    // Otherwise create a dedicated client per charger.
    for (let i = 0; i < targets.length; i++) {
      const charger = targets[i];
      const chargerClient = i === 0 ? client : new HypervoltClient(this.config.email!, this.config.password!, this.log);
      this.clients.push(chargerClient);

      const baseName = this.config.name || 'Hypervolt';

      // Charger outlet — its own accessory / tile.
      const outletAccessory = this.getOrCreateAccessory(`hypervolt:${charger.id}`, baseName, charger);
      new HypervoltOutletAccessory(this, outletAccessory, chargerClient, charger);

      // Cable lock — a separate accessory / tile so it's clearly distinct.
      const lockUuid = this.api.hap.uuid.generate(`hypervolt:${charger.id}:lock`);
      if (this.config.exposeLock !== false) {
        const lockAccessory = this.getOrCreateAccessory(`hypervolt:${charger.id}:lock`, `${baseName} Lock`, charger);
        new HypervoltLockAccessory(this, lockAccessory, chargerClient, charger);
      } else {
        const staleLock = this.accessories.find((a) => a.UUID === lockUuid);
        if (staleLock) {
          this.log.info('Removing lock accessory (exposeLock disabled):', staleLock.displayName);
          this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [staleLock]);
        }
      }

      // Charging status — a separate read-only sensor tile.
      const sensorUuid = this.api.hap.uuid.generate(`hypervolt:${charger.id}:charging`);
      if (this.config.exposeChargingSensor !== false) {
        const sensorAccessory = this.getOrCreateAccessory(
          `hypervolt:${charger.id}:charging`, `${baseName} Charging`, charger);
        new HypervoltChargingSensorAccessory(this, sensorAccessory, chargerClient, charger);
      } else {
        const staleSensor = this.accessories.find((a) => a.UUID === sensorUuid);
        if (staleSensor) {
          this.log.info('Removing charging sensor (exposeChargingSensor disabled):', staleSensor.displayName);
          this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [staleSensor]);
        }
      }

      try {
        await chargerClient.connect(charger.id);
      } catch (err) {
        this.log.error(`Failed to connect to charger ${charger.id}:`, String(err));
      }
    }
  }

  /** Restores a cached accessory by stable id, or creates and registers a new one. */
  private getOrCreateAccessory(idKey: string, name: string, charger: HypervoltCharger): PlatformAccessory {
    const uuid = this.api.hap.uuid.generate(idKey);
    let accessory = this.accessories.find((a) => a.UUID === uuid);
    if (accessory) {
      this.log.info('Wiring up existing accessory:', accessory.displayName);
    } else {
      this.log.info('Adding new accessory:', name);
      accessory = new this.api.platformAccessory(name, uuid);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.accessories.push(accessory);
    }
    accessory.context.charger = charger;
    return accessory;
  }
}
