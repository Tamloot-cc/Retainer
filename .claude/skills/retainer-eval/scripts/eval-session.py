#!/usr/bin/env python3
"""Validate the unified evaluator identity and coordinate exclusive local use."""
import argparse
import datetime
import hashlib
import fcntl
import json
import os
from pathlib import Path
import re
import sys


def require(condition, message):
    if not condition:
        raise ValueError(message)


def read_profile(path, voice_probe=False):
    profile = json.loads(path.read_text())
    phone = profile["phone"]
    email = profile.get("email")
    require(re.fullmatch(r"\+[1-9][0-9]{7,14}", phone), "Use an E.164 phone number")
    if voice_probe:
        voice = profile["voice"]
        require(voice.get("phone") == phone, "Voice probe must use the dedicated test phone")
        require(voice.get("adapter") and voice.get("account_ref"), "Configure voice adapter and account")
        return profile
    require(isinstance(email, str) and re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", email), "Use a valid email address")
    require(not email.lower().endswith(".test"), "Configure a real evaluator mailbox")
    required = {
        "whatsapp": {"send", "receive"},
        "voice": {"dial", "answer", "two-way-audio"},
        "mail": {"send", "receive"},
    }
    for channel, capabilities in required.items():
        adapter = profile[channel]
        expected = email if channel == "mail" else phone
        address = adapter.get("address" if channel == "mail" else "phone")
        require(address == expected, f"{channel} must use the shared evaluator identity")
        require(adapter.get("adapter") and adapter.get("account_ref"), f"Configure {channel} adapter and account")
        require(capabilities.issubset(adapter.get("capabilities", [])), f"Verify {channel} capabilities: {', '.join(sorted(capabilities))}")
        verified = adapter.get("verified_at")
        require(isinstance(verified, str), f"Record {channel} verification timestamp")
        timestamp = datetime.datetime.fromisoformat(verified.replace("Z", "+00:00"))
        require(timestamp.tzinfo and timestamp <= datetime.datetime.now(datetime.timezone.utc), f"Invalid {channel} verification timestamp")
    return profile


def lock_path(phone):
    root = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config")) / "retainer-eval" / "locks"
    digest = hashlib.sha256(phone.encode()).hexdigest()
    return root / (digest + ".lock")


def run():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["validate", "claim", "check", "release"])
    parser.add_argument("--profile", type=Path, required=True)
    parser.add_argument("--workspace")
    parser.add_argument("--run-id")
    parser.add_argument("--voice-probe", action="store_true", help="Claim a dedicated voice-only setup probe")
    args = parser.parse_args()
    os.umask(0o077)
    profile = read_profile(args.profile, args.voice_probe)
    if args.command == "validate":
        print("Voice probe configuration validated." if args.voice_probe else "Profile has the shared identity and required verification fields.")
        return
    require(args.workspace and args.run_id, "Provide --workspace and --run-id")
    lock = lock_path(profile["phone"])
    owner = {
        "workspace": args.workspace,
        "run_id": args.run_id,
        "email": profile.get("email"),
        "scope": "voice-probe" if args.voice_probe else "workspace-eval",
    }
    lock.parent.mkdir(parents=True, exist_ok=True)
    with lock.with_suffix(".guard").open("a") as guard:
        fcntl.flock(guard, fcntl.LOCK_EX)
        if args.command == "claim":
            require(not lock.exists(), "Identity already claimed. Inspect the existing claim and settle its work before recovery.")
            temporary = lock.with_suffix(".tmp")
            temporary.write_text(json.dumps({
                **owner, "claimed_at": datetime.datetime.now(datetime.timezone.utc).isoformat()
            }) + "\n")
            temporary.replace(lock)
            print("Identity claimed.")
            return
        require(lock.is_file(), "Identity is not claimed")
        stored = json.loads(lock.read_text())
        require(all(stored.get(key) == value for key, value in owner.items()), "Identity belongs to a different run or workspace")
        if args.command == "release":
            lock.unlink()
            print("Identity released.")
        else:
            print("Identity claim verified.")


if __name__ == "__main__":
    try:
        run()
    except (ValueError, OSError, KeyError, TypeError, AttributeError) as error:
        print(f"Identity check failed: {error}", file=sys.stderr)
        sys.exit(1)
