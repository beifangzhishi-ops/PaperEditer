"""Minimal isolated worker entry point, including startup error diagnostics."""
import os
from pathlib import Path
import sys
import traceback

sys.path.insert(0, str(Path(__file__).resolve().parent))
try:
    import replica_worker
    replica_worker.run()
except BaseException:
    try:
        (Path(os.environ["PAPEREDITER_USER_DIR"])/"worker-error.log").write_text(traceback.format_exc(), encoding="utf-8")
    except OSError:
        pass
    raise
