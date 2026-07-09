import { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';

import { HypervoltPlatform } from './platform';
import { HypervoltCharger, HypervoltClient, HypervoltState } from './hypervoltClient';

function setInfo(platform: HypervoltPlatform, accessory: PlatformAccessory, charger: HypervoltCharger): void {
  const { Service, Characteristic } = platform;
  accessory.getService(Service.AccessoryInformation)!
    .setCharacteristic(Characteristic.Manufacturer, 'Hypervolt')
    .setCharacteristic(Characteristic.Model, charger.model)
    .setCharacteristic(Characteristic.SerialNumber, charger.id);
}

/**
 * The charger itself, as an Outlet:
 *  - On          = charging enabled (release_state), stable for automations
 *  - OutletInUse = current is actually being delivered
 */
export class HypervoltOutletAccessory {
  private readonly outlet: Service;

  constructor(
    private readonly platform: HypervoltPlatform,
    private readonly accessory: PlatformAccessory,
    private readonly client: HypervoltClient,
    charger: HypervoltCharger,
  ) {
    const { Service, Characteristic } = this.platform;
    setInfo(this.platform, this.accessory, charger);

    // Migration: earlier versions put the lock on this same accessory. The lock
    // is now its own accessory, so strip any lock service left on the outlet.
    const staleLock = this.accessory.getService(Service.LockMechanism);
    if (staleLock) {
      this.accessory.removeService(staleLock);
    }

    this.outlet = this.accessory.getService(Service.Outlet)
      || this.accessory.addService(Service.Outlet, this.accessory.displayName);
    this.outlet.setCharacteristic(Characteristic.Name, this.accessory.displayName);

    this.outlet.getCharacteristic(Characteristic.On)
      .onGet(this.getOn.bind(this))
      .onSet(this.setOn.bind(this));

    this.outlet.getCharacteristic(Characteristic.OutletInUse)
      .onGet(this.getInUse.bind(this));

    this.client.on('update', (state: HypervoltState) => this.pushState(state));
  }

  /** On = charging enabled AND a car is connected (nothing to charge when unplugged). */
  private get chargingEnabled(): boolean {
    return this.client.state.releaseState === 'default' && this.client.state.pilotStatus !== 'A';
  }

  private getOn(): CharacteristicValue {
    return this.chargingEnabled;
  }

  private async setOn(value: CharacteristicValue): Promise<void> {
    const { Characteristic } = this.platform;
    if (value && this.client.state.pilotStatus === 'A') {
      this.platform.log.warn('Cannot start charging: no car is connected.');
      // Revert the toggle in the Home app.
      setTimeout(() => this.outlet.updateCharacteristic(Characteristic.On, false), 250);
      return;
    }
    this.platform.log.info(`Set charging: ${value ? 'ON' : 'OFF'}`);
    this.client.setCharging(Boolean(value));
  }

  private getInUse(): CharacteristicValue {
    return this.client.state.charging || this.client.state.trueMilliAmps > 0;
  }

  private pushState(state: HypervoltState): void {
    const { Characteristic } = this.platform;
    this.outlet.updateCharacteristic(Characteristic.On, this.chargingEnabled);
    this.outlet.updateCharacteristic(
      Characteristic.OutletInUse,
      state.charging || state.trueMilliAmps > 0,
    );
  }
}

/**
 * The cable lock, as its own LockMechanism accessory.
 */
export class HypervoltLockAccessory {
  private readonly lock: Service;

  constructor(
    private readonly platform: HypervoltPlatform,
    private readonly accessory: PlatformAccessory,
    private readonly client: HypervoltClient,
    charger: HypervoltCharger,
  ) {
    const { Service, Characteristic } = this.platform;
    setInfo(this.platform, this.accessory, charger);

    this.lock = this.accessory.getService(Service.LockMechanism)
      || this.accessory.addService(Service.LockMechanism, this.accessory.displayName);
    this.lock.setCharacteristic(Characteristic.Name, this.accessory.displayName);

    this.lock.getCharacteristic(Characteristic.LockCurrentState)
      .onGet(this.getLockCurrent.bind(this));

    this.lock.getCharacteristic(Characteristic.LockTargetState)
      .onGet(this.getLockTarget.bind(this))
      .onSet(this.setLockTarget.bind(this));

    this.client.on('update', () => this.pushState());
  }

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

  private pushState(): void {
    const { Characteristic } = this.platform;
    this.lock.updateCharacteristic(Characteristic.LockCurrentState, this.getLockCurrent());
    this.lock.updateCharacteristic(Characteristic.LockTargetState, this.getLockTarget());
  }
}

/**
 * A read-only "Charging" occupancy sensor: Detected while current is actually
 * flowing. Combined with the outlet it reveals the "ready, waiting for car"
 * state (outlet On, charging sensor Clear = plugged but the EV isn't charging).
 */
export class HypervoltChargingSensorAccessory {
  private readonly sensor: Service;

  constructor(
    private readonly platform: HypervoltPlatform,
    private readonly accessory: PlatformAccessory,
    private readonly client: HypervoltClient,
    charger: HypervoltCharger,
  ) {
    const { Service, Characteristic } = this.platform;
    setInfo(this.platform, this.accessory, charger);

    this.sensor = this.accessory.getService(Service.OccupancySensor)
      || this.accessory.addService(Service.OccupancySensor, this.accessory.displayName);
    this.sensor.setCharacteristic(Characteristic.Name, this.accessory.displayName);

    this.sensor.getCharacteristic(Characteristic.OccupancyDetected)
      .onGet(() => this.value());

    this.client.on('update', () => {
      this.sensor.updateCharacteristic(Characteristic.OccupancyDetected, this.value());
    });
  }

  private value(): CharacteristicValue {
    const { Characteristic } = this.platform;
    return this.client.state.charging
      ? Characteristic.OccupancyDetected.OCCUPANCY_DETECTED
      : Characteristic.OccupancyDetected.OCCUPANCY_NOT_DETECTED;
  }
}
