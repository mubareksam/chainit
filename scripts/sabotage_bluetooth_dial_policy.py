#!/usr/bin/env python3
"""Negative test for scripts/check_bluetooth_dial_policy.py (v3.0.1).

A policy check that cannot fail is worse than no check: it reads as coverage. So each invariant the
v3.0.1 Bluetooth fix rests on is sabotaged in a throwaway copy of the sources, one at a time, and the
harness must refuse it. Any NOT CAUGHT line below is a hole in the harness, not in the product.

Usage: python3 scripts/sabotage_bluetooth_dial_policy.py     (or: npm run test:sabotage)
"""
from __future__ import annotations

import pathlib
import shutil
import subprocess
import sys
import tempfile

REPO = pathlib.Path(__file__).resolve().parent.parent
HARNESS = REPO / "scripts" / "check_bluetooth_dial_policy.py"
CLIENT = "android/app/src/main/java/com/chainit/android/net/PcVfsClient.kt"
TRANSPORT = "android/app/src/main/java/com/chainit/android/net/BluetoothRfcommTransport.kt"
CPP = "windows/src/chainit_win_main.cpp"
WORK = pathlib.Path(tempfile.mkdtemp(prefix="chainit-sabotage-"))

# (name, relative path, old, new)
SABOTAGES = [
    ("the pre-fix per-device ceiling: 12 s inside a 16 s walk", CLIENT,
     "BT_PROBE_CONNECT_MS = 6000", "BT_PROBE_CONNECT_MS = 12000"),
    ("probing one candidate at a time again", CLIENT,
     "BT_PROBE_CONCURRENCY = 4", "BT_PROBE_CONCURRENCY = 1"),
    ("skipping the audio/wearable tier instead of dialling it last", CLIENT,
     "batches.add(tier3)", "batches.remove(tier3)"),
    ("dialling the implausible hardware first", CLIENT,
     "batches.add(tier1)\n        batches.add(tier2)\n        batches.add(tier3)",
     "batches.add(tier3)\n        batches.add(tier2)\n        batches.add(tier1)"),
    ("the remembered PC losing its longer, solo ceiling", CLIENT,
     "btOpenSocket(device, BT_CONNECT_MS)", "btOpenSocket(device, BT_PROBE_CONNECT_MS)"),
    ("a second, private copy of the class ranking in the browser client", CLIENT,
     "BluetoothRfcommTransport.deviceTier(device, knownPc)",
     "if (device.bluetoothClass?.majorDeviceClass == BluetoothClass.Device.Major.COMPUTER) 1 else 0"),
    ("blaming the last device touched instead of quoting the first refusal", CLIENT,
     "failures[0]", "failures[failures.size - 1]"),
    ("re-dialling a socket that discovery already opened", CLIENT,
     "if (preopened != null) sock = preopened\n            if (sock == null) {",
     "if (preopened != null) sock = preopened\n            run {"),
    ("dropping the drain that closes a late winner (leaks an RFCOMM channel)", CLIENT,
     "val late = winner.getAndSet(null)", "val late: Pair<BluetoothDevice, BluetoothSocket>? = null"),
    ("reporting the paired total without saying how many were dialled", CLIENT,
     "dialled $dialledCount of ", ""),
    ("deleting the hint that the PC is probably not paired", CLIENT,
     "so the PC is probably not paired yet", "so nothing answered"),
    ("the push path losing its per-dial deadline", TRANSPORT,
     "if (System.currentTimeMillis() - dialStarted > budgetMs) {", "if (false) {"),
    ("the push path losing its whole-walk ceiling", TRANSPORT,
     "PUSH_WALK_BUDGET_MS = 20000", "PUSH_WALK_BUDGET_MS = 600000"),
    ("the push path serial again", TRANSPORT,
     "PUSH_PROBE_CONCURRENCY = 4", "PUSH_PROBE_CONCURRENCY = 1"),
    ("the push path losing its dialled-vs-total honesty", TRANSPORT,
     '"${dialled.get()} of ${ordered.size} paired device(s).',
     '"${ordered.size} paired device(s).'),
    ("the PC truncating to six candidates before ordering them", CPP,
     "std::vector<std::string> paired = enumeratePairedBluetoothDevices();",
     "std::vector<std::string> paired = unorderedPairedBluetoothDevices();"),
    ("the enumerator returning its list unranked", CPP,
     "ordered.reserve(found.size());", "return found; ordered.reserve(found.size());"),
    ("Windows throwing the paired-device names away again", CPP,
     "gBtPairedNames[ep] = name;", "(void)name;"),
    ("the Link tab hiding the names it has", CPP,
     "pairedNames.find(d)", "pairedNames.end()"),
]


def main() -> int:
    caught = 0
    holes = []
    for index, (name, rel, old, new) in enumerate(SABOTAGES):
        root = WORK / f"case{index:02d}"
        for path in (CLIENT, TRANSPORT, CPP):
            dest = root / path
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(REPO / path, dest)
        target = root / rel
        text = target.read_text(encoding="utf-8")
        if text.count(old) != 1:
            print(f"  SKIP {name}: anchor matched {text.count(old)}× (harness sabotage is stale)")
            holes.append(f"{name} - SABOTAGE DID NOT APPLY (anchor matched {text.count(old)}×)")
            continue
        target.write_text(text.replace(old, new), encoding="utf-8")

        run = subprocess.run(
            [sys.executable, str(HARNESS), "--root", str(root)],
            capture_output=True, text=True,
        )
        if run.returncode != 0:
            caught += 1
            first = [ln.strip("  -") for ln in run.stdout.splitlines() + run.stderr.splitlines()
                     if ln.startswith("  - ")]
            print(f"  CAUGHT  {name}\n            -> {first[0] if first else 'exit 1'}")
        else:
            holes.append(name)
            print(f"  MISSED  {name}  (harness still reported GREEN)")

    shutil.rmtree(WORK, ignore_errors=True)
    print("\n" + "=" * 72)
    print(f"{caught}/{len(SABOTAGES)} sabotages caught by the policy harness")
    if holes:
        print("HOLES:")
        for hole in holes:
            print(f"  - {hole}")
        return 1
    print("No holes: every invariant in the v3.0.1 Bluetooth fix fails loudly when broken.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
