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
import { HypervoltClient } from './hypervoltClient';
import { HypervoltAccessory } from './chargerAccessory';

export interface HypervoltPlatformConfig extends PlatformConfig {
  email?: string;
  password?: string;
  chargerId?: string;
  exposeLock?: boolean;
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

      const uuid = this.api.hap.uuid.generate(`hypervolt:${charger.id}`);
      let accessory = this.accessories.find((a) => a.UUID === uuid);

      if (accessory) {
        this.log.info('Wiring up existing accessory:', accessory.displayName);
        accessory.context.charger = charger;
      } else {
        const name = this.config.name || 'Hypervolt';
        this.log.info('Adding new accessory:', name);
        accessory = new this.api.platformAccessory(name, uuid);
        accessory.context.charger = charger;
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      }

      new HypervoltAccessory(this, accessory, chargerClient, charger);

      try {
        await chargerClient.connect(charger.id);
      } catch (err) {
        this.log.error(`Failed to connect to charger ${charger.id}:`, String(err));
      }
    }
  }
}
