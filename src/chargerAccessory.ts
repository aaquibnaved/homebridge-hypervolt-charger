import { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';

import { HypervoltPlatform } from './platform';
import { HypervoltCharger, HypervoltClient, HypervoltState } from './hypervoltClient';

/**
 * Represents one Hypervolt charger in HomeKit as:
 *  - an Outlet: On = charging enabled, OutletInUse = current is being delivered
 *  - (optionally) a LockMechanism for the cable lock
 */
export class HypervoltAccessory {
  private readonly outlet: Service;
  private readonly lock?: Service;

  constructor(
    private readonly platform: HypervoltPlatform,
    private readonly accessory: PlatformAccessory,
    private readonly client: HypervoltClient,
    charger: HypervoltCharger,
  ) {
    const { Service, Characteristic } = this.platform;

    this.accessory.getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, 'Hypervolt')
      .setCharacteristic(Characteristic.Model, charger.model)
      .setCharacteristic(Characteristic.SerialNumber, charger.id);

    // --- Outlet: charging on/off ---------------------------------------
    this.outlet = this.accessory.getService(Service.Outlet)
      || this.accessory.addService(Service.Outlet, this.accessory.displayName);

    this.outlet.getCharacteristic(Characteristic.On)
      .onGet(this.getOn.bind(this))
      .onSet(this.setOn.bind(this));

    this.outlet.getCharacteristic(Characteristic.OutletInUse)
      .onGet(this.getInUse.bind(this));

    // --- Lock: cable lock (optional) -----------------------------------
    const exposeLock = this.platform.config.exposeLock !== false;
    if (exposeLock) {
      this.lock = this.accessory.getService(Service.LockMechanism)
        || this.accessory.addService(Service.LockMechanism, `${this.accessory.displayName} Lock`);

      this.lock.getCharacteristic(Characteristic.LockCurrentState)
        .onGet(this.getLockCurrent.bind(this));

      this.lock.getCharacteristic(Characteristic.LockTargetState)
        .onGet(this.getLockTarget.bind(this))
        .onSet(this.setLockTarget.bind(this));
    } else {
      const existing = this.accessory.getService(Service.LockMechanism);
      if (existing) {
        this.accessory.removeService(existing);
      }
    }

    // Push live state into HomeKit as it arrives over the WebSocket.
    this.client.on('update', (state: HypervoltState) => this.pushState(state));
  }

  // ---- Outlet handlers --------------------------------------------------

  private getOn(): CharacteristicValue {
    // "On" reflects intent (charging enabled), not instantaneous delivery,
    // so the state is stable for HomeKit automations.
    return this.client.state.releaseState === 'default';
  }

  private async setOn(value: CharacteristicValue): Promise<void> {
    this.platform.log.info(`Set charging: ${value ? 'ON' : 'OFF'}`);
    this.client.setCharging(Boolean(value));
  }

  private getInUse(): CharacteristicValue {
    return this.client.state.charging || this.client.state.trueMilliAmps > 0;
  }

  // ---- Lock handlers ----------------------------------------------------

  private getLockCurrent(): CharacteristicValue {
    const { Characteristic } = this.platform;
    switch (this.client.state.lockState) {
      case 'locked':
        return Characteristic.LockCurrentState.SECURED;
      case 'pending_lock':
        return Characteristic.LockCurrentState.UNKNOWN;
      default:
        return Characteristic.LockCurrentState.UNSECURED;
    }
  }

  private getLockTarget(): CharacteristicValue {
    const { Characteristic } = this.platform;
    return this.client.state.lockState === 'locked'
      ? Characteristic.LockTargetState.SECURED
      : Characteristic.LockTargetState.UNSECURED;
  }

  private async setLockTarget(value: CharacteristicValue): Promise<void> {
    const { Characteristic } = this.platform;
    const locked = value === Characteristic.LockTargetState.SECURED;
    this.platform.log.info(`Set cable lock: ${locked ? 'LOCK' : 'UNLOCK'}`);
    this.client.setLock(locked);
  }

  // ---- Live updates -----------------------------------------------------

  private pushState(state: HypervoltState): void {
    const { Characteristic } = this.platform;
    this.outlet.updateCharacteristic(Characteristic.On, state.releaseState === 'default');
    this.outlet.updateCharacteristic(
      Characteristic.OutletInUse,
      state.charging || state.trueMilliAmps > 0,
    );

    if (this.lock) {
      this.lock.updateCharacteristic(Characteristic.LockCurrentState, this.getLockCurrent());
      this.lock.updateCharacteristic(Characteristic.LockTargetState, this.getLockTarget());
    }
  }
}
