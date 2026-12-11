"""
Bed dimmer: listens to the ESP32 over MQTT and holds the MacBook display dim.
Also exposes a localhost-only HTTP bridge so the task interface can start/end
Focus Mode without changing the ESP32 firmware.

Install/run:
    pip3 install paho-mqtt
    python3 bed_dimmer_focus.py

Focus bridge:
    POST http://127.0.0.1:8765/focus
    {"action": "start"}  -> arm radar-based bed-zone dimming
    {"action": "stop"}   -> disarm and restore brightness

The HTTP bridge binds only to localhost. Keep macOS automatic brightness off.
"""
import ctypes
import ctypes.util
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import paho.mqtt.client as mqtt

BROKER = "localhost"
PORT = 1883
TOPIC = "anne/bed/state"
# Focus mode arms the original radar-based bed-zone behavior.
# Starting focus does not dim immediately; the radar decides when to dim.
FOCUS_MODE_ENABLED = False
FOCUS_HTTP_HOST = "127.0.0.1"
FOCUS_HTTP_PORT = 8765

DIM_LEVEL = 0.0
FADE_SECONDS = 2
RESTORE_SECONDS = 2
CHECK_FADING = 0.03
CHECK_LOCKED = 0.3
CHECK_IDLE = 2.0

_ds = ctypes.CDLL("/System/Library/PrivateFrameworks/DisplayServices.framework/DisplayServices")
_cg = ctypes.CDLL(ctypes.util.find_library("CoreGraphics"))
_cg.CGMainDisplayID.restype = ctypes.c_uint32
_cg.CGGetActiveDisplayList.argtypes = [ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32), ctypes.POINTER(ctypes.c_uint32)]
_cg.CGDisplayIsBuiltin.argtypes = [ctypes.c_uint32]
_cg.CGDisplayIsBuiltin.restype = ctypes.c_bool
_ds.DisplayServicesGetBrightness.argtypes = [ctypes.c_uint32, ctypes.POINTER(ctypes.c_float)]
_ds.DisplayServicesSetBrightness.argtypes = [ctypes.c_uint32, ctypes.c_float]


def builtin_display():
    displays = (ctypes.c_uint32 * 16)()
    count = ctypes.c_uint32()
    _cg.CGGetActiveDisplayList(16, displays, ctypes.byref(count))
    for i in range(count.value):
        if _cg.CGDisplayIsBuiltin(displays[i]):
            return displays[i]
    return _cg.CGMainDisplayID()


def get_brightness():
    value = ctypes.c_float()
    _ds.DisplayServicesGetBrightness(builtin_display(), ctypes.byref(value))
    return value.value


def set_brightness(level):
    _ds.DisplayServicesSetBrightness(
        builtin_display(), ctypes.c_float(max(0.0, min(1.0, level)))
    )


mode = "idle"
saved_brightness = None
fade_start_time = 0.0
fade_start_level = 0.0
focus_override = False
last_bed_state = None
state_lock = threading.Lock()
wake = threading.Event()


def progress(seconds):
    return min((time.time() - fade_start_time) / seconds, 1.0)


def enter_locked():
    global mode, saved_brightness, fade_start_time, fade_start_level
    with state_lock:
        if mode == "idle":
            saved_brightness = get_brightness()
        fade_start_level = get_brightness()
        fade_start_time = time.time()
        mode = "locked"
    wake.set()


def begin_focus():
    global focus_override, last_bed_state
    focus_override = True
    # Arm the original bed-zone logic. Do not dim at the desk.
    # If the retained MQTT state already says in_bed, apply it immediately.
    if last_bed_state == "in_bed" and mode != "locked":
        enter_locked()
    print("Focus mode armed: radar bed-zone dimming enabled")


def end_focus():
    global focus_override, mode, fade_start_time, fade_start_level
    focus_override = False
    with state_lock:
        if mode == "locked":
            fade_start_level = get_brightness()
            fade_start_time = time.time()
            mode = "restoring"
    wake.set()
    print("Focus mode ended")


def on_connect(client, userdata, flags, reason_code, properties):
    print(f"MQTT connected ({reason_code}), listening on {TOPIC}")
    client.subscribe(TOPIC, qos=1)


def on_message(client, userdata, msg):
    global last_bed_state
    state = msg.payload.decode().strip()
    last_bed_state = state
    print(f"[{time.strftime('%H:%M:%S')}] state = {state}")
    # Focus mode is an arming switch for the original radar behavior.
    # The radar state, not the button press, decides whether to dim.
    if not focus_override:
        return
    if state == "in_bed" and mode != "locked":
        enter_locked()
    elif state in ("away", "offline") and mode == "locked":
        end_focus()


client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2)
client.on_connect = on_connect
client.on_message = on_message
client.connect_async(BROKER, PORT, keepalive=30)
client.loop_start()


class FocusHandler(BaseHTTPRequestHandler):
    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "http://localhost:8000")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
        self.end_headers()

    def do_POST(self):
        if self.path != "/focus":
            self.send_error(404)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length) or b"{}")
            action = body.get("action")
            if action == "start":
                begin_focus()
            elif action == "stop":
                end_focus()
            else:
                raise ValueError("action must be start or stop")
            payload = json.dumps({"ok": True, "focus": action == "start"}).encode()
            self.send_response(200)
        except Exception as error:
            payload = json.dumps({"ok": False, "error": str(error)}).encode()
            self.send_response(400)
        self.send_header("Access-Control-Allow-Origin", "http://localhost:8000")
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, fmt, *args):
        print("Focus HTTP:", fmt % args)


http_server = ThreadingHTTPServer((FOCUS_HTTP_HOST, FOCUS_HTTP_PORT), FocusHandler)
threading.Thread(target=http_server.serve_forever, daemon=True).start()
print(f"Focus bridge listening on http://{FOCUS_HTTP_HOST}:{FOCUS_HTTP_PORT}/focus")

try:
    while True:
        with state_lock:
            if mode == "locked":
                p = progress(FADE_SECONDS)
                ceiling = fade_start_level + (DIM_LEVEL - fade_start_level) * p
                if get_brightness() > ceiling + 0.005:
                    set_brightness(ceiling)
                pause = CHECK_FADING if p < 1.0 else CHECK_LOCKED
            elif mode == "restoring":
                p = progress(RESTORE_SECONDS)
                target = saved_brightness if saved_brightness is not None else 0.5
                set_brightness(fade_start_level + (target - fade_start_level) * p)
                if p >= 1.0:
                    mode = "idle"
                pause = CHECK_FADING
            else:
                pause = CHECK_IDLE
        wake.wait(pause)
        wake.clear()
except KeyboardInterrupt:
    if mode != "idle" and saved_brightness is not None:
        set_brightness(saved_brightness)
    http_server.shutdown()
    client.loop_stop()
