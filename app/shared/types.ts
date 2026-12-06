export type DriveTarget = 'pc' | 'phone';

export type TransportId =
  | 'usb_rndis'
  | 'wifi_lan'
  | 'local_hotspot'
  | 'bluetooth'
  | 'online_p2p';

export type SelectionMode = 'auto' | 'manual';

export interface VfsItem {
  name: string;
  path: string; // POSIX-normalized virtual path starting with "/"
  kind: 'file' | 'directory';
  sizeBytes: number;
  modifiedMs: number;
  mimeType: string;
  ext: string;
}

export interface DriveStats {
  target: DriveTarget;
  driveLetter: string;
  label: string;
  totalCapacityBytes: number;
  usedBytes: number;
  fileCount: number;
  folderCount: number;
}

export interface TransportTelemetry {
  id: TransportId;
  name: string;
  shortName: string;
  category: 'Wired Offline' | 'LAN Offline' | 'Direct Offline' | 'WPAN Offline' | 'Pluggable Online';
  isOffline: boolean;
  available: boolean;
  canBootstrapOnDemand: boolean;
  speedMBps: number;
  rttMs: number;
  packetLossRatio: number;
  signalPct: number;
  powerCostIndex: number;
  score: number;
  isActive: boolean;
  statusNote: string;
}

export interface EnvironmentSimulation {
  usbPlugged: boolean;
  sharedWifiAvailable: boolean;
  localHotspotActive: boolean;
  bluetoothEnabled: boolean;
  onlineP2pEnabled: boolean;
  phoneScreenLocked: boolean;
  phoneBatteryPct: number;
  /**
   * Battery detail the phone reports from v1.7.0 on (BatteryManager + the sticky
   * ACTION_BATTERY_CHANGED broadcast). A percentage alone does not say whether a link survives the
   * night, so the plug and the temperature travel with it. `phoneSeenMs === 0` means no phone has
   * ever reported, and the UI must then say so instead of showing a plausible-looking number.
   */
  phoneCharging?: boolean;
  phoneChargeSource?: 'ac' | 'usb' | 'wireless' | 'none' | 'unknown';
  phoneTemperatureC?: number;
  phoneSeenMs?: number;
  /** False when the last report is older than three minutes - the number is then history, not live. */
  phoneTelemetryLive?: boolean;
  /**
   * True only once a percentage has actually arrived from a phone (v1.9.0). The Windows engine used
   * to default `phoneBatteryPct` to a literal 88, so a handset that answered *without* the field was
   * drawn as a healthy 88 % gauge with a healthy colour. A client must gate the number on this flag
   * rather than on the value, because 0 % is a real reading and "absent" is not a number at all.
   */
  phoneBatteryKnown?: boolean;
  /**
   * Which link carried the last telemetry reading - `wifi_lan`, `bluetooth`, `local_hotspot`, ...
   * (v1.9.0). Over Bluetooth this is the whole point of the card: it is the difference between "the
   * offline link carries real telemetry" and "this is a Wi-Fi report from four minutes ago".
   */
  phoneTelemetryTransport?: string;
  /**
   * Bluetooth radio simulation (v1.8.0). The preview has no radio, so these three knobs describe
   * the handset the dial policy should behave as though is paired. They exist so the *policy* can
   * be exercised and asserted - a listener that is open but published no SDP record is the failure
   * that used to leave the native link dead with nothing to explain it.
   */
  /** Whether the phone's ChainIt RFCOMM listener is open at all. Default true. */
  btListenerOpen?: boolean;
  /** Whether that listener published an SDP record. Default true; false forces the channel sweep. */
  btSdpVisible?: boolean;
  /** The RFCOMM channel the simulated listener sits on. Default 7. */
  btRfcommChannel?: number;
  /**
   * Transfer-engine knobs (v2.0.0). The preview has no radio and no slow link, so the chunked,
   * resumable pipeline is driven by these instead: they let a test put a real drop in the middle of
   * a real transfer and assert what the engine does about it.
   *
   * `transferChunkDelayMs` is how long one chunk takes - 0 in tests (the loop stays synchronous and
   * fast), a few milliseconds in the preview so the progress band is something you can watch.
   * `btDropAfterBytes` drops the link once, after that many confirmed bytes, and the engine must
   * resume from what the far end kept. `btFailAtBytes` drops it and never recovers, which is the
   * case that must produce an honest failure rather than a completed transfer.
   */
  transferChunkDelayMs?: number;
  btDropAfterBytes?: number;
  btFailAtBytes?: number;
}

/**
 * The live transfer, as the engine sees it (v2.0.0).
 *
 * Mirrors the native `TransferProgress` struct field for field, because the two runtimes have to
 * agree on what a transfer is: the byte count is what the far end *confirmed*, the rate is that
 * count over this transfer's own clock, and `totalBytes` is 0 when the size is genuinely unknown
 * rather than a guess that would make the percentage look plausible.
 */
export interface TransferProgress {
  active: boolean;
  label: string;
  direction: 'pc_to_phone' | 'phone_to_pc' | 'internal_phone' | 'internal_pc' | '';
  stage:
    | 'idle'
    | 'hashing'
    | 'sending'
    | 'receiving'
    | 'resuming'
    | 'verifying'
    | 'completed'
    | 'partial'
    | 'failed'
    | 'cancelled';
  transport: string;
  endpoint: string;
  bytesConfirmed: number;
  totalBytes: number;
  elapsedMs: number;
  rateMBps: number;
  chunks: number;
  chunkBytes: number;
  /** Chunks that had to be asked for again - what the link actually cost. */
  retries: number;
  /** Times the engine re-anchored to what the far end already held. */
  resumes: number;
  cancelRequested: boolean;
  note: string;
  /** Null, not 0, when the total is unknown: an absent percentage is not a zero percentage. */
  percent: number | null;
  etaMs: number | null;
}

/**
 * One volume on the PC (v1.7.0).
 *
 * The PC's `/` is its profile folder, not the whole machine: a second partition, a card reader or a
 * mapped share is addressed as `/D:`, `/E:` ... exactly as the Windows File Manager addresses it.
 * `ready: false` means the volume is listed but has no media (or is a remote share the engine
 * deliberately does not probe, because that call can block for seconds), so the sizes stay zero
 * rather than being invented.
 */
export interface PcVolume {
  letter: string;
  /** What a client puts in `path` to reach this volume: `/` for the profile root, `/D:` otherwise. */
  virtualPath: string;
  label: string;
  rootPath: string;
  kind: 'profile' | 'fixed' | 'removable' | 'cdrom' | 'network' | 'ramdisk' | 'unknown';
  isPcRoot: boolean;
  ready: boolean;
  totalBytes: number;
  freeBytes: number;
}

export interface SiblingConfig {
  enabled: boolean;
  connected: boolean;
  manualConnectedWhenNotSibling: boolean;
  autoConnectOnRange: boolean;
  autoMountZDrive: boolean;
  zeroPromptTransfers: boolean;
  allowScreenOffVfs: boolean;
  zDriveMounted: boolean;
  peerDeviceName: string;
  peerModel: string;
  peerAndroidVersion: string;
  ed25519Fingerprint: string;
  currentBleBeaconHex: string;
  beaconSecondsRemaining: number;
}

export interface PendingApproval {
  id: string;
  op: 'copy' | 'move';
  fromTarget: DriveTarget;
  fromPaths: string[];
  toTarget: DriveTarget;
  toDir: string;
  totalBytes: number;
  itemNames: string[];
  createdAtMs: number;
}

export interface TransferRecord {
  id: string;
  label: string;
  op: 'copy' | 'move' | 'upload' | 'webdav' | 'edit' | 'download';
  direction: 'pc_to_phone' | 'phone_to_pc' | 'internal_phone' | 'internal_pc';
  transportUsed: TransportId;
  promotedHotspot: boolean;
  bytes: number;
  durationMs: number;
  effectiveSpeedMBps: number;
  /**
   * `partial` and `failed` joined in v2.0.0. A row is only ever written for bytes that landed, so
   * `failed` never appears in history at all - it exists in the type because a client may be handed
   * a record-shaped verdict for a transfer that did not finish.
   */
  status: 'completed' | 'partial' | 'failed' | 'awaiting_approval';
  timestampMs: number;
  /**
   * Recent-shared-files provenance (v1.7.0): who moved the bytes, and where they are on the PC.
   * `virtualPath` is the address the VFS understands (`/Downloads/x.pdf`, or `/D:/Games/x.zip` on
   * another volume) so a client can fetch the file again or ask the PC to reveal it; `localPath` is
   * the native path, for display on the PC only.
   */
  source?: 'ui' | 'api' | 'phone-upload' | 'phone-download' | 'webdav' | 'preview';
  localPath?: string;
  virtualPath?: string;
}

export interface ProtocolLogEntry {
  id: string;
  timestampMs: number;
  layer: 'SIBLING' | 'TRANSPORT' | 'VFS' | 'WEBDAV' | 'BLUETOOTH';
  summary: string;
  detail: string;
}

/** Live status of the native Bluetooth RFCOMM transport (Windows AF_BTH <-> Android BluetoothServerSocket). */
export interface BluetoothLinkInfo {
  nativeRfcomm: boolean;
  radioPresent: boolean;
  receiverListening: boolean;
  receiverRfcommChannel: number;
  phoneServerUuid: string;
  pcReceiverUuid: string;
  activeLink: string;
  pairedDevices: string[];
  /** Persistent keep-alive RFCOMM channels parked and ready to reuse. */
  pooledChannels?: number;
  maxChannels?: number;
  /**
   * RFCOMM channel number remembered for the handset, so later dials skip SDP entirely.
   * 0 means nothing is cached yet and the next dial has to resolve it.
   */
  cachedRfcommChannel?: number;
  requestsServed?: number;
  redials?: number;
  lastRttMs?: number;
  keepAlive?: boolean;
  /** v1.8.0 dial telemetry - all of it counted from real dials, none of it nominal. */
  /** Handsets with a channel remembered. */
  channelCacheEntries?: number;
  /** Dials that reused a remembered channel and therefore ran no SDP query. */
  channelCacheHits?: number;
  /** Dials that had to resolve a channel from scratch. */
  channelCacheMisses?: number;
  /** SDP queries actually performed. A warm link must not increase this. */
  sdpQueries?: number;
  /** Links rescued by the verified blind sweep after SDP found nothing. */
  guessRecoveredLinks?: number;
  /** Total dials attempted, and how many of them reached a ChainIt listener. */
  dials?: number;
  dialSuccesses?: number;
  /** Keep-alive channels handed straight back with no dial at all. */
  pooledReuses?: number;
  /**
   * Why the last dial failed, in words, or '' when it succeeded. Never a fake status: a link
   * that looks connected but serves nothing is the failure this field exists to prevent.
   */
  lastDialError?: string;
  /** Which resolution step produced the current link: explicit | cached | sdp | guess | none. */
  lastDialStrategy?: string;
  /** Endpoint the phone reported for itself, so the PC dials it directly instead of sweeping. */
  learnedEndpoint?: string;
}

export interface SystemSnapshot {
  selectionMode: SelectionMode;
  manualTransportId: TransportId;
  activeTransportId: TransportId | null;
  transports: TransportTelemetry[];
  environment: EnvironmentSimulation;
  sibling: SiblingConfig;
  drives: {
    pc: DriveStats;
    phone: DriveStats;
  };
  pendingApprovals: PendingApproval[];
  transfers: TransferRecord[];
  logs: ProtocolLogEntry[];
  lanAddresses: string[];
  serverPort: number;
  /** Every volume the PC reports, and whether `/` may name one of them (v1.7.0). */
  pcVolumes?: PcVolume[];
  allowOtherDrives?: boolean;
  bluetooth?: BluetoothLinkInfo;
  security?: SecurityPosture;
  /** Non-empty when the sibling link is up but not actually serving files - shown verbatim. */
  linkProblem?: string;
  /** The transfer in flight, or the last one's final numbers (v2.0.0). */
  transferProgress?: TransferProgress;
}

export interface SecurityPosture {
  keyAuth: string;
  lockoutAfter: number;
  lockoutWindowSec: number;
  lockoutCooldownSec: number;
  integrity: string;
  chunkBytes: number;
  parallelWorkers: number;
  chunksVerified: number;
  integrityFailures: number;
}
