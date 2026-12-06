import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { WebSocketServer } from 'ws';
import { DriveTarget, SelectionMode, TransportId } from '../shared/types.js';
import { engine } from './engineState.js';
import { btLinkModel } from './btLink.js';
import { ensureSeededStorage } from './seedStorage.js';
import {
  createNewFolder,
  deleteVfsItems,
  getMimeType,
  isEditableTextFile,
  listDirectory,
  listVolumes,
  parseRangeHeader,
  renameVfsItem,
  resolveSafePath,
  searchDirectory,
  servedLetters,
  sha256FileSync,
  toVfsItem,
} from './vfsService.js';
import { handleWebDavRequest } from './webdavHandler.js';

ensureSeededStorage();

const PORT = Number(process.env.PORT || 4173);
engine.serverPort = PORT;

const app = express();

/** Where this runtime keeps the shared-file history, reported by /api/history. */
const HISTORY_FILE_LABEL = path.resolve(process.cwd(), '.runtime', 'transfer-history.json');

// Ensure preview iframe & cross-origin LAN mobile requests always work cleanly
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader(
    'Access-Control-Allow-Methods',
    'GET, POST, PUT, DELETE, OPTIONS, PROPFIND, MKCOL, MOVE, COPY'
  );
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Depth, Destination, Overwrite, Range');
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
});

// Parse JSON for standard API endpoints (skip raw binary upload endpoint)
app.use((req, res, next) => {
  if (req.path.endsWith('/upload')) {
    next();
    return;
  }
  express.json({ limit: '25mb' })(req, res, next);
});

function parseDriveTarget(raw: string): DriveTarget {
  if (raw === 'pc' || raw === 'phone') return raw;
  throw new Error(`Invalid drive target: ${raw}`);
}

app.get('/api/state', (_req, res) => {
  res.json(engine.getSnapshot());
});

app.post('/api/transport/mode', (req, res) => {
  try {
    const { mode, manualTransportId } = req.body as {
      mode?: SelectionMode;
      manualTransportId?: TransportId;
    };
    if (mode === 'auto' || mode === 'manual') {
      engine.selectionMode = mode;
    }
    if (manualTransportId) {
      engine.manualTransportId = manualTransportId;
    }
    engine.recomputeState();
    engine.addLog(
      'TRANSPORT',
      `Selection mode set to ${engine.selectionMode.toUpperCase()}${
        engine.selectionMode === 'manual' ? ` (pinned: ${engine.manualTransportId})` : ''
      }`,
      engine.activeTransportId
        ? `Using ${engine.activeTransportId}`
        : 'Pinned transport is currently unavailable.'
    );
    engine.broadcast('snapshot');
    res.json(engine.getSnapshot());
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Bad request' });
  }
});

const normalizeBtLink = (raw: string): string | null => {
  let value = raw.trim();
  const explicit = value.toLowerCase().startsWith('bt://');
  if (explicit) value = value.slice(5);
  value = value.replace(/[\/\s]+/g, '').replace(/-/g, ':');
  if (!explicit && !value.includes(':')) return null;

  const withChannel = value.match(/^((?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}):(\d{1,5})$/);
  const macOnly = value.match(/^(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/);
  const compact = value.match(/^[0-9a-fA-F]{12}$/);

  let mac: string | null = null;
  let channel = 0;
  if (withChannel) {
    mac = withChannel[1].toUpperCase();
    channel = Number(withChannel[2]);
  } else if (macOnly) {
    mac = value.toUpperCase();
  } else if (compact) {
    mac = value.toUpperCase().match(/.{2}/g)!.join(':');
  }
  if (!mac || channel < 0 || channel > 0xffff) return null;
  return channel ? `bt://${mac}:${channel}` : `bt://${mac}`;
};

const APP_VERSION = '1.9.0';

app.get('/api/app/version', (_req, res) => {
  res.json({ version: APP_VERSION, runtime: 'node-preview', channel: 'stable' });
});

// The Node server is only the live preview of the same UI the Windows binary embeds; the real
// in-place self-replacement is implemented by ChainIt-Windows.exe (POST /api/app/update there).
app.post('/api/app/desktop-shortcut', (_req, res) => {
  res.json({
    ok: false,
    path: '',
    message:
      'Desktop shortcuts are created by ChainIt-Windows.exe (tray: "Create desktop icon"). ' +
      'This browser preview cannot write to your Windows Desktop.',
  });
});

app.post('/api/app/update', (_req, res) => {
  res.json({
    status: 'unsupported',
    version: APP_VERSION,
    latestVersion: APP_VERSION,
    message:
      'This is the browser preview of the ChainIt engine. Run releases/ChainIt-Windows.exe and use ' +
      'its "Check for update" button to replace the installed binary in place.',
  });
});

// --- v3.0.0: the standby link, this PC's power, starting with Windows, and search ---

/**
 * Switches the Bluetooth standby on or off.
 *
 * The reply states the cost of the choice rather than just acknowledging it, because "off" is not a
 * neutral setting: it is the difference between a Wi-Fi drop being a takeover with no dial and a
 * Wi-Fi drop being a discovery, a dial and several seconds of nothing.
 */
app.post('/api/settings/bluetooth-standby', (req, res) => {
  const body = (req.body || {}) as { armed?: unknown; forget?: unknown };

  // Forgetting the remembered handset is its own action: it changes which endpoint the loop dials,
  // not whether it dials one, so it is not expressed as a value of `armed`.
  if (body.forget === true) {
    // `forgetStandbyEndpoint` returns what the loop will dial next and how many channels it dropped,
    // both read before the loop re-arms. The endpoint is the answer to the question forgetting raises
    // - "so which phone will it try now?" - and it is the only moment the paired-cache fallback is
    // observable, because the first successful dial remembers the handset and every later resolution
    // reports that instead.
    const { forgot, resolvesTo, parkedAfterForget } = engine.forgetStandbyEndpoint();
    engine.recomputeState();
    res.json({
      ok: true,
      forgot,
      resolvesTo,
      standby: { ...engine.standby },
      parkedAfterForget,
      parkedChannels: btLinkModel.parkedChannels,
      message: forgot
        ? `Forgot ${forgot}. The standby loop will dial ${resolvesTo.endpoint || 'nothing'} next, resolved from the ${resolvesTo.source} source.`
        : 'No handset was remembered, so there was nothing to forget.',
    });
    return;
  }

  if (typeof body.armed !== 'boolean') {
    res.status(400).json({
      error: '"armed" must be true or false',
      hint: 'true holds the RFCOMM link open alongside the active transport; false releases it.',
    });
    return;
  }
  engine.setBtAlwaysArmed(body.armed);
  engine.recomputeState();
  const st = engine.standby;
  res.json({
    ok: true,
    btAlwaysArmed: engine.btAlwaysArmed,
    standby: { ...st },
    parkedChannels: btLinkModel.parkedChannels,
    message: st.armed
      ? `Bluetooth standby armed${st.warm ? ' and warm' : ''} -> ${st.endpoint}. A Wi-Fi drop now takes over with no dial.`
      : `Bluetooth standby released: ${st.reason || 'nothing is holding the link open'}.`,
  });
});

/**
 * This PC's own power state, for the phone to show (v3.0.0).
 *
 * The mirror image of /chainit/ping's battery fields. A desktop with no battery reports
 * `known: false` and the phone must say so instead of drawing a gauge for hardware that is not there.
 */
app.get('/api/pc/status', (_req, res) => {
  const power = engine.readPcPower();
  res.json({
    ok: true,
    pcName: os.hostname(),
    version: APP_VERSION,
    runtime: 'node-preview',
    power,
    powerNote: power.known
      ? `${power.pct}% ${power.onAc ? 'on mains' : 'on battery'}`
      : 'this PC reports no battery - a desktop, or a platform that will not say',
    uptimeSec: Math.round(process.uptime()),
  });
});

/**
 * Whether ChainIt starts with Windows.
 *
 * GET reports both the choice and what the registry actually says. They are separate because a Run
 * key that could not be written - group policy, a portable copy on a read-only volume - has to be
 * reported as a failure, not silently assumed. The preview cannot write one at all, and says so.
 */
app.get('/api/app/autostart', (_req, res) => {
  res.json({ ok: true, ...engine.autostart, supported: false, runtime: 'node-preview' });
});

app.post('/api/app/autostart', (req, res) => {
  const body = (req.body || {}) as { enabled?: unknown };
  if (typeof body.enabled !== 'boolean') {
    res.status(400).json({ error: '"enabled" must be true or false' });
    return;
  }
  engine.autostart.enabled = body.enabled;
  res.status(501).json({
    ok: false,
    ...engine.autostart,
    supported: false,
    message:
      'The Run key under HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run is written by ' +
      'ChainIt-Windows.exe. This browser preview has no registry to write, so the choice is recorded ' +
      'but nothing is installed - which is exactly why "enabled" and "installed" are separate fields.',
  });
});

/**
 * Counts a request that the preview really served over the simulated Bluetooth link.
 *
 * `requestsServed` used to be a hard-coded 1284 whenever a bt:// endpoint was pinned - a number
 * nobody measured. It now only moves when a phone-volume request is served while the link is up,
 * which is the same thing the native engine's counter means: HTTP exchanges over a parked RFCOMM
 * keep-alive channel, no dial involved.
 */
app.use((req, _res, next) => {
  try {
    const overBluetooth =
      engine.btLinkUp &&
      engine.activeTransportId === 'bluetooth' &&
      engine.manualPhoneEndpoint.startsWith('bt://');
    const phonePath =
      req.path.startsWith('/api/vfs/phone') ||
      req.path.startsWith('/chainit/') ||
      req.path.startsWith('/dav') ||
      req.path.startsWith('/raw') ||
      req.path.startsWith('/api/vfs/list') ||
      req.path.startsWith('/api/vfs/text');
    if (overBluetooth && phonePath) btLinkModel.noteReusedRequest();
  } catch {
    /* telemetry must never break a request */
  }
  next();
});

app.post('/api/transport/connect-ip', (req, res) => {
  const { phoneIp, siblingKey } = (req.body || {}) as { phoneIp?: string; siblingKey?: string };
  if (!phoneIp || !phoneIp.trim()) {
    res.status(400).json({ error: 'Phone IP or Bluetooth address is required' });
    return;
  }
  if (siblingKey && siblingKey.trim()) engine.siblingKey = siblingKey.trim();

  const btLink = normalizeBtLink(phoneIp);
  if (btLink) {
    // Native Bluetooth RFCOMM needs no Wi-Fi, no Hotspot and no USB at all.
    engine.environment.bluetoothEnabled = true;
    engine.manualPhoneEndpoint = btLink;
    engine.recomputeState();

    // Dial it for real through the resolution policy, and refuse to claim a link that did not
    // come up. The native engine now does the same: a failure names its cause (radio off, nothing
    // paired, no SDP record, refused, timed out) instead of reporting "connected" and serving
    // nothing - which is precisely how "Bluetooth does not work" gets reported by a user.
    const dial = engine.refreshBluetoothLink() ?? engine.dialBluetoothEndpoint(btLink, { force: true });
    if (!dial.ok) {
      engine.addLog(
        'BLUETOOTH',
        `Manual Bluetooth link failed -> ${btLink}`,
        `${dial.error}. Pair the phone with this PC, keep ChainIt-Android.apk running, and make sure Bluetooth is ON on both devices.`
      );
      engine.broadcast('snapshot');
      res.status(400).json({ error: `Could not open a native RFCOMM link to ${btLink} - ${dial.error}` });
      return;
    }

    engine.addLog(
      'BLUETOOTH',
      `Native Bluetooth RFCOMM link pinned -> ${dial.endpoint}`,
      `Resolved by ${dial.strategy} channel ${dial.channel} (SDP queries so far: ${btLinkModel.sdpQueries}). ` +
        'AF_BTH socket to phone UUID c4a1b170-0001-4000-8000-00805f9b34fb; Z:\\ VFS + WebDAV now run over Bluetooth alone.'
    );
    engine.broadcast('snapshot');
    res.json(engine.getSnapshot());
    return;
  }

  engine.environment.sharedWifiAvailable = true;
  engine.manualPhoneEndpoint = phoneIp.trim();
  engine.recomputeState();
  // The LAN link reached the phone, so its telemetry is live and this is the link that carried it.
  engine.markPhoneTelemetry('wifi_lan');
  engine.addLog(
    'TRANSPORT',
    `Linked to Android Phone IP ${phoneIp.trim()}:49180`,
    'Verified Sibling VFS endpoint.'
  );
  engine.broadcast('snapshot');
  res.json(engine.getSnapshot());
});

/**
 * Forces one Bluetooth dial and reports exactly what the resolution policy did.
 *
 * This is the endpoint the contract test uses to prove the fix rather than assert a shape:
 * a second dial to the same handset must reuse the remembered channel and perform **no** further
 * SDP query, and a handset that is listening but published no record must be rescued by the
 * verified sweep instead of being reported as unreachable.
 */
app.post('/api/bluetooth/probe', (req, res) => {
  const body = (req.body || {}) as { endpoint?: string; forgetCache?: boolean };
  const endpoint = normalizeBtLink(body.endpoint || engine.manualPhoneEndpoint || '');
  if (!endpoint) {
    res.status(400).json({ error: 'A Bluetooth endpoint is required, e.g. bt://AA:BB:CC:DD:EE:FF' });
    return;
  }
  engine.environment.bluetoothEnabled = true;
  engine.manualPhoneEndpoint = endpoint;
  engine.recomputeState();
  // One call, one dial - so the counters this endpoint reports are the counters that dial moved.
  const dial = engine.dialBluetoothEndpoint(endpoint, {
    force: true,
    forgetCache: body.forgetCache === true,
  });
  res.json({ dial, bluetooth: engine.getSnapshot().bluetooth });
});

/**
 * Teaches the PC the phone's own Bluetooth address and RFCOMM channel, exactly as the UDP beacon
 * and the ping reply do. Afterwards the PC dials that channel directly instead of resolving SDP
 * or sweeping - which is the difference between a link that comes up in one dial and one that
 * takes seconds to find.
 */
app.post('/api/bluetooth/learn', (req, res) => {
  const learned = btLinkModel.learnFromPayload((req.body || {}) as Record<string, unknown>);
  const snapshot = engine.getSnapshot();
  if (learned) {
    engine.addLog(
      'BLUETOOTH',
      `Phone reported its Bluetooth endpoint: ${learned}`,
      'ChainIt can now dial the RFCOMM channel directly, with no SDP query and no paired-device sweep.'
    );
    engine.broadcast('snapshot');
  }
  res.json({ learned, learnedEndpoint: btLinkModel.learnedEndpoint, bluetooth: snapshot.bluetooth });
});

app.post('/api/environment/update', (req, res) => {
  const patch = req.body || {};
  const prevEnv = { ...engine.environment };
  // Probe-failure counts drive a Map inside the engine, not a field on the environment, so they are
  // applied rather than copied: assigning the object alone would leave the transport gating unchanged.
  const { probeFailures, ...envPatch } = patch as { probeFailures?: Record<string, number> };
  Object.assign(engine.environment, envPatch);
  if (probeFailures && typeof probeFailures === 'object') {
    engine.setProbeFailures(probeFailures as Partial<Record<TransportId, number>>);
  }

  // Bluetooth conditions changing under a pinned link is exactly when the native engine re-dials:
  // the listener closed, the radio was toggled, the channel moved. Do it here, once, deliberately.
  const btTouched =
    'btListenerOpen' in patch || 'btSdpVisible' in patch || 'btRfcommChannel' in patch ||
    'bluetoothEnabled' in patch;
  if (btTouched) engine.refreshBluetoothLink();

  if (prevEnv.usbPlugged !== engine.environment.usbPlugged) {
    engine.addLog(
      'TRANSPORT',
      engine.environment.usbPlugged ? 'USB-C Cable Plugged In' : 'USB-C Cable Unplugged',
      engine.environment.usbPlugged
        ? 'Detected RNDIS / ADB high-speed interface (420 MB/s).'
        : 'Removed wired link; evaluating wireless transports.'
    );
  }
  if (prevEnv.sharedWifiAvailable !== engine.environment.sharedWifiAvailable) {
    engine.addLog(
      'TRANSPORT',
      engine.environment.sharedWifiAvailable
        ? 'Shared Wi-Fi Router Restored'
        : 'Shared Wi-Fi Router Offline',
      engine.environment.sharedWifiAvailable
        ? 'mDNS _chainit._tcp.local. discovered peer on 5 GHz LAN.'
        : 'No LAN router — ChainIt will use Local Hotspot or Bluetooth offline.'
    );
  }
  if (prevEnv.phoneScreenLocked !== engine.environment.phoneScreenLocked) {
    engine.addLog(
      'SIBLING',
      engine.environment.phoneScreenLocked
        ? 'Phone Screen Turned OFF (Locked in Pocket)'
        : 'Phone Screen Unlocked',
      engine.sibling.enabled
        ? 'Sibling Foreground Service + BLE ScanFilter keep Z:\\ VFS responsive with zero touch.'
        : 'Standard mode: screen-off VFS requires Sibling Mode.'
    );
  }

  engine.recomputeState();
  engine.broadcast('snapshot');
  res.json(engine.getSnapshot());
});

app.post('/api/sibling/update', (req, res) => {
  const patch = req.body || {};
  const wasEnabled = engine.sibling.enabled;
  Object.assign(engine.sibling, patch);

  if (wasEnabled !== engine.sibling.enabled) {
    engine.addLog(
      'SIBLING',
      engine.sibling.enabled ? 'Sibling Mode ENABLED' : 'Sibling Mode PAUSED (Standard Mode)',
      engine.sibling.enabled
        ? 'Zero-touch auto-connect, zero-prompt transfers, and unattended Z:\\ drive mount activated.'
        : 'Manual connect and receiver confirmation prompts re-enabled.'
    );
  }
  engine.recomputeState();
  engine.broadcast('snapshot');
  res.json(engine.getSnapshot());
});

app.post('/api/approvals/:id/resolve', async (req, res) => {
  try {
    const accept = Boolean(req.body?.accept);
    const result = await engine.resolveApproval(req.params.id, accept);
    res.json({ ...result, snapshot: engine.getSnapshot() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Approval error' });
  }
});

// --- Volumes (v1.7.0) -------------------------------------------------------
//
// The PC side is not only C:: "/" is the profile folder, and any other volume is addressed as
// "/D:", "/E:" - a second partition, a card reader, a USB stick or a mapped share. These endpoints
// expose the volume list and the reach switch; every listing carries the same array inline, so a
// client over Bluetooth does not need a second round trip to offer the choice.
app.get('/api/drives', (_req, res) => {
  const volumes = listVolumes(engine.allowOtherDrives);
  const root = volumes.find((v) => v.isPcRoot) ?? volumes[0];
  res.json({
    allowOtherDrives: engine.allowOtherDrives,
    pcRoot: root ? root.rootPath : '',
    pcRootLetter: root ? root.letter : '?',
    pcRootCaption: root ? root.label : '',
    drives: volumes,
  });
});

app.post('/api/drives/scope', (req, res) => {
  const allow = req.body?.allowOtherDrives !== false && req.body?.allowOtherDrives !== 'false';
  engine.setAllowOtherDrives(allow);
  res.json({ ok: true, allowOtherDrives: engine.allowOtherDrives, drives: engine.pcVolumes() });
});

/**
 * "Show me where that landed on the PC." The Windows engine selects the path in Explorer; this
 * preview has no Explorer, so it answers with the resolved path and says plainly that it cannot open
 * a window - a fake success here would be worse than an honest refusal.
 */
app.post('/api/pc/reveal', (req, res) => {
  const virtual = String(req.body?.path ?? '');
  try {
    const resolved = resolveSafePath('pc', virtual);
    if (!virtual || !fs.existsSync(resolved.fullPath)) {
      res.status(404).json({ ok: false, error: 'That path is not on this PC (any more).' });
      return;
    }
    res.status(501).json({
      ok: false,
      path: resolved.virtualPath,
      localPath: resolved.fullPath,
      error: 'The node preview cannot open Explorer; the Windows engine selects this path for real.',
    });
  } catch (err) {
    res.status(400).json({ ok: false, error: err instanceof Error ? err.message : 'Unresolvable path' });
  }
});

// --- Recent shared files (v1.7.0) -------------------------------------------
app.get('/api/history', (req, res) => {
  const parsed = Number.parseInt(String(req.query.limit ?? '25'), 10);
  const limit = Number.isFinite(parsed) && parsed > 0 && parsed <= 200 ? parsed : 25;
  const items = [...engine.transfers]
    .sort((a, b) => b.timestampMs - a.timestampMs)
    .slice(0, limit)
    .map((t) => ({
      id: t.id,
      label: t.label,
      op: t.op,
      direction: t.direction,
      transportUsed: t.transportUsed,
      localPath: t.localPath ?? '',
      virtualPath: t.virtualPath ?? '',
      source: t.source ?? '',
      promotedHotspot: t.promotedHotspot,
      bytes: t.bytes,
      durationMs: t.durationMs,
      effectiveSpeedMBps: t.effectiveSpeedMBps,
      status: t.status,
      timestampMs: t.timestampMs,
    }));
  res.json({ items, historyFile: HISTORY_FILE_LABEL, servedLetters: servedLetters() });
});

app.post('/api/history/clear', (_req, res) => {
  const removed = engine.clearHistory();
  res.json({ ok: true, removed, items: [] });
});

app.get('/api/vfs/:target/list', (req, res) => {
  try {
    const target = parseDriveTarget(req.params.target);
    if (target === 'phone') {
      const access = engine.canAccessPhoneVfsWithoutTouch();
      if (!access.ok) {
        res.status(503).json({ error: access.reason, lockedByPolicy: true });
        return;
      }
    }
    const dirPath = String(req.query.path || '/');
    const listing = listDirectory(target, dirPath, engine.allowOtherDrives);
    res.json(listing);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to list directory' });
  }
});

/**
 * Finds files by name, in one folder or recursively (v3.0.0).
 *
 * `q` is required and an empty one is a 400 rather than a listing of everything: a search that
 * matches every entry reports a match count nobody asked for and hides the fact that no query was
 * given. `recursive=1` walks subfolders, bounded by a scan cap, and the reply always says how much
 * was searched and whether it stopped early - "no matches" and "no matches in the part I looked at"
 * are different answers.
 */
app.get('/api/vfs/:target/search', (req, res) => {
  try {
    const target = parseDriveTarget(req.params.target);
    if (target === 'phone') {
      const access = engine.canAccessPhoneVfsWithoutTouch();
      if (!access.ok) {
        res.status(503).json({ error: access.reason, lockedByPolicy: true });
        return;
      }
    }
    const q = req.query.q === undefined ? '' : String(req.query.q);
    if (!q.trim()) {
      res.status(400).json({
        error: 'A search needs something to look for.',
        hint: 'Pass q=<text>. An empty query is a directory listing, not a search.',
      });
      return;
    }
    const dirPath = String(req.query.path || '/');
    const recursive = req.query.recursive === '1' || req.query.recursive === 'true';
    const limitRaw = Number.parseInt(String(req.query.limit ?? ''), 10);
    const outcome = searchDirectory(target, dirPath, q, {
      recursive,
      limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined,
      allowOtherDrives: engine.allowOtherDrives,
    });
    if (outcome.error) {
      res.status(404).json(outcome);
      return;
    }
    res.json(outcome);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Search failed' });
  }
});

app.get('/api/vfs/:target/raw', (req, res) => {
  try {
    const target = parseDriveTarget(req.params.target);
    if (target === 'phone') {
      const access = engine.canAccessPhoneVfsWithoutTouch();
      if (!access.ok) {
        res.status(503).send(access.reason);
        return;
      }
    }
    const filePath = String(req.query.path || '/');
    const resolved = resolveSafePath(target, filePath);
    if (!fs.existsSync(resolved.fullPath) || fs.statSync(resolved.fullPath).isDirectory()) {
      res.status(404).send('File not found');
      return;
    }
    const explicitSave = req.query.download === '1';
    const baseName = path.basename(resolved.fullPath);
    const startedMs = Date.now();
    const sizeBytes = fs.statSync(resolved.fullPath).size;

    // Mirrors the native engine's sendLocalFileRanged: the phone pulls a large file as many ranged
    // pieces, each with its own deadline, retry and digest, so a Bluetooth link that drops at 70%
    // costs 30% and not the file. Without this the preview could not exercise that protocol at all.
    const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
    const range = parseRangeHeader(rangeHeader, sizeBytes);

    res.setHeader('Content-Type', getMimeType(resolved.fullPath));
    res.setHeader('Accept-Ranges', 'bytes');
    if (explicitSave) {
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${encodeURIComponent(baseName)}"`
      );
    }

    if (range.unsatisfiable) {
      res.setHeader('Content-Range', `bytes */${sizeBytes}`);
      res
        .status(416)
        .send(`the requested range starts past the end of ${baseName}, which is ${sizeBytes} bytes`);
      return;
    }

    const length = sizeBytes > 0 ? range.end - range.start + 1 : 0;
    if (range.partial) {
      res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${sizeBytes}`);
    }
    if (req.headers['x-chainit-want-file-sha'] === '1') {
      const whole = sha256FileSync(resolved.fullPath);
      if (whole) res.setHeader('X-ChainIt-File-Sha256', whole);
    }
    // Content-Length is set on purpose, even for the streamed path. Node would otherwise fall back to
    // chunked encoding, and a client that cannot see a promised length cannot tell a complete body
    // from a truncated one - which is exactly the check that keeps a dropped link from being reported
    // as a saved file.
    res.setHeader('Content-Length', String(length));

    // The phone reports its own assembly with `complete` (bytes it confirmed) and `ms` (wall time it
    // took). Those are the numbers recorded, because a per-piece record would put one row per 2 MiB
    // into the Recent list - a 4 GB video as 2048 entries, each claiming to be the file.
    const completeParam = Number(req.query.complete || 0);
    const msParam = Number(req.query.ms || 0);
    const phoneFinished = completeParam > 0 && msParam > 0;
    res.on('finish', () => {
      // Only an explicit save counts as a share. The phone also fetches /raw to preview images, and
      // recording every look would bury the files somebody actually took.
      if (!explicitSave || target !== 'pc') return;
      if (range.partial && !phoneFinished) return;
      const bytes = phoneFinished ? completeParam : length;
      const elapsedMs = phoneFinished ? msParam : Math.max(1, Date.now() - startedMs);
      if (bytes <= 0) return;
      engine.recordSharedFile({
        op: 'download',
        direction: 'pc_to_phone',
        label: baseName,
        bytes,
        startedMs: Date.now() - elapsedMs,
        source: 'phone-download',
        virtualPath: resolved.virtualPath,
        localPath: resolved.fullPath,
      });
    });

    // A piece small enough to hold is hashed before it goes out, so the peer can verify exactly the
    // bytes it asked for; every chunk in the v2 protocol is 256 KiB or 2 MiB. A whole large file is
    // streamed and never buffered.
    const kServeBufferBytes = 8 * 1024 * 1024;
    if (length <= kServeBufferBytes) {
      const buf = Buffer.alloc(length);
      let got = 0;
      if (length > 0) {
        const fd = fs.openSync(resolved.fullPath, 'r');
        try {
          got = fs.readSync(fd, buf, 0, length, range.start);
        } finally {
          fs.closeSync(fd);
        }
      }
      if (got < length) {
        // The file changed between measuring and reading it. Say so rather than send a body shorter
        // than the Content-Length just promised.
        res.removeHeader('Content-Length');
        res.status(500).send(`${baseName} changed while it was being read (${got} of ${length} bytes)`);
        return;
      }
      if (length > 0) {
        res.setHeader('X-ChainIt-Chunk-Sha256', crypto.createHash('sha256').update(buf).digest('hex'));
      }
      res.status(range.partial ? 206 : 200).end(buf);
      return;
    }
    res.status(range.partial ? 206 : 200);
    fs.createReadStream(resolved.fullPath, { start: range.start, end: range.end }).pipe(res);
  } catch (err) {
    res.status(400).send(err instanceof Error ? err.message : 'Failed to read file');
  }
});

app.get('/api/vfs/:target/text', (req, res) => {
  try {
    const target = parseDriveTarget(req.params.target);
    if (target === 'phone') {
      const access = engine.canAccessPhoneVfsWithoutTouch();
      if (!access.ok) {
        res.status(503).json({ error: access.reason });
        return;
      }
    }
    const filePath = String(req.query.path || '/');
    const resolved = resolveSafePath(target, filePath);
    if (!fs.existsSync(resolved.fullPath) || fs.statSync(resolved.fullPath).isDirectory()) {
      res.status(404).json({ error: 'File not found' });
      return;
    }
    const item = toVfsItem(resolved.rootPath, resolved.fullPath);
    const editable = isEditableTextFile(resolved.fullPath) && item.sizeBytes <= 2 * 1024 * 1024;
    const content = editable ? fs.readFileSync(resolved.fullPath, 'utf8') : null;
    res.json({ item, editable, content });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to load file' });
  }
});

app.put('/api/vfs/:target/text', (req, res) => {
  try {
    const target = parseDriveTarget(req.params.target);
    if (target === 'phone') {
      const access = engine.canAccessPhoneVfsWithoutTouch();
      if (!access.ok) {
        res.status(503).json({ error: access.reason });
        return;
      }
    }
    const { path: filePath, content } = req.body as { path: string; content: string };
    const resolved = resolveSafePath(target, filePath);
    fs.mkdirSync(path.dirname(resolved.fullPath), { recursive: true });
    fs.writeFileSync(resolved.fullPath, content ?? '', 'utf8');
    const bytes = Buffer.byteLength(content ?? '', 'utf8');

    if (target === 'phone') {
      engine.addLog(
        'VFS',
        `Saved in-place edit directly to Z:${resolved.virtualPath.replace(/\//g, '\\')}`,
        `Wrote ${bytes} B over ${engine.activeTransportId} without waking phone screen.`
      );
    }
    const item = toVfsItem(resolved.rootPath, resolved.fullPath);
    engine.broadcast('vfs_changed', { targets: [target] });
    res.json({ ok: true, item });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to save file' });
  }
});

app.post('/api/vfs/transfer', async (req, res) => {
  try {
    const { op, fromTarget, fromPaths, toTarget, toDir } = req.body as {
      op: 'copy' | 'move';
      fromTarget: DriveTarget;
      fromPaths: string[];
      toTarget: DriveTarget;
      toDir: string;
    };
    if (!Array.isArray(fromPaths) || fromPaths.length === 0) {
      res.status(400).json({ error: 'No source items specified.' });
      return;
    }
    const outcome = await engine.performVfsTransfer({
      op: op === 'move' ? 'move' : 'copy',
      fromTarget: parseDriveTarget(fromTarget),
      fromPaths,
      toTarget: parseDriveTarget(toTarget),
      toDir: toDir || '/',
    });
    // A transfer that moved nothing is a failure, and it is a failure at the HTTP layer too. A 200
    // with `status:"failed"` in the body is how a client that only checks the status code tells the
    // user the copy worked. 502 says the far end did not take it - and the body still carries the
    // verdict, the confirmed byte count and the reason, so the non-200 hides nothing.
    const failed = outcome.status === 'failed';
    const problems = outcome.problems || [];
    res.status(failed ? 502 : 200).json({
      ...outcome,
      ...(failed && problems.length > 0 ? { error: problems[0] } : {}),
      snapshot: engine.getSnapshot(),
    });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Transfer failed' });
  }
});

/**
 * Stops the transfer in flight.
 *
 * Cancelling is not the same as failing, and it is not the same as succeeding: the engine stops after
 * the chunk already in flight, keeps what the far end confirmed, and reports `failed` with a sentence
 * that says a person stopped it. Keeping the confirmed bytes is what makes the next attempt a resume
 * rather than a restart, so a cancel over Bluetooth costs the chunk in flight and not the file.
 *
 * 409 when nothing is in flight, because "cancelled" would be a claim about work that was not
 * happening.
 */
app.post('/api/transfer/cancel', (req, res) => {
  const cancelled = engine.requestTransferCancel();
  const snapshot = engine.getSnapshot();
  if (!cancelled) {
    res.status(409).json({
      ok: false,
      cancelled: false,
      error: 'No transfer is in flight to cancel.',
      transferProgress: snapshot.transferProgress,
      snapshot,
    });
    return;
  }
  engine.addLog(
    'VFS',
    'Cancel requested',
    'Stopping after the chunk in flight. What the far end already confirmed is kept, so the next attempt resumes instead of restarting.'
  );
  res.json({
    ok: true,
    cancelled: true,
    transferProgress: snapshot.transferProgress,
    snapshot,
  });
});

app.post('/api/vfs/:target/mkdir', (req, res) => {
  try {
    const target = parseDriveTarget(req.params.target);
    if (target === 'phone') {
      const access = engine.canAccessPhoneVfsWithoutTouch();
      if (!access.ok) {
        res.status(503).json({ error: access.reason });
        return;
      }
    }
    const { parentDir, name } = req.body as { parentDir: string; name: string };
    const created = createNewFolder(target, parentDir || '/', name);
    engine.addLog(
      'VFS',
      `Created folder ${target === 'phone' ? 'Z:' : 'C:'}${created.path.replace(/\//g, '\\')}`,
      `Directory created immediately.`
    );
    engine.broadcast('vfs_changed', { targets: [target] });
    res.json({ item: created });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Create folder failed' });
  }
});

app.post('/api/vfs/:target/rename', (req, res) => {
  try {
    const target = parseDriveTarget(req.params.target);
    if (target === 'phone') {
      const access = engine.canAccessPhoneVfsWithoutTouch();
      if (!access.ok) {
        res.status(503).json({ error: access.reason });
        return;
      }
    }
    const { path: itemPath, newName } = req.body as { path: string; newName: string };
    const updated = renameVfsItem(target, itemPath, newName);
    engine.addLog(
      'VFS',
      `Renamed to "${updated.name}" on ${target === 'phone' ? 'Z:\\' : 'C:\\'}`,
      `Atomic VFS rename succeeded.`
    );
    engine.broadcast('vfs_changed', { targets: [target] });
    res.json({ item: updated });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Rename failed' });
  }
});

app.post('/api/vfs/:target/delete', (req, res) => {
  try {
    const target = parseDriveTarget(req.params.target);
    if (target === 'phone') {
      const access = engine.canAccessPhoneVfsWithoutTouch();
      if (!access.ok) {
        res.status(503).json({ error: access.reason });
        return;
      }
    }
    const { paths } = req.body as { paths: string[] };
    const deleted = deleteVfsItems(target, paths || []);
    engine.addLog(
      'VFS',
      `Deleted ${deleted} item(s) from ${target === 'phone' ? 'Z:\\' : 'C:\\'}`,
      `Storage updated.`
    );
    engine.broadcast('vfs_changed', { targets: [target] });
    res.json({ deleted });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Delete failed' });
  }
});

app.post('/api/vfs/:target/upload', async (req, res) => {
  try {
    const target = parseDriveTarget(req.params.target);
    if (target === 'phone') {
      const access = engine.canAccessPhoneVfsWithoutTouch();
      if (!access.ok) {
        res.status(503).json({ error: access.reason });
        return;
      }
    }
    const uploadStartedMs = Date.now();
    const dir = String(req.query.dir || '/');
    const rawName = String(req.query.filename || `upload_${Date.now()}.bin`);
    const safeName = path.basename(rawName).replace(/[<>:"/\\|?*]/g, '_');
    const dirResolved = resolveSafePath(target, dir);
    fs.mkdirSync(dirResolved.fullPath, { recursive: true });
    const destFull = path.join(dirResolved.fullPath, safeName);

    const writeStream = fs.createWriteStream(destFull);
    let bytes = 0;
    const declared = Number(req.headers['content-length'] || 0);
    try {
      await new Promise<void>((resolve, reject) => {
        req.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
        });
        // A sender that disappears mid-body must not resolve as a success. The write stream finishes
        // happily with whatever arrived, so without these the truncated file would be recorded as a
        // share and answered 200.
        req.on('aborted', () =>
          reject(new Error(`the upload stopped after ${bytes} of ${declared} bytes - the sender went away`))
        );
        req.on('error', (err) => reject(err));
        req.pipe(writeStream);
        writeStream.on('finish', () => resolve());
        writeStream.on('error', reject);
      });
    } catch (err) {
      if (fs.existsSync(destFull)) fs.unlinkSync(destFull);
      throw err;
    }

    if (declared > 0 && bytes < declared) {
      // Mirrors the native engine: a body shorter than its own Content-Length never arrived, so the
      // file on disk is missing its tail and is removed rather than kept - recording it would put a
      // truncated file in the Recent tab as though it had moved.
      //
      // Second line of defence, and labelled as one: for HTTP/1.1 Node's parser rejects an incomplete
      // body itself and the `clientError` handler below answers it, so this branch does not normally
      // run. It is here because "normally" is a property of one parser version, not of the protocol,
      // and because the native engine has no parser to defer to and must make the check itself. It is
      // deliberately not what §12 of the self-test asserts - a check that cannot be reached cannot be
      // tested, and claiming coverage for it would be the same mistake as the truncated upload.
      if (fs.existsSync(destFull)) fs.unlinkSync(destFull);
      res.status(400).json({
        error: `the upload stopped after ${bytes} of ${declared} bytes, so nothing was kept. The link dropped mid-transfer - sending it again resumes from what the far end already confirmed.`,
        receivedBytes: bytes,
        declaredBytes: declared,
      });
      return;
    }

    const { promotedHotspot } = engine.recomputeState(target === 'phone' ? bytes : 0);
    const transportUsed = engine.activeTransportId || 'wifi_lan';
    const link = engine.buildTransportTelemetry().find((t) => t.id === transportUsed);

    // The rate is derived from the same two numbers the entry reports, so a reader can check
    // it: bytes / durationMs. Quoting the link's nominal speed here made a 44-byte upload claim
    // 94.5 MB/s while the download of the same file correctly measured 0.02 MB/s.
    const uploadDurationMs = Math.max(1, Date.now() - uploadStartedMs);
    const uploadMBps = bytes / (1024 * 1024) / (uploadDurationMs / 1000);

    engine.pushTransfer({
      id: crypto.randomUUID().slice(0, 8),
      label: safeName,
      op: 'upload',
      direction: target === 'phone' ? 'pc_to_phone' : 'phone_to_pc',
      transportUsed,
      promotedHotspot,
      bytes,
      durationMs: uploadDurationMs,
      effectiveSpeedMBps: Number.isFinite(uploadMBps) ? Number(uploadMBps.toFixed(2)) : 0,
      status: 'completed',
      timestampMs: Date.now(),
      source: target === 'pc' ? 'phone-upload' : 'api',
      virtualPath: target === 'pc' ? `${dirResolved.virtualPath === '/' ? '' : dirResolved.virtualPath}/${safeName}` : undefined,
      localPath: target === 'pc' ? destFull : undefined,
    });

    engine.addLog(
      'VFS',
      `Dropped "${safeName}" (${bytes} B) onto ${target === 'phone' ? 'Z:\\' : 'C:\\'}`,
      `Streamed via ${link?.shortName || transportUsed}.`
    );
    engine.broadcast('vfs_changed', { targets: [target] });

    res.json({
      item: toVfsItem(dirResolved.rootPath, destFull),
      snapshot: engine.getSnapshot(),
    });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Upload failed' });
  }
});

// Serve compiled Windows .exe and Android .apk release binaries
const releasesDir = path.resolve(process.cwd(), 'releases');
app.get('/downloads/:filename', (req, res) => {
  const safe = path.basename(req.params.filename);
  const full = path.join(releasesDir, safe);
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
    res.status(404).send('Installer not found');
    return;
  }
  const mime = safe.endsWith('.apk')
    ? 'application/vnd.android.package-archive'
    : 'application/vnd.microsoft.portable-executable';
  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Disposition', `attachment; filename="${safe}"`);
  fs.createReadStream(full).pipe(res);
});

// Serve production Vite build
const distDir = path.resolve(process.cwd(), 'app/dist');
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get('*', (req, res, next) => {
    if (
      req.path.startsWith('/api/') ||
      req.path.startsWith('/dav') ||
      req.path.startsWith('/downloads/')
    ) {
      next();
      return;
    }
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

// Create unified HTTP + WebDAV + WebSocket server bound to 0.0.0.0
const server = http.createServer((req, res) => {
  const url = req.url || '/';
  if (url === '/dav' || url.startsWith('/dav/') || url.startsWith('/dav?')) {
    void handleWebDavRequest(req, res);
    return;
  }
  app(req, res);
});

/**
 * A request that stopped arriving gets a sentence, not a bare status code.
 *
 * Node's parser rejects an incomplete body before any route runs, so the handler that would have
 * explained it never gets the chance and the sender sees `400 Bad Request` with an empty body. That is
 * the same defect as an honest 503 going out as "503 Bad Request": the one response whose whole job is
 * to say what went wrong says nothing at all. The sender here is usually the phone mid-push, and "the
 * link dropped, nothing was kept" is the difference between a retry and a mystery.
 */
server.on('clientError', (err, socket) => {
  const code = (err as NodeJS.ErrnoException).code || '';
  const message = err instanceof Error ? err.message : String(err);
  // Node reports a body that never finished arriving as a parse error, because at the byte level that
  // is what it is: the declared length did not show up. The parser's own code is passed through rather
  // than paraphrased, so this sentence never claims a cause it did not observe - and the consequence it
  // does know (nothing was written, nothing was recorded) is stated plainly.
  const body = JSON.stringify({
    error:
      `This PC could not read the request to completion (${code || message}), so nothing was written ` +
      'and nothing was recorded. When a sender declares a Content-Length and the link drops before ' +
      'those bytes arrive, this is the answer - pushing the file again resumes from what the far end ' +
      'already confirmed.',
    parseCode: code,
    parseMessage: message,
  });
  const reply =
    'HTTP/1.1 400 Bad Request\r\n' +
    'Content-Type: application/json; charset=utf-8\r\n' +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    'Access-Control-Allow-Origin: *\r\n' +
    'Connection: close\r\n\r\n' +
    body;
  if (socket.writable) socket.end(reply);
  else socket.destroy();
});

const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', (ws) => {
  engine.registerClient(ws);
  ws.send(
    JSON.stringify({
      type: 'snapshot',
      snapshot: engine.getSnapshot(),
    })
  );
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`ChainIt Unified Engine listening on http://0.0.0.0:${PORT}`);
  console.log(`  - Desktop File Manager & Dashboard : http://0.0.0.0:${PORT}/`);
  console.log(`  - Android Mobile Companion         : http://0.0.0.0:${PORT}/mobile`);
  console.log(`  - Windows Z:\\ WebDAV Mount Server  : http://127.0.0.1:${PORT}/dav`);
});
