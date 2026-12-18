# wifi.py - optional Wi-Fi link to the AirWatch website (Pico W / Pico 2 W only)
#
# Sends every reading to the cloud (Supabase), where the website picks it up, runs the AI and
# writes the risk level back. The answer to each upload carries that risk level, so the LED and
# buzzer follow the website's AI just like they follow the PC over USB.
#
# Turned on by the file wifi_settings.py on the Pico, which the website makes for you
# (Monitor -> Wi-Fi -> Add a Wi-Fi Pico). Without that file, or on a Pico without Wi-Fi,
# this module does nothing and the USB link works as before.
import asyncio
import json
from time import ticks_diff, ticks_ms

import config

try:
    import wifi_settings as ws
except ImportError:
    ws = None

try:
    import network
except ImportError:          # plain Pico / Pico 2: no Wi-Fi chip
    network = None

try:
    import requests
except ImportError:
    try:
        import urequests as requests
    except ImportError:
        requests = None


def enabled():
    return bool(ws and network and requests and getattr(ws, "WIFI_SSID", "") and getattr(ws, "DEVICE_KEY", ""))


class Uplink:
    def __init__(self, report):
        self.report = report                 # report(dict): status line over USB, for Thonny / debugging
        self.wlan = None
        self.pending = None                  # newest reading not sent yet
        self.on_risk = None                  # set by main.py: on_risk(risk)
        self.url = config.CLOUD_URL.rstrip("/") + "/rest/v1/rpc/device_ingest"
        self.headers = {"apikey": config.CLOUD_KEY, "Authorization": "Bearer " + config.CLOUD_KEY,
                        "Content-Type": "application/json"}
        self.failures = 0

    def submit(self, reading):
        self.pending = reading

    async def connect(self):
        if self.wlan is None:
            self.wlan = network.WLAN(network.STA_IF)
            self.wlan.active(True)
            try:
                self.wlan.config(pm=0xa11140)  # no power saving: steadier link
            except Exception:
                pass
        if self.wlan.isconnected():
            return True
        self.report({"type": "wifi", "state": "connecting", "ssid": ws.WIFI_SSID})
        try:
            self.wlan.connect(ws.WIFI_SSID, getattr(ws, "WIFI_PASSWORD", ""))
        except OSError as e:
            self.report({"type": "wifi", "state": "error", "message": str(e)})
            return False
        started = ticks_ms()
        while ticks_diff(ticks_ms(), started) < config.WIFI_CONNECT_TIMEOUT_S * 1000:
            if self.wlan.isconnected():
                self.report({"type": "wifi", "state": "connected", "ip": self.wlan.ifconfig()[0]})
                return True
            await asyncio.sleep_ms(250)
        status = self.wlan.status()
        why = {-3: "wrong Wi-Fi password", -2: "Wi-Fi network not found", -1: "connection failed"}.get(status, "timed out")
        self.report({"type": "wifi", "state": "error", "message": why})
        try:
            self.wlan.disconnect()
        except Exception:
            pass
        return False

    def post(self, reading):
        """One upload (blocking, normally under a second). Returns the server's answer or None."""
        body = json.dumps({"p_key": ws.DEVICE_KEY, "p_reading": reading})
        r = None
        try:
            r = requests.post(self.url, data=body, headers=self.headers, timeout=config.CLOUD_TIMEOUT_S)
            if r.status_code != 200:
                self.report({"type": "wifi", "state": "error", "message": "server answered {}".format(r.status_code)})
                return None
            return r.json()
        except Exception as e:
            self.report({"type": "wifi", "state": "error", "message": "upload failed: {}".format(e)})
            return None
        finally:
            if r is not None:
                try:
                    r.close()
                except Exception:
                    pass

    async def run(self):
        while True:
            if not await self.connect():
                await asyncio.sleep(config.WIFI_RETRY_S)
                continue
            if self.pending is None:
                await asyncio.sleep_ms(100)
                continue
            reading, self.pending = self.pending, None
            answer = self.post(reading)
            if answer is None:
                self.failures += 1
                if self.failures >= 3 and self.wlan:   # reset the radio after repeated failures
                    try:
                        self.wlan.disconnect()
                    except Exception:
                        pass
                    self.failures = 0
                await asyncio.sleep(2)
                continue
            self.failures = 0
            if not answer.get("ok"):
                self.report({"type": "wifi", "state": "error", "message": answer.get("error", "rejected")})
                await asyncio.sleep(config.WIFI_RETRY_S)
                continue
            risk, age = answer.get("risk"), answer.get("risk_age_s")
            if self.on_risk and risk and age is not None and age < config.PC_SILENT_AFTER_S:
                self.on_risk(risk)
            await asyncio.sleep_ms(50)
