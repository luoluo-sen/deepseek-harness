#!/usr/bin/env python3
"""Transform a legacy Antigravity plugin directory into a redacted import bundle."""
from __future__ import annotations

import argparse
import hashlib
import json
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

AUTH_MODES = {"keyring-single", "gemini-api-key", "external-worker"}
TERMINAL_STATUSES = {"completed", "failed", "canceled", "orphaned"}
RUN_STATUSES = TERMINAL_STATUSES | {"starting", "running", "canceling"}
SECRET_KEY = re.compile(
    r"^(access[_-]?token|refresh[_-]?token|id[_-]?token|oauth.*|api[_-]?key|"
    r"password|passwd|cookie|authorization|credential(value|secret)?|"
    r"proxyPassword|tokenFile)$",
    re.IGNORECASE,
)
CREDENTIAL_REF = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def read_json(path: Path, default: Any) -> Any:
    if not path.is_file():
        return default
    return json.loads(path.read_text(encoding="utf-8"))


def read_json_lines(path: Path) -> list[dict[str, Any]]:
    if not path.is_file():
        return []
    values: list[dict[str, Any]] = []
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip():
            continue
        value = json.loads(line)
        if not isinstance(value, dict):
            raise ValueError(f"{path}:{number}: expected JSON object")
        values.append(value)
    return values


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def sha256_tree(root: Path) -> str:
    digest = hashlib.sha256()
    for path in sorted(item for item in root.rglob("*") if item.is_file()):
        relative = path.relative_to(root).as_posix().encode("utf-8")
        digest.update(len(relative).to_bytes(8, "big"))
        digest.update(relative)
        with path.open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(chunk)
    return digest.hexdigest()


def scrub(value: Any, removed: list[str], path: str = "root") -> Any:
    if isinstance(value, list):
        return [scrub(item, removed, f"{path}[]") for item in value]
    if not isinstance(value, dict):
        return value
    output: dict[str, Any] = {}
    for key, item in value.items():
        if SECRET_KEY.match(str(key)):
            removed.append(f"{path}.{key}")
            continue
        output[str(key)] = scrub(item, removed, f"{path}.{key}")
    return output


def text(value: Any, default: str = "") -> str:
    return default if value is None else str(value)


def nonnegative(value: Any, default: int = 0) -> int:
    try:
        return max(0, int(value))
    except (TypeError, ValueError):
        return default


def normalize_status(value: Any) -> str:
    candidate = text(value, "failed").lower()
    return candidate if candidate in RUN_STATUSES else "failed"


def outcome_class(status: str, partial: bool) -> str:
    if status == "completed":
        return "success"
    if status == "failed":
        return "failed-with-output" if partial else "failed"
    return status if status in {"canceled", "orphaned"} else "pending"


def account_record(raw: dict[str, Any], generated_at: str, warnings: list[str]) -> dict[str, Any]:
    account_id = text(raw.get("id")).strip()
    label = text(raw.get("label") or raw.get("name") or account_id or "Legacy account").strip()
    account_id = account_id or hashlib.sha256(label.encode("utf-8")).hexdigest()[:16]
    mode = text(raw.get("authMode") or "keyring-single")
    credential_ref = text(raw.get("credentialRef")).strip()
    worker_ref = text(raw.get("workerRef")).strip()
    if mode not in AUTH_MODES:
        warnings.append(f"account {account_id}: unsupported auth mode mapped to keyring-single")
        mode = "keyring-single"
    if mode == "gemini-api-key" and not CREDENTIAL_REF.match(credential_ref):
        warnings.append(f"account {account_id}: invalid/missing credentialRef mapped to keyring-single")
        mode = "keyring-single"
    if mode == "external-worker" and not worker_ref:
        warnings.append(f"account {account_id}: missing workerRef mapped to keyring-single")
        mode = "keyring-single"
    if raw.get("homeDir"):
        warnings.append(f"account {account_id}: legacy homeDir omitted")
    if raw.get("env"):
        warnings.append(f"account {account_id}: legacy environment map omitted")
    record: dict[str, Any] = {
        "id": account_id,
        "label": label,
        "authMode": mode,
        "enabled": raw.get("enabled", True) is not False,
        "createdAt": text(raw.get("createdAt") or generated_at),
        "updatedAt": text(raw.get("updatedAt") or generated_at),
    }
    if mode == "gemini-api-key":
        record["credentialRef"] = credential_ref
    if mode == "external-worker":
        record["workerRef"] = worker_ref
    proxy_ref = text(raw.get("proxyRef") or raw.get("proxyProfileId")).strip()
    if proxy_ref:
        record["proxyRef"] = proxy_ref
    model = text(raw.get("defaultModel")).strip()
    if model:
        record["defaultModel"] = model
    effort = text(raw.get("defaultEffort")).lower()
    if effort in {"low", "medium", "high"}:
        record["defaultEffort"] = effort
    return record


def run_record(raw: dict[str, Any], generated_at: str, warnings: list[str]) -> dict[str, Any]:
    run_id = text(raw.get("id")).strip()
    if not run_id:
        raise ValueError("legacy run has no id")
    owner = text(raw.get("ownerSessionId")).strip()
    if not owner:
        owner = f"legacy-unowned:{run_id}"
        warnings.append(f"run {run_id}: missing ownerSessionId mapped to legacy owner")
    task_label = text(raw.get("taskLabel") or raw.get("label")).strip()[:240]
    task_hash = text(raw.get("taskHash")).strip().lower()
    if not re.fullmatch(r"[a-f0-9]{64}", task_hash):
        task_hash = hashlib.sha256(task_label.encode("utf-8")).hexdigest()
    status = normalize_status(raw.get("status"))
    preview = text(raw.get("responsePreview") or raw.get("response")).strip()[:4000]
    partial = bool(raw.get("partialOutputAvailable")) or bool(preview)
    started = text(raw.get("startedAt") or generated_at)
    ended = text(raw.get("endedAt") or raw.get("terminalAt")).strip()
    record: dict[str, Any] = {
        "id": run_id,
        "ownerSessionId": owner,
        "accountId": text(raw.get("accountId") or "default"),
        "taskLabel": task_label,
        "taskHash": task_hash,
        "cwd": text(raw.get("cwd") or "legacy-unavailable"),
        "status": status,
        "outcomeClass": outcome_class(status, partial),
        "eventSeq": 0,
        "toolStepCount": nonnegative(raw.get("toolStepCount")),
        "partialOutputAvailable": partial,
        "artifactIds": [],
        "terminalObservedByParent": bool(raw.get("terminalObservedByParent")),
        "startedAt": started,
        "updatedAt": text(raw.get("updatedAt") or ended or started),
    }
    if preview:
        record["responsePreview"] = preview
    error = text(raw.get("errorSummary") or raw.get("error")).strip()[:4000]
    if error:
        record["errorSummary"] = error
    if ended:
        record["endedAt"] = ended
    for field in ("conversationId", "jobId", "lastToolName"):
        value = text(raw.get(field)).strip()
        if value:
            record[field] = value
    return record


def artifact_records(run_id: str, raw: dict[str, Any], generated_at: str, warnings: list[str]) -> list[dict[str, Any]]:
    values = [text(item) for item in (raw.get("artifacts") or [])]
    values += [text(raw.get(field)) for field in ("outputPath", "partialArtifactPath")]
    records: list[dict[str, Any]] = []
    for value in dict.fromkeys(item for item in values if item):
        path = Path(value)
        if path.is_file():
            digest, size, status = sha256_file(path), path.stat().st_size, "verified"
        else:
            digest, size, status = hashlib.sha256(value.encode("utf-8")).hexdigest(), 0, "missing"
            warnings.append(f"run {run_id}: artifact reference is not currently readable: {value}")
        records.append({
            "id": hashlib.sha256(f"{run_id}\0{value}".encode("utf-8")).hexdigest()[:32],
            "runId": run_id,
            "path": value,
            "sha256": digest,
            "size": size,
            "status": status,
            "createdAt": generated_at,
            "updatedAt": generated_at,
        })
    return records


def checkpoint_event(run: dict[str, Any], seq: int, generated_at: str) -> dict[str, Any]:
    state_delta = {key: value for key, value in run.items() if key not in {"id", "eventSeq", "updatedAt"}}
    return {
        "id": f"{run['id']}:{seq:012d}",
        "runId": run["id"],
        "seq": seq,
        "time": run.get("updatedAt") or generated_at,
        "kind": "lifecycle",
        "type": "projection-checkpoint",
        "payload": {"legacyImport": True},
        "stateDelta": state_delta,
    }


def diagnostic_events(raw_events: list[dict[str, Any]], run_id: str, start_seq: int, generated_at: str, warnings: list[str]) -> list[dict[str, Any]]:
    events: list[dict[str, Any]] = []
    for raw in raw_events:
        source_kind = text(raw.get("kind") or raw.get("event") or "legacy-event")
        if source_kind in {"token_delta", "stdout_chunk"}:
            warnings.append(f"run {run_id}: raw {source_kind} event omitted")
            continue
        removed: list[str] = []
        cleaned = scrub({
            key: value for key, value in raw.items()
            if key not in {"runId", "seq", "time", "stateDelta", "status"}
        }, removed, f"run {run_id} event")
        if removed:
            warnings.append(f"run {run_id}: secret fields removed from legacy event")
        seq = start_seq + len(events)
        events.append({
            "id": f"{run_id}:{seq:012d}",
            "runId": run_id,
            "seq": seq,
            "time": text(raw.get("time") or generated_at),
            "kind": "diagnostic",
            "type": "legacy-event",
            "payload": {"sourceKind": source_kind, "data": cleaned},
            "stateDelta": {},
        })
    return events


def load_run(run_dir: Path, fallback: dict[str, Any], generated_at: str, warnings: list[str]) -> tuple[dict[str, Any], list[dict[str, Any]], list[dict[str, Any]]]:
    combined: dict[str, Any] = {}
    removed: list[str] = []
    for source in (fallback, read_json(run_dir / "meta.json", {}), read_json(run_dir / "final.json", {})):
        if isinstance(source, dict):
            combined.update(scrub(source, removed, f"run {run_dir.name}"))
    if removed:
        warnings.append(f"run {run_dir.name}: secret fields removed")
    combined.setdefault("id", run_dir.name)
    run = run_record(combined, generated_at, warnings)
    artifacts = artifact_records(run["id"], combined, generated_at, warnings)
    run["artifactIds"] = [item["id"] for item in artifacts]
    raw_events = read_json_lines(run_dir / "run-ledger.ndjson")
    if not raw_events:
        raw_events = read_json_lines(run_dir / "events.ndjson")
    events = [checkpoint_event(run, 1, generated_at)]
    events += diagnostic_events(raw_events, run["id"], 2, generated_at, warnings)
    run["eventSeq"] = len(events)
    run["updatedAt"] = events[-1]["time"]
    return run, events, artifacts


def transform(source: Path) -> dict[str, Any]:
    source = source.resolve()
    if not source.is_dir():
        raise FileNotFoundError(f"legacy source directory not found: {source}")
    generated_at = now_iso()
    warnings: list[str] = []
    raw_state = read_json(source / "state.json", {})
    if not isinstance(raw_state, dict):
        raise ValueError("legacy state.json is not an object")
    removed: list[str] = []
    state = scrub(raw_state, removed, "state")
    if removed:
        warnings.append("secret fields removed from legacy state")

    accounts = [
        account_record(item, generated_at, warnings)
        for item in state.get("accounts", [])
        if isinstance(item, dict)
    ]
    if not accounts:
        accounts = [{
            "id": "default",
            "label": "Default AGY keyring identity",
            "authMode": "keyring-single",
            "enabled": True,
            "createdAt": generated_at,
            "updatedAt": generated_at,
        }]
        warnings.append("no legacy account found; created keyring-single default")
    legacy_settings = state.get("settings") if isinstance(state.get("settings"), dict) else {}
    settings = {
        "id": "default",
        "schemaVersion": 1,
        "defaultAccountId": text(legacy_settings.get("defaultAccountId") or accounts[0]["id"]),
        "quotaMode": "disabled",
        "retentionDays": nonnegative(legacy_settings.get("retentionDays"), 30) or 30,
        "maxEventsPerRun": max(100, nonnegative(legacy_settings.get("maxEventMemory"), 2000) or 2000),
        "persistPrompts": False,
        "persistToolPayloads": False,
        "createdAt": generated_at,
        "updatedAt": generated_at,
    }

    recent = {
        text(item.get("id")): item
        for item in state.get("recentRuns", [])
        if isinstance(item, dict) and item.get("id")
    }
    runs: list[dict[str, Any]] = []
    events: list[dict[str, Any]] = []
    artifacts: list[dict[str, Any]] = []
    runs_root = source / "runs"
    if runs_root.is_dir():
        for run_dir in sorted(item for item in runs_root.iterdir() if item.is_dir()):
            run, run_events, refs = load_run(run_dir, recent.pop(run_dir.name, {}), generated_at, warnings)
            runs.append(run)
            events.extend(run_events)
            artifacts.extend(refs)
    for run_id, raw in sorted(recent.items()):
        clean = scrub(dict(raw), [], f"run {run_id}")
        clean.setdefault("id", run_id)
        run = run_record(clean, generated_at, warnings)
        refs = artifact_records(run_id, clean, generated_at, warnings)
        run["artifactIds"] = [item["id"] for item in refs]
        run_events = [checkpoint_event(run, 1, generated_at)]
        run["eventSeq"] = 1
        runs.append(run)
        events.extend(run_events)
        artifacts.extend(refs)

    return {
        "schemaVersion": 1,
        "generatedAt": generated_at,
        "sourceSha256": sha256_tree(source),
        "settings": settings,
        "accounts": accounts,
        "runs": runs,
        "runEvents": events,
        "agySessions": [],
        "artifacts": artifacts,
        "warnings": sorted(set(warnings)),
        "counts": {
            "accounts": len(accounts),
            "runs": len(runs),
            "runEvents": len(events),
            "artifacts": len(artifacts),
        },
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    bundle = transform(args.source)
    if args.dry_run:
        print(json.dumps({
            "sourceSha256": bundle["sourceSha256"],
            "counts": bundle["counts"],
            "warnings": bundle["warnings"],
        }, ensure_ascii=False, indent=2))
    else:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(bundle, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
