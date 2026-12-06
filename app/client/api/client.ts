import {
  DriveTarget,
  EnvironmentSimulation,
  PcVolume,
  SelectionMode,
  SiblingConfig,
  SystemSnapshot,
  TransferRecord,
  TransportId,
  TransferProgress,
  VfsItem,
} from '../../shared/types';

/**
 * What `/api/vfs/transfer` answers from v2.0.0 on.
 *
 * `status` is a verdict, not a formality: `partial` means some items landed and `problems` names the
 * ones that did not, and `failed` means nothing landed and nothing was recorded in history. A 502
 * carrying that body is more useful than a thrown "Request failed", so the caller parses it either way.
 */
export interface TransferOutcome {
  status: 'completed' | 'partial' | 'failed' | 'awaiting_approval';
  snapshot: SystemSnapshot;
  transfer?: TransferRecord;
  problems?: string[];
  movedBytes?: number;
  itemsLanded?: number;
  error?: string;
}

/** What `/api/vfs/:target/list` answers from v1.7.0 on: rows plus the volumes they live on. */
export interface VfsListing {
  currentPath: string;
  items: VfsItem[];
  /** Every volume the PC reports, so a client can offer "switch to D:" without another round trip. */
  drives?: PcVolume[];
  allowOtherDrives?: boolean;
  pcRoot?: string;
  /**
   * Set when the PC refused the path: a volume with no media, an offline share, or reach switched
   * off. Showing this sentence beats showing an empty folder that looks like a bug.
   */
  error?: string;
}

async function parseJsonOrThrow<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data && data.error) || `Request failed (${res.status})`);
  }
  return data as T;
}

export const api = {
  getState: () => fetch('/api/state').then((r) => parseJsonOrThrow<SystemSnapshot>(r)),

  setTransportMode: (mode: SelectionMode, manualTransportId?: TransportId) =>
    fetch('/api/transport/mode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, manualTransportId }),
    }).then((r) => parseJsonOrThrow<SystemSnapshot>(r)),

  /**
   * Switches the Bluetooth standby on or off, or forgets the remembered handset (v3.0.0).
   *
   * `armed` and `forget` are different requests and so are their replies: arming returns the standby
   * block, forgetting returns what was dropped and what the link resolves to now. Forgetting redirects
   * the standby rather than switching it off, which is why `armed` stays true in that reply.
   */
  setBluetoothStandby: (patch: { armed?: boolean; forget?: boolean }) =>
    fetch('/api/settings/bluetooth-standby', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }).then((r) => parseJsonOrThrow<Record<string, unknown>>(r)),

  /** This PC's own power and standby state, read fresh rather than from the snapshot (v3.0.0). */
  getPcStatus: () => fetch('/api/pc/status').then((r) => parseJsonOrThrow<Record<string, unknown>>(r)),

  /**
   * Whether ChainIt starts with Windows (v3.0.0).
   *
   * GET re-reads the registry; POST changes the choice and then re-reads it too, because a key that
   * could not be written has to come back as `installed:false` with a `problem` rather than as a tick.
   * A platform with no supported place to put the key answers 501, not 200.
   */
  getAutostart: () => fetch('/api/app/autostart').then((r) => parseJsonOrThrow<Record<string, unknown>>(r)),

  setAutostart: (enabled: boolean) =>
    fetch('/api/app/autostart', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    }).then((r) => parseJsonOrThrow<Record<string, unknown>>(r)),

  /**
   * Searches a drive by name (v3.0.0).
   *
   * An empty query is refused with a 400 by both the route and the service, so this client never sends
   * one: an empty query matching every file is a directory listing wearing a search's clothes.
   */
  search: (target: 'pc' | 'phone', query: string, path = '/', recursive = true, limit = 200) =>
    fetch(
      `/api/vfs/${target}/search?q=${encodeURIComponent(query)}&path=${encodeURIComponent(path)}` +
        `&recursive=${recursive ? 1 : 0}&limit=${limit}`
    ).then((r) => parseJsonOrThrow<Record<string, unknown>>(r)),

  updateEnvironment: (patch: Partial<EnvironmentSimulation>) =>
    fetch('/api/environment/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }).then((r) => parseJsonOrThrow<SystemSnapshot>(r)),

  updateSibling: (patch: Partial<SiblingConfig>) =>
    fetch('/api/sibling/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }).then((r) => parseJsonOrThrow<SystemSnapshot>(r)),

  resolveApproval: (id: string, accept: boolean) =>
    fetch(`/api/approvals/${encodeURIComponent(id)}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accept }),
    }).then((r) => parseJsonOrThrow<{ accepted: boolean; snapshot: SystemSnapshot }>(r)),

  listDir: (target: DriveTarget, dirPath: string) =>
    fetch(`/api/vfs/${target}/list?path=${encodeURIComponent(dirPath)}`).then((r) =>
      parseJsonOrThrow<VfsListing>(r)
    ),

  /** The PC's volumes and whether "/" may name one of them. */
  listDrives: () =>
    fetch('/api/drives').then((r) =>
      parseJsonOrThrow<{
        allowOtherDrives: boolean;
        pcRoot: string;
        pcRootLetter: string;
        pcRootCaption: string;
        drives: PcVolume[];
      }>(r)
    ),

  /** Widens or narrows what the PC shares; persisted on the PC, not in this tab. */
  setDriveScope: (allowOtherDrives: boolean) =>
    fetch('/api/drives/scope', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ allowOtherDrives }),
    }).then((r) =>
      parseJsonOrThrow<{ ok: boolean; allowOtherDrives: boolean; drives: PcVolume[] }>(r)
    ),

  /** Recent shared files, newest first, as the PC records them. */
  history: (limit = 25) =>
    fetch(`/api/history?limit=${limit}`).then((r) =>
      parseJsonOrThrow<{ items: TransferRecord[]; historyFile: string; servedLetters?: string[] }>(r)
    ),

  clearHistory: () =>
    fetch('/api/history/clear', { method: 'POST' }).then((r) =>
      parseJsonOrThrow<{ ok: boolean; removed: number; items: TransferRecord[] }>(r)
    ),

  /** Asks the PC to select a path in Explorer - "show me where that landed". */
  revealOnPc: (virtualPath: string) =>
    fetch('/api/pc/reveal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: virtualPath }),
    }).then((r) =>
      parseJsonOrThrow<{ ok: boolean; path?: string; localPath?: string; error?: string }>(r)
    ),

  readText: (target: DriveTarget, filePath: string) =>
    fetch(`/api/vfs/${target}/text?path=${encodeURIComponent(filePath)}`).then((r) =>
      parseJsonOrThrow<{ item: VfsItem; editable: boolean; content: string | null }>(r)
    ),

  saveText: (target: DriveTarget, filePath: string, content: string) =>
    fetch(`/api/vfs/${target}/text`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: filePath, content }),
    }).then((r) => parseJsonOrThrow<{ ok: boolean; item: VfsItem }>(r)),

  transfer: (params: {
    op: 'copy' | 'move';
    fromTarget: DriveTarget;
    fromPaths: string[];
    toTarget: DriveTarget;
    toDir: string;
  }) =>
    fetch('/api/vfs/transfer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    }).then(async (r) => {
      const data = (await r.json().catch(() => ({}))) as TransferOutcome & { error?: string };
      // A 502 here is the engine's verdict, not a broken request: the body says what did not land and
      // why. Only a response with no verdict at all is treated as an error to throw.
      if (!r.ok && !data?.status) throw new Error(data?.error || `Request failed (${r.status})`);
      return data;
    }),

  /** Stops the transfer in flight. What the far end confirmed is kept, so a retry resumes. */
  cancelTransfer: () =>
    fetch('/api/transfer/cancel', { method: 'POST' }).then(async (r) => {
      const data = (await r.json().catch(() => ({}))) as {
        ok: boolean;
        cancelled: boolean;
        error?: string;
        transferProgress?: TransferProgress;
        snapshot: SystemSnapshot;
      };
      if (!r.ok && !data?.snapshot) throw new Error(data?.error || `Request failed (${r.status})`);
      return data;
    }),

  mkdir: (target: DriveTarget, parentDir: string, name: string) =>
    fetch(`/api/vfs/${target}/mkdir`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ parentDir, name }),
    }).then((r) => parseJsonOrThrow<{ item: VfsItem }>(r)),

  rename: (target: DriveTarget, path: string, newName: string) =>
    fetch(`/api/vfs/${target}/rename`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, newName }),
    }).then((r) => parseJsonOrThrow<{ item: VfsItem }>(r)),

  deleteItems: (target: DriveTarget, paths: string[]) =>
    fetch(`/api/vfs/${target}/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths }),
    }).then((r) => parseJsonOrThrow<{ deleted: number }>(r)),

  uploadFile: (target: DriveTarget, dir: string, file: File) =>
    fetch(
      `/api/vfs/${target}/upload?dir=${encodeURIComponent(dir)}&filename=${encodeURIComponent(
        file.name
      )}`,
      {
        method: 'POST',
        headers: { 'Content-Type': file.type || 'application/octet-stream' },
        body: file,
      }
    ).then((r) => parseJsonOrThrow<{ item: VfsItem; snapshot: SystemSnapshot }>(r)),

  rawUrl: (target: DriveTarget, filePath: string, download = false) =>
    `/api/vfs/${target}/raw?path=${encodeURIComponent(filePath)}${download ? '&download=1' : ''}`,

  connectPhoneIp: (phoneIp: string, siblingKey?: string) =>
    fetch('/api/transport/connect-ip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneIp, siblingKey }),
    }).then((r) => parseJsonOrThrow<SystemSnapshot>(r)),

  /** Version of the engine currently serving this UI (Windows exe or Node preview). */
  appVersion: () =>
    fetch('/api/app/version').then((r) =>
      parseJsonOrThrow<{ version: string; runtime: string; channel: string }>(r)
    ),

  /**
   * Downloads the newest release and replaces the running binary in place.
   * On Windows this swaps ChainIt-Windows.exe and relaunches it (nothing is installed twice).
   */
  /** Asks the Windows engine to place a ChainIt.lnk (chain-link icon) on the Desktop. */
  createDesktopShortcut: () =>
    fetch('/api/app/desktop-shortcut', { method: 'POST' }).then((r) =>
      parseJsonOrThrow<{ ok: boolean; path: string; message: string }>(r)
    ),

  checkForUpdate: () =>
    fetch('/api/app/update', { method: 'POST' }).then((r) =>
      parseJsonOrThrow<{
        status: 'updated' | 'up_to_date' | 'unsupported' | 'error';
        message: string;
        version?: string;
        latestVersion?: string;
      }>(r)
    ),

  probeWebDavRoot: async (): Promise<{ status: number; xml: string; durationMs: number }> => {
    const start = performance.now();
    const res = await fetch('/dav/', {
      method: 'PROPFIND',
      headers: { Depth: '1' },
    });
    const xml = await res.text();
    return {
      status: res.status,
      xml,
      durationMs: Math.max(1, Math.round(performance.now() - start)),
    };
  },
};
