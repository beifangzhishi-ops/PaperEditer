# PyInstaller onedir build with a shared runtime for the GUI and private LaTeX worker.
import os
import sys
from importlib.metadata import distribution
from pathlib import Path

root = Path(SPECPATH)
vendor = Path(os.environ.get("PAPEREDITER_VENDOR_DIR", str(root / "node_modules"))).resolve()
resources = [(str(root / name), ".") for name in (
    "index.html", "app.js", "visual.js", "table.js", "review.js", "style.css", "visual.css",
    "manifest.webmanifest", "app-icon-192.png", "app-icon-512.png", "example.json")]
resources.append((str(root / "example-data"), "example-data"))
for template in ("article", "sjtu-doctor"):
    for name in ("mapping.json", "main.tex"):
        resources.append((str(root / "latex_templates" / template / name), "latex_templates/" + template))
resources.append((str(root / "latex_templates" / "README.md"), "latex_templates"))
resources.append((str(root / "latex_templates" / "figure-layout.tex"), "latex_templates"))
resources.append((str(root.parent / "LICENSE"), "licenses/PaperEditer"))
python_license = Path(sys.base_prefix) / "LICENSE.txt"
if python_license.is_file():
    resources.append((str(python_license), "licenses/Python"))
for project in ("Pillow", "PyInstaller", "cryptography", "cffi", "pycparser"):
    dist = distribution(project)
    for item in dist.files or ():
        if item.name.upper().startswith(("LICENSE", "COPYING")) and dist.locate_file(item).is_file():
            resources.append((str(dist.locate_file(item)), "licenses/" + project + "/" + str(item.parent).replace("\\", "/")))

for package in ("diff", "dompurify", "katex", "marked", "mathlive"):
    if not (vendor / package / "package.json").is_file():
        raise RuntimeError("Missing frontend dependency: " + package)
    resources.append((str(vendor / package), "node_modules/" + package))

app = Analysis([str(root / "packaged_main.py")], pathex=[str(root)],
               datas=resources, hiddenimports=["server", "PIL.Image"])
worker = Analysis([str(root / "latex_provider.py")], pathex=[str(root)],
                  datas=[], hiddenimports=["PIL.Image"])
app_pyz = PYZ(app.pure)
worker_pyz = PYZ(worker.pure)
gui = EXE(app_pyz, app.scripts, [], exclude_binaries=True, name="PaperEditer",
          console=False, upx=False)
console = EXE(worker_pyz, worker.scripts, [], exclude_binaries=True, name="PaperEditer-LaTeX-Worker",
              console=True, upx=False)
coll = COLLECT(gui, console, app.binaries, worker.binaries, app.datas, worker.datas,
               strip=False, upx=False, name="PaperEditer")
