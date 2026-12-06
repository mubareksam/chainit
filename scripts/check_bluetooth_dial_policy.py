#!/usr/bin/env python3
"""Static policy checks on the Bluetooth dialling code (v3.0.1).

There is no Bluetooth radio in the build environment, so the dialling walk cannot be exercised end to
end. That is not a reason to leave its invariants unasserted - it is a reason to assert the ones that can
be checked from the source, and to say plainly which ones cannot.

Every check here exists because the thing it asserts was once untrue, and the untruth was invisible:

  * a per-device connect ceiling of 12 s inside a 16 s whole-walk ceiling reached **2 of 25** paired
    devices while the failure sentence reported 25;
  * candidates were dialled in whatever order the platform returned them, so earbuds, a watch and a car
    kit - none of which can ever answer an RFCOMM service - consumed the budget ahead of the PC;
  * the give-up message interpolated the **last** problem, naming a peripheral as the culprit;
  * the share-to-PC push path had **no deadline at all**;
  * the Windows sweep truncated to six candidates **before** ordering them, so with twenty-five paired
    devices it could report "no handset answered" without ever dialling the handset;
  * Windows was asked for paired-device names (`LUP_RETURN_NAME`) and threw them away.

The checks are deliberately literal about *where* things appear, not only about whether they appear:
"ordered before truncated" is a line-number assertion, because both halves of that sentence can be true
of the source while the order between them is wrong.

A pattern that stops matching is a FAILURE, not a skip. If a rename makes a check unmatchable the script
must say so - a check that silently passes because its anchor vanished is worse than no check.

Usage:  python3 scripts/check_bluetooth_dial_policy.py [--root PATH]
Exit:   0 when every invariant holds, 1 otherwise (one line per failure, naming file and reason).
"""

from __future__ import annotations

import argparse
import pathlib
import re
import sys

KOTLIN_CLIENT = "android/app/src/main/java/com/chainit/android/net/PcVfsClient.kt"
KOTLIN_TRANSPORT = "android/app/src/main/java/com/chainit/android/net/BluetoothRfcommTransport.kt"
CPP_MAIN = "windows/src/chainit_win_main.cpp"


class Source:
    """One source file, read once, with anchored searching."""

    def __init__(self, path: pathlib.Path):
        self.path = path
        self.rel = path.name
        try:
            self.text = path.read_text(encoding="utf-8")
        except OSError as exc:
            self.text = ""
            self.error = str(exc)
        else:
            self.error = ""
        self.lines = self.text.split("\n")

    def span_of(self, decl: str) -> tuple[int, int]:
        """(first, last) 1-based lines of a brace-delimited definition, or (-1, -1).

        Needed because "the ranking is inside the enumerator" is not the same claim as "the ranking
        appears somewhere in the file", and because dead code after an early `return` still matches a
        plain presence check - the exact way a sabotaged enumerator can look ranked and not be.
        """
        start = self.line_of(decl)
        if start < 0:
            return (-1, -1)
        offset = sum(len(line) + 1 for line in self.lines[: start - 1])
        brace = self.text.find("{", offset)
        if brace < 0:
            return (start, -1)
        depth = 0
        for index in range(brace, len(self.text)):
            char = self.text[index]
            if char == "{":
                depth += 1
            elif char == "}":
                depth -= 1
                if depth == 0:
                    return (start, self.text[: index + 1].count("\n") + 1)
        return (start, -1)

    def slice_lines(self, first: int, last: int) -> str:
        if first < 0 or last < first:
            return ""
        return "\n".join(self.lines[first - 1: last])

    def count(self, pattern: str, flags: int = 0) -> int:
        return len(re.findall(pattern, self.text, flags))

    def line_of(self, pattern: str, flags: int = 0, after: int = 0) -> int:
        """1-based line of the first match at or below `after`, or -1.

        `after` matters: the same construct legitimately appears more than once in a file (a dial loop
        lives in both btOpenSocket and btCallDevice), and "the first match in the file" is then a claim
        about the wrong function. Anchoring the search below a known line is what makes the assertion
        about the place it names.
        """
        offset = 0
        if after > 0:
            offset = sum(len(line) + 1 for line in self.lines[: after - 1])
        hit = re.search(pattern, self.text[offset:], flags)
        if not hit:
            return -1
        return self.text[: offset + hit.start()].count("\n") + 1


class Report:
    def __init__(self) -> None:
        self.passed = 0
        self.failures: list[str] = []

    def check(self, ok: bool, label: str, detail: str = "") -> bool:
        if ok:
            self.passed += 1
            print(f"  OK   {label}" + (f"  ({detail})" if detail else ""))
        else:
            self.failures.append(f"{label}" + (f"  ({detail})" if detail else ""))
            print(f"  FAIL {label}" + (f"  ({detail})" if detail else ""), file=sys.stderr)
        return ok

    def anchored(self, src: Source, pattern: str, label: str, expect: int = 1, flags: int = 0) -> bool:
        """Assert a pattern matches exactly `expect` times - a vanished anchor is a failure."""
        if src.error:
            return self.check(False, label, f"cannot read {src.rel}: {src.error}")
        found = src.count(pattern, flags)
        return self.check(
            found == expect,
            label,
            f"{src.rel}: matched {found}×, expected {expect}×",
        )


# --------------------------------------------------------------------------- constants

def check_budgets(rep: Report, client: Source, transport: Source) -> dict[str, int]:
    """Read the ceilings out of the source and assert they still leave room to cover the list."""
    def const(src: Source, name: str) -> int | None:
        hit = re.search(rf"(?:const val|static const int)\s+{name}\s*=\s*([0-9_]+)", src.text)
        return int(hit.group(1).replace("_", "")) if hit else None

    values = {
        "BT_CONNECT_MS": const(client, "BT_CONNECT_MS"),
        "BT_WALK_BUDGET_MS": const(client, "BT_WALK_BUDGET_MS"),
        "BT_PROBE_CONNECT_MS": const(client, "BT_PROBE_CONNECT_MS"),
        "BT_PROBE_CONCURRENCY": const(client, "BT_PROBE_CONCURRENCY"),
        "PUSH_CONNECT_MS": const(transport, "PUSH_CONNECT_MS"),
        "PUSH_WALK_BUDGET_MS": const(transport, "PUSH_WALK_BUDGET_MS"),
        "PUSH_PROBE_CONCURRENCY": const(transport, "PUSH_PROBE_CONCURRENCY"),
    }
    for name, value in values.items():
        rep.check(value is not None, f"{name} is declared", "missing or renamed" if value is None else str(value))

    probe, walk, conc = values["BT_PROBE_CONNECT_MS"], values["BT_WALK_BUDGET_MS"], values["BT_PROBE_CONCURRENCY"]
    if None not in (probe, walk, conc):
        # The whole point of the fix: one cold device must not be able to eat the walk. Reaching N
        # devices needs the per-device ceiling to be a small fraction of the walk, times the wave width.
        rep.check(
            probe * 2 <= walk,
            "a per-device probe ceiling is at most half the whole-walk ceiling",
            f"{probe} ms per device vs {walk} ms per walk - one cold device cannot end the walk",
        )
        rep.check(
            conc >= 2,
            "candidates are probed concurrently, not one at a time",
            f"wave width {conc}",
        )
        coverage = (walk // probe) * conc
        rep.check(
            coverage >= 8,
            "the walk can reach at least 8 candidates inside its own ceiling",
            f"({walk}//{probe})*{conc} = {coverage} devices",
        )
        rep.check(
            values["BT_CONNECT_MS"] is not None and values["BT_CONNECT_MS"] > probe,
            "the remembered PC alone still gets a longer ceiling than a probe",
            f"{values['BT_CONNECT_MS']} ms vs {probe} ms",
        )

    pprobe, pwalk, pconc = values["PUSH_CONNECT_MS"], values["PUSH_WALK_BUDGET_MS"], values["PUSH_PROBE_CONCURRENCY"]
    if None not in (pprobe, pwalk, pconc):
        rep.check(pprobe * 2 <= pwalk, "the push path bounds each dial against its own walk ceiling",
                  f"{pprobe} ms per device vs {pwalk} ms per walk")
        rep.check(pconc >= 2, "the push path probes concurrently", f"wave width {pconc}")

    # Both ceilings have an upper bound as well as a lower one. The lower bound is coverage (a ceiling
    # big enough to reach the list); the upper bound is the person waiting. A walk ceiling of ten
    # minutes is not "bounded" in any sense a user would recognise - the share sheet sits there with no
    # answer - and it satisfies every coverage assertion above. MAX_WALK_MS is that limit.
    MAX_WALK_MS = 30000
    for name in ("BT_WALK_BUDGET_MS", "PUSH_WALK_BUDGET_MS"):
        value = values[name]
        if value is not None:
            rep.check(
                value <= MAX_WALK_MS,
                f"{name} is a bound a person would recognise as one",
                f"{value} ms <= {MAX_WALK_MS} ms",
            )
    return values


# --------------------------------------------------------------------------- ordering

def check_tiering(rep: Report, client: Source, transport: Source) -> None:
    """One shared ranking, four tiers, and tier 3 dialled last rather than skipped."""
    rep.anchored(transport, r"fun deviceTier\(", "one shared deviceTier() ranks candidates")
    rep.anchored(transport, r"fun orderedCandidates\(", "one shared orderedCandidates() sorts the bonded set")
    rep.anchored(client, r"BluetoothRfcommTransport\.deviceTier\(",
                 "PcVfsClient delegates to the shared ranking instead of keeping its own copy")
    # Two independent orderings drift, and the drift presents as "works from one screen, not the other".
    rep.check(
        client.count(r"BluetoothClass\.Device\.Major\.") == 0,
        "PcVfsClient has no second, private copy of the class-of-device ranking",
        f"{client.count(r'BluetoothClass.Device.Major.')} direct BluetoothClass references",
    )
    rep.anchored(transport, r"for \(tier in 0\.\.3\)", "orderedCandidates() walks all four tiers")
    # Two references each, on purpose: deviceTier() decides the tier and tierReason() explains it in
    # words. Asserting both keeps them in step - a class added to one and not the other is exactly the
    # kind of drift that shows up as a failure message that cannot name what it ranked.
    for major, tier in (("COMPUTER", "1"), ("AUDIO_VIDEO", "3"), ("WEARABLE", "3"), ("PHONE", "3"),
                        ("IMAGING", "3"), ("HEALTH", "3"), ("TOY", "3")):
        rep.anchored(transport, rf"BluetoothClass\.Device\.Major\.{major}",
                     f"Major.{major} is both ranked (tier {tier}) and explained in words", expect=2)

    # Every tier is queued for dialling; the implausible one is last, not dropped.
    for tier in ("tier1", "tier2", "tier3"):
        rep.anchored(client, rf"batches\.add\({tier}\)", f"btCall() dials {tier}")
    order = [client.line_of(rf"batches\.add\({t}\)") for t in ("tier1", "tier2", "tier3")]
    rep.check(
        all(o > 0 for o in order) and order == sorted(order),
        "tiers are queued in ascending plausibility order (computers, unknown, then audio/wearable)",
        ", ".join(str(o) for o in order),
    )
    rep.anchored(client, r"if \(tier0\.isNotEmpty\(\)\)",
                 "the remembered PC is dialled alone and first, with the full ceiling")
    rep.anchored(client, r"btOpenSocket\(device, BT_CONNECT_MS\)",
                 "…and it is given BT_CONNECT_MS, not the shorter probe ceiling")
    rep.anchored(transport, r"Tier 3 is dialled last, never skipped\.",
                 "the never-skip rule is written down where the ranking lives")


def check_windows_ordering(rep: Report, cpp: Source) -> None:
    """The PC must rank before it truncates, and must keep the names Windows gives it."""
    rep.anchored(cpp, r"static int btCandidateRank\(", "btCandidateRank() ranks a paired device by name")
    rep.anchored(cpp, r"gBtPairedNames\[ep\] = name;",
                 "the name Windows returns from LUP_RETURN_NAME is kept, not discarded")
    rep.anchored(cpp, r"std::vector<std::string> ranked\[3\];",
                 "enumeratePairedBluetoothDevices() buckets the list by rank")

    enum_start = cpp.line_of(r"static std::vector<std::string> enumeratePairedBluetoothDevices\(\) \{")
    # The *call site*, not the definition: btCandidateRank is declared above the enumerator, so searching
    # for its name finds the declaration and proves nothing about where it is used.
    rank_in_enum = cpp.line_of(r"btCandidateRank\(it == gBtPairedNames\.end\(\)", after=enum_start)
    rep.check(
        enum_start > 0 and rank_in_enum > enum_start,
        "the ranking happens inside the enumerator, so every consumer gets an ordered list",
        f"enumerator at line {enum_start}, ranking at {rank_in_enum}",
    )

    # "Ordered before truncated" is an ordering fact about the source, not a presence fact.
    enumerate_call = cpp.line_of(r"std::vector<std::string> paired = enumeratePairedBluetoothDevices\(\);")
    truncate = cpp.line_of(r"const size_t limit = std::min<size_t>\(toProbe\.size\(\), 6\);")
    rep.check(
        enumerate_call > 0 and truncate > 0,
        "both halves of the sweep are still present (ordered enumeration, six-candidate cap)",
        f"lines {enumerate_call} and {truncate}",
    )
    rep.check(
        0 < enumerate_call < truncate,
        "the ordered list is built BEFORE the six-candidate cap is applied",
        f"enumerate at {enumerate_call} < resize at {truncate}",
    )
    rep.anchored(cpp, r"ordered\.reserve\(found\.size\(\)\);",
                 "ordering re-orders the paired list without dropping any of it")

    # Ranked code that is never reached ranks nothing. Both halves are asserted inside the enumerator's
    # own brace span: that it returns the ordered list, and that it does not return the raw one first.
    enum_first, enum_last = cpp.span_of(r"static std::vector<std::string> enumeratePairedBluetoothDevices\(\) \{")
    body = cpp.slice_lines(enum_first, enum_last)
    span_ok = enum_first > 0 and enum_last > enum_first
    rep.check(
        span_ok,
        "the enumerator's brace span was located (so the checks below are about its body)",
        f"lines {enum_first}-{enum_last}" if span_ok else "could not match its braces",
    )
    returns_ordered = re.search(r"return ordered;", body) is not None
    rep.check(returns_ordered, "the enumerator RETURNS the ranked list",
              "" if returns_ordered else "no `return ordered;` inside the function body")

    # One `return found;` in there is correct and must stay: when the radio is absent the lookup fails
    # immediately and the list is empty, so there is nothing to rank. What must not exist is a return of
    # the raw list *after* ranking has begun - that is the sabotage in which the ranking compiles, is
    # never reached, and every presence check still passes.
    rank_line = cpp.line_of(r"std::vector<std::string> ranked\[3\];", after=enum_first)
    raw_returns = [n for n in range(enum_first, max(enum_last, enum_first) + 1)
                   if re.search(r"return found;", cpp.lines[n - 1])]
    only_before_ranking = rank_line > 0 and all(n < rank_line for n in raw_returns)
    rep.check(
        only_before_ranking,
        "the enumerator never returns the raw list once ranking has begun (ranking is not dead code)",
        "" if only_before_ranking else f"raw returns at {raw_returns}, ranking starts at {rank_line}",
    )
    rep.anchored(cpp, r"pairedNames\.find\(d\)", "the Link tab shows the paired device's name")
    rep.anchored(cpp, r"\(no name reported\)", "…and says so when Windows reports none")
    rep.anchored(cpp, r"In dialling order", "the card states that the list is in dialling order")


# --------------------------------------------------------------------------- honesty

def check_failure_text(rep: Report, client: Source, transport: Source) -> None:
    """A give-up message must say how much of the list it reached, and not blame the last thing touched."""
    rep.anchored(client, r'dialled \$dialledCount of', "btCall() reports dialled-vs-total")
    rep.anchored(client, r'\$\{bonded\.size\} paired device\(s\) in \$\{seconds\}s',
                 "…with the total paired count and the elapsed time")
    rep.anchored(client, r'hit the \$\{BT_WALK_BUDGET_MS / 1000\} s ceiling',
                 "…and says whether the ceiling bit")
    rep.anchored(client, r"First refusal: \$firstRefusal",
                 "…and quotes the FIRST refusal, not the last device it happened to touch")
    rep.anchored(client, r"failures\[0\]", "the first refusal really is the first entry recorded")
    rep.anchored(client, r"so the PC is probably not paired yet",
                 "when nothing paired could be a PC, it says the PC is probably not paired")
    rep.anchored(transport, r'\$\{dialled\.get\(\)\} of \$\{ordered\.size\} paired device\(s\)',
                 "the push path reports dialled-vs-total too")
    rep.anchored(transport, r"None of them reports itself as a computer",
                 "the push path gives the same pairing hint")


def check_deadlines_and_handoff(rep: Report, client: Source, transport: Source) -> None:
    """Every dial is bounded, and a socket dialled during discovery is not dialled twice."""
    rep.anchored(transport, r"budgetMs: Int = PUSH_CONNECT_MS",
                 "connectToPc() takes a deadline (it used to have none at all)")
    rep.anchored(transport, r"if \(System\.currentTimeMillis\(\) - dialStarted > budgetMs\) \{",
                 "…and breaks out of the fourteen-strategy chain once it passes")
    rep.anchored(client, r"preopened: BluetoothSocket\? = null",
                 "btCallDevice() accepts an already-connected socket")
    rep.anchored(client, r"if \(preopened != null\) sock = preopened",
                 "…and uses it")
    # Below the preopened parameter: btOpenSocket has its own dial loop further up the file, and the
    # first match in the file is that one.
    preopened_at = client.line_of(r"preopened: BluetoothSocket\? = null")
    guard = client.line_of(r"if \(sock == null\) \{", after=preopened_at)
    dial = client.line_of(r"for \(entry in BluetoothRfcommTransport\.rfcommStrategies\(device\)\) \{",
                          after=guard if guard > 0 else 0)
    rep.check(
        preopened_at > 0 and guard > preopened_at and dial > guard,
        "the dial block is guarded by `if (sock == null)`, so a pre-opened socket is never re-dialled",
        f"preopened at {preopened_at}, guard at {guard}, dial loop at {dial}",
    )
    rep.anchored(client, r"val previous = winner\.getAndSet\(Pair\(device, sock\)\)",
                 "exactly one probe may win the request")
    rep.anchored(client, r"if \(previous != null \|\| abandoned\.get\(\)\) runCatching \{ sock\.close\(\) \}",
                 "a loser closes its own socket")
    rep.anchored(client, r"val late = winner\.getAndSet\(null\)",
                 "a winner that arrives after the batch gave up is drained and closed (no leaked channel)")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", default=None, help="repository root (default: this script's parent)")
    args = parser.parse_args()

    root = pathlib.Path(args.root).resolve() if args.root else pathlib.Path(__file__).resolve().parent.parent
    client = Source(root / KOTLIN_CLIENT)
    transport = Source(root / KOTLIN_TRANSPORT)
    cpp = Source(root / CPP_MAIN)

    print(f"ChainIt Bluetooth dial policy - static invariants ({root})")
    print("\nPcVfsClient.kt / BluetoothRfcommTransport.kt - ceilings")
    check_budgets(rep := Report(), client, transport)
    print("\ncandidate ranking")
    check_tiering(rep, client, transport)
    print("\nwindows/src/chainit_win_main.cpp - order before cap")
    check_windows_ordering(rep, cpp)
    print("\nfailure text")
    check_failure_text(rep, client, transport)
    print("\ndeadlines and socket hand-off")
    check_deadlines_and_handoff(rep, client, transport)

    print("\n" + "=" * 68)
    if rep.failures:
        print(f"POLICY FAILED - {len(rep.failures)} invariant(s) broken, {rep.passed} held:")
        for failure in rep.failures:
            print(f"  - {failure}")
        return 1
    print(f"POLICY GREEN - {rep.passed} invariants hold in the source.")
    print("Not proven here: there is no Bluetooth radio in this environment, so no dial was observed")
    print("over the air. These are source invariants - see ARCHITECTURE.md §13.5.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
