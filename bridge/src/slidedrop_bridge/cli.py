from __future__ import annotations

import argparse
import sys
import webbrowser
from collections.abc import Sequence
from pathlib import Path

import uvicorn

from slidedrop_bridge import __version__
from slidedrop_bridge.demo import ensure_demo_datasets
from slidedrop_bridge.security import PathAllowlist, generate_session_token
from slidedrop_bridge.server import create_app

_LOOPBACK_HOST = "127.0.0.1"


def _default_demo_dir() -> Path:
    return Path.home() / ".cache" / "slidedrop-bridge" / "demo"


def _default_ui_dir() -> Path | None:
    candidate = Path(__file__).resolve().parents[3] / "dist"
    return candidate if candidate.is_dir() else None


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="slidedrop-bridge",
        description="SlideDrop loopback companion bridge for whole-slide imaging and spatial omics.",
    )
    parser.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    subparsers = parser.add_subparsers(dest="command", required=True)

    serve = subparsers.add_parser("serve", help="Start the loopback-only HTTP bridge server.")
    serve.add_argument("paths", nargs="*", help="Slide files or directories to expose.")
    serve.add_argument("--port", type=int, default=8765, help="Loopback TCP port (default: 8765).")
    serve.add_argument(
        "--host",
        default=_LOOPBACK_HOST,
        help="Bind host; strictly restricted to 127.0.0.1.",
    )
    serve.add_argument("--token", default=None, help="Explicit bearer session token.")
    serve.add_argument("--demo", action="store_true", help="Generate and serve demo datasets.")
    serve.add_argument(
        "--demo-dir",
        type=Path,
        default=None,
        help="Target directory for generated demo datasets.",
    )
    serve.add_argument(
        "--serve-ui",
        action="store_true",
        help="Serve static SlideDrop UI with COOP/COEP headers.",
    )
    serve.add_argument("--ui-dir", type=Path, default=None, help="Path to built SlideDrop dist/ directory.")
    serve.add_argument("--open", action="store_true", help="Open the viewer URL in the default browser (requires --serve-ui).")
    serve.add_argument(
        "--allow-origin",
        action="append",
        default=[],
        help="Additional exact Origin allowed by CORS (repeatable).",
    )
    return parser


def _print_banner(
    *,
    port: int,
    token: str,
    dataset_count: int,
    capabilities: dict[str, object],
    ui_dir: Path | None,
) -> None:
    url = f"http://{_LOOPBACK_HOST}:{port}"
    print(f"SlideDrop Bridge v{__version__}")
    print(f"  Listening : {url} (loopback only)")
    print(f"  Token     : {token}")
    print(f"  Datasets  : {dataset_count}")
    if ui_dir is not None:
        print(f"  UI Dir    : {ui_dir}")
        print(f"  Open URL  : {url}/#bridge=1&token={token}")
    if capabilities:
        parts = []
        for name, cap in sorted(capabilities.items()):
            available = getattr(cap, "available", False)
            backend = getattr(cap, "backend", None)
            parts.append(f"{name}={'ok' if available else 'missing'}" + (f"({backend})" if backend else ""))
        print(f"  Readers   : {', '.join(parts)}")


def _cmd_serve(args: argparse.Namespace) -> int:
    if args.host != _LOOPBACK_HOST:
        print(
            "Security error: SlideDrop bridge is strictly loopback-only "
            f"(--host must be {_LOOPBACK_HOST}, got {args.host!r}).",
            file=sys.stderr,
        )
        return 2

    if not (1 <= args.port <= 65535):
        print(f"Invalid port: {args.port} (must be 1..65535).", file=sys.stderr)
        return 2

    if args.open and not args.serve_ui:
        print(
            "Error: --open requires --serve-ui so SlideDrop loads and immediately "
            "scrubs #bridge=1&token=... from browser history.",
            file=sys.stderr,
        )
        return 2

    raw_roots: list[Path] = [Path(p) for p in args.paths]
    if args.demo:
        demo_dir = args.demo_dir if args.demo_dir is not None else _default_demo_dir()
        raw_roots.append(ensure_demo_datasets(demo_dir))

    if not raw_roots:
        print("Error: provide at least one slide path/directory or pass --demo.", file=sys.stderr)
        return 2

    try:
        allowlist = PathAllowlist(raw_roots)
    except (OSError, ValueError) as exc:
        print(f"Error validating paths: {exc}", file=sys.stderr)
        return 2

    # Lazy imports so server/spatial/demo stay decoupled from optional discovery/reader modules.
    from slidedrop_bridge.discovery import discover_local_datasets
    from slidedrop_bridge.readers.registry import (
        open_slide_reader,
        probe_reader_capabilities,
    )

    capabilities = probe_reader_capabilities()
    datasets = discover_local_datasets(allowlist, capabilities=capabilities)
    token = args.token if args.token else generate_session_token()

    ui_dir: Path | None = None
    if args.serve_ui:
        ui_dir = args.ui_dir.resolve(strict=False) if args.ui_dir is not None else _default_ui_dir()
        if ui_dir is None or not ui_dir.is_dir():
            print(
                "Error: --serve-ui requested, but no built dist/ directory was found. "
                "Build the frontend or pass --ui-dir.",
                file=sys.stderr,
            )
            return 2

    app = create_app(
        datasets=datasets,
        token=token,
        allowed_origins=args.allow_origin,
        ui_dir=ui_dir,
        reader_opener=lambda ds: open_slide_reader(ds, allowlist=allowlist),
        capabilities=capabilities,
        allowed_roots_count=len(allowlist),
    )

    _print_banner(
        port=args.port,
        token=token,
        dataset_count=len(datasets),
        capabilities=capabilities,
        ui_dir=ui_dir,
    )

    if args.open:
        webbrowser.open(f"http://{_LOOPBACK_HOST}:{args.port}/#bridge=1&token={token}")

    uvicorn.run(app, host=_LOOPBACK_HOST, port=args.port, log_level="info")
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)
    if args.command == "serve":
        return _cmd_serve(args)
    parser.error(f"Unknown command: {args.command}")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
