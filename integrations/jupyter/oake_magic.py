"""
OAKe Python & Jupyter integration (zero external dependencies — Python stdlib only).

Works in JupyterLab, Jupyter Notebook, VS Code Notebooks, Google Colab, and
standalone Python scripts for scientists, data scientists, and university researchers.

Usage inside Jupyter / Colab:
    %load_ext oake_magic
    %oake hash experiment.ipynb --canon ipynb-cells/v1
    %oake capture experiment.ipynb
    %oake verify .oake/proofs/<entry_id>.oake.zip --file experiment.ipynb
"""
from __future__ import annotations

import hashlib
import json
import os
import shlex
import shutil
import subprocess
import zipfile
from pathlib import Path
from typing import Any

CANONICALIZATION_METHODS = ("raw-bytes/v1", "text-normalized/v1", "ipynb-cells/v1")
MAX_ZIP_ENTRIES = 64
MAX_ENTRY_BYTES = 8 * 1024 * 1024
MAX_TOTAL_BYTES = 24 * 1024 * 1024


def canonicalize_and_hash(file_path: str | os.PathLike[str], canon: str = "raw-bytes/v1") -> str:
    """Computes the exact OAKe SHA-256 artifact hash matching oake-core."""
    raw = Path(file_path).read_bytes()

    if canon == "raw-bytes/v1":
        return f"sha256:{hashlib.sha256(raw).hexdigest()}"

    if canon == "text-normalized/v1":
        text = raw.decode("utf-8")
        # Normalize CRLF and bare CR to LF, strip trailing spaces/tabs per line
        text = text.replace("\r\n", "\n").replace("\r", "\n")
        normalized = "\n".join(line.rstrip(" \t") for line in text.split("\n"))
        return f"sha256:{hashlib.sha256(normalized.encode('utf-8')).hexdigest()}"

    if canon == "ipynb-cells/v1":
        parsed = json.loads(raw.decode("utf-8"))
        cells = parsed.get("cells") if isinstance(parsed, dict) else []
        if not isinstance(cells, list):
            cells = []
        digests: list[bytes] = []
        for cell in cells:
            if not isinstance(cell, dict):
                cell = {}
            cell_type = cell.get("cell_type") if isinstance(cell.get("cell_type"), str) else "unknown"
            source = cell.get("source")
            if isinstance(source, list):
                source_text = "".join(str(part) for part in source)
            elif isinstance(source, str):
                source_text = source
            else:
                source_text = ""
            digests.append(hashlib.sha256(f"{cell_type}\n{source_text}".encode("utf-8")).digest())
        return f"sha256:{hashlib.sha256(b''.join(digests)).hexdigest()}"

    raise ValueError(f"Unsupported canonicalization method: {canon!r}. Allowed: {CANONICALIZATION_METHODS}")


def inspect_bundle(bundle_path: str | os.PathLike[str]) -> dict[str, Any]:
    """Safely inspects a .oake.zip proof bundle using only Python stdlib."""
    with zipfile.ZipFile(bundle_path, "r") as zf:
        infos = zf.infolist()
        if len(infos) > MAX_ZIP_ENTRIES:
            raise ValueError("Proof bundle has too many files")
        total = 0
        files: dict[str, bytes] = {}
        for info in infos:
            name = info.filename.replace("\\", "/").lstrip("/")
            if not name or "\x00" in name or any(seg in (".", "..") for seg in name.split("/")):
                raise ValueError(f"Unsafe ZIP entry name: {info.filename!r}")
            if info.file_size > MAX_ENTRY_BYTES or total + info.file_size > MAX_TOTAL_BYTES:
                raise ValueError("Proof bundle exceeds safe size limits")
            data = zf.read(info)
            if len(data) > MAX_ENTRY_BYTES or total + len(data) > MAX_TOTAL_BYTES:
                raise ValueError("Proof bundle exceeds safe size limits")
            total += len(data)
            files[name] = data

    entry_raw = files.get("entry.json")
    if entry_raw is None:
        raise ValueError("Invalid proof bundle: missing entry.json")
    entry = json.loads(entry_raw.decode("utf-8"))
    tsr_files = sorted(k for k in files if k.startswith("rfc3161/") and k.endswith(".tsr"))
    return {
        "entry_id": entry.get("entry_id"),
        "artifact_hash": entry.get("artifact_hash"),
        "canonicalization": entry.get("canonicalization"),
        "user_pubkey": entry.get("user_pubkey"),
        "client_ts": entry.get("client_ts"),
        "stamp": entry.get("stamp"),
        "has_ots": "proof.ots" in files,
        "rfc3161_tokens": tsr_files,
        "has_verify_md": "VERIFY.md" in files,
    }


def _find_oake_command() -> list[str]:
    env_bin = os.environ.get("OAKE_BIN")
    if env_bin and Path(env_bin).is_file():
        return [env_bin]
    oake_bin = shutil.which("oake")
    if oake_bin:
        return [oake_bin]
    repo_root = Path(__file__).resolve().parents[2]
    ext = ".exe" if os.name == "nt" else ""
    for profile in ("release", "debug"):
        candidate = repo_root / "target" / profile / f"oake{ext}"
        if candidate.is_file():
            return [str(candidate)]
    raise FileNotFoundError(
        "OAKe CLI not found. Build with `cargo build --release -p oake-cli` or place `oake` on PATH."
    )


def run_oake(args: list[str], cwd: str | os.PathLike[str] | None = None) -> subprocess.CompletedProcess[str]:
    """Runs the OAKe CLI safely without invoking a shell."""
    cmd = [*_find_oake_command(), *args]
    return subprocess.run(cmd, cwd=str(cwd) if cwd else None, text=True, capture_output=True, check=False)


def capture(
    target: str | os.PathLike[str],
    *,
    canon: str | None = None,
    offline: bool = False,
    project_dir: str | os.PathLike[str] | None = None,
) -> subprocess.CompletedProcess[str]:
    """Captures a provenance proof for a notebook, dataset, or script."""
    args = ["capture", str(target), "--source", "jupyter"]
    if canon:
        args.extend(["--canon", canon])
    if offline:
        args.append("--offline")
    if project_dir:
        args.extend(["--dir", str(project_dir)])
    return run_oake(args, cwd=project_dir)


def verify(
    bundle_path: str | os.PathLike[str],
    *,
    original_file: str | os.PathLike[str] | None = None,
    canon: str | None = None,
) -> dict[str, Any]:
    """Verifies a .oake.zip proof bundle offline and returns parsed JSON results."""
    args = ["verify", str(bundle_path), "--offline", "--json"]
    if original_file:
        args.extend(["--file", str(original_file)])
    if canon:
        args.extend(["--canon", canon])
    proc = run_oake(args)
    if proc.stdout.strip():
        return json.loads(proc.stdout)
    raise RuntimeError(proc.stderr.strip() or f"oake verify failed with exit code {proc.returncode}")


def load_ipython_extension(ipython: Any) -> None:
    """Registers the `%oake` IPython line magic in JupyterLab / Colab."""

    def oake_magic(line: str) -> Any:
        tokens = shlex.split(line)
        if not tokens:
            print("Usage: %oake hash <file> [--canon ...] | capture <file> [--offline] | verify <bundle> [--file ...] | status")
            return None
        cmd = tokens[0]
        if cmd == "hash" and len(tokens) >= 2:
            canon = "raw-bytes/v1"
            if "--canon" in tokens:
                idx = tokens.index("--canon")
                canon = tokens[idx + 1]
            digest = canonicalize_and_hash(tokens[1], canon)
            print(f"{digest}  ({canon})")
            return digest
        if cmd == "inspect" and len(tokens) >= 2:
            info = inspect_bundle(tokens[1])
            print(json.dumps(info, indent=2))
            return info
        proc = run_oake(tokens)
        if proc.stdout:
            print(proc.stdout.rstrip())
        if proc.stderr:
            print(proc.stderr.rstrip())
        return proc.returncode

    ipython.register_magic_function(oake_magic, magic_kind="line", magic_name="oake")
