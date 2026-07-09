import { API } from 'homebridge';

import { PLATFORM_NAME } from './settings';
import { HypervoltPlatform } from './platform';

/**
 * This method registers the platform with Homebridge.
 */
export = (api: API) => {
  api.registerPlatform(PLATFORM_NAME, HypervoltPlatform);
};
