from __future__ import annotations

import re
import secrets
from collections.abc import Mapping, Sequence
from pathlib import Path

_LOOPBACK_ORIGIN_RE = re.compile(r"http://(?:127\.0\.0\.1|localhost)(?::(\d{1,5}))?")
_GITHUB_PAGES_ORIGIN_RE = re.compile(
    r"https://[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\.github\.io"
)
_VMS_COMPANION_SUFFIXES = frozenset({".jpg", ".jpeg", ".opt", ".vms", ".vmu"})
_VMS_STEM_BOUNDARY_CHARS = frozenset({".", "_", "-"})


def generate_session_token() -> str:
    """Return a URL-safe 256-bit random session bearer token."""
    return secrets.token_urlsafe(32)


def verify_bearer_token(headers: Mapping[str, str], expected_token: str) -> bool:
    """Verify Authorization: Bearer <token> or X-SlideDrop-Token using constant-time comparison."""
    if not expected_token:
        return False

    expected_bytes = expected_token.encode("utf-8")
    candidates: list[str] = []

    for key, value in headers.items():
        lower_key = key.lower()
        if lower_key == "authorization":
            parts = value.split(None, 1)
            if len(parts) != 2 or parts[0].lower() != "bearer":
                return False
            token = parts[1].strip()
            if not token:
                return False
            candidates.append(token)
        elif lower_key == "x-slidedrop-token":
            token = value.strip()
            if not token:
                return False
            candidates.append(token)

    if not candidates:
        return False

    return all(
        secrets.compare_digest(candidate.encode("utf-8"), expected_bytes)
        for candidate in candidates
    )


def is_allowed_origin(origin: str | None, extra_origins: Sequence[str] = ()) -> bool:
    """Validate an Origin header against loopback, *.github.io, or exact extra origins."""
    if not origin or origin == "*":
        return False
    if any(ch.isspace() for ch in origin):
        return False

    loopback_match = _LOOPBACK_ORIGIN_RE.fullmatch(origin)
    if loopback_match is not None:
        port_str = loopback_match.group(1)
        if port_str is None:
            return True
        port = int(port_str)
        return 1 <= port <= 65535

    if _GITHUB_PAGES_ORIGIN_RE.fullmatch(origin) is not None:
        return True

    return any(bool(extra) and extra != "*" and origin == extra for extra in extra_origins)


class PathAllowlist:
    """Canonical Path.resolve()-based filesystem allowlist with exact single-file companions."""

    def __init__(self, roots: Sequence[Path]) -> None:
        self._roots: list[Path] = []
        self._allowed_dirs: list[Path] = []
        self._allowed_files: set[Path] = set()

        for raw_root in roots:
            resolved = Path(raw_root).resolve(strict=True)
            self._roots.append(resolved)
            if resolved.is_dir():
                self._allowed_dirs.append(resolved)
            elif resolved.is_file():
                self._allowed_files.add(resolved)
                self._add_single_file_companions(resolved)
            else:
                raise ValueError(f"Allowlist root must be a file or directory: {resolved}")

    @property
    def roots(self) -> tuple[Path, ...]:
        return tuple(self._roots)

    @property
    def allowed_dirs(self) -> tuple[Path, ...]:
        return tuple(self._allowed_dirs)

    @property
    def allowed_files(self) -> frozenset[Path]:
        return frozenset(self._allowed_files)

    def __len__(self) -> int:
        return len(self._roots)

    def _add_single_file_companions(self, file_path: Path) -> None:
        suffix = file_path.suffix.lower()
        stem = file_path.stem
        parent = file_path.parent

        if suffix == ".vsi":
            companion_dir = parent / f"_{stem}_"
            if (
                companion_dir.exists()
                and not companion_dir.is_symlink()
                and companion_dir.is_dir()
            ):
                resolved_dir = companion_dir.resolve(strict=True)
                if resolved_dir == parent / f"_{stem}_":
                    self._allowed_dirs.append(resolved_dir)
        elif suffix == ".mrxs":
            companion_dir = parent / stem
            if (
                companion_dir.exists()
                and not companion_dir.is_symlink()
                and companion_dir.is_dir()
            ):
                resolved_dir = companion_dir.resolve(strict=True)
                if resolved_dir == parent / stem:
                    self._allowed_dirs.append(resolved_dir)
        elif suffix in {".vms", ".vmu"}:
            for sibling in parent.iterdir():
                if sibling.is_symlink() or not sibling.is_file():
                    continue
                if sibling.suffix.lower() not in _VMS_COMPANION_SUFFIXES:
                    continue
                if not sibling.name.startswith(stem):
                    continue
                if (
                    len(sibling.name) > len(stem)
                    and sibling.name[len(stem)] not in _VMS_STEM_BOUNDARY_CHARS
                ):
                    continue
                resolved_sib = sibling.resolve(strict=True)
                if resolved_sib == parent / sibling.name:
                    self._allowed_files.add(resolved_sib)

    def is_allowed(self, path: Path | str) -> bool:
        try:
            raw_str = str(path)
            if "\x00" in raw_str:
                return False
            resolved = Path(path).resolve(strict=False)
        except (OSError, ValueError):
            return False

        if resolved in self._allowed_files:
            return True
        return any(resolved.is_relative_to(allowed_dir) for allowed_dir in self._allowed_dirs)

    def assert_allowed(self, path: Path | str) -> Path:
        raw_str = str(path)
        if "\x00" in raw_str:
            raise PermissionError("Path contains null byte")
        resolved = Path(path).resolve(strict=False)
        if resolved in self._allowed_files or any(
            resolved.is_relative_to(allowed_dir) for allowed_dir in self._allowed_dirs
        ):
            return resolved
        raise PermissionError(f"Path is outside allowed roots: {path}")
