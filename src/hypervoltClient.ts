import { EventEmitter } from 'events';
import WebSocket from 'ws';
import type { Logging } from 'homebridge';

const KEYCLOAK_TOKEN_URL =
  'https://kc.prod.hypervolt.co.uk/realms/retail-customers/protocol/openid-connect/token';
const API_BASE = 'https://api.hypervolt.co.uk';
const WS_BASE = 'wss://api.hypervolt.co.uk';
const WS_ORIGIN = 'https://hypervolt.co.uk';
const CLIENT_ID = 'home-assistant';
const USER_AGENT = 'homebridge-hypervolt-charger';

/** Refresh the access token this long (ms) before it actually expires. */
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
/** WebSocket reconnect backoff bounds. */
const RECONNECT_MIN_MS = 3_000;
const RECONNECT_MAX_MS = 300_000;

export interface HypervoltCharger {
  id: string;
  model: string;
}

export type LockState = 'unlocked' | 'pending_lock' | 'locked';

export interface HypervoltState {
  /** True while a charge is actually being delivered (from the session socket). */
  charging: boolean;
  /** User intent / whether charging is enabled. `default` = enabled, `released` = user-stopped. */
  releaseState: 'default' | 'released';
  /** Physical cable lock state. */
  lockState: LockState;
  /** Actual current being delivered, milliamps (0 when idle). */
  trueMilliAmps: number;
  /** True when a car is plugged in (SAE J1772 pilot B or C). */
  carPlugged: boolean;
  /** Raw SAE J1772 pilot: A=unplugged, B=plugged idle, C=charging. Undefined until known. */
  pilotStatus?: 'A' | 'B' | 'C';
}

interface Tokens {
  accessToken: string;
  refreshToken: string;
  /** Absolute epoch ms when the access token expires. */
  expiresAt: number;
}

interface PendingRequest {
  id: string;
  method: string;
}

/**
 * Talks to a single Hypervolt V3 charger. Uses OAuth2 (Keycloak) auth plus two
 * WebSockets:
 *   - `/sync`: JSON-RPC — settings snapshot/apply (lock, release, current) and
 *     unsolicited pilot-status pushes. Requires a `login` handshake.
 *   - `/session/in-progress`: read-only, no auth handshake — pushes plain-JSON
 *     live session objects (charging, current, energy).
 * Emits `update` with the latest cached state on any change, and `ready` once.
 */
export class HypervoltClient extends EventEmitter {
  readonly state: HypervoltState = {
    charging: false,
    releaseState: 'default',
    lockState: 'unlocked',
    trueMilliAmps: 0,
    carPlugged: false,
  };

  private tokens?: Tokens;
  private chargerId?: string;
  private closed = false;
  private authenticated = false;

  private syncWs?: WebSocket;
  private sessionWs?: WebSocket;
  private syncReconnectTimer?: NodeJS.Timeout;
  private sessionReconnectTimer?: NodeJS.Timeout;
  private syncReconnectDelay = RECONNECT_MIN_MS;
  private sessionReconnectDelay = RECONNECT_MIN_MS;

  /** Recent outbound /sync requests, so we can map an id-only reply to its method. */
  private readonly pending: PendingRequest[] = [];
  private firstReady = false;

  constructor(
    private readonly email: string,
    private readonly password: string,
    private readonly log: Logging,
  ) {
    super();
  }

  // ---- Auth -------------------------------------------------------------

  private async login(): Promise<void> {
    if (this.tokens?.refreshToken) {
      try {
        await this.requestToken({
          grant_type: 'refresh_token',
          refresh_token: this.tokens.refreshToken,
        });
        return;
      } catch (err) {
        this.log.debug('Token refresh failed, falling back to password login:', String(err));
      }
    }
    await this.requestToken({
      grant_type: 'password',
      scope: 'openid profile email offline_access',
      username: this.email,
      password: this.password,
    });
  }

  private async requestToken(extra: Record<string, string>): Promise<void> {
    const body = new URLSearchParams({ client_id: CLIENT_ID, ...extra });
    const res = await fetch(KEYCLOAK_TOKEN_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': USER_AGENT,
      },
      body: body.toString(),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const authError = res.status >= 400 && res.status < 500;
      throw new Error(
        `${authError ? 'Authentication' : 'Connection'} error from Keycloak `
        + `(${res.status}): ${text.slice(0, 200)}`,
      );
    }
    const json = (await res.json()) as {
      access_token: string;
      refresh_token: string;
      expires_in: number;
    };
    this.tokens = {
      accessToken: json.access_token,
      refreshToken: json.refresh_token,
      expiresAt: Date.now() + json.expires_in * 1000,
    };
  }

  private async ensureFreshToken(): Promise<void> {
    if (!this.tokens || Date.now() > this.tokens.expiresAt - TOKEN_REFRESH_MARGIN_MS) {
      await this.login();
    }
  }

  // ---- Discovery --------------------------------------------------------

  /** Fetches the chargers on the account. Requires a valid token. */
  async listChargers(): Promise<HypervoltCharger[]> {
    await this.ensureFreshToken();
    const res = await fetch(`${API_BASE}/users/me?includes=chargers`, {
      headers: {
        authorization: `Bearer ${this.tokens!.accessToken}`,
        'user-agent': USER_AGENT,
      },
    });
    if (!res.ok) {
      throw new Error(`Failed to list chargers (${res.status})`);
    }
    const json = (await res.json()) as { chargers?: Array<{ id: string; model?: string }> };
    return (json.chargers ?? []).map((c) => ({ id: String(c.id), model: c.model ?? 'Hypervolt' }));
  }

  // ---- Connection lifecycle --------------------------------------------

  /** Authenticates and opens both WebSockets for the given charger. */
  async connect(chargerId: string): Promise<void> {
    this.chargerId = chargerId;
    this.closed = false;
    await this.ensureFreshToken();
    this.openSyncSocket();
    this.openSessionSocket();
  }

  private wsHeaders() {
    return { origin: WS_ORIGIN, 'user-agent': USER_AGENT };
  }

  private openSyncSocket(): void {
    if (this.closed || !this.chargerId) {
      return;
    }
    this.authenticated = false;
    const ws = new WebSocket(`${WS_BASE}/ws/charger/${this.chargerId}/sync`, { headers: this.wsHeaders() });
    this.syncWs = ws;

    ws.on('open', () => {
      this.log.debug('Sync socket open, authenticating');
      this.send('login', { token: this.tokens!.accessToken, version: 3 });
    });
    ws.on('message', (data) => this.onSyncMessage(data.toString()));
    ws.on('error', (err) => this.log.debug('Sync socket error:', err.message));
    ws.on('close', (code) => {
      this.log.debug(`Sync socket closed (${code})`);
      this.scheduleSyncReconnect();
    });
  }

  private openSessionSocket(): void {
    if (this.closed || !this.chargerId) {
      return;
    }
    // Read-only, no login handshake; the server pushes plain-JSON session objects.
    const ws = new WebSocket(
      `${WS_BASE}/ws/charger/${this.chargerId}/session/in-progress`,
      { headers: this.wsHeaders() },
    );
    this.sessionWs = ws;

    ws.on('open', () => {
      this.log.debug('Session socket open');
      this.sessionReconnectDelay = RECONNECT_MIN_MS;
    });
    ws.on('message', (data) => this.onSessionMessage(data.toString()));
    ws.on('error', (err) => this.log.debug('Session socket error:', err.message));
    ws.on('close', (code) => {
      this.log.debug(`Session socket closed (${code})`);
      this.scheduleSessionReconnect();
    });
  }

  private scheduleSyncReconnect(): void {
    if (this.closed || this.syncReconnectTimer) {
      return;
    }
    const delay = this.syncReconnectDelay;
    this.syncReconnectDelay = Math.min(this.syncReconnectDelay * 1.7, RECONNECT_MAX_MS);
    this.log.debug(`Reconnecting sync socket in ${Math.round(delay / 1000)}s`);
    this.syncReconnectTimer = setTimeout(async () => {
      this.syncReconnectTimer = undefined;
      try {
        await this.ensureFreshToken();
        this.openSyncSocket();
      } catch (err) {
        this.log.debug('Sync reconnect auth failed:', String(err));
        this.scheduleSyncReconnect();
      }
    }, delay);
  }

  private scheduleSessionReconnect(): void {
    if (this.closed || this.sessionReconnectTimer) {
      return;
    }
    const delay = this.sessionReconnectDelay;
    this.sessionReconnectDelay = Math.min(this.sessionReconnectDelay * 1.7, RECONNECT_MAX_MS);
    this.sessionReconnectTimer = setTimeout(() => {
      this.sessionReconnectTimer = undefined;
      this.openSessionSocket();
    }, delay);
  }

  /** Permanently closes the client (called on Homebridge shutdown). */
  close(): void {
    this.closed = true;
    for (const t of [this.syncReconnectTimer, this.sessionReconnectTimer]) {
      if (t) {
        clearTimeout(t);
      }
    }
    this.syncReconnectTimer = undefined;
    this.sessionReconnectTimer = undefined;
    this.syncWs?.close();
    this.sessionWs?.close();
  }

  // ---- /sync messaging --------------------------------------------------

  private nextId(): string {
    // Microsecond-ish monotonic id; uniqueness is all that matters.
    return (process.hrtime.bigint() / 1000n).toString();
  }

  private send(method: string, params?: unknown): void {
    if (!this.syncWs || this.syncWs.readyState !== WebSocket.OPEN) {
      this.log.debug(`Dropping "${method}" — sync socket not open`);
      return;
    }
    const id = this.nextId();
    const msg: Record<string, unknown> = { jsonrpc: '2.0', id, method };
    if (params !== undefined) {
      msg.params = params;
    }
    this.pending.push({ id, method });
    if (this.pending.length > 20) {
      this.pending.shift();
    }
    this.syncWs.send(JSON.stringify(msg));
  }

  private methodForId(id: string): string | undefined {
    const idx = this.pending.findIndex((p) => p.id === id);
    if (idx === -1) {
      return undefined;
    }
    return this.pending.splice(idx, 1)[0].method;
  }

  private onSyncMessage(raw: string): void {
    this.emit('raw', 'sync', raw);
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      this.log.debug('Ignoring non-JSON sync frame');
      return;
    }

    if (msg.error) {
      this.log.debug('RPC error:', JSON.stringify(msg.error));
      return;
    }

    // Correlate reply id -> the method we sent, since replies omit `method`.
    const method: string | undefined = msg.method ?? (msg.id ? this.methodForId(String(msg.id)) : undefined);

    switch (method) {
      case 'login':
        this.onLogin(msg.result);
        break;
      case 'sync.snapshot':
      case 'sync.apply':
        this.applyStateArray(msg.result ?? msg.params);
        break;
      case 'get.session':
      case 'session':
        // On V3 the server pushes live session data over the sync socket as an
        // unsolicited `get.session` frame (requesting it is rejected).
        this.applySession(msg.result ?? msg.params);
        break;
      case 'get.pilot_status':
        this.applyPilot(msg.result ?? msg.params);
        break;
      default:
        // Fall back to shape-sniffing for unsolicited pushes.
        if (msg.params && typeof msg.params === 'object') {
          if ('pilot_status' in msg.params) {
            this.applyPilot(msg.params);
          }
          if ('charging' in msg.params) {
            this.applySession(msg.params);
          }
        }
        break;
    }
  }

  private onLogin(result: any): void {
    if (result?.authenticated) {
      this.authenticated = true;
      this.syncReconnectDelay = RECONNECT_MIN_MS;
      this.log.debug('Sync socket authenticated');
      this.send('sync.snapshot');
    } else {
      this.log.warn('Sync socket authentication rejected; reconnecting');
      this.syncWs?.close();
    }
  }

  // ---- /session messaging ----------------------------------------------

  private onSessionMessage(raw: string): void {
    this.emit('raw', 'session', raw);
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      this.log.debug('Ignoring non-JSON session frame');
      return;
    }
    this.applySession(msg);
  }

  // ---- State parsing ----------------------------------------------------

  /** Snapshot results and sync.apply pushes are arrays of single-key objects. */
  private applyStateArray(arr: unknown): void {
    if (!Array.isArray(arr)) {
      return;
    }
    let changed = false;
    for (const item of arr) {
      if (!item || typeof item !== 'object') {
        continue;
      }
      const obj = item as Record<string, unknown>;
      if (typeof obj.lock_state === 'string') {
        this.state.lockState = obj.lock_state as LockState;
        changed = true;
      }
      if (typeof obj.release_state === 'string') {
        this.state.releaseState = obj.release_state === 'released' ? 'released' : 'default';
        changed = true;
      }
    }
    if (changed) {
      this.emitReadyAndUpdate();
    }
  }

  private applySession(result: any): void {
    if (!result || typeof result !== 'object') {
      return;
    }
    let changed = false;
    if (typeof result.charging === 'boolean' && result.charging !== this.state.charging) {
      this.state.charging = result.charging;
      changed = true;
    }
    if (typeof result.true_milli_amps === 'number' && result.true_milli_amps !== this.state.trueMilliAmps) {
      this.state.trueMilliAmps = result.true_milli_amps;
      changed = true;
    }
    if (changed) {
      this.emitReadyAndUpdate();
    }
  }

  private applyPilot(result: any): void {
    const status = result?.pilot_status;
    if (status === 'A' || status === 'B' || status === 'C') {
      const plugged = status !== 'A';
      if (status !== this.state.pilotStatus || plugged !== this.state.carPlugged) {
        this.state.pilotStatus = status;
        this.state.carPlugged = plugged;
        this.emitReadyAndUpdate();
      }
    }
  }

  private emitReadyAndUpdate(): void {
    if (!this.firstReady) {
      this.firstReady = true;
      this.emit('ready', this.state);
    }
    this.emit('update', this.state);
  }

  // ---- Commands ---------------------------------------------------------

  /** Enable (true) or stop (false) charging. Note the API `release` is inverted. */
  setCharging(on: boolean): void {
    // Optimistic local update so HomeKit feels responsive; the socket confirms.
    this.state.releaseState = on ? 'default' : 'released';
    this.send('sync.apply', { release: !on });
    this.emit('update', this.state);
  }

  /** Lock (true) or unlock (false) the charging cable. */
  setLock(locked: boolean): void {
    this.send('sync.apply', { is_locked: locked });
  }

  get isAuthenticated(): boolean {
    return this.authenticated;
  }
}
