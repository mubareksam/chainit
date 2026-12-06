import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const BASE = `http://127.0.0.1:${process.env.PORT || 4173}`;

async function run() {
  console.log(`Running ChainIt end-to-end verification against ${BASE} ...`);

  // 1. UI endpoints
  const htmlRes = await fetch(`${BASE}/`);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.ok(html.includes('<div id="root"></div>'), 'Desktop HTML served');

  // 2. Initial Sibling & Screen-Off Z:\ State
  const state1 = await (await fetch(`${BASE}/api/state`)).json();
  assert.equal(state1.sibling.enabled, true);
  assert.equal(state1.environment.phoneScreenLocked, true);
  assert.equal(state1.sibling.zDriveMounted, true);
  assert.equal(state1.activeTransportId, 'wifi_lan');
  console.log('✓ Initial Sibling state & screen-off Z:\\ mount verified');

  // 3. Browse phone storage while screen is OFF
  const camRes = await (await fetch(`${BASE}/api/vfs/phone/list?path=/DCIM/Camera`)).json();
  assert.ok(Array.isArray(camRes.items) && camRes.items.length >= 2);
  console.log(`✓ Browsed Z:\\DCIM\\Camera with phone screen OFF (${camRes.items.length} files)`);

  // 4. WebDAV RFC 4918 OPTIONS + PROPFIND + PUT + GET + DELETE
  const optRes = await fetch(`${BASE}/dav/`, { method: 'OPTIONS' });
  assert.equal(optRes.status, 200);
  assert.equal(optRes.headers.get('ms-author-via'), 'DAV');

  const propRes = await fetch(`${BASE}/dav/`, {
    method: 'PROPFIND',
    headers: { Depth: '1' },
  });
  assert.equal(propRes.status, 207);
  const xml = await propRes.text();
  assert.ok(xml.includes('/dav/DCIM/'), 'PROPFIND includes DCIM collection');

  const putPayload = 'Verified Windows Z:\\ WebDAV roundtrip write & read!';
  const putRes = await fetch(`${BASE}/dav/Download/selftest_probe.txt`, {
    method: 'PUT',
    body: putPayload,
  });
  assert.ok(putRes.status === 201 || putRes.status === 204);

  const getRes = await fetch(`${BASE}/dav/Download/selftest_probe.txt`);
  assert.equal(getRes.status, 200);
  assert.equal(await getRes.text(), putPayload);

  const delRes = await fetch(`${BASE}/dav/Download/selftest_probe.txt`, { method: 'DELETE' });
  assert.equal(delRes.status, 204);
  console.log('✓ RFC 4918 WebDAV Z:\\ server (OPTIONS, PROPFIND, PUT, GET, DELETE) verified');

  // 5. Smart Transport Auto-Selection (USB priority & Routerless BLE -> 5 GHz Hotspot promotion)
  const usbState = await (
    await fetch(`${BASE}/api/environment/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usbPlugged: true }),
    })
  ).json();
  assert.equal(usbState.activeTransportId, 'usb_rndis');

  const offlineBleState = await (
    await fetch(`${BASE}/api/environment/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        usbPlugged: false,
        sharedWifiAvailable: false,
        localHotspotActive: false,
        bluetoothEnabled: true,
      }),
    })
  ).json();
  assert.equal(offlineBleState.activeTransportId, 'bluetooth');

  // A transfer big enough to be worth a boost gets one; a transfer that is not, does not. The boost
  // used to fire for *any* cross-device transfer because the engine measured it as
  // `Math.max(bytes, 512 KB)` - so this 1 KB text file was promoted as "a large transfer (512 KB)",
  // a sentence in the log that described a file which does not exist. The threshold is now the
  // measured size, and both sides of it are asserted.
  const tinyBoost = await (
    await fetch(`${BASE}/api/vfs/transfer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        op: 'copy',
        fromTarget: 'pc',
        fromPaths: ['/Desktop/Sprint_Tasks.txt'],
        toTarget: 'phone',
        toDir: '/ChainIt_Inbox',
      }),
    })
  ).json();
  assert.equal(tinyBoost.status, 'completed');
  assert.equal(
    tinyBoost.snapshot.activeTransportId,
    'bluetooth',
    'a 1 KB file does not justify spinning up a hotspot: the link stays the one that was chosen'
  );
  assert.ok(
    !(tinyBoost.snapshot.logs || []).some(
      (l: { summary?: string }) => /Hotspot Auto-Promotion/i.test(l.summary || '')
    ),
    'and the log does not claim a large transfer that was not large'
  );

  // 300 KB of real bytes, so the promotion threshold (256 KB) is crossed by measurement.
  const boostProbe = Buffer.alloc(300 * 1024, 0x37);
  const boostUp = await fetch(
    `${BASE}/api/vfs/pc/upload?dir=${encodeURIComponent('/Desktop')}&filename=hotspot-boost-probe.bin`,
    { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: boostProbe }
  );
  assert.equal(boostUp.status, 200, 'the boost probe was created on the PC');

  const transferBoost = await (
    await fetch(`${BASE}/api/vfs/transfer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        op: 'copy',
        fromTarget: 'pc',
        fromPaths: ['/Desktop/hotspot-boost-probe.bin'],
        toTarget: 'phone',
        toDir: '/ChainIt_Inbox',
      }),
    })
  ).json();
  assert.equal(transferBoost.status, 'completed');
  assert.equal(
    transferBoost.snapshot.activeTransportId,
    'local_hotspot',
    'a transfer measured over the threshold does earn the 5 GHz boost'
  );
  assert.equal(transferBoost.transfer?.promotedHotspot, true, 'and the record says it was promoted');

  // Leave no probe behind on either side.
  await fetch(`${BASE}/api/vfs/phone/delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paths: ['/ChainIt_Inbox/hotspot-boost-probe.bin'] }),
  });
  await fetch(`${BASE}/api/vfs/pc/delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paths: ['/Desktop/hotspot-boost-probe.bin'] }),
  });
  console.log(
    '✓ Smart Transport selector verified (USB priority, measured BLE -> 5GHz Hotspot Boost, no boost for a small file)'
  );

  // 6. Native PC file browser contract.
  //    The phone's PcBrowserActivity + PcVfsClient drive the PC through exactly these calls instead
  //    of opening http://<pc>:4173/mobile in a browser, so the shape is asserted here: if one of
  //    them changes, the phone's native browser breaks silently on a device nobody can debug from.
  const pcRoot = await (await fetch(`${BASE}/api/vfs/pc/list?path=/`)).json();
  assert.equal(pcRoot.currentPath, '/');
  assert.ok(Array.isArray(pcRoot.items) && pcRoot.items.length > 0, 'PC root lists items');
  for (const item of pcRoot.items) {
    for (const field of ['name', 'path', 'kind', 'sizeBytes', 'modifiedMs', 'mimeType', 'ext']) {
      assert.ok(field in item, `PC listing item carries ${field}`);
    }
    assert.ok(String(item.path).startsWith('/'), 'virtual paths stay inside the shared root');
    assert.ok(Number.isFinite(item.modifiedMs), 'modifiedMs is a number');
    assert.ok(item.modifiedMs <= Date.now() + 2000, 'modifiedMs is a real timestamp, never in the future');
  }
  const kinds = pcRoot.items.map((i: { kind: string }) => i.kind);
  const firstFile = kinds.indexOf('file');
  const lastDir = kinds.lastIndexOf('directory');
  assert.ok(firstFile === -1 || lastDir < firstFile, 'folders are listed before files');

  const probeDir = '/selftest-native-browser';
  const probeBody = 'sent from the phone side of the contract';
  const mkRes = await fetch(`${BASE}/api/vfs/pc/mkdir`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ parentDir: '/', name: 'selftest-native-browser' }),
  });
  assert.equal(mkRes.status, 200);

  const upRes = await fetch(
    `${BASE}/api/vfs/pc/upload?dir=${encodeURIComponent(probeDir)}&filename=probe.txt`,
    { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: probeBody },
  );
  assert.equal(upRes.status, 200);

  const probeListing = await (await fetch(`${BASE}/api/vfs/pc/list?path=${encodeURIComponent(probeDir)}`)).json();
  assert.equal(probeListing.currentPath, probeDir);
  assert.equal(probeListing.items.length, 1);
  const probe = probeListing.items[0];
  assert.equal(probe.name, 'probe.txt');
  assert.equal(probe.kind, 'file');
  assert.equal(probe.sizeBytes, Buffer.byteLength(probeBody));
  assert.ok(Math.abs(probe.modifiedMs - Date.now()) < 60_000, 'the new file reports its own modified time');

  const rawRes = await fetch(`${BASE}/api/vfs/pc/raw?path=${encodeURIComponent(probe.path)}&download=1`);
  assert.equal(rawRes.status, 200);
  assert.ok((rawRes.headers.get('content-disposition') || '').includes('attachment'), 'download=1 sets Content-Disposition');
  assert.equal(await rawRes.text(), probeBody);

  const textRes = await (await fetch(`${BASE}/api/vfs/pc/text?path=${encodeURIComponent(probe.path)}`)).json();
  assert.equal(typeof textRes.editable, 'boolean');
  assert.equal(textRes.content, probeBody);

  const renameRes = await fetch(`${BASE}/api/vfs/pc/rename`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: probe.path, newName: 'probe-renamed.txt' }),
  });
  assert.equal(renameRes.status, 200);

  // A file that is gone must be a 404 the phone can turn into a sentence, never an empty list.
  const goneRes = await fetch(`${BASE}/api/vfs/pc/raw?path=${encodeURIComponent(probeDir + '/probe.txt')}&download=1`);
  assert.equal(goneRes.status, 404);

  const deleteRes = await fetch(`${BASE}/api/vfs/pc/delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paths: [probeDir] }),
  });
  assert.equal(deleteRes.status, 200);
  const afterDelete = await (await fetch(`${BASE}/api/vfs/pc/list?path=${encodeURIComponent(probeDir)}`)).json();
  assert.notEqual(afterDelete.currentPath, probeDir, 'a deleted folder is no longer served');
  console.log('✓ Native PC file browser API contract (list, mkdir, upload, raw, text, rename, delete, honest 404)');

  // ---------------------------------------------------------------------------
  // 7. Volumes beyond C:, the reach switch, and the shared-file history (v1.7.0)
  // ---------------------------------------------------------------------------
  {
    const listRes = await (await fetch(`${BASE}/api/vfs/pc/list?path=/`)).json();
    assert.ok(Array.isArray(listRes.drives) && listRes.drives.length >= 1, 'a listing carries the volume list');
    const root = listRes.drives.find((d: { isPcRoot?: boolean }) => d.isPcRoot);
    assert.ok(root, 'exactly one volume is the profile root');
    assert.equal(root.virtualPath, '/', 'the profile root is still addressed as "/" so old clients work');
    assert.equal(typeof listRes.allowOtherDrives, 'boolean', 'the reach switch travels with every listing');

    const drivesRes = await fetch(`${BASE}/api/drives`);
    assert.equal(drivesRes.status, 200);
    const drives = await drivesRes.json();
    assert.ok(Array.isArray(drives.drives), '/api/drives lists volumes');
    assert.ok(drives.pcRootLetter, '/api/drives names the root volume letter');

    // A volume that is not there must be refused with the runtime's own sentence, never a bare 400
    // and never a silent jump back to the profile folder.
    const absent = await (await fetch(`${BASE}/api/vfs/pc/list?path=${encodeURIComponent('/Q:/nope')}`)).json();
    assert.deepEqual(absent.items, [], 'an absent volume lists nothing');
    assert.ok(typeof absent.error === 'string' && absent.error.length > 0, 'and says why');
    assert.ok(Array.isArray(absent.drives), 'the refusal still carries the volume list');

    // Narrowing the reach is a decision, so it is explicit, persisted and reported.
    const offRes = await fetch(`${BASE}/api/drives/scope`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ allowOtherDrives: false }),
    });
    assert.equal(offRes.status, 200);
    const off = await offRes.json();
    assert.equal(off.allowOtherDrives, false, 'the switch reports its new state');
    const blocked = await (await fetch(`${BASE}/api/vfs/pc/list?path=${encodeURIComponent('/Q:/nope')}`)).json();
    assert.ok(blocked.error && /switched off|not present/i.test(blocked.error), 'a blocked volume explains itself');
    await fetch(`${BASE}/api/drives/scope`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ allowOtherDrives: true }),
    });

    // The history records who moved a file and where it landed, so an entry is actionable.
    const upRes = await fetch(
      `${BASE}/api/vfs/pc/upload?dir=${encodeURIComponent('/Documents')}&filename=history-probe.txt`,
      { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'shared from the phone' }
    );
    assert.equal(upRes.status, 200);
    const histRes = await fetch(`${BASE}/api/history?limit=5`);
    assert.equal(histRes.status, 200);
    const hist = await histRes.json();
    assert.ok(Array.isArray(hist.items) && hist.items.length >= 1, '/api/history answers with entries');
    const entry = hist.items.find((t: { label?: string }) => t.label === 'history-probe.txt');
    assert.ok(entry, 'the upload the phone just pushed is in the history');
    // The rate has to be *measured*: derivable from the bytes and duration the same entry
    // reports. A nominal transport speed (the old `link.speedMBps || 85`) passes every other
    // assertion while telling the user something that never happened.
    assert.ok(entry.durationMs >= 1, 'the entry carries a real elapsed time');
    const impliedMBps = entry.bytes / (1024 * 1024) / (entry.durationMs / 1000);
    assert.ok(
      Math.abs(entry.effectiveSpeedMBps - impliedMBps) <= Math.max(0.05, impliedMBps * 0.25),
      `effectiveSpeedMBps ${entry.effectiveSpeedMBps} is not what ${entry.bytes} B in ` +
        `${entry.durationMs} ms implies (${impliedMBps.toFixed(2)})`
    );
    assert.equal(entry.source, 'phone-upload', 'and it says the phone pushed it');
    assert.equal(entry.direction, 'phone_to_pc', 'with the direction it travelled');
    assert.ok(entry.virtualPath && entry.virtualPath.endsWith('/history-probe.txt'), 'and where it landed');
    assert.ok(hist.historyFile, 'the history file path is reported, not hidden');

    // An explicit save is a share; a preview is not.
    const saveRes = await fetch(
      `${BASE}/api/vfs/pc/raw?path=${encodeURIComponent('/Documents/history-probe.txt')}&download=1`
    );
    assert.equal(saveRes.status, 200);
    await new Promise((r) => setTimeout(r, 60));
    const afterSave = await (await fetch(`${BASE}/api/history?limit=5`)).json();
    const pulled = afterSave.items.find(
      (t: { label?: string; source?: string }) => t.label === 'history-probe.txt' && t.source === 'phone-download'
    );
    assert.ok(pulled, 'an explicit save (download=1) is recorded as the phone pulling the file');
    assert.ok(pulled.durationMs >= 1, 'the saved file carries a real elapsed time, not 0');
    assert.ok(
      pulled.effectiveSpeedMBps > 0,
      'and a measured rate - a 0.0 MB/s entry renders in the Recent tab with no speed at all'
    );
    const pulledImplied = pulled.bytes / (1024 * 1024) / (pulled.durationMs / 1000);
    assert.ok(
      Math.abs(pulled.effectiveSpeedMBps - pulledImplied) <= Math.max(0.05, pulledImplied * 0.25),
      `saved-file rate ${pulled.effectiveSpeedMBps} does not match ${pulled.bytes} B in ${pulled.durationMs} ms`
    );

    const revealRes = await fetch(`${BASE}/api/pc/reveal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '/Documents/history-probe.txt' }),
    });
    const reveal = await revealRes.json();
    assert.ok(reveal.localPath && reveal.localPath.length > 0, 'reveal resolves the virtual path to a real one');
    const revealGone = await fetch(`${BASE}/api/pc/reveal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '/Documents/never-existed.bin' }),
    });
    assert.equal(revealGone.status, 404, 'reveal refuses a path that is not there');

    const clearRes = await fetch(`${BASE}/api/history/clear`, { method: 'POST' });
    assert.equal(clearRes.status, 200);
    const cleared = await clearRes.json();
    assert.ok(cleared.removed >= 1, 'clearing reports how many entries went');
    const afterClear = await (await fetch(`${BASE}/api/history`)).json();
    assert.deepEqual(afterClear.items, [], 'and the history is then empty');

    // Battery detail travels with the percentage, and says whether it is live.
    const state = await (await fetch(`${BASE}/api/state`)).json();
    assert.equal(typeof state.environment.phoneBatteryPct, 'number', 'battery percentage is present');
    assert.equal(typeof state.environment.phoneCharging, 'boolean', 'charging state is present');
    assert.ok(state.environment.phoneChargeSource, 'the plug is named');
    assert.equal(typeof state.environment.phoneTemperatureC, 'number', 'temperature is present');
    assert.equal(typeof state.environment.phoneTelemetryLive, 'boolean', 'and whether the report is live');
    assert.ok(Array.isArray(state.pcVolumes), 'the snapshot carries the volume list');
    assert.equal(typeof state.allowOtherDrives, 'boolean', 'and the reach switch');

    // Leave the probe file out of the preview's seeded storage.
    await fetch(`${BASE}/api/vfs/pc/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: ['/Documents/history-probe.txt'] }),
    });
  }
  console.log('✓ Volumes beyond C:, drive-reach switch, shared-file history and battery telemetry verified');

  // ---------------------------------------------------------------------------------------
  // 8. Bluetooth RFCOMM: the dial path must be fast, recoverable and honest.
  //
  //    "Improve the bluetooth connectivity, it still didn't connect" is not fixed by a nicer
  //    status line. These assertions pin the behaviour that was broken:
  //      a. a warm link performs NO further SDP query (the cache is read, not just displayed);
  //      b. a handset that is listening but published no SDP record is rescued by a verified
  //         channel sweep instead of being reported unreachable;
  //      c. the phone's own address+channel, learned from a beacon, is dialled directly;
  //      d. a closed listener fails with a stated cause, and the snapshot then reports NO
  //         active link - never a link that looks connected and serves nothing.
  // ---------------------------------------------------------------------------------------
  {
    const HANDSET = 'C4:A1:B1:70:00:0E';
    const probe = async (body: Record<string, unknown>) =>
      (
        await fetch(`${BASE}/api/bluetooth/probe`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
      ).json();
    const env = (patch: Record<string, unknown>) =>
      fetch(`${BASE}/api/environment/update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });

    await env({ btListenerOpen: true, btSdpVisible: true, btRfcommChannel: 7 });

    // Counters are read as *deltas*: this process may already have dialled (the preview is long
    // lived, and /api/state is polled), so absolute totals would make the suite depend on being
    // the first thing to touch the engine. A delta is both robust and the stricter claim - it
    // says what THIS dial cost, not what the process has cost so far.
    const baseline = (await (await fetch(`${BASE}/api/state`)).json()).bluetooth;

    // (a) a cold dial has to resolve the channel: SDP answers, and the channel is remembered.
    const cold = await probe({ endpoint: `bt://${HANDSET}`, forgetCache: true });
    assert.equal(cold.dial.ok, true, 'the first Bluetooth dial reaches the phone');
    assert.equal(cold.dial.channel, 7, 'and it lands on the phone\'s real RFCOMM channel');
    assert.equal(cold.dial.strategy, 'sdp', 'a cold dial resolves through SDP');
    assert.equal(cold.bluetooth.sdpQueries, baseline.sdpQueries + 1, 'it cost exactly one SDP query');
    assert.equal(cold.bluetooth.cachedRfcommChannel, 7, 'the resolved channel is cached');
    assert.equal(cold.bluetooth.channelCacheEntries, 1, 'for this one handset');

    // The whole point of the cache: the next dial must not touch SDP again.
    const warm = await probe({ endpoint: `bt://${HANDSET}` });
    assert.equal(warm.dial.ok, true, 'the second dial succeeds too');
    assert.equal(warm.dial.strategy, 'cached', 'and it reuses the remembered channel');
    assert.equal(warm.bluetooth.sdpQueries, cold.bluetooth.sdpQueries, 'SDP was NOT queried a second time');
    assert.equal(warm.bluetooth.channelCacheHits, cold.bluetooth.channelCacheHits + 1, 'the cache hit is counted');
    assert.ok(
      Number.isFinite(warm.bluetooth.requestsServed) && Number.isFinite(warm.bluetooth.dials),
      'served-request and dial telemetry are real numbers, not invented constants'
    );

    // A stale channel must not be retried forever: it is forgotten and re-resolved.
    await env({ btRfcommChannel: 9 });
    const moved = await probe({ endpoint: `bt://${HANDSET}` });
    assert.equal(moved.dial.ok, true, 'a handset whose listener moved is still reached');
    assert.equal(moved.dial.channel, 9, 'on its new channel');
    assert.equal(moved.bluetooth.cachedRfcommChannel, 9, 'and the cache follows it');

    // (b) listening but invisible to SDP - the failure that used to leave the link dead.
    // Changing the radio conditions under a pinned link makes the engine re-dial (that is the
    // correct behaviour, and it is what the native discovery loop does), so the rescue counter is
    // compared as a delta: this dial must add exactly one, whatever the previous total was.
    await env({ btSdpVisible: false, btRfcommChannel: 5 });
    // Changing the radio under a pinned link re-dials it immediately, and with SDP now invisible
    // that re-dial has to be rescued by the sweep on its own. Assert that too: a link that only
    // recovers on the next manual probe is not a link that "works smoothly".
    const afterRadioChange = (await (await fetch(`${BASE}/api/state`)).json()).bluetooth;
    assert.ok(
      afterRadioChange.guessRecoveredLinks > moved.bluetooth.guessRecoveredLinks,
      'the engine re-dials on its own when the radio conditions change under a live link'
    );
    const rescuesBefore = afterRadioChange.guessRecoveredLinks;
    const swept = await probe({ endpoint: `bt://${HANDSET}`, forgetCache: true });
    assert.equal(swept.dial.ok, true, 'a phone with no SDP record is still reachable');
    assert.equal(swept.dial.strategy, 'guess', 'by the verified channel sweep');
    assert.equal(swept.dial.channel, 5, 'which finds the channel the listener is really on');
    assert.equal(
      swept.bluetooth.guessRecoveredLinks,
      rescuesBefore + 1,
      'and this dial is counted as exactly one rescue'
    );

    // (c) the phone reports itself, so the PC dials the channel with no SDP and no sweep.
    const beforeQueries = swept.bluetooth.sdpQueries;
    const learned = await (
      await fetch(`${BASE}/api/bluetooth/learn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ btAddress: 'c4-a1-b1-70-00-0e', btRfcommChannel: 5, btListening: true }),
      })
    ).json();
    assert.equal(
      learned.learnedEndpoint,
      `bt://${HANDSET}:5`,
      'the beacon\'s address and channel become a directly dialable endpoint'
    );
    const direct = await probe({ endpoint: `bt://${HANDSET}:5` });
    assert.equal(direct.dial.ok, true, 'the explicit channel connects');
    assert.equal(direct.dial.strategy, 'explicit', 'with no resolution step at all');
    assert.equal(direct.bluetooth.sdpQueries, beforeQueries, 'and no extra SDP query');

    // (d) a closed listener must fail loudly and must NOT be reported as an active link.
    await env({ btListenerOpen: false });
    const dead = await probe({ endpoint: `bt://${HANDSET}` });
    assert.equal(dead.dial.ok, false, 'a closed listener does not connect');
    assert.ok(dead.dial.error.length > 10, 'and the failure states a cause');
    assert.ok(
      dead.dial.error.toLowerCase().includes('listener') ||
        dead.dial.error.toLowerCase().includes('refused'),
      `the cause is specific, not generic (got: ${dead.dial.error})`
    );
    assert.equal(dead.bluetooth.lastDialError, dead.dial.error, 'the snapshot carries the same cause');
    assert.equal(dead.bluetooth.activeLink, '', 'no link is claimed while the dial fails');
    assert.equal(dead.bluetooth.pooledChannels, 0, 'and no channel is parked for it');

    // A manual connect must refuse rather than pretend.
    const refused = await fetch(`${BASE}/api/transport/connect-ip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneIp: `bt://${HANDSET}` }),
    });
    assert.equal(refused.status, 400, 'connect-ip does not report a link that did not come up');
    const refusedBody = (await refused.json()) as { error?: string };
    assert.ok(refusedBody.error && refusedBody.error.length > 20, 'and it says why');

    // Restore a working radio for the rest of the suite.
    await env({ btListenerOpen: true, btSdpVisible: true, btRfcommChannel: 7 });
    const restored = await probe({ endpoint: `bt://${HANDSET}`, forgetCache: true });
    assert.equal(restored.dial.ok, true, 'the link comes back once the listener reopens');
    assert.equal(restored.bluetooth.lastDialError, '', 'and the failure is cleared, not sticky');
  }
  console.log('✓ Bluetooth RFCOMM dial policy verified (cache-first, SDP fallback, verified sweep, honest failure)');

  // ---------------------------------------------------------------------------------------
  // 9. Bluetooth parity: the offline link must carry the same *information* as Wi-Fi, and must
  //    never claim a transfer it did not make.
  //
  //    "It must work same smooth fast and functionality as the system works under wifi, like it
  //    must show the battery" - so these assertions are about what the link tells the user, not
  //    only about bytes moving. On the native engine the battery reading used to have exactly one
  //    writer (the IP ping), so a Bluetooth-only session had no battery at all, and a failed
  //    phone-targeted transfer was reported as `completed` with a measured speed.
  //      a. with Bluetooth as the only link, telemetry is live and names Bluetooth as its carrier;
  //      b. the percentage is the phone's own, never a default the engine filled in;
  //      c. a transfer to an unreachable phone is refused and records no history row;
  //      d. the phone pane is not served from a folder on this PC wearing the phone's name.
  // ---------------------------------------------------------------------------------------
  {
    const HANDSET = 'C4:A1:B1:70:00:0E';
    const env = (patch: Record<string, unknown>) =>
      fetch(`${BASE}/api/environment/update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
    const state = async () => (await fetch(`${BASE}/api/state`)).json();
    const historyCount = async () =>
      ((await (await fetch(`${BASE}/api/history?limit=60`)).json()).items || []).length;

    // (a) Bluetooth alone: no Wi-Fi, no hotspot, no USB, no relay.
    await env({
      usbPlugged: false,
      sharedWifiAvailable: false,
      localHotspotActive: false,
      onlineP2pEnabled: false,
      bluetoothEnabled: true,
      btListenerOpen: true,
      btSdpVisible: true,
      btRfcommChannel: 7,
      phoneBatteryPct: 41,
    });
    const linked = await fetch(`${BASE}/api/transport/connect-ip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneIp: `bt://${HANDSET}` }),
    });
    assert.equal(linked.status, 200, 'a Bluetooth-only link is accepted with no other transport up');

    const btOnly = await state();
    assert.equal(btOnly.activeTransportId, 'bluetooth', 'Bluetooth is the active transport');
    assert.equal(btOnly.environment.phoneTelemetryLive, true, 'and its telemetry is live');
    assert.equal(btOnly.environment.phoneBatteryKnown, true, 'a real percentage was reported');
    assert.equal(
      btOnly.environment.phoneTelemetryTransport,
      'bluetooth',
      'the reading names the link that carried it - the offline one, not a stale Wi-Fi report'
    );

    // (b) 41 was reported, so 41 must come back. The engine's old default was a literal 88 and the
    // preview's is 86; either one showing up here would mean a number nobody measured.
    assert.equal(btOnly.environment.phoneBatteryPct, 41, "the percentage is the phone's own");

    // (c) take the radio away: a phone-targeted transfer must be refused, not reported complete.
    await env({ bluetoothEnabled: false, btListenerOpen: false });
    const before = await historyCount();
    const refused = await fetch(`${BASE}/api/vfs/transfer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        op: 'copy',
        fromTarget: 'pc',
        fromPaths: ['/Documents/Sprint_Tasks.txt'],
        toTarget: 'phone',
        toDir: '/Download',
      }),
    });
    assert.notEqual(refused.status, 200, 'a transfer to an unreachable phone is not a success');
    const refusedBody = await refused.json();
    assert.ok(
      typeof refusedBody.error === 'string' && refusedBody.error.length > 10,
      'and it states why, instead of quietly doing something local'
    );
    assert.equal(
      await historyCount(),
      before,
      'nothing that did not move was recorded as having moved'
    );

    // (d) the phone pane must not be a folder on this PC wearing the phone's name.
    const pane = await fetch(`${BASE}/api/vfs/phone/list?path=/`);
    assert.equal(pane.status, 503, 'listing the phone with no phone linked is refused');
    const paneBody = await pane.json();
    assert.ok(
      typeof paneBody.error === 'string' && paneBody.error.length > 10,
      'with a reason a user can act on'
    );

    // Leave the preview the way the rest of the suite expects it.
    await env({
      bluetoothEnabled: true,
      btListenerOpen: true,
      btSdpVisible: true,
      sharedWifiAvailable: true,
      phoneBatteryPct: 86,
    });
  }
  console.log(
    '✓ Bluetooth parity verified (offline telemetry carrier, no invented percentage, honest refusal)'
  );

  // ---------------------------------------------------------------------------------------
  // 10. The chunked, resumable transfer pipeline (v2.0.0).
  //
  //    "it must work same smooth fast and functionality as the system works under wifi" - and the
  //    transport that has to hold up is the one with no internet behind it. Before this release a
  //    Bluetooth download buffered the whole file in RAM under one deadline and a Bluetooth upload
  //    sent it in a single request: a large file could not finish, showed no progress, and when it
  //    failed every byte already sent was thrown away. These assertions are about the pipeline that
  //    replaced that:
  //      a. the chunk size and the worker count follow the transport, not a constant;
  //      b. a link that drops mid-transfer resumes from what the far end confirmed, and the file
  //         still lands complete, with a chunk count that matches the measured size;
  //      c. a link that drops and never recovers is a 502 failure that records no history row;
  //      d. a cancel stops between chunks, keeps what was confirmed, and records nothing.
  // ---------------------------------------------------------------------------------------
  {
    const HANDSET = 'C4:A1:B1:70:00:0E';
    const BT_CHUNK = 256 * 1024;
    const LAN_CHUNK = 2 * 1024 * 1024;
    const env = (patch: Record<string, unknown>) =>
      fetch(`${BASE}/api/environment/update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
    const state = async () => (await fetch(`${BASE}/api/state`)).json();
    const history = async () =>
      ((await (await fetch(`${BASE}/api/history?limit=60`)).json()).items || []) as Array<{
        label: string;
        bytes: number;
        durationMs: number;
        effectiveSpeedMBps: number;
        status: string;
      }>;
    /** Creates a PC-side file of an exact size, so every byte count below is a measurement. */
    const makePcFile = async (name: string, bytes: number) => {
      const body = Buffer.alloc(bytes, 0x5a);
      const res = await fetch(
        `${BASE}/api/vfs/pc/upload?dir=${encodeURIComponent('/Documents')}&filename=${encodeURIComponent(name)}`,
        { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body }
      );
      assert.equal(res.status, 200, `the ${bytes}-byte probe file was created on the PC`);
      return `/Documents/${name}`;
    };
    const transfer = (fromPaths: string[], op: 'copy' | 'move' = 'copy') =>
      fetch(`${BASE}/api/vfs/transfer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ op, fromTarget: 'pc', fromPaths, toTarget: 'phone', toDir: '/Download' }),
      });

    // (a) the pipeline the snapshot advertises is the one the transport actually gets.
    const overLan = await state();
    assert.equal(overLan.security.chunkBytes, LAN_CHUNK, 'over an IP link the chunk is 2 MiB');
    assert.equal(overLan.security.parallelWorkers, 4, 'and it runs four streams');

    await env({
      usbPlugged: false,
      sharedWifiAvailable: false,
      localHotspotActive: false,
      onlineP2pEnabled: false,
      bluetoothEnabled: true,
      btListenerOpen: true,
      btSdpVisible: true,
      btRfcommChannel: 7,
      btDropAfterBytes: 0,
      btFailAtBytes: 0,
      transferChunkDelayMs: 0,
    });
    const linked = await fetch(`${BASE}/api/transport/connect-ip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneIp: `bt://${HANDSET}` }),
    });
    assert.equal(linked.status, 200, 'Bluetooth is pinned as the only link');
    const overBt = await state();
    assert.equal(overBt.activeTransportId, 'bluetooth');
    assert.equal(overBt.security.chunkBytes, BT_CHUNK, 'over RFCOMM the chunk drops to 256 KiB');
    assert.equal(
      overBt.security.parallelWorkers,
      1,
      'and RFCOMM is driven as the one serialized stream it is'
    );

    // (b) six chunks of 256 KiB, with the link dropped once in the middle of the third.
    const SIZE = 6 * BT_CHUNK; // 1.5 MiB, exactly divisible so the chunk count is unambiguous
    const resumeProbe = await makePcFile('resume-probe.bin', SIZE);
    await env({ btDropAfterBytes: 600_000 });
    const beforeResume = await history();
    const resumed = await transfer([resumeProbe]);
    assert.equal(resumed.status, 200, 'a transfer that survives a drop is a success');
    const resumedBody = await resumed.json();
    assert.equal(resumedBody.status, 'completed', 'and it says so');
    assert.equal(resumedBody.movedBytes, SIZE, 'the bytes reported are the bytes of the file');

    const tp = resumedBody.snapshot.transferProgress;
    assert.equal(tp.chunkBytes, BT_CHUNK, 'it was driven in Bluetooth-sized chunks');
    assert.equal(tp.chunks, SIZE / BT_CHUNK, 'one chunk landed per 256 KiB of the file - no invented count');
    assert.ok(tp.resumes >= 1, 'the drop was recovered from, not merely survived');
    assert.equal(tp.bytesConfirmed, SIZE, 'and the far end confirmed every byte');
    assert.equal(tp.totalBytes, SIZE, 'against a total it measured, not a default');
    assert.ok(
      /resum/i.test(resumedBody.snapshot.logs?.[0]?.detail || '') || tp.resumes >= 1,
      'the resume is visible in what the engine reports'
    );

    const afterResume = await history();
    assert.equal(afterResume.length, beforeResume.length + 1, 'a landed transfer is recorded once');
    const row = afterResume[0];
    assert.equal(row.bytes, SIZE, 'with the file’s own byte count');
    assert.ok(row.durationMs >= 1, 'and a duration that is not zero');
    const expectedRate = Number(((row.bytes / row.durationMs) * 1000 / (1024 * 1024)).toFixed(2));
    assert.ok(
      Math.abs(row.effectiveSpeedMBps - expectedRate) < 0.011,
      `the recorded rate (${row.effectiveSpeedMBps}) is reproducible from the entry's own bytes and duration (${expectedRate})`
    );
    assert.ok(row.effectiveSpeedMBps > 0, 'the rate is measured, never nominal and never zero');

    // (c) the same file with a link that drops and does not come back.
    const failProbe = await makePcFile('fail-probe.bin', SIZE);
    await env({ btDropAfterBytes: 0, btFailAtBytes: 700_000 });
    const beforeFail = await history();
    const failed = await transfer([failProbe]);
    assert.equal(failed.status, 502, 'a transfer where nothing landed is not a 200');
    const failedBody = await failed.json();
    assert.equal(failedBody.status, 'failed');
    assert.ok(
      Array.isArray(failedBody.problems) && failedBody.problems.length > 0 &&
        typeof failedBody.problems[0] === 'string' && failedBody.problems[0].length > 10,
      'and it names the cause'
    );
    assert.ok(/dropped/i.test(failedBody.problems[0]), 'the cause is the link, in plain words');
    assert.equal(failedBody.movedBytes, 0, 'no bytes are claimed for a file that did not land');
    const failedTp = failedBody.snapshot.transferProgress;
    assert.equal(failedTp.stage, 'failed');
    assert.ok(
      failedTp.bytesConfirmed < failedTp.totalBytes,
      'the ledger shows where it stopped rather than a full bar'
    );
    assert.equal(
      (await history()).length,
      beforeFail.length,
      'nothing that did not move was recorded as having moved'
    );

    // (d) cancelling a slow transfer: it must stop between chunks and keep what was confirmed.
    const cancelProbe = await makePcFile('cancel-probe.bin', 16 * BT_CHUNK);
    await env({ btFailAtBytes: 0, transferChunkDelayMs: 25 });
    const beforeCancel = await history();
    const inFlight = transfer([cancelProbe], 'move');
    await new Promise((r) => setTimeout(r, 140));
    const cancelRes = await fetch(`${BASE}/api/transfer/cancel`, { method: 'POST' });
    assert.equal(cancelRes.status, 200, 'a transfer in flight can be cancelled');
    const cancelBody = await cancelRes.json();
    assert.equal(cancelBody.cancelled, true);
    const cancelled = await inFlight;
    assert.equal(cancelled.status, 502, 'a cancelled transfer is not reported as a success');
    const cancelledBody = await cancelled.json();
    assert.equal(cancelledBody.status, 'failed');
    assert.ok(/cancel/i.test(cancelledBody.problems?.[0] || ''), 'and it says it was cancelled');
    const cancelTp = cancelledBody.snapshot.transferProgress;
    assert.equal(cancelTp.cancelRequested, true);
    assert.ok(cancelTp.bytesConfirmed > 0, 'it had really started before it was stopped');
    assert.ok(
      cancelTp.bytesConfirmed < cancelTp.totalBytes,
      'and it stopped part-way, which is the only interesting case'
    );
    assert.equal(
      cancelTp.bytesConfirmed % BT_CHUNK,
      0,
      'it stopped on a chunk boundary - nothing half-written was counted'
    );
    assert.equal(
      (await history()).length,
      beforeCancel.length,
      'a cancelled transfer records no shared file'
    );
    const stillThere = await fetch(
      `${BASE}/api/vfs/pc/list?path=${encodeURIComponent('/Documents')}`
    ).then((r) => r.json());
    assert.ok(
      (stillThere.items || []).some((i: { name: string }) => i.name === 'cancel-probe.bin'),
      'a cancelled move left the source alone - it is still on the PC'
    );

    // Clean the probes up and leave the preview the way the rest of the suite expects it.
    await env({ btDropAfterBytes: 0, btFailAtBytes: 0, transferChunkDelayMs: 0 });
    for (const p of ['/Download/resume-probe.bin', '/Download/fail-probe.bin']) {
      await fetch(`${BASE}/api/vfs/phone/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: [p] }),
      });
    }
    await fetch(`${BASE}/api/vfs/pc/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        paths: ['/Documents/resume-probe.bin', '/Documents/fail-probe.bin', '/Documents/cancel-probe.bin'],
      }),
    });
    await env({
      bluetoothEnabled: true,
      btListenerOpen: true,
      btSdpVisible: true,
      sharedWifiAvailable: true,
      phoneBatteryPct: 86,
    });
  }
  console.log(
    '✓ Chunked resumable transfers verified (transport-sized chunks, resume after a drop, honest failure, cancel keeps the source)'
  );

  // 11. The ranged pull: how the phone takes a large file off the PC without losing it
  //
  // Before v2.0.0 the phone asked for the whole file in one request under one 180 s deadline. Over
  // Bluetooth that capped a "successful" save at roughly 50 MB, and on Wi-Fi a dropped link answered
  // 200 with a truncated body that the phone reported as saved. Both ends now speak ranges, so this
  // section pins the contract down: every piece must be exactly the bytes asked for, and a request
  // that cannot be honoured must be refused rather than half-served.
  {
    const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

    // A pattern that cannot survive being shifted: byte i is i % 251, so a body that starts at the
    // wrong offset differs everywhere, not just at the ends.
    const SIZE = 900 * 1024;
    const probe = Buffer.alloc(SIZE);
    for (let i = 0; i < SIZE; i += 1) probe[i] = i % 251;
    const up = await fetch(
      `${BASE}/api/vfs/pc/upload?dir=${encodeURIComponent('/Documents')}&filename=ranged-pull.bin`,
      { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: probe }
    );
    assert.equal(up.status, 200, 'the ranged-pull probe was created on the PC');
    const rawUrl = `${BASE}/api/vfs/pc/raw?path=${encodeURIComponent('/Documents/ranged-pull.bin')}&download=1`;
    const pullRows = async (): Promise<number> => {
      const h = await (await fetch(`${BASE}/api/history?limit=50`)).json();
      return (h.items || []).filter(
        (t: { label?: string; source?: string }) =>
          t.label === 'ranged-pull.bin' && t.source === 'phone-download'
      ).length;
    };

    // (a) The probe the phone sends first: one byte, to learn the size and the whole-file digest.
    const first = await fetch(rawUrl, {
      headers: { Range: 'bytes=0-0', 'X-ChainIt-Want-File-Sha': '1' },
    });
    assert.equal(first.status, 206, 'a one-byte range is answered 206, not 200');
    assert.equal(
      first.headers.get('content-range'),
      `bytes 0-0/${SIZE}`,
      'Content-Range states the real size of the file, which is how the phone learns what to expect'
    );
    const firstBody = Buffer.from(await first.arrayBuffer());
    assert.equal(firstBody.length, 1, 'and sends one byte, not the whole file');
    assert.equal(firstBody[0], probe[0], 'which is the byte that was asked for');
    assert.equal(
      first.headers.get('x-chainit-file-sha256'),
      sha(probe),
      'asked for the whole-file digest, so it is published - and it is the digest of the real file'
    );
    assert.equal(first.headers.get('accept-ranges'), 'bytes', 'the server advertises what it supports');

    // (b) The whole file pulled in 256 KiB pieces, exactly as the phone does over RFCOMM: every piece
    //     verified against the digest the server published for that piece, then assembled.
    const rowsBeforePieces = await pullRows();
    const CH = 256 * 1024;
    const assembled = Buffer.alloc(SIZE);
    let pieces = 0;
    for (let off = 0; off < SIZE; off += CH) {
      const len = Math.min(CH, SIZE - off);
      const rep = await fetch(rawUrl, { headers: { Range: `bytes=${off}-${off + len - 1}` } });
      assert.equal(rep.status, 206, `piece at ${off} is a partial response`);
      assert.equal(
        rep.headers.get('content-range'),
        `bytes ${off}-${off + len - 1}/${SIZE}`,
        `piece at ${off} says where it came from`
      );
      const body = Buffer.from(await rep.arrayBuffer());
      assert.equal(body.length, len, `piece at ${off} is exactly the length asked for`);
      assert.equal(
        rep.headers.get('x-chainit-chunk-sha256'),
        sha(body),
        `piece at ${off} carries a digest that matches the bytes that arrived`
      );
      body.copy(assembled, off);
      pieces += 1;
    }
    assert.equal(pieces, Math.ceil(SIZE / CH), 'one request per piece, no invented count');
    assert.equal(
      await pullRows(),
      rowsBeforePieces,
      'and not one of those pieces was recorded as a transfer of the whole file - a 4 GB pull would ' +
        'otherwise fill the Recent tab with 2048 rows, each claiming to be the file'
    );
    assert.ok(assembled.equals(probe), 'the pieces add up to the file the PC has, byte for byte');
    assert.equal(sha(assembled), sha(probe), 'and the assembled digest matches the published one');

    // (c) A range past the end is refused with 416 and the real size. This is what a stale resume
    //     looks like; answering it with an empty 206 would let the phone believe a piece landed.
    const beyond = await fetch(rawUrl, { headers: { Range: `bytes=${SIZE + 10}-${SIZE + 99}` } });
    assert.equal(beyond.status, 416, 'a range past the end is not satisfiable, and says so');
    assert.equal(
      beyond.headers.get('content-range'),
      `bytes */${SIZE}`,
      'and reports the size the phone should have asked within'
    );

    // (d) The suffix form means the LAST N bytes. Serving the first N for it is the kind of mistake
    //     that passes a status-code check and corrupts a video seek.
    const tail = await fetch(rawUrl, { headers: { Range: 'bytes=-100' } });
    assert.equal(tail.status, 206, 'a suffix range is honoured');
    assert.equal(
      tail.headers.get('content-range'),
      `bytes ${SIZE - 100}-${SIZE - 1}/${SIZE}`,
      'and it names the end of the file, not the beginning'
    );
    const tailBody = Buffer.from(await tail.arrayBuffer());
    assert.ok(tailBody.equals(probe.subarray(SIZE - 100)), 'the last 100 bytes arrive, not the first');

    // (e) A multi-range request is served whole as a 200. A 206 that quietly drops every range after
    //     the first comma would be worse than refusing: the peer would store a file with holes.
    const multi = await fetch(rawUrl, { headers: { Range: 'bytes=0-9,20-29' } });
    assert.equal(multi.status, 200, 'multi-range is not answered as a partial');
    assert.equal(
      multi.headers.get('content-range'),
      null,
      'and carries no Content-Range, because it is the whole file and not a piece of it'
    );
    const multiBody = Buffer.from(await multi.arrayBuffer());
    assert.equal(multiBody.length, SIZE, 'so the peer gets every byte rather than a holed file');

    // (f) Content-Length is stated even for a streamed reply. A client that cannot see a promised
    //     length cannot tell a complete body from a truncated one - that missing comparison is what
    //     let a dropped Wi-Fi link be reported as a saved file.
    assert.equal(
      multi.headers.get('content-length'),
      String(SIZE),
      'the whole-file reply promises its length, so a short body is detectable'
    );

    // (g) One transfer, one history row - with the numbers the phone measured, not one row per piece.
    const rowsBefore = await pullRows();
    const report = await fetch(`${rawUrl}&complete=${SIZE}&ms=4000`, {
      headers: { Range: 'bytes=0-0' },
    });
    assert.equal(report.status, 206, 'the completion report is itself a one-byte ranged request');
    const afterPull = await (await fetch(`${BASE}/api/history?limit=50`)).json();
    const rows = (afterPull.items || []).filter(
      (t: { label?: string; source?: string }) =>
        t.label === 'ranged-pull.bin' && t.source === 'phone-download'
    );
    assert.equal(rows.length, rowsBefore + 1, 'a finished pull adds exactly one row, not one per piece');
    const row = rows[0];
    assert.equal(row.bytes, SIZE, 'recorded with the byte count the phone confirmed');
    assert.equal(row.durationMs, 4000, 'and the wall time the phone measured, not the report request');
    const implied = row.bytes / (1024 * 1024) / (row.durationMs / 1000);
    assert.ok(
      Math.abs(row.effectiveSpeedMBps - implied) < 0.011,
      `the recorded rate is derivable from its own bytes and duration (${row.effectiveSpeedMBps} vs ${implied.toFixed(3)})`
    );

    // (e) answered 200 with the entire file, which is indistinguishable from a legacy single-request
    // save - and is one - so it is recorded. That row is why rowsBefore is 1 and not 0 here.
    assert.equal(
      rowsBefore,
      1,
      'the whole-file reply in (e) is recorded as one save, while the pieces in (b) recorded none'
    );

    await fetch(`${BASE}/api/vfs/pc/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: ['/Documents/ranged-pull.bin'] }),
    });
  }
  console.log(
    '✓ Ranged pull verified (206 pieces with matching digests, 416 past the end, suffix and multi-range honoured exactly, one history row per file)'
  );

  // 12. An upload that did not finish arriving is refused, not stored
  //
  // The phone pushes files to this PC with a fixed Content-Length and a body deadline. When the link
  // drops mid-body the request ends early - and the handler used to write whatever did arrive, answer
  // 200, and record the file in Recent as though it had moved. A truncated file that reports itself
  // as uploaded is worse than a failed upload, because nothing ever retries it.
  {
    const net = await import('node:net');
    const DECLARED = 4000;
    const SENT = 1200;
    const port = Number(process.env.PORT || 4173);
    const reply = await new Promise<string>((resolve) => {
      let acc = '';
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write(
          'POST /api/vfs/pc/upload?dir=%2FDocuments&filename=truncated-probe.bin HTTP/1.1\r\n' +
            `Host: 127.0.0.1:${port}\r\n` +
            'Content-Type: application/octet-stream\r\n' +
            `Content-Length: ${DECLARED}\r\n` +
            'Connection: close\r\n\r\n'
        );
        sock.write(Buffer.alloc(SENT, 0x41));
        // Half-close: this sender has nothing more to say, but it can still read the verdict.
        sock.end();
      });
      sock.setEncoding('utf8');
      sock.on('data', (d: string) => {
        acc += d;
      });
      sock.on('close', () => resolve(acc));
      sock.on('error', () => resolve(acc));
    });

    assert.match(
      reply,
      /^HTTP\/1\.1 400/,
      `a body shorter than its own Content-Length is refused, not accepted (got: ${reply.slice(0, 40)})`
    );
    assert.ok(
      !/^HTTP\/1\.1 200/m.test(reply),
      'and it is never answered 200 - that is what told the phone the upload had succeeded'
    );
    // Asserted against the body only. Matching the whole reply would have passed on the response's
    // own "Content-Length:" header while the body said nothing at all - a test that cannot fail is
    // worse than no test, because it looks like the behaviour is covered.
    const bodyText = reply.slice(reply.indexOf('\r\n\r\n') + 4);
    assert.ok(
      bodyText.length > 2,
      "the refusal carries an explanation. Node's parser rejects an incomplete body before any route " +
        'runs, so without a clientError handler the sender gets "400 Bad Request" with an empty body: ' +
        'the one response whose job is to say what went wrong, saying nothing.'
    );
    assert.ok(
      bodyText.includes('nothing was written'),
      'and states the consequence, so a phone that reads it knows there is nothing to clean up'
    );
    assert.match(
      bodyText,
      /Parse Error|HPE_/,
      "and passes the parser's own code through rather than paraphrasing a cause nobody observed"
    );

    const listing = await (
      await fetch(`${BASE}/api/vfs/pc/list?path=${encodeURIComponent('/Documents')}`)
    ).json();
    assert.ok(
      !(listing.items || []).some((i: { name?: string }) => i.name === 'truncated-probe.bin'),
      'and no truncated file was left on the PC wearing the name of the upload'
    );

    const hist = await (await fetch(`${BASE}/api/history?limit=50`)).json();
    assert.ok(
      !(hist.items || []).some((t: { label?: string }) => t.label === 'truncated-probe.bin'),
      'and Recent does not claim a file moved when only part of one arrived'
    );
  }
  console.log(
    '✓ Truncated upload refused (400 that explains itself, nothing written, nothing recorded as a share)'
  );

  // ---- 13. A link that is already there: the standby, and what a takeover costs (v3.0.0) ----
  //
  // Bluetooth used to be armed only as a side-effect of Wi-Fi traffic - the endpoint was learned from
  // a UDP beacon, and the periodic arm attempt lived inside the beacon handler - so switching Wi-Fi
  // off removed the mechanism that kept Bluetooth alive. These assertions are about the replacement:
  // a link held open by its own loop, from an endpoint that survives a restart, whose takeover costs
  // no dial at all.
  {
    const env = async (patch: Record<string, unknown>) => {
      const r = await fetch(`${BASE}/api/environment/update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      assert.equal(r.status, 200, `environment update accepted (${JSON.stringify(patch).slice(0, 80)})`);
      return r.json();
    };
    const state = async () => (await fetch(`${BASE}/api/state`)).json();

    // 0 ms means every state recompute sends one keep-alive, so a test can watch a link stay warm
    // over many ticks and count what it cost. The preview has no radio to hold open; this is the knob
    // that stands in for one, exactly as transferChunkDelayMs stands in for a slow link.
    await env({
      standbyKeepaliveMs: 0,
      sharedWifiAvailable: true,
      usbPlugged: false,
      localHotspotActive: false,
      onlineP2pEnabled: false,
      bluetoothEnabled: true,
      btPairedAddress: 'AA:BB:CC:DD:EE:FF',
      probeFailures: {},
    });

    // Earlier sections pinned a bt:// endpoint by hand, and a pin is a decision that outranks
    // anything the engine worked out. Clear it by linking an IP, so this section starts from a known
    // place and can then assert both resolution paths instead of inheriting whichever one ran last.
    const unpin = await fetch(`${BASE}/api/transport/connect-ip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneIp: '192.168.1.77' }),
    });
    assert.equal(unpin.status, 200, 'linking an IP clears a hand-pinned Bluetooth endpoint');

    // The remembered handset survives a restart - which is the point of remembering it - so a test
    // that wants to watch the fallback path has to forget it explicitly. Forgetting is a real control
    // (re-pairing a phone, replacing one) and not a test hook.
    const forgot = await fetch(`${BASE}/api/settings/bluetooth-standby`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ forget: true }),
    });
    assert.equal(forgot.status, 200);
    const forgotBody = await forgot.json();
    assert.equal(forgotBody.ok, true);
    assert.equal(forgotBody.parkedAfterForget, 0, 'forgetting drops every parked channel along with the address');
    assert.equal(
      forgotBody.standby.armed,
      true,
      'and the standby re-arms immediately from the paired cache: forgetting a stale address redirects ' +
        'the link, it does not switch the feature off'
    );
    // The only moment the paired-cache fallback is observable: the first successful dial remembers
    // the handset, and every resolution after that reports the remembered one instead.
    assert.equal(forgotBody.resolvesTo.source, 'paired', 'so with nothing pinned or remembered, the next dial comes from the paired-device cache');
    assert.match(
      String(forgotBody.resolvesTo.endpoint),
      /^bt:\/\/AA:BB:CC:DD:EE:FF(:\d+)?$/,
      'and it is the paired handset, resolved with no UDP beacon involved - which is what makes it work ' +
        'with Wi-Fi off. A channel suffix is present when an earlier dial cached one, which is the ' +
        'optimisation, not a different handset.'
    );

    let st = await state();
    assert.equal(st.btAlwaysArmed, true, 'the standby link is held open by default: "always active" is the feature, not an opt-in');
    assert.equal(st.activeTransportId, 'wifi_lan', 'Wi-Fi still carries the traffic - the standby is a second link, not a slower first choice');
    assert.equal(st.standby.armed, true, 'and Bluetooth is armed underneath it, which is the whole point');
    assert.equal(st.standby.transportId, 'bluetooth');
    assert.ok(
      String(st.standby.endpoint).startsWith('bt://'),
      `the standby names a real endpoint (got "${st.standby.endpoint}")`
    );
    assert.equal(
      st.standby.source,
      'persisted',
      'and once that first dial has answered, the handset is remembered - so the next cold start needs ' +
        'no paired-device enumeration at all. paired -> persisted is the intended progression, not a flip.'
    );
    assert.equal(
      st.standby.endpoint,
      'bt://AA:BB:CC:DD:EE:FF:7',
      'remembered with the channel it actually answered on, which is what makes the next dial warm'
    );

    // The other end of the resolution order: an address the user typed outranks what the engine
    // remembered, so a persisted last-good cannot quietly take over from a deliberate choice.
    const pin = await fetch(`${BASE}/api/transport/connect-ip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneIp: 'bt://AA:BB:CC:DD:EE:FF' }),
    });
    assert.equal(pin.status, 200, 'a Bluetooth endpoint can be pinned by hand');
    st = await state();
    assert.equal(st.standby.source, 'pinned', 'and a hand-pinned address is reported as the source it is');
    assert.equal(st.standby.endpoint, 'bt://AA:BB:CC:DD:EE:FF:7', 'resolved to the channel the listener actually sits on');
    // Back to the cache-resolved case for the rest of the section. Unpinning alone is not enough:
    // the successful dial above remembered the handset, so the next resolution would report
    // 'persisted'. Forgetting it is what puts the fallback path back in front of the test.
    await fetch(`${BASE}/api/transport/connect-ip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneIp: '192.168.1.77' }),
    });
    const forgotAgain = await fetch(`${BASE}/api/settings/bluetooth-standby`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ forget: true }),
    });
    assert.equal((await forgotAgain.json()).parkedAfterForget, 0, 'and forgetting is idempotent in its effect');
    st = await state();
    assert.ok(
      ['paired', 'persisted'].includes(String(st.standby.source)),
      `and with the pin released it is back to a memory-backed source (got "${st.standby.source}")`
    );

    // Deltas, not absolutes: these counters have been running since the section started (and the
    // standby's since the process did), so an absolute "1" would be a claim about history the test
    // did not set up. What matters is what the next four keep-alives cost.
    const dialsAtStart = st.bluetooth?.dials ?? 0;
    const standbyDialsAtStart = st.standby.dials;
    const keepalivesAtStart = st.standby.keepalives;
    for (let i = 0; i < 4; i += 1) st = await state();

    assert.equal(st.standby.warm, true, 'a keep-alive reached the handset, so the link is warm and not merely configured');
    assert.ok(
      st.standby.keepalives - keepalivesAtStart >= 4,
      `four more keep-alives were actually sent (got ${st.standby.keepalives - keepalivesAtStart})`
    );
    assert.equal(
      st.standby.keepaliveReplies,
      st.standby.keepalives,
      'and every one was answered - a standby that silently fails is worse than none, because it looks armed'
    );
    assert.equal(st.standby.consecutiveFailures, 0);
    assert.equal(
      st.standby.dials - standbyDialsAtStart,
      0,
      'four more keep-alives on an already-warm link cost ZERO dials: each one reuses the parked channel. ' +
        'This is the difference between holding a link open and re-dialling it every four seconds.'
    );
    assert.equal(
      (st.bluetooth?.dials ?? 0) - dialsAtStart,
      0,
      'and the link counters agree - the warm ticks are reuses, not dials that went uncounted'
    );
    assert.ok(
      st.standby.keepalives >= st.standby.dials * 2,
      `across the whole run the link was held open rather than rebuilt: ${st.standby.keepalives} keep-alives for ${st.standby.dials} dials`
    );
    assert.equal(
      st.environment.phoneTelemetryTransport,
      'bluetooth',
      'the keep-alive is first-hand evidence from the handset, so the phone battery reading stays live ' +
        'over Bluetooth alone. This is why "no battery on BT" was really "no link on BT".'
    );

    // --- the takeover ---
    const dialsBeforeFailover = st.bluetooth?.dials ?? 0;
    const failoversBefore = st.standby.failovers;
    const failoverDialsBefore = st.standby.failoverDials;
    await env({ sharedWifiAvailable: false });
    st = await state();
    assert.equal(st.activeTransportId, 'bluetooth', 'Wi-Fi off -> the standby takes over in the same recompute, with nothing to discover');
    assert.equal(st.standby.failovers - failoversBefore, 1, 'one takeover counted');
    assert.equal(
      st.standby.failoverDials - failoverDialsBefore,
      0,
      'and it cost ZERO dials, because the channel was already open. This is the number that turns ' +
        '"no waiting time" from an intention into a measured fact.'
    );
    assert.equal(
      st.bluetooth?.dials ?? 0,
      dialsBeforeFailover,
      'confirmed against the link counters: no dial happened at the moment of takeover'
    );

    // --- the other half of the claim: release the standby and the same drop has to dial ---
    await env({ sharedWifiAvailable: true });
    st = await state();
    const off = await fetch(`${BASE}/api/settings/bluetooth-standby`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ armed: false }),
    });
    assert.equal(off.status, 200);
    const offBody = await off.json();
    assert.equal(offBody.ok, true);
    assert.equal(offBody.btAlwaysArmed, false);
    assert.equal(offBody.standby.armed, false, 'releasing the link takes it out of the armed state');
    assert.ok(
      String(offBody.standby.reason).length > 15,
      'and states the cost of the choice in words, rather than just acknowledging the toggle'
    );
    assert.equal(offBody.parkedChannels, 0, 'the parked channel is dropped, so nothing reports itself warm that is not');

    st = await state();
    const dialsBeforeCold = st.bluetooth?.dials ?? 0;
    const failoverDialsBeforeCold = st.standby.failoverDials;
    await env({ sharedWifiAvailable: false });
    st = await state();
    assert.equal(st.activeTransportId, 'bluetooth', 'the link still comes up: releasing the standby costs time, not capability');
    assert.ok(
      st.standby.failoverDials > failoverDialsBeforeCold,
      'but the takeover now needs a dial - and that dial is precisely the seconds the standby exists to remove'
    );
    assert.ok(
      (st.bluetooth?.dials ?? 0) > dialsBeforeCold,
      'visible in the link counters too, so the cost is not hidden by the standby being off'
    );

    // A bad toggle value is refused rather than ignored.
    const bad = await fetch(`${BASE}/api/settings/bluetooth-standby`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ armed: 'yes' }),
    });
    assert.equal(bad.status, 400, '"armed" must be a boolean; a string is a 400, not a silent no-op');

    await fetch(`${BASE}/api/settings/bluetooth-standby`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ armed: true }),
    });
    await env({ sharedWifiAvailable: true });
  }
  console.log(
    '✓ Bluetooth standby verified (armed under Wi-Fi, one dial for many keep-alives, takeover at zero dials, battery live over BT alone)'
  );

  // ---- 14. A dead link is reported down at once, not when its TTL expires ----
  {
    const env = async (patch: Record<string, unknown>) => {
      const r = await fetch(`${BASE}/api/environment/update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      assert.equal(r.status, 200);
      return r.json();
    };
    const state = async () => (await fetch(`${BASE}/api/state`)).json();

    await env({ standbyKeepaliveMs: 0, sharedWifiAvailable: true, usbPlugged: false, probeFailures: {} });
    let st = await state();
    st = await state(); // warm the standby so the failover below has a channel to take
    assert.equal(st.activeTransportId, 'wifi_lan', 'baseline: Wi-Fi is up and answering');
    assert.equal(st.standby.warm, true, 'baseline: the standby is warm');

    await env({ probeFailures: { wifi_lan: 1 } });
    st = await state();
    const one = st.transports.find((t: { id: string }) => t.id === 'wifi_lan');
    assert.equal(one.available, true, 'ONE unanswered probe does not condemn a link - a single dropped probe on a radio is ordinary');
    assert.equal(st.activeTransportId, 'wifi_lan', 'and traffic is not thrown onto a 45x slower link because of it');

    const failoverDialsBefore = st.standby.failoverDials;
    await env({ probeFailures: { wifi_lan: 2 } });
    st = await state();
    const two = st.transports.find((t: { id: string }) => t.id === 'wifi_lan');
    assert.equal(
      two.available,
      false,
      'TWO unanswered probes mark the link down immediately. It used to keep being offered for up to ' +
        '12 s while every request in that window timed out - that was the "waiting time".'
    );
    assert.match(
      String(two.statusNote),
      /unanswered/,
      'and the note says what was observed, instead of guessing that the router is gone'
    );
    assert.notEqual(st.activeTransportId, 'wifi_lan', 'so traffic moves off it in the same recompute');
    assert.equal(st.activeTransportId, 'bluetooth', 'onto the standby');
    assert.equal(
      st.standby.failoverDials,
      failoverDialsBefore,
      'again at no dial cost: a link that stopped answering hands over to one that was already open'
    );

    await env({ probeFailures: {}, sharedWifiAvailable: true });
    st = await state();
    const restored = st.transports.find((t: { id: string }) => t.id === 'wifi_lan');
    assert.equal(restored.available, true, 'and a link that answers again is offered again at once');
    assert.equal(st.activeTransportId, 'wifi_lan', 'with traffic back on the faster link');
  }
  console.log(
    '✓ Immediate failover verified (one dropped probe tolerated, two mark the link down at once, no TTL wait)'
  );

  // ---- 15. This PC's own power, and starting with Windows: both reported honestly ----
  {
    const pc = await (await fetch(`${BASE}/api/pc/status`)).json();
    assert.equal(pc.ok, true);
    assert.ok(typeof pc.pcName === 'string' && pc.pcName.length > 0, 'names the PC the phone is looking at');
    assert.equal(pc.version.length > 0, true, 'and its version, so the phone can tell an old PC from a new one');
    assert.equal(
      pc.power.known,
      false,
      'this runtime has no battery to read and says so, instead of reporting a plausible percentage - ' +
        'the same rule the phone telemetry already follows'
    );
    assert.equal(pc.power.formFactor, 'desktop');
    assert.match(String(pc.powerNote), /no battery/i, 'in a sentence a phone screen can show verbatim');
    assert.ok(pc.uptimeSec >= 0, 'and how long it has been up, which is what "always active" can be checked against');

    const st = await (await fetch(`${BASE}/api/state`)).json();
    assert.equal(st.pcPower.known, false, '/api/state carries the same honest gate as the phone-facing endpoint');
    assert.equal(st.pcPower.pct, 0, 'and no number nobody measured');

    const auto = await (await fetch(`${BASE}/api/app/autostart`)).json();
    assert.equal(auto.ok, true);
    assert.equal(auto.enabled, true, 'starting with Windows is on by default, because "always active" is the point');
    assert.equal(auto.installed, false, 'but this preview cannot write a Run key and does not claim to have');
    assert.ok(
      String(auto.problem).length > 10,
      'the gap between the choice and the registry is stated - a toggle that lies is worse than no toggle'
    );

    const refused = await fetch(`${BASE}/api/app/autostart`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(refused.status, 501, 'asking this runtime to install it is refused with 501, not answered ok:true');
    const refusedBody = await refused.json();
    assert.equal(refusedBody.ok, false);
    assert.match(String(refusedBody.message), /Run key/, 'and names the key that would have to be written');
    assert.match(String(refusedBody.message), /ChainIt-Windows\.exe/, 'and which binary writes it');

    const badAuto = await fetch(`${BASE}/api/app/autostart`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: 'yes' }),
    });
    assert.equal(badAuto.status, 400, 'a non-boolean is a 400');
  }
  console.log(
    '✓ PC power + autostart verified (no invented battery, choice and registry reported separately, unsupported install refused with 501)'
  );

  // ---- 16. Search: one folder, or the whole tree, and honest about how much was looked at ----
  {
    const search = async (target: string, qs: string) => {
      const r = await fetch(`${BASE}/api/vfs/${target}/search?${qs}`);
      return { status: r.status, body: await r.json() };
    };

    // An empty query is a directory listing wearing a search's clothes.
    const empty = await search('pc', `q=&path=${encodeURIComponent('/')}`);
    assert.equal(empty.status, 400, 'an empty query is a 400, not every file on the drive');
    assert.match(String(empty.body.error), /something to look for/i);

    // Sprint_Tasks.txt lives in /Desktop, so a one-folder search from the root must NOT find it.
    const shallow = await search('pc', `q=sprint&path=${encodeURIComponent('/')}`);
    assert.equal(shallow.status, 200);
    assert.equal(shallow.body.recursive, false);
    assert.equal(shallow.body.foldersWalked, 1, 'one folder means one folder walked');
    assert.equal(shallow.body.matched, 0, 'and a file in a subfolder is not reported as a match in this one');

    const deep = await search('pc', `q=sprint&path=${encodeURIComponent('/')}&recursive=1`);
    assert.equal(deep.status, 200);
    assert.equal(deep.body.recursive, true);
    assert.ok(deep.body.foldersWalked > 1, `the tree was actually walked (${deep.body.foldersWalked} folders)`);
    assert.equal(deep.body.matched, 1, 'and the file in the subfolder is found');
    assert.equal(deep.body.items[0].name, 'Sprint_Tasks.txt');
    assert.equal(deep.body.items[0].path, '/Desktop/Sprint_Tasks.txt', 'with a path the client can open directly');
    assert.ok(deep.body.scanned >= deep.body.matched, 'and it reports how much was looked at, so "1 match" can be read against the entries scanned');
    assert.equal(deep.body.truncated, false, 'a small tree is searched to the end and says so');
    assert.ok(deep.body.elapsedMs >= 1, 'with a measured duration, never a hard-coded one');

    // Case-insensitive, because nobody remembers the capitalisation of a filename.
    const upper = await search('pc', `q=SPRINT&path=${encodeURIComponent('/')}&recursive=1`);
    assert.equal(upper.body.matched, 1, 'the match is case-insensitive');

    // Folders before files, matching the ordering the listings already use. Asserted structurally -
    // every directory precedes every file - rather than as "items[0] is a directory", because the
    // first match happens to be a folder in walk order anyway and that weaker form passed with the
    // sort removed entirely. An assertion that cannot fail is worse than none.
    const mixed = await search(
      'pc',
      `q=sibling&path=${encodeURIComponent('/Projects')}&recursive=1`
    );
    assert.equal(mixed.status, 200);
    const kinds = mixed.body.items.map((i: { kind: string }) => i.kind);
    assert.ok(
      kinds.includes('directory') && kinds.includes('file'),
      `this result set really does mix folders and files (${JSON.stringify(kinds)}), so the ordering is observable`
    );
    const lastDir = kinds.lastIndexOf('directory');
    const firstFile = kinds.indexOf('file');
    assert.ok(
      lastDir < firstFile,
      `folders come first as they do in every listing (got ${JSON.stringify(kinds)})`
    );
    // Within a kind, names are ordered - compared with the same collation the sort uses rather than a
    // hard-coded list, so the assertion does not depend on how this platform orders '.' against '_'.
    const names = mixed.body.items.map((i: { name: string }) => i.name);
    for (let i = 1; i < names.length; i += 1) {
      const a = mixed.body.items[i - 1];
      const b = mixed.body.items[i];
      if (a.kind !== b.kind) continue;
      assert.ok(
        a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) <= 0,
        `within a kind the names are ordered (${JSON.stringify(names)})`
      );
    }
    assert.ok(
      names.includes('sibling_archive'),
      `the matching folder is in the result set, not only the files inside it (${JSON.stringify(names)})`
    );

    // The honesty case: a capped result must not pretend to have found everything.
    const capped = await search('pc', `q=e&path=${encodeURIComponent('/')}&recursive=1&limit=1`);
    assert.equal(capped.body.items.length, 1, 'the cap is honoured');
    assert.ok(capped.body.matched > 1, `but "matched" still reports the truth (${capped.body.matched} matched, 1 returned)`);
    assert.equal(
      capped.body.truncated,
      true,
      'and truncated says the search stopped early - "no matches" and "no matches where I looked" are different answers'
    );

    // The phone's drive is searchable through the same contract.
    const phone = await search('phone', `q=IMG&path=${encodeURIComponent('/DCIM/Camera')}`);
    assert.equal(phone.status, 200);
    assert.ok(phone.body.matched >= 2, `the phone's camera folder is searched too (${phone.body.matched} matches)`);

    // A folder that does not exist gets a 404 with a sentence, not an empty result that looks like "no matches".
    const missing = await search('pc', `q=x&path=${encodeURIComponent('/No-Such-Folder')}&recursive=1`);
    assert.equal(missing.status, 404);
    assert.match(String(missing.body.error), /does not exist/i);
  }
  console.log(
    '✓ Search verified (one folder vs whole tree, case-insensitive, folders first, capped results admit they stopped early)'
  );

  // Clean up test copy & restore clean default preview state
  await fetch(`${BASE}/api/vfs/phone/delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paths: ['/ChainIt_Inbox/Sprint_Tasks.txt'] }),
  });

  await fetch(`${BASE}/api/environment/update`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      usbPlugged: false,
      sharedWifiAvailable: true,
      localHotspotActive: false,
      bluetoothEnabled: true,
      onlineP2pEnabled: false,
      phoneScreenLocked: true,
    }),
  });

  console.log('ALL CHAINIT TESTS PASSED!');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
