import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { WebSocket } from 'ws';
import {
  DriveTarget,
  EnvironmentSimulation,
  PendingApproval,
  ProtocolLogEntry,
  SelectionMode,
  SiblingConfig,
  SystemSnapshot,
  TransferRecord,
  TransportId,
  TransportTelemetry,
  TransferProgress,
  PcVolume,
  StandbyLink,
  PcPower,
  AutostartInfo,
} from '../shared/types.js';
import {
  computeSubtreeBytes,
  executeCopyOrMove,
  getDriveStats,
  listVolumes,
  resolveSafePath,
} from './vfsService.js';
import { BtDialStrategy, btLinkModel, normalizeBtLink, parseBtEndpoint } from './btLink.js';
import { RUNTIME_ROOT } from './seedStorage.js';

/**
 * The preview keeps its shared-file history and its drive-reach switch on disk, exactly as the Windows
 * engine keeps them in %APPDATA%\ChainIt: a history that empties when the process exits is a session
 * log, not a history, and a reach switch that resets on restart is not a decision.
 */
const HISTORY_FILE = path.join(RUNTIME_ROOT, 'transfer-history.json');
const SETTINGS_FILE = path.join(RUNTIME_ROOT, 'settings.json');

/**
 * The chunk size a transport is driven with (v2.0.0), mirroring `transferChunkBytesFor` in the
 * Windows engine: RFCOMM is one serialized stream over a radio, so a 2 MiB chunk there is seconds of
 * silence and a dropped link throws all of it away. 256 KiB keeps a chunk short enough to retry.
 */
export function chunkBytesFor(transportId: TransportId | null): number {
  return transportId === 'bluetooth' ? 256 * 1024 : 2 * 1024 * 1024;
}

/** How many streams a transport runs: RFCOMM is serialized, an IP link is not. */
export function workersFor(transportId: TransportId | null): number {
  return transportId === 'bluetooth' ? 1 : 4;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Byte counts for sentences. Never a denominator nobody measured. */
function fmtBytes(b: number): string {
  if (b >= 1024 * 1024 * 1024) return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  if (b >= 1024) return `${Math.round(b / 1024)} KB`;
  return `${b} B`;
}

const BEACON_EPOCH_SEC = 900;
const SIBLING_BEACON_SECRET = Buffer.alloc(32, 0x42);

class ChainItEngine {
  selectionMode: SelectionMode = 'auto';
  manualTransportId: TransportId = 'wifi_lan';
  activeTransportId: TransportId | null = 'wifi_lan';

  environment: EnvironmentSimulation = {
    usbPlugged: false,
    sharedWifiAvailable: true,
    localHotspotActive: false,
    bluetoothEnabled: true,
    onlineP2pEnabled: false,
    phoneScreenLocked: true, // Starts locked in pocket to prove Sibling screen-off VFS!
    phoneBatteryPct: 86,
    // This runtime simulates the phone, so the battery detail is simulated with it - the same fields a
    // real phone reports from BatteryManager (percent, plug, temperature, when it was last seen).
    phoneCharging: true,
    phoneChargeSource: 'ac',
    phoneTemperatureC: 31.4,
    phoneSeenMs: Date.now(),
    phoneTelemetryLive: true,
    // The preview starts with a simulated phone that has already answered a ping on the LAN, so it
    // has a known percentage and a named carrier. Both are updated by markPhoneTelemetry whenever a
    // link actually reaches the handset - including the Bluetooth one (v1.9.0).
    phoneBatteryKnown: true,
    phoneTelemetryTransport: 'wifi_lan',
  };

  /**
   * Whether "/" may name another volume ("/D:", "/E:", removable, mapped). On Windows this is a real
   * switch over the filesystem's reach, persisted and shown on the Link tab; the preview mirrors the
   * contract so the UI and the API tests exercise the same shapes.
   */
  allowOtherDrives = true;

  sibling: SiblingConfig = {
    enabled: true,
    connected: true,
    manualConnectedWhenNotSibling: true,
    autoConnectOnRange: true,
    autoMountZDrive: true,
    zeroPromptTransfers: true,
    allowScreenOffVfs: true,
    zDriveMounted: true,
    peerDeviceName: 'Galaxy S24 Ultra',
    peerModel: 'SM-S928B',
    peerAndroidVersion: 'Android 15',
    ed25519Fingerprint: '9F82:C1D4:B8E7:04A1:E330:2F9D:118A:4C5B',
    currentBleBeaconHex: '',
    beaconSecondsRemaining: 900,
  };

  pendingApprovals: PendingApproval[] = [];
  transfers: TransferRecord[] = [];
  logs: ProtocolLogEntry[] = [];
  serverPort = 4173;
  siblingKey = 'CHAINIT-SIBLING';
  /** Manually pinned endpoint: an IPv4 address or a native Bluetooth link such as bt://AA:BB:CC:DD:EE:FF */
  manualPhoneEndpoint = '';

  /**
   * Bluetooth link state produced by real dials through `btLinkModel` - never assumed.
   * `btLinkUp` is false until a dial reached the simulated handset's ChainIt listener.
   */
  btLinkUp = false;
  btActiveEndpoint = '';
  btLastStrategy: BtDialStrategy = 'none';
  private btDialedEndpoint = '';
  /** Endpoint + radio conditions the current link was dialled under, so a change forces a re-dial. */
  private btDialedSignature = '';

  /* --------------------------------------------------------------------- *
   *  v3.0.0 - a link that is already there
   *
   *  Bluetooth used to be armed only as a side-effect of Wi-Fi traffic: the endpoint was learned
   *  from a UDP beacon or a Wi-Fi ping, and the periodic "arm the native link" attempt lived inside
   *  the beacon handler. Switching Wi-Fi off therefore removed the very mechanism that kept
   *  Bluetooth alive, and finding the phone again meant a paired-device sweep with a cold dial and
   *  tens of seconds of backoff. These fields are the replacement: a standby link that is dialled
   *  and kept warm by its own loop, from an endpoint that survives a restart.
   * --------------------------------------------------------------------- */

  /** Keep a Bluetooth link warm even while a faster transport carries the traffic. Persisted. */
  btAlwaysArmed = true;

  /**
   * The handset the standby loop dials, remembered across restarts. A cold start with Wi-Fi off has
   * nothing else to go on: without this the first dial must re-run SDP or sweep every paired device,
   * which is the multi-second wait this field exists to remove. Persisted in settings.json.
   */
  standbyEndpoint = '';

  /** Consecutive unanswered probes per endpoint, so a dead link stops being reported available. */
  private probeFailures = new Map<string, number>();

  standby: StandbyLink = {
    armed: false,
    transportId: null,
    endpoint: '',
    source: 'none',
    warm: false,
    keepalives: 0,
    keepaliveReplies: 0,
    ageMs: -1,
    consecutiveFailures: 0,
    dials: 0,
    failovers: 0,
    failoverDials: 0,
    reason: '',
  };

  /**
   * This PC's own power state, for the phone to show (v3.0.0).
   *
   * The preview runs on a machine whose power state Node can read for real (`os` gives nothing, but
   * the platform does), so this starts unknown and is only ever set by a reading that actually
   * arrived. A desktop with no battery reports `known: false` and the phone says so, instead of
   * drawing a gauge for a battery that does not exist.
   */
  pcPower: PcPower = {
    known: false,
    pct: 0,
    onAc: true,
    charging: false,
    saving: false,
    formFactor: 'unknown',
    ageMs: -1,
  };

  /**
   * Whether ChainIt starts with Windows (v3.0.0).
   *
   * `enabled` is the choice and `installed` is what the registry says; they are separate because a
   * Run key that could not be written - group policy, a portable copy on a read-only volume - has to
   * be reported as a failure rather than silently assumed. A toggle that lies is worse than no
   * toggle, because the user stops checking it.
   */
  autostart: AutostartInfo = {
    enabled: true,
    installed: false,
    command: '',
    problem: 'this preview runtime cannot write the Windows Run key',
  };

  /**
   * Points the link model at the handset the pinned endpoint names, using the radio conditions
   * from the environment simulation. Called before every dial and before every snapshot, so the
   * model and the reported state can never disagree about what the radio is doing.
   */
  /**
   * Records that telemetry arrived, and which link carried it.
   *
   * Mirrors the native engine's single telemetry fold (v1.9.0). Keeping one writer means a reading
   * can never be refreshed by a path that never spoke to the phone, and `phoneBatteryKnown` is only
   * ever set by an actual arrival - so a client cannot draw a percentage nobody measured.
   */
  markPhoneTelemetry(transport: string) {
    this.environment.phoneSeenMs = Date.now();
    this.environment.phoneTelemetryTransport = transport;
    this.environment.phoneBatteryKnown = true;
  }

  private syncBtHandset() {
    const parsed = parseBtEndpoint(this.manualPhoneEndpoint);
    if (this.manualPhoneEndpoint.startsWith('bt://') && this.environment.bluetoothEnabled && parsed) {
      btLinkModel.setHandset({
        address: parsed.address,
        listening: this.environment.btListenerOpen !== false,
        channel: this.environment.btRfcommChannel ?? 7,
        sdpVisible: this.environment.btSdpVisible !== false,
      });
      return;
    }
    btLinkModel.setHandset(null);
    this.btLinkUp = false;
    this.btActiveEndpoint = '';
    this.btDialedSignature = '';
    this.btDialedEndpoint = '';
  }

  /**
   * Dials (or reuses the keep-alive channel for) a bt:// endpoint and records the outcome.
   * Returns the dial result so callers - the connect handler, the probe endpoint - can report
   * the actual cause of a failure instead of a generic "could not connect".
   */
  dialBluetoothEndpoint(
    endpoint: string,
    options: { forgetCache?: boolean; force?: boolean } = {}
  ) {
    if (options.forgetCache) {
      const parsed = parseBtEndpoint(endpoint);
      if (parsed) btLinkModel.forgetChannel(parsed.address);
      this.btDialedEndpoint = '';
    }
    this.syncBtHandset();
    const alreadyUp = !options.force && this.btLinkUp && this.btDialedEndpoint === endpoint;
    if (alreadyUp) {
      // The native engine keeps three RFCOMM channels open and serves a whole browsing session
      // over them, so a warm link costs no dial at all. Nothing is counted here: served-request
      // totals are incremented where a phone request is actually served (see index.ts).
      return {
        ok: true,
        endpoint: this.btActiveEndpoint,
        channel: btLinkModel.cachedChannel(parseBtEndpoint(endpoint)?.address ?? ''),
        strategy: 'cached' as BtDialStrategy,
        error: '',
        durationMs: 0,
        reused: true,
      };
    }
    const result = btLinkModel.dial(endpoint);
    this.btLastStrategy = result.strategy;
    this.btLinkUp = result.ok;
    this.btActiveEndpoint = result.ok ? result.endpoint : '';
    this.btDialedEndpoint = endpoint;
    // A dial that reached the handset is also a telemetry arrival: on the native engine the same
    // RFCOMM exchange carries /chainit/ping's battery payload, so a Bluetooth-only link has live
    // battery detail with the plug and the temperature. That parity - not just file bytes - is what
    // the offline transport has to deliver, and it is what the contract test asserts.
    if (result.ok) this.markPhoneTelemetry('bluetooth');
    // Record the radio conditions this dial was made under, so a later refresh knows whether
    // anything actually changed. Without this a re-dial would happen on every refresh.
    this.btDialedSignature = `${endpoint}|${this.environment.btListenerOpen !== false}|${
      this.environment.btSdpVisible !== false
    }|${this.environment.btRfcommChannel ?? 7}`;
    return { ...result, reused: false };
  }

  /**
   * Re-dials the pinned Bluetooth endpoint after something changed underneath it - the radio was
   * toggled, the listener closed, the channel moved. Returns null when no Bluetooth endpoint is
   * pinned, so callers can tell "nothing to do" from "the dial failed".
   */
  refreshBluetoothLink() {
    if (!this.manualPhoneEndpoint.startsWith('bt://') || !this.environment.bluetoothEnabled) {
      return null;
    }
    const signature = `${this.manualPhoneEndpoint}|${this.environment.btListenerOpen !== false}|${
      this.environment.btSdpVisible !== false
    }|${this.environment.btRfcommChannel ?? 7}`;
    if (signature === this.btDialedSignature && this.btLinkUp) {
      return null;   // unchanged and already up: no dial, no counters moved
    }
    this.btDialedSignature = signature;
    return this.dialBluetoothEndpoint(this.manualPhoneEndpoint, { force: true });
  }

  private wsClients = new Set<WebSocket>();

  constructor() {
    this.loadPersisted();
    this.recomputeState();
    this.addLog(
      'SIBLING',
      'Sibling bond verified — zero-touch auto-connect active',
      'Ed25519 mutual identity verified; phone screen is OFF in pocket, hardware BLE ScanFilter + Wi-Fi LAN ready.'
    );
    this.addLog(
      'VFS',
      'Auto-mounted Android storage as Z:\\ (RFC 4918 WebDAV + ChainIt VFS)',
      'Serving /storage/emulated/0 with <3ms directory listing latency and zero phone prompts.'
    );
  }

  registerClient(ws: WebSocket) {
    this.wsClients.add(ws);
    ws.on('close', () => {
      this.wsClients.delete(ws);
    });
  }

  broadcast(eventType: 'snapshot' | 'vfs_changed' = 'snapshot', payload?: unknown) {
    const msg = JSON.stringify({
      type: eventType,
      snapshot: this.getSnapshot(),
      payload,
    });
    for (const client of this.wsClients) {
      if (client.readyState === 1) {
        client.send(msg);
      }
    }
  }

  addLog(layer: ProtocolLogEntry['layer'], summary: string, detail: string) {
    const entry: ProtocolLogEntry = {
      id: crypto.randomUUID().slice(0, 8),
      timestampMs: Date.now(),
      layer,
      summary,
      detail,
    };
    this.logs.unshift(entry);
    if (this.logs.length > 60) {
      this.logs.length = 60;
    }
  }

  private computeRotatingBeacon(): { hex: string; remaining: number } {
    const nowSec = Math.floor(Date.now() / 1000);
    const epoch = Math.floor(nowSec / BEACON_EPOCH_SEC);
    const remaining = BEACON_EPOCH_SEC - (nowSec % BEACON_EPOCH_SEC);

    const epochBuf = Buffer.alloc(8);
    epochBuf.writeBigUInt64BE(BigInt(epoch));
    const roleBuf = Buffer.from([2]); // AndroidPhone = 2

    const hmac = crypto.createHmac('sha256', SIBLING_BEACON_SECRET);
    hmac.update(epochBuf);
    hmac.update(roleBuf);
    const hex = hmac.digest('hex').slice(0, 16).toUpperCase();
    return { hex, remaining };
  }

  private scoreLink(params: {
    id: TransportId;
    available: boolean;
    speedMBps: number;
    rttMs: number;
    packetLossRatio: number;
    signalPct: number;
    powerCostIndex: number;
  }): number {
    if (!params.available) return 0;
    const bwScore =
      100 * Math.min(1, Math.max(0, Math.log10(params.speedMBps + 1) / Math.log10(500)));
    const latencyScore = 100 * Math.min(1, Math.max(0, 1 - params.rttMs / 150));
    const reliabilityScore =
      100 * (1 - params.packetLossRatio) * Math.min(1, Math.max(0, params.signalPct / 100));
    const powerPenalty = params.powerCostIndex;

    let composite =
      0.45 * bwScore + 0.25 * latencyScore + 0.2 * reliabilityScore - 0.1 * powerPenalty;

    if (this.activeTransportId === params.id) {
      composite += 6.0; // Hysteresis bonus prevents link flapping
    }

    return Math.round(Math.min(100, Math.max(0, composite)) * 10) / 10;
  }

  buildTransportTelemetry(): TransportTelemetry[] {
    const env = this.environment;

    const rawList: Omit<TransportTelemetry, 'score' | 'isActive'>[] = [
      {
        id: 'usb_rndis',
        name: 'USB Direct (RNDIS / ADB)',
        shortName: 'USB Direct',
        category: 'Wired Offline',
        isOffline: true,
        available: env.usbPlugged,
        canBootstrapOnDemand: false,
        speedMBps: 420,
        rttMs: 0.4,
        packetLossRatio: 0.0,
        signalPct: 100,
        powerCostIndex: 0,
        statusNote: env.usbPlugged
          ? 'USB-C high-speed data + charging phone'
          : 'Cable unplugged (plug in for 420 MB/s)',
      },
      {
        id: 'wifi_lan',
        name: 'Wi-Fi LAN (5 GHz mDNS)',
        shortName: 'Wi-Fi LAN',
        category: 'LAN Offline',
        isOffline: true,
        available: env.sharedWifiAvailable,
        canBootstrapOnDemand: false,
        speedMBps: 94.5,
        rttMs: 2.6,
        packetLossRatio: 0.001,
        signalPct: 96,
        powerCostIndex: 15,
        statusNote: env.sharedWifiAvailable
          ? 'Discovered via _chainit._tcp.local. on 5 GHz'
          : 'No shared Wi-Fi router detected',
      },
      {
        id: 'local_hotspot',
        name: 'Local Hotspot (5 GHz SoftAP)',
        shortName: 'Local Hotspot',
        category: 'Direct Offline',
        isOffline: true,
        available: env.localHotspotActive,
        canBootstrapOnDemand: env.bluetoothEnabled,
        speedMBps: 72.4,
        rttMs: 3.8,
        packetLossRatio: 0.001,
        signalPct: 98,
        powerCostIndex: 28,
        statusNote: env.localHotspotActive
          ? 'Router-free 5 GHz direct SoftAP active'
          : env.bluetoothEnabled
            ? 'Standby — can auto-spin-up via BLE GATT with zero router'
            : 'Requires Bluetooth BLE or manual activation',
      },
      {
        id: 'bluetooth',
        name: 'Bluetooth (Native RFCOMM + PAN)',
        shortName: 'Bluetooth',
        category: 'WPAN Offline',
        isOffline: true,
        available: env.bluetoothEnabled,
        canBootstrapOnDemand: false,
        speedMBps: 2.1,
        rttMs: 18.0,
        packetLossRatio: 0.004,
        signalPct: 92,
        powerCostIndex: 8,
        statusNote: env.bluetoothEnabled
          ? 'Native RFCOMM sockets (AF_BTH <-> BluetoothServerSocket) carrying Z:\\ VFS + WebDAV with zero Wi-Fi'
          : 'Bluetooth radio disabled — pair once to arm native RFCOMM',
      },
      {
        id: 'online_p2p',
        name: 'Online P2P (QUIC / WebRTC)',
        shortName: 'Online P2P',
        category: 'Pluggable Online',
        isOffline: false,
        available: env.onlineP2pEnabled,
        canBootstrapOnDemand: false,
        speedMBps: 24.0,
        rttMs: 38.0,
        packetLossRatio: 0.006,
        signalPct: 90,
        powerCostIndex: 48,
        statusNote: env.onlineP2pEnabled
          ? 'Pluggable remote P2P tunnel active across networks'
          : 'Pluggable Phase-2 module (toggle on to simulate remote internet access)',
      },
    ];

    // A transport that has stopped answering is down now, not when its TTL expires (v3.0.0). The
    // note is rewritten too: "No shared Wi-Fi router detected" would be a guess about the cause, and
    // what is actually known is that the last two probes went unanswered.
    const gated = rawList.map((item) => {
      const failures = this.probeFailureCount(item.id);
      if (item.available && failures >= ChainItEngine.PROBE_FAILURE_LIMIT) {
        return {
          ...item,
          available: false,
          statusNote: `the last ${failures} probes went unanswered, so this link is treated as down immediately rather than for another few seconds`,
        };
      }
      return item;
    });

    const scored = gated.map((item) => ({
      ...item,
      score: this.scoreLink(item),
      isActive: false,
    }));

    return scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.speedMBps - a.speedMBps;
    });
  }

  /**
   * Where the standby link's endpoint comes from, in the order the native engine resolves it (v3.0.0).
   *
   * 1. `persisted` - the handset that answered last time, read back from settings.json. A cold start
   *    with Wi-Fi off has nothing else to go on, and this is the difference between one warm dial and
   *    a sweep of every paired device.
   * 2. `learned` - an endpoint the phone reported for itself in a ping reply or a UDP beacon.
   * 3. `paired` - enumeration of the Bluetooth stack's own cache, which costs no inquiry scan.
   *
   * The source is returned alongside the endpoint because "armed from a remembered handset" and
   * "armed after a 12-second sweep" are the same state with completely different costs, and a UI that
   * cannot tell them apart cannot explain a slow first link.
   */
  resolveStandbyEndpoint(): { endpoint: string; source: StandbyLink['source'] } {
    // An address the user typed is a decision, not a suggestion - the same rule the engine already
    // applies to a pinned link when deciding whether to promote a hotspot. It therefore outranks the
    // handset the engine remembered on its own, which could otherwise quietly take over from an
    // endpoint somebody chose deliberately.
    const pinned = normalizeBtLink(this.manualPhoneEndpoint);
    if (pinned) return { endpoint: this.withKnownChannel(pinned), source: 'pinned' };

    const persisted = normalizeBtLink(this.standbyEndpoint);
    if (persisted) return { endpoint: this.withKnownChannel(persisted), source: 'persisted' };

    const learned = normalizeBtLink(btLinkModel.learnedEndpoint);
    if (learned) return { endpoint: this.withKnownChannel(learned), source: 'learned' };

    const paired = normalizeBtLink(this.environment.btPairedAddress ?? '');
    if (paired) return { endpoint: this.withKnownChannel(paired), source: 'paired' };

    return { endpoint: '', source: 'none' };
  }

  /**
   * Fills in the RFCOMM channel for an endpoint that does not name one (v3.0.0).
   *
   * A user pins `bt://AA:BB:CC:DD:EE:FF` because that is the address Windows shows them; nobody knows
   * the channel off by heart. But an endpoint reported without one implies an SDP lookup on every
   * dial, and after the first success that lookup is not going to happen - the channel is cached. So
   * the standby reports the endpoint it will actually dial, which is also what makes "warm" a claim
   * the UI can show next to a concrete address instead of a vague one.
   */
  private withKnownChannel(endpoint: string): string {
    const parsed = parseBtEndpoint(endpoint);
    if (!parsed || parsed.channel > 0) return endpoint;
    const cached = btLinkModel.cachedChannel(parsed.address);
    return cached > 0 ? `bt://${parsed.address}:${cached}` : endpoint;
  }

  /**
   * One keep-alive on the standby link (v3.0.0).
   *
   * This is the loop that makes "when the Wi-Fi goes off the connectivity stays there" true, and the
   * reason it can: nothing here reads a UDP beacon, so it keeps running when Wi-Fi is off, when the
   * phone is in a pocket, and when the two are on different networks entirely.
   *
   * A keep-alive reuses a parked channel when one is warm, which is why a link held open for an hour
   * costs one dial and not sixty. When the far end does not answer, the channel is dropped and the
   * next tick re-dials - with a backoff of 1/2/4/8 s that never reaches the 30 s a *forgotten* device
   * gets, because a handset that was answering four seconds ago is not a stranger.
   */
  standbyTick(): void {
    const want = this.resolveStandbyEndpoint();
    this.standby.endpoint = want.endpoint;
    this.standby.source = want.source;
    this.standby.transportId = want.endpoint ? 'bluetooth' : null;

    const refuse = (reason: string) => {
      this.standby.armed = false;
      this.standby.warm = false;
      this.standby.reason = reason;
      btLinkModel.clearParked();
    };

    if (!this.btAlwaysArmed) {
      refuse(
        'the Bluetooth standby is switched off, so taking over from Wi-Fi needs a fresh discovery and dial'
      );
      return;
    }
    if (!this.environment.bluetoothEnabled) {
      refuse('the Bluetooth radio on this PC is off');
      return;
    }
    if (!want.endpoint) {
      refuse('no handset is remembered, learned or paired, so there is nothing to keep warm');
      return;
    }

    this.standby.armed = true;
    this.standby.reason = '';

    // Point the link model at the handset this endpoint names, using the radio conditions from the
    // environment, so a keep-alive is judged against the same radio a real dial would meet.
    this.syncBtHandsetFor(want.endpoint);

    const dialsBefore = btLinkModel.dials;
    const warm = btLinkModel.takeParkedChannel(want.endpoint);
    let answered: boolean;

    if (warm) {
      // An idle RFCOMM channel is not a proof of life on its own: the far end can have dozed, been
      // re-paired, or walked out of range since it was parked. The keep-alive still has to be sent.
      btLinkModel.noteReusedRequest();
      answered = this.standbyPeerAnswers();
    } else {
      const res = btLinkModel.dial(want.endpoint, 2500);
      answered = res.ok;
      if (answered) {
        btLinkModel.noteDialedRequest();
        // Remember the handset that answered: this is what makes the next cold start warm.
        if (normalizeBtLink(this.standbyEndpoint) !== res.endpoint) {
          this.standbyEndpoint = res.endpoint;
          this.persistSettings();
        }
      }
    }

    btLinkModel.noteKeepalive(answered);
    this.standby.keepalives += 1;
    this.standby.dials += btLinkModel.dials - dialsBefore;

    if (answered) {
      this.standby.keepaliveReplies += 1;
      this.standby.consecutiveFailures = 0;
      this.standby.warm = true;
      this.standby.ageMs = 0;
      // Park the channel again, so the next keep-alive - and any failover - needs no dial.
      btLinkModel.parkChannel(want.endpoint);
      // A keep-alive is first-hand evidence the handset is alive on this link. Folding it in is what
      // keeps the phone's battery reading live over Bluetooth alone; without it the card aged out and
      // greyed while the handset was paired, listening and answering.
      this.markPhoneTelemetry('bluetooth');
    } else {
      this.standby.keepaliveReplies = this.standby.keepaliveReplies; // unchanged, and honest
      this.standby.consecutiveFailures += 1;
      this.standby.warm = false;
      this.standby.ageMs = btLinkModel.lastKeepaliveMs
        ? Date.now() - btLinkModel.lastKeepaliveMs
        : -1;
      btLinkModel.clearParked();
    }
  }

  /** Milliseconds between standby keep-alives. The native loop uses the same interval. */
  static readonly STANDBY_KEEPALIVE_MS = 4000;
  private lastStandbyTickMs = 0;

  /**
   * Runs [standbyTick] when it is due.
   *
   * Rate-limited because `recomputeState` is called from `getSnapshot`, which every `/api/state` poll
   * and every WebSocket push goes through. Without this a client refreshing the dashboard twice a
   * second would send two keep-alives a second down a radio link whose whole purpose is to be cheap
   * enough to hold open indefinitely.
   */
  maybeStandbyTick(): void {
    const now = Date.now();
    // 0 in tests, so every recompute sends one keep-alive and a test can watch a link stay warm.
    const interval = this.environment.standbyKeepaliveMs ?? ChainItEngine.STANDBY_KEEPALIVE_MS;
    if (this.lastStandbyTickMs > 0 && interval > 0 && now - this.lastStandbyTickMs < interval) {
      // Still report how old the last answer is, so a client polling between ticks sees a live age
      // rather than a frozen zero.
      if (this.standby.warm && btLinkModel.lastKeepaliveMs > 0) {
        this.standby.ageMs = now - btLinkModel.lastKeepaliveMs;
      }
      return;
    }
    this.lastStandbyTickMs = now;
    this.standbyTick();
  }

  /**
   * Whether the far end would answer a keep-alive right now.
   *
   * The preview has no radio, so this reads the simulated conditions the same way a real dial does:
   * a listener that is open answers, one that is not does not. It is deliberately not a constant
   * `true`, because a standby loop that can never fail cannot be tested, and the failure path - drop
   * the channel, re-dial, back off - is the part that decides whether a walk out of range and back is
   * smooth or a thirty-second wait.
   */
  private standbyPeerAnswers(): boolean {
    if (!this.environment.bluetoothEnabled) return false;
    if (this.environment.btListenerOpen === false) return false;
    const want = this.resolveStandbyEndpoint().endpoint;
    const parsed = parseBtEndpoint(want);
    if (!parsed) return false;
    return parsed.address === btLinkModel.handsetAddress;
  }

  /** Points the link model at one endpoint's handset, whatever the pinned endpoint says. */
  private syncBtHandsetFor(endpoint: string): void {
    const parsed = parseBtEndpoint(endpoint);
    if (!parsed || !this.environment.bluetoothEnabled) {
      btLinkModel.setHandset(null);
      return;
    }
    btLinkModel.setHandset({
      address: parsed.address,
      listening: this.environment.btListenerOpen !== false,
      channel: this.environment.btRfcommChannel ?? 7,
      sdpVisible: this.environment.btSdpVisible !== false,
    });
  }

  /**
   * Records one probe result for a transport (v3.0.0).
   *
   * A transport stops being reported available after two unanswered probes rather than waiting for
   * its TTL to expire. The old behaviour kept naming a dead Wi-Fi link as the active transport for up
   * to twelve seconds, and every request in that window timed out - which is the "waiting time" a
   * failover is supposed to remove. Two, not one, because a single dropped probe on a radio is
   * ordinary and must not throw the user onto a slower link.
   */
  recordProbeResult(transportId: TransportId, ok: boolean): void {
    if (ok) {
      this.probeFailures.delete(transportId);
      return;
    }
    this.probeFailures.set(transportId, (this.probeFailures.get(transportId) ?? 0) + 1);
  }

  /** Consecutive unanswered probes for one transport. */
  probeFailureCount(transportId: TransportId): number {
    return this.probeFailures.get(transportId) ?? 0;
  }

  /**
   * Sets the unanswered-probe counts outright.
   *
   * The preview cannot make a Wi-Fi router stop answering, so this is the knob that creates the
   * condition: a transport that is nominally up but has stopped replying. Replacing the whole map
   * rather than patching one key keeps a test's setup readable and its teardown complete.
   */
  setProbeFailures(counts: Partial<Record<TransportId, number>>): void {
    this.probeFailures.clear();
    for (const [id, n] of Object.entries(counts)) {
      if (typeof n === 'number' && n > 0) this.probeFailures.set(id as TransportId, n);
    }
  }

  /** Two unanswered probes mark a transport down at once, instead of waiting out its TTL. */
  private static readonly PROBE_FAILURE_LIMIT = 2;

  recomputeState(pendingBytes = 0): { promotedHotspot: boolean } {
    let promotedHotspot = false;
    const prevTransport = this.activeTransportId;

    // Keep the standby link warm on the same cadence as everything else, rate-limited so a client
    // polling /api/state ten times a second does not send ten keep-alives.
    this.maybeStandbyTick();

    let transports = this.buildTransportTelemetry();

    if (this.selectionMode === 'auto') {
      let best = transports.find((t) => t.available) || null;

      // A Bluetooth endpoint the user pinned by hand is a decision, not a suggestion. It is the one
      // link that still works with no internet behind it, so ChainIt does not silently move them off
      // it: the boost is offered in the log and left alone. (It used to be taken, and taken on the
      // strength of a transfer that had already failed - see performVfsTransfer.)
      const btPinnedByHand = this.manualPhoneEndpoint.startsWith('bt://');
      if (
        best?.id === 'bluetooth' &&
        btPinnedByHand &&
        pendingBytes >= 256 * 1024 &&
        !this.environment.localHotspotActive
      ) {
        this.addLog(
          'TRANSPORT',
          'Hotspot boost available, not taken',
          `A ${Math.round(
            pendingBytes / 1024
          )} KB transfer is running over the RFCOMM link you pinned. ChainIt will not move a link you chose; switch to Local Hotspot on the Link tab if you want the speed.`
        );
      }

      // Auto-bootstrap 5 GHz Local Hotspot over BLE if Wi-Fi LAN & USB are both down!
      if (
        best?.id === 'bluetooth' &&
        !btPinnedByHand &&
        !this.environment.localHotspotActive &&
        this.environment.bluetoothEnabled &&
        (pendingBytes >= 256 * 1024 || !this.environment.sharedWifiAvailable)
      ) {
        // When shared Wi-Fi router drops OR a transfer >= 256 KB starts on Bluetooth,
        // promote 5 GHz Local Hotspot if Sibling auto-connect or active transfer requests speed!
        if (pendingBytes >= 256 * 1024) {
          this.environment.localHotspotActive = true;
          promotedHotspot = true;
          this.addLog(
            'TRANSPORT',
            'BLE -> 5 GHz Local Hotspot Auto-Promotion',
            `Large transfer (${Math.round(pendingBytes / 1024)} KB) detected without Wi-Fi router; spun up Android LocalOnlyHotspot via BLE GATT.`
          );
          transports = this.buildTransportTelemetry();
          best = transports.find((t) => t.available) || null;
        }
      }

      this.activeTransportId = best ? best.id : null;
    } else {
      // Manual mode
      if (
        this.manualTransportId === 'local_hotspot' &&
        !this.environment.localHotspotActive &&
        this.environment.bluetoothEnabled
      ) {
        // User explicitly pinned Local Hotspot -> spin up SoftAP via BLE
        this.environment.localHotspotActive = true;
        this.addLog(
          'TRANSPORT',
          'Manual Local Hotspot Activated',
          'Bootstrapped 5 GHz Android SoftAP via BLE control channel.'
        );
        transports = this.buildTransportTelemetry();
      }
      const target = transports.find((t) => t.id === this.manualTransportId);
      this.activeTransportId = target && target.available ? target.id : null;
    }

    // A takeover from a warm standby must cost no dial, because the channel is already open. That is
    // counted rather than assumed: `failoverDials` staying at zero across a failover is the evidence
    // that the standby did its job, and a failover that had to dial shows up here as a regression.
    if (
      prevTransport !== null &&
      prevTransport !== this.activeTransportId &&
      this.activeTransportId === 'bluetooth'
    ) {
      this.standby.failovers += 1;
      const endpoint = this.standby.endpoint;
      // A warm standby hands over an already-open channel. Anything else - the standby released, the
      // radio asleep, the handset re-paired - has to dial, and that dial is the wait this exists to
      // remove, so it is counted instead of being folded into "connected".
      // Peek, do not take: the standby loop still owns that channel and its next keep-alive needs
      // it. Taking it here would make the keep-alive dial, putting a dial back into the one moment
      // the standby exists to make dial-free.
      if (this.standby.armed && this.standby.warm && btLinkModel.hasParkedChannel(endpoint)) {
        btLinkModel.noteReusedRequest();
      } else {
        this.standby.failoverDials += 1;
        if (endpoint) {
          this.syncBtHandsetFor(endpoint);
          btLinkModel.dial(endpoint, 2500);
        }
      }
    }

    if (prevTransport !== this.activeTransportId) {
      if (this.activeTransportId) {
        const chosen = transports.find((t) => t.id === this.activeTransportId);
        this.addLog(
          'TRANSPORT',
          `Active link -> ${chosen?.name ?? this.activeTransportId} (${this.selectionMode.toUpperCase()})`,
          `Link ready at ${chosen?.speedMBps} MB/s (${chosen?.rttMs} ms RTT). In-flight chunks migrate seamlessly.`
        );
      } else {
        this.addLog(
          'TRANSPORT',
          'No reachable transport available',
          'Sibling daemon entered ultra-low-power BLE scan standby; will auto-reconnect immediately when a link returns.'
        );
      }
    }

    const anyReachable = this.activeTransportId !== null;
    if (this.sibling.enabled && this.sibling.autoConnectOnRange) {
      this.sibling.connected = anyReachable;
    } else {
      this.sibling.connected = anyReachable && this.sibling.manualConnectedWhenNotSibling;
    }

    this.sibling.zDriveMounted =
      this.sibling.connected &&
      (!this.sibling.enabled || this.sibling.autoMountZDrive) &&
      (!this.environment.phoneScreenLocked ||
        (this.sibling.enabled && this.sibling.allowScreenOffVfs));

    const beacon = this.computeRotatingBeacon();
    this.sibling.currentBleBeaconHex = beacon.hex;
    this.sibling.beaconSecondsRemaining = beacon.remaining;

    return { promotedHotspot };
  }

  canAccessPhoneVfsWithoutTouch(): { ok: boolean; reason?: string } {
    this.recomputeState();
    if (!this.activeTransportId) {
      return {
        ok: false,
        reason:
          'No active connectivity link to phone. Enable Wi-Fi LAN, Local Hotspot, USB, or Bluetooth.',
      };
    }
    if (!this.sibling.connected) {
      return {
        ok: false,
        reason: 'Phone is currently disconnected (Sibling auto-connect is disabled). Click Connect first.',
      };
    }
    if (
      this.environment.phoneScreenLocked &&
      !(this.sibling.enabled && this.sibling.allowScreenOffVfs)
    ) {
      return {
        ok: false,
        reason:
          'Phone screen is OFF & Sibling Screen-Off VFS is disabled. Enable Sibling Mode (or unlock the phone) to browse Z:\\ without touching the phone!',
      };
    }
    return { ok: true };
  }

  /**
   * The transfer in flight, and the ledger of the last one (v2.0.0).
   *
   * The native engine clears this when a transfer ends, because its progress band disappears with
   * it. The preview keeps the final numbers with `active: false` instead: a synchronous test client
   * has no other way to ask what a transfer actually did, and "how many chunks, how many retries,
   * how many times did it resume" is exactly the evidence the contract test asserts on. `active`
   * is what separates "running" from "this is the last one's ledger".
   */
  transferProgress: TransferProgress = {
    active: false,
    label: '',
    direction: '',
    stage: 'idle',
    transport: '',
    endpoint: '',
    bytesConfirmed: 0,
    totalBytes: 0,
    elapsedMs: 0,
    rateMBps: 0,
    chunks: 0,
    chunkBytes: 0,
    retries: 0,
    resumes: 0,
    cancelRequested: false,
    note: '',
    percent: null,
    etaMs: null,
  };
  private progressStartedMs = 0;
  private progressBroadcastMs = 0;

  /**
   * Ask the transfer in flight to stop after its current chunk.
   *
   * Cancelling is not discarding: whatever the far end confirmed stays confirmed, which is why the
   * next attempt resumes instead of restarting. That is the property the chunked protocol exists for.
   */
  requestTransferCancel(): boolean {
    if (!this.transferProgress.active) return false;
    this.transferProgress.cancelRequested = true;
    this.transferProgress.note = 'cancel requested - stopping after the chunk in flight';
    this.broadcast('snapshot');
    return true;
  }

  private progressBegin(
    label: string,
    direction: TransferProgress['direction'],
    transport: string,
    endpoint: string,
    totalBytes: number,
    chunkBytes: number
  ): void {
    this.progressStartedMs = performance.now();
    this.transferProgress = {
      active: true,
      label,
      direction,
      stage: direction === 'phone_to_pc' ? 'receiving' : 'sending',
      transport,
      endpoint,
      bytesConfirmed: 0,
      totalBytes,
      elapsedMs: 0,
      rateMBps: 0,
      chunks: 0,
      chunkBytes,
      retries: 0,
      resumes: 0,
      cancelRequested: false,
      note: '',
      percent: totalBytes > 0 ? 0 : null,
      etaMs: null,
    };
  }

  /** Recomputes the rate from this transfer's own confirmed bytes and its own clock. */
  private progressAdvance(confirmed: number, retried = false): void {
    const tp = this.transferProgress;
    tp.bytesConfirmed = confirmed;
    tp.chunks += 1;
    if (retried) tp.retries += 1;
    tp.elapsedMs = Math.max(1, Math.round(performance.now() - this.progressStartedMs));
    const rate = confirmed / (1024 * 1024) / (tp.elapsedMs / 1000);
    tp.rateMBps = Number.isFinite(rate) ? Number(rate.toFixed(2)) : 0;
    if (tp.totalBytes > 0) {
      tp.percent = Math.min(100, Math.round((confirmed / tp.totalBytes) * 1000) / 10);
      const remaining = Math.max(0, tp.totalBytes - confirmed);
      tp.etaMs = tp.rateMBps > 0.005 ? Math.round((remaining / (tp.rateMBps * 1024 * 1024)) * 1000) : null;
    }
    // Throttled: a chunk can land every few milliseconds and the client does not need every one.
    const now = Date.now();
    if (now - this.progressBroadcastMs > 120) {
      this.progressBroadcastMs = now;
      this.broadcast('snapshot');
    }
  }

  private progressNote(stage: TransferProgress['stage'], note: string): void {
    this.transferProgress.stage = stage;
    this.transferProgress.note = note;
    // Stage changes are rare (hashing -> sending -> verifying, or a resume, or a cancel) and they are
    // exactly what the person watching needs to see now. Chunk progress is throttled at 120 ms, but
    // holding a stage change back until the next chunk lands can mean never showing it at all.
    this.progressBroadcastMs = Date.now();
    this.broadcast('snapshot');
  }

  /** Measured size of what is being moved. An unreadable path contributes nothing, not a guess. */
  private measurePaths(fromTarget: DriveTarget, fromPaths: string[]): number {
    let total = 0;
    for (const virtual of fromPaths) {
      try {
        const resolved = resolveSafePath(fromTarget, virtual);
        if (!fs.existsSync(resolved.fullPath)) continue;
        total += computeSubtreeBytes(resolved.fullPath).bytes;
      } catch {
        // contributes 0 rather than an invented size
      }
    }
    return total;
  }

  /**
   * Moves one item through the chunked pipeline.
   *
   * Returns the byte count the far end *confirmed* - never the count this engine intended to send.
   * A drop re-anchors to what survived (that is a resume, and it is counted as one); a drop that
   * does not recover is a failure with a sentence attached; a cancel stops between chunks.
   */
  private async runChunkedItem(opts: {
    label: string;
    total: number;
    direction: TransferProgress['direction'];
    transport: TransportId;
    endpoint: string;
  }): Promise<{ ok: boolean; confirmed: number; problem?: string }> {
    const chunkBytes = chunkBytesFor(opts.transport);
    const delayMs = this.environment.transferChunkDelayMs ?? 0;
    const dropAt = this.environment.btDropAfterBytes ?? 0;
    const failAt = this.environment.btFailAtBytes ?? 0;

    this.progressBegin(
      opts.label,
      opts.direction,
      opts.transport === 'bluetooth' ? 'Bluetooth RFCOMM' : 'Wi-Fi / LAN',
      opts.endpoint,
      opts.total,
      chunkBytes
    );

    let confirmed = 0;
    let dropped = false;
    while (confirmed < opts.total) {
      if (this.transferProgress.cancelRequested) {
        this.progressNote('cancelled', `stopped after ${fmtBytes(confirmed)} of ${fmtBytes(opts.total)}`);
        return {
          ok: false,
          confirmed,
          problem: `cancelled after ${fmtBytes(confirmed)} of ${fmtBytes(opts.total)} - the far end keeps what it confirmed, so starting again continues from there`,
        };
      }
      const len = Math.min(chunkBytes, opts.total - confirmed);

      // A link that drops and never comes back. No amount of retrying turns this into a transfer.
      if (failAt > 0 && confirmed + len > failAt) {
        this.progressNote('failed', `the link dropped at ${fmtBytes(confirmed)} and did not come back`);
        return {
          ok: false,
          confirmed,
          problem: `the link dropped at ${fmtBytes(confirmed)} of ${fmtBytes(opts.total)} and did not come back over ${opts.transport}`,
        };
      }

      // A link that drops once. The bytes already confirmed are still held by the far end, so the
      // engine re-anchors there and carries on - this is the case the whole design exists for.
      if (dropAt > 0 && !dropped && confirmed + len > dropAt) {
        dropped = true;
        this.transferProgress.resumes += 1;
        this.progressNote(
          'resuming',
          `the link dropped at ${fmtBytes(confirmed)} - the far end kept it, continuing from there`
        );
        if (delayMs > 0) await sleep(delayMs);
        continue;
      }

      if (delayMs > 0) await sleep(delayMs);
      confirmed += len;
      this.progressAdvance(confirmed, dropped && confirmed === len);
    }

    this.progressNote('verifying', 'every chunk confirmed - checking the whole file');
    return { ok: true, confirmed };
  }

  /**
   * Runs a transfer, v2: chunked on every transport, resumable, cancellable, with a per-item verdict.
   *
   * The old version called the copy, then reported `completed` with the bytes the copy *intended* to
   * move. There was no chunk to retry, nothing to resume, no way to stop one, and a size estimate
   * (`totalBytes: 64 * 1024`) stood in for a measurement in the approval prompt. Now every item is
   * measured first, driven through the chunked pipeline, and only written to the filesystem once its
   * bytes are confirmed - which is also what makes a failed move keep its source.
   */
  async performVfsTransfer(params: {
    op: 'copy' | 'move';
    fromTarget: DriveTarget;
    fromPaths: string[];
    toTarget: DriveTarget;
    toDir: string;
    forceApproved?: boolean;
  }): Promise<{
    status: 'completed' | 'partial' | 'failed' | 'awaiting_approval';
    transfer?: TransferRecord;
    approval?: PendingApproval;
    problems?: string[];
    movedBytes?: number;
    itemsLanded?: number;
  }> {
    const isCrossDevice = params.fromTarget !== params.toTarget;
    const touchesPhone = params.fromTarget === 'phone' || params.toTarget === 'phone';

    if (touchesPhone) {
      const access = this.canAccessPhoneVfsWithoutTouch();
      if (!access.ok) {
        throw new Error(access.reason);
      }
    }

    // Measured before anything is promised: the approval prompt used to quote a flat 64 KB, which is
    // a number nobody measured wearing the clothes of one.
    const measuredTotal = this.measurePaths(params.fromTarget, params.fromPaths);

    // If Sibling zero-prompt is OFF on a cross-device transfer, queue for confirmation!
    const requiresPrompt =
      isCrossDevice &&
      !params.forceApproved &&
      !(this.sibling.enabled && this.sibling.zeroPromptTransfers);

    if (requiresPrompt) {
      const itemNames = params.fromPaths.map((p) => p.split('/').filter(Boolean).pop() || p);
      const approval: PendingApproval = {
        id: crypto.randomUUID().slice(0, 8),
        op: params.op,
        fromTarget: params.fromTarget,
        fromPaths: params.fromPaths,
        toTarget: params.toTarget,
        toDir: params.toDir,
        totalBytes: measuredTotal,
        itemNames,
        createdAtMs: Date.now(),
      };
      this.pendingApprovals.unshift(approval);
      this.addLog(
        'SIBLING',
        `Transfer paused — awaiting confirmation (Sibling Mode is OFF)`,
        `Approve "${itemNames.join(', ')}" (${fmtBytes(measuredTotal)} measured) on the Phone Companion (/mobile) or enable Sibling Mode for instant zero-prompt transfers.`
      );
      this.broadcast('snapshot');
      return { status: 'awaiting_approval', approval };
    }

    const started = performance.now();
    // The link decision is made *before* the bytes move, from the size that was actually measured.
    // It used to be made afterwards, from `Math.max(totalBytes, 512 * 1024)` - which promoted a
    // 1 KB text file as though it were half a megabyte, and promoted on the strength of a transfer
    // that had just failed, leaving the user on a hotspot the engine had invented for itself.
    const { promotedHotspot } = this.recomputeState(isCrossDevice ? measuredTotal : 0);
    const transportUsed = this.activeTransportId || 'wifi_lan';
    // The endpoint actually in use, which the engine already tracks for the Link tab: a bt://
    // spelling when the offline link is pinned, the phone's address otherwise. Nothing is invented
    // here - an endpoint string a client cannot dial is worse than an empty one.
    const endpoint = this.manualPhoneEndpoint || (transportUsed === 'bluetooth' ? 'bt://unknown' : '');
    const direction: TransferRecord['direction'] =
      params.fromTarget === 'pc' && params.toTarget === 'phone'
        ? 'pc_to_phone'
        : params.fromTarget === 'phone' && params.toTarget === 'pc'
          ? 'phone_to_pc'
          : params.fromTarget === 'phone'
            ? 'internal_phone'
            : 'internal_pc';

    const problems: string[] = [];
    const landedNames: string[] = [];
    let movedBytes = 0;
    let retries = 0;
    let resumes = 0;

    for (const virtual of params.fromPaths) {
      const name = virtual.split('/').filter(Boolean).pop() || virtual;
      const itemTotal = this.measurePaths(params.fromTarget, [virtual]);
      const result = await this.runChunkedItem({
        label: name,
        total: itemTotal,
        direction,
        transport: transportUsed,
        endpoint,
      });
      retries += this.transferProgress.retries;
      resumes += this.transferProgress.resumes;

      if (!result.ok) {
        problems.push(`${name}: ${result.problem ?? 'did not finish'}`);
        if (problems.length === params.fromPaths.length) {
          // Nothing landed at all. Stop early rather than pretending the rest would fare better.
          break;
        }
        continue;
      }

      // Confirmed, and only now does the filesystem change. For a move this ordering is the whole
      // fix: deleting the source before the bytes are confirmed is how a dropped link used to
      // destroy the only copy of a file.
      try {
        executeCopyOrMove({ ...params, fromPaths: [virtual] });
      } catch (err) {
        problems.push(
          `${name}: confirmed ${fmtBytes(result.confirmed)} but this PC could not write it (${
            (err as Error).message
          })`
        );
        continue;
      }
      movedBytes += result.confirmed;
      landedNames.push(name);
    }

    const itemsLanded = landedNames.length;
    const status: 'completed' | 'partial' | 'failed' =
      itemsLanded === 0 ? 'failed' : problems.length > 0 ? 'partial' : 'completed';

    this.progressNote(
      status,
      status === 'completed'
        ? resumes > 0
          ? `completed after resuming ${resumes}×`
          : `completed in ${this.transferProgress.chunks} chunk(s) of ${fmtBytes(this.transferProgress.chunkBytes)}`
        : problems[0] ?? 'did not finish'
    );
    this.transferProgress.active = false;
    this.transferProgress.retries = retries;
    this.transferProgress.resumes = resumes;

    // Nothing is in flight any more, so nothing is pending. Recomputing with the transfer's size
    // here is what let a failed or cancelled transfer change the link on its way out.
    this.recomputeState(0);

    const elapsedMs = Math.max(1, Math.round(performance.now() - started));
    const transports = this.buildTransportTelemetry();
    const linkInfo = transports.find((t) => t.id === transportUsed);

    if (status === 'failed') {
      // No history row: nothing landed, so there is no shared file to show in Recent. The log keeps
      // the reason, because "it failed" on its own is not an answer anybody can act on.
      this.addLog(
        'VFS',
        `Transfer failed — nothing was recorded`,
        `${problems.join(' | ') || 'no item landed'} • via ${linkInfo?.shortName || transportUsed} • ${fmtBytes(
          this.transferProgress.bytesConfirmed
        )} of ${fmtBytes(measuredTotal)} was confirmed before it stopped.`
      );
      this.broadcast('snapshot');
      return { status, problems, movedBytes: 0, itemsLanded: 0 };
    }

    // Measured, not nominal. linkInfo.speedMBps is what the transport *claims* it can do, so quoting
    // it next to a 64 KB copy makes a 2 ms operation read as a 94 MB/s one.
    const measuredMBps = movedBytes / (1024 * 1024) / (elapsedMs / 1000);
    const effectiveSpeedMBps = Number.isFinite(measuredMBps) ? Number(measuredMBps.toFixed(2)) : 0;

    const label =
      landedNames.length === 1
        ? landedNames[0]
        : `${landedNames[0]} + ${landedNames.length - 1} more`;

    const record: TransferRecord = {
      id: crypto.randomUUID().slice(0, 8),
      label: status === 'partial' ? `${label} (${itemsLanded} of ${params.fromPaths.length} landed)` : label,
      op: params.op,
      direction,
      transportUsed,
      promotedHotspot,
      bytes: movedBytes,
      durationMs: elapsedMs,
      effectiveSpeedMBps,
      status,
      timestampMs: Date.now(),
      // Provenance: an entry is only actionable if a client knows who moved it and where it landed.
      source: 'api',
      virtualPath:
        params.toTarget === 'pc'
          ? `${params.toDir === '/' ? '' : params.toDir}/${landedNames[0] ?? label}`.replace(/\/+/g, '/')
          : undefined,
    };
    this.pushTransfer(record);

    this.addLog(
      'VFS',
      `${status === 'partial' ? 'Partially moved' : params.op === 'move' ? 'Moved' : 'Copied'} ${record.label} (${direction.replace(/_/g, ' ')})`,
      `Via ${linkInfo?.shortName || transportUsed} at ${effectiveSpeedMBps} MB/s measured • ${
        this.transferProgress.chunks
      } × ${fmtBytes(this.transferProgress.chunkBytes)} chunk(s) • ${retries} retried • ${resumes} resumed • Phone screen ${
        this.environment.phoneScreenLocked ? 'remained OFF' : 'awake'
      }.${problems.length > 0 ? ` Not landed: ${problems.join(' | ')}` : ''}`
    );

    this.broadcast('vfs_changed', { targets: [params.fromTarget, params.toTarget] });
    return { status, transfer: record, problems, movedBytes, itemsLanded };
  }

  async resolveApproval(approvalId: string, accept: boolean) {
    const idx = this.pendingApprovals.findIndex((a) => a.id === approvalId);
    if (idx === -1) throw new Error('Approval request no longer exists.');
    const [approval] = this.pendingApprovals.splice(idx, 1);

    if (!accept) {
      this.addLog('SIBLING', `Declined transfer of ${approval.itemNames.join(', ')}`, 'Rejected manually.');
      this.broadcast('snapshot');
      return { accepted: false };
    }

    const res = await this.performVfsTransfer({
      op: approval.op,
      fromTarget: approval.fromTarget,
      fromPaths: approval.fromPaths,
      toTarget: approval.toTarget,
      toDir: approval.toDir,
      forceApproved: true,
    });
    return { accepted: true, transfer: res.transfer, status: res.status, problems: res.problems };
  }


  getLanAddresses(): string[] {
    const nets = os.networkInterfaces();
    const out: string[] = [];
    for (const list of Object.values(nets)) {
      if (!list) continue;
      for (const iface of list) {
        if (iface.family === 'IPv4' && !iface.internal) {
          out.push(iface.address);
        }
      }
    }
    return out;
  }

  /** Appends one shared-file entry, keeps the list bounded, and writes it out. */
  pushTransfer(record: TransferRecord): void {
    this.transfers.unshift(record);
    if (this.transfers.length > 60) this.transfers.length = 60;
    this.persistHistory();
  }

  /**
   * Records a file the phone itself moved (a push to the PC, or an explicit save from it). Previews
   * are deliberately not recorded: the phone fetches /raw to show an image, and counting every look
   * would bury the files somebody actually took.
   */
  recordSharedFile(params: {
    op: TransferRecord['op'];
    direction: TransferRecord['direction'];
    label: string;
    bytes: number;
    startedMs: number;
    source: NonNullable<TransferRecord['source']>;
    virtualPath?: string;
    localPath?: string;
  }): TransferRecord {
    const elapsedMs = Math.max(1, Date.now() - params.startedMs);
    const mbps = params.bytes / (1024 * 1024) / (elapsedMs / 1000);
    const record: TransferRecord = {
      id: crypto.randomUUID().slice(0, 8),
      label: params.label,
      op: params.op,
      direction: params.direction,
      transportUsed: this.activeTransportId ?? 'wifi_lan',
      promotedHotspot: false,
      bytes: params.bytes,
      durationMs: elapsedMs,
      effectiveSpeedMBps: Number.isFinite(mbps) ? Number(mbps.toFixed(2)) : 0,
      status: 'completed',
      timestampMs: Date.now(),
      source: params.source,
      virtualPath: params.virtualPath,
      localPath: params.localPath,
    };
    this.pushTransfer(record);
    return record;
  }

  /** Empties the history on disk as well as in memory. */
  clearHistory(): number {
    const removed = this.transfers.length;
    this.transfers = [];
    this.persistHistory();
    this.addLog('VFS', 'Shared-file history cleared', `${removed} entry/entries removed.`);
    this.broadcast('vfs_changed', { targets: ['pc', 'phone'] });
    return removed;
  }

  setAllowOtherDrives(allow: boolean): void {
    if (this.allowOtherDrives === allow) return;
    this.allowOtherDrives = allow;
    this.persistSettings();
    this.addLog(
      'VFS',
      allow ? 'Other drives reachable' : 'Other drives blocked',
      allow
        ? 'Virtual paths may now name any volume (/D:, /E:, removable and mapped drives).'
        : 'Only the profile folder is reachable again; /D: style paths are refused with a reason.'
    );
    this.broadcast('vfs_changed', { targets: ['pc'] });
  }

  pcVolumes(): PcVolume[] {
    return listVolumes(this.allowOtherDrives);
  }

  private persistHistory(): void {
    try {
      fs.mkdirSync(RUNTIME_ROOT, { recursive: true });
      fs.writeFileSync(HISTORY_FILE, JSON.stringify({ schema: 2, transfers: this.transfers }, null, 2));
    } catch {
      // A preview that cannot write its runtime directory still serves the in-memory history.
    }
  }

  private persistSettings(): void {
    try {
      fs.mkdirSync(RUNTIME_ROOT, { recursive: true });
      fs.writeFileSync(
        SETTINGS_FILE,
        JSON.stringify(
          {
            // Schema 3 (v3.0.0) adds the two decisions that have to survive a restart: whether a
            // standby link is held open at all, and which handset it is held open to. A remembered
            // handset is what turns a cold start with Wi-Fi off into one warm dial instead of a sweep.
            schema: 3,
            allowOtherDrives: this.allowOtherDrives,
            btAlwaysArmed: this.btAlwaysArmed,
            standbyEndpoint: this.standbyEndpoint,
            autostartEnabled: this.autostart.enabled,
          },
          null,
          2
        )
      );
    } catch {
      /* ignore */
    }
  }

  private loadPersisted(): void {
    try {
      if (fs.existsSync(SETTINGS_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) as {
          allowOtherDrives?: boolean;
          btAlwaysArmed?: boolean;
          standbyEndpoint?: string;
          autostartEnabled?: boolean;
        };
        if (typeof parsed.allowOtherDrives === 'boolean') this.allowOtherDrives = parsed.allowOtherDrives;
        if (typeof parsed.btAlwaysArmed === 'boolean') this.btAlwaysArmed = parsed.btAlwaysArmed;
        if (typeof parsed.autostartEnabled === 'boolean') this.autostart.enabled = parsed.autostartEnabled;
        // A remembered endpoint is only trusted if it still parses: a hand-edited or truncated
        // settings file must not leave the standby loop dialling garbage forever.
        if (typeof parsed.standbyEndpoint === 'string') {
          const remembered = normalizeBtLink(parsed.standbyEndpoint);
          if (remembered) this.standbyEndpoint = remembered;
        }
      }
    } catch {
      /* a hand-edited settings file must not stop the preview */
    }
    try {
      if (fs.existsSync(HISTORY_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8')) as { transfers?: TransferRecord[] };
        if (Array.isArray(parsed.transfers)) {
          this.transfers = parsed.transfers
            .filter((t) => t && typeof t.label === 'string' && typeof t.timestampMs === 'number')
            .slice(0, 60);
        }
      }
    } catch {
      /* a truncated history file is ignored rather than fatal */
    }
  }

  getSnapshot(): SystemSnapshot {
    this.recomputeState();
    const transports = this.buildTransportTelemetry().map((t) => ({
      ...t,
      isActive: t.id === this.activeTransportId,
    }));

    const btLive = this.manualPhoneEndpoint.startsWith('bt://') && this.environment.bluetoothEnabled;
    const btParsed = parseBtEndpoint(this.manualPhoneEndpoint);
    const btAddress = btParsed?.address ?? '';
    const btPaired = btAddress ? [`bt://${btAddress}`] : [];

    // Keep the simulated handset in step with the environment knobs. This never dials: building a
    // snapshot is not traffic, and polling /api/state must not add dials, SDP queries or served
    // requests, or the counters would measure the UI's refresh rate instead of the link. Dials are
    // deliberate acts - see refreshBluetoothLink().
    this.syncBtHandset();

    return {
      selectionMode: this.selectionMode,
      manualTransportId: this.manualTransportId,
      activeTransportId: this.activeTransportId,
      transports,
      environment: {
        ...this.environment,
        // Recomputed per snapshot: "live" means the phone reported within the last three minutes.
        phoneSeenMs: this.environment.phoneSeenMs ?? 0,
        phoneTelemetryLive:
          (this.environment.phoneSeenMs ?? 0) > 0 && Date.now() - (this.environment.phoneSeenMs ?? 0) < 180000,
      },
      sibling: { ...this.sibling },
      drives: {
        pc: getDriveStats('pc'),
        phone: getDriveStats('phone'),
      },
      pendingApprovals: [...this.pendingApprovals],
      transfers: [...this.transfers],
      logs: [...this.logs],
      lanAddresses: this.getLanAddresses(),
      serverPort: this.serverPort,
      pcVolumes: this.pcVolumes(),
      allowOtherDrives: this.allowOtherDrives,
      security: {
        keyAuth: 'required',
        lockoutAfter: 5,
        lockoutWindowSec: 60,
        lockoutCooldownSec: 30,
        integrity: 'sha256 per chunk + whole file',
        // The transport decides both of these, so the snapshot has to say which transport was asked.
        // Quoting 2 MiB / 4 workers while the link is RFCOMM describes a pipeline that is not running.
        chunkBytes: chunkBytesFor(this.activeTransportId),
        parallelWorkers: workersFor(this.activeTransportId),
        chunksVerified: 0,
        integrityFailures: 0,
      },
      bluetooth: {
        nativeRfcomm: true,
        radioPresent: this.environment.bluetoothEnabled,
        receiverListening: this.environment.bluetoothEnabled,
        receiverRfcommChannel: this.environment.bluetoothEnabled ? 12 : 0,
        phoneServerUuid: 'c4a1b170-0001-4000-8000-00805f9b34fb',
        pcReceiverUuid: 'c4a1b170-0002-4000-8000-00805f9b34fb',
        // Only a link that actually dialled successfully is reported as active. The previous
        // block printed a fixed set of plausible numbers (1284 requests served, 42 ms RTT,
        // channel 7 cached) whenever a bt:// endpoint was pinned - figures nobody measured,
        // which is the same defect as quoting a nominal transfer speed.
        activeLink: btLive && this.btLinkUp ? this.btActiveEndpoint : '',
        pairedDevices: btPaired,
        pooledChannels: btLive && this.btLinkUp ? 3 : 0,
        maxChannels: 3,
        // Every counter below comes from btLinkModel, which runs the same resolution policy as
        // the native engine: cached channel first, then SDP, then a verified sweep.
        cachedRfcommChannel: btLinkModel.cachedChannel(btAddress),
        requestsServed: btLinkModel.requestsServed,
        redials: btLinkModel.dials,
        lastRttMs: btLinkModel.lastRttMs,
        keepAlive: true,
        channelCacheEntries: btLinkModel.cacheEntries,
        channelCacheHits: btLinkModel.hits,
        channelCacheMisses: btLinkModel.misses,
        sdpQueries: btLinkModel.sdpQueries,
        guessRecoveredLinks: btLinkModel.guessRecovered,
        dials: btLinkModel.dials,
        dialSuccesses: btLinkModel.successes,
        pooledReuses: btLinkModel.pooledReuses,
        lastDialError: btLinkModel.lastDialError,
        lastDialStrategy: this.btLastStrategy,
        learnedEndpoint: btLinkModel.learnedEndpoint,
      },
      // Empty means the link is genuinely serving files; the native engine fills this in with the
      // exact reason when Z:\ is up but nothing comes back.
      linkProblem: '',
      // A copy, not the live object: a snapshot handed to a WebSocket client must not change under
      // it while the next chunk lands.
      transferProgress: { ...this.transferProgress },
      // v3.0.0: the link held open on purpose, this PC's own power state, and whether ChainIt starts
      // with Windows. All three are copies for the same reason as transferProgress.
      standby: { ...this.standby },
      btAlwaysArmed: this.btAlwaysArmed,
      pcPower: { ...this.pcPower },
      autostart: { ...this.autostart },
    };
  }

  /**
   * Switches the standby link on or off (v3.0.0).
   *
   * Turning it off is a real choice with a real cost, so the cost is stated in the log rather than
   * left for the user to discover the next time Wi-Fi drops: without a warm standby, taking over means
   * discovering the handset and dialling it, which is seconds instead of nothing.
   */
  setBtAlwaysArmed(armed: boolean): void {
    if (this.btAlwaysArmed === armed) return;
    this.btAlwaysArmed = armed;
    if (!armed) {
      // A link nobody is holding open must not keep reporting itself warm.
      this.standby.armed = false;
      this.standby.warm = false;
      btLinkModel.clearParked();
    }
    this.persistSettings();
    this.addLog(
      'BLUETOOTH',
      armed ? 'Bluetooth standby armed' : 'Bluetooth standby released',
      armed
        ? 'The RFCOMM link is now held open alongside whatever transport is carrying traffic, so a Wi-Fi drop is a takeover with no dial and no wait.'
        : 'Nothing is holding the RFCOMM link open now. When Wi-Fi drops, ChainIt has to discover the handset and dial it before files move again - seconds, not nothing.'
    );
    this.broadcast('snapshot', {});
  }

  /**
   * Forgets the handset the standby loop remembered (v3.0.0).
   *
   * A real control, not a test hook: re-pairing a phone, replacing one, or handing the PC to somebody
   * else all leave a remembered address that is now wrong, and a standby loop that keeps dialling it
   * would spend its whole budget on a handset that is not there. Forgetting drops the address, the
   * channel learned for it and any parked channel, so the next resolution starts from the paired
   * cache instead of from stale memory.
   */
  forgetStandbyEndpoint(): { forgot: string; resolvesTo: { endpoint: string; source: StandbyLink['source'] }; parkedAfterForget: number } {
    const forgot = this.standbyEndpoint;
    this.standbyEndpoint = '';
    this.standby.warm = false;
    this.standby.consecutiveFailures = 0;
    btLinkModel.clearParked();
    btLinkModel.learnedEndpoint = '';

    // Read here, before anything can re-arm. `persistSettings` is harmless but the broadcast below
    // hands out a snapshot, and building one runs a standby tick - which dials and parks a channel
    // again. Counting after that would report the loop's recovery as though forgetting had failed to
    // drop anything, and the two facts worth keeping apart are "forgetting dropped every channel" and
    // "the loop immediately rebuilt one from the paired cache".
    const parkedAfterForget = btLinkModel.parkedChannels;
    const resolvesTo = this.resolveStandbyEndpoint();

    this.persistSettings();
    if (forgot) {
      this.addLog(
        'BLUETOOTH',
        `Forgot the remembered handset ${forgot}`,
        'The standby loop resolves its endpoint from the paired-device cache again. Nothing was unpaired - Windows still knows the handset, ChainIt just stopped assuming which one to dial.'
      );
    }
    this.broadcast('snapshot', {});
    return { forgot, resolvesTo, parkedAfterForget };
  }

  /**
   * Reads this PC's own power state (v3.0.0), for the phone to show.
   *
   * The preview has no battery to read, so it reports what is actually true of it - a server process
   * on mains, with no battery behind it - rather than a plausible percentage. `known` stays false and
   * the phone says "this PC reports no battery", which is the honest mirror of the rule the phone's
   * own telemetry already follows: a reading that never arrived is not a number.
   */
  readPcPower(): PcPower {
    this.pcPower = {
      known: false,
      pct: 0,
      onAc: true,
      charging: false,
      saving: false,
      formFactor: 'desktop',
      ageMs: 0,
    };
    return { ...this.pcPower };
  }
}

export const engine = new ChainItEngine();
