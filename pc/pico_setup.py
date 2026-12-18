"""pico_setup.py - copies the firmware in ../pico onto the Raspberry Pi Pico in one step.

Replaces the Thonny "Save as... Raspberry Pi Pico" routine. Uses mpremote, the official
MicroPython tool. The Pico must already run MicroPython (README, step 3).

    python pc/app.py --setup-pico           # from the start scripts:  start.bat --setup-pico
    the "Set up Pico" button on the dashboard does the same
"""
import logging
import subprocess
import sys
from pathlib import Path

from pico_link import find_ports

PICO_DIR = Path(__file__).resolve().parent.parent / "pico"
FILES = ["config.py", "sensors.py", "alerts.py", "wifi.py", "main.py"]     # main.py last: it starts on reset
OPTIONAL = ["wifi_settings.py"]   # made by the website for a Wi-Fi Pico; copied when it is in the pico folder
TIMEOUT_S = 90

log = logging.getLogger("pico_setup")


def _explain(output):
    """mpremote's error text -> what the user should do."""
    low = output.lower()
    if "access is denied" in low or "permissionerror" in low or "busy" in low or "in use" in low:
        return "The Pico's USB port is in use by another program (often Thonny). Close it and try again."
    if "could not enter raw repl" in low or "no device found" in low or "failed to access" in low:
        return ("The Pico did not answer. Unplug it, plug it back in and try again. If it is new, install "
                "MicroPython on it first (README, step 3).")
    if "no module named mpremote" in low:
        return "The mpremote package is missing. Run the start script once more to install it."
    return "Copying failed. Details: " + (output.strip().splitlines() or ["no output"])[-1]


def install(port=None):
    """Copy the firmware to the Pico and restart it. Returns {"ok", "message", "port", "log"}."""
    missing = [f for f in FILES if not (PICO_DIR / f).exists()]
    if missing:
        return {"ok": False, "port": None, "log": "",
                "message": "Firmware files are missing from {}: {}".format(PICO_DIR, ", ".join(missing))}
    if not port:
        picos = [p["device"] for p in find_ports() if p["is_pico"]]
        if not picos:
            return {"ok": False, "port": None, "log": "",
                    "message": ("No Raspberry Pi Pico with MicroPython found. Check the USB data cable. A brand-new "
                                "Pico needs MicroPython first: hold BOOTSEL while plugging it in and copy the "
                                "MicroPython .uf2 file onto the drive that appears (README, step 3).")}
        port = picos[0]
    elif port not in {p["device"] for p in find_ports()}:
        return {"ok": False, "port": port, "log": "",
                "message": "{} is not connected any more. Plug the Pico in and pick it from the port list.".format(port)}
    files = [f for f in OPTIONAL if (PICO_DIR / f).exists()] + FILES
    cmd = [sys.executable, "-m", "mpremote", "connect", port, "cp", *files, ":", "+", "reset"]
    log.info("installing firmware on %s: %s", port, " ".join(files))
    try:
        r = subprocess.run(cmd, cwd=PICO_DIR, capture_output=True, text=True, timeout=TIMEOUT_S)
    except subprocess.TimeoutExpired:
        return {"ok": False, "port": port, "log": "",
                "message": "The Pico stopped answering while copying. Unplug it, plug it back in and try again."}
    output = (r.stdout or "") + (r.stderr or "")
    if r.returncode != 0:
        log.warning("firmware install failed on %s: %s", port, output.strip())
        return {"ok": False, "port": port, "log": output, "message": _explain(output)}
    log.info("firmware installed on %s", port)
    return {"ok": True, "port": port, "log": output,
            "message": "Firmware installed on {}. The Pico is restarting.".format(port)}


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    res = install(sys.argv[1] if len(sys.argv) > 1 else None)
    print(res["message"])
    sys.exit(0 if res["ok"] else 1)
