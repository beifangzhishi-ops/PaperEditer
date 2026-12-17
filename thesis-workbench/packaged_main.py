"""Windows desktop entry point for PaperEditer and its local service."""
import argparse
import ctypes
from local_runtime import launch, stop, start_desktop_service, run_service_host


def main():
    parser = argparse.ArgumentParser(prog="PaperEditer")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--start-service", metavar="SETTINGS", help=argparse.SUPPRESS)
    mode.add_argument("--serve", action="store_true", help=argparse.SUPPRESS)
    mode.add_argument("--public-replica", action="store_true", help=argparse.SUPPRESS)
    mode.add_argument("--background", action="store_true")
    mode.add_argument("--stop", action="store_true")
    args = parser.parse_args()
    if args.public_replica:
        import replica_worker
        return replica_worker.run()
    if args.start_service is not None:
        start_desktop_service(args.start_service)
        return 0
    if args.serve:
        return run_service_host()
    if args.stop:
        stop()
    else:
        launch(args.background)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        ctypes.windll.user32.MessageBoxW(None, str(exc), "PaperEditer", 0x10)
        raise SystemExit(1)
