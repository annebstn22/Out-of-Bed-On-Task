# Out-of-Bed-On-Task
Anne Bastien 06091407 Fall 2026 Sensing &amp; IoT


A sensing and task-timing system using two ESP32 boards, an LD2410C radar, a PN532 NFC reader, Supabase, Toggl Track, and a local macOS focus bridge.

## System architecture

### Radar path

```text
LD2410C -> UART -> radar ESP32 -> Wi-Fi/HTTPS -> Supabase
```

The radar ESP32 records presence, movement, distance, energy, and timestamps. It also publishes bed-zone state over MQTT:

```text
radar ESP32 -> MQTT -> Mosquitto on Mac -> bed_dimmer_focus.py -> Mac display brightness
```

### NFC and task path

```text
NFC tag -> PN532 -> NFC ESP32 -> Wi-Fi/HTTPS -> Supabase Edge Function -> Toggl Track API
```

The NFC reader sends a tag UID to Supabase. Supabase identifies the assigned task and starts or stops a Toggl time entry. Toggl credentials remain server-side in Supabase.

### Interface path

```text
nfc-toggl-interface.html -> Supabase
```

The interface manages tasks, categories, NFC tags, assignments, scheduled times, expected durations, statuses, and Toggl synchronisation.

## Repository
The filenames are descriptive because this repository is an archive and reference copy. When deploying an Edge Function through the Supabase Dashboard, paste the contents of the matching `.ts` file into the function with its deployed name.

## Hardware

### Radar ESP32

```text
LD2410C TX -> ESP32 GPIO 16
LD2410C RX -> ESP32 GPIO 17
BOOT button -> GPIO 0
```

Use either `radar-before-actuation.ino` or `radar-after-actuation.ino`, depending on the experiment.

### NFC ESP32

```text
PN532 SDA -> ESP32 GPIO 21
PN532 SCL -> ESP32 GPIO 22
PN532 IRQ -> ESP32 GPIO 4
PN532 RESET -> ESP32 GPIO 5
PN532 GND -> ESP32 GND
```

Set the PN532 module to I²C mode. 

## Arduino setup

Open the required `.ino` file in Arduino IDE, select the correct ESP32 board and port, and upload it to the appropriate ESP32.

The NFC firmware requires local Wi-Fi and device-token values. The radar firmware requires its local Wi-Fi and Supabase values. Replace placeholders locally before uploading.

## Supabase setup

The SQL files document the database setup and migrations. They have already been applied to the working project. Do not run them again on that project unless you have checked that a migration is safe to rerun.

For a new project, apply them in this order:

1. `nfc_toggl_schema.sql`
2. `nfc_task_model_migration.sql`
3. `nfc_toggl_reconciliation_migration.sql`
4. `nfc_tag_scan_registration_migration.sql`
5. `nfc_task_delete_migration.sql`

Deploy the Edge Functions using these names:

| Repository file | Supabase function name |
|---|---|
| `process-nfc-event.ts` | `process-nfc-event` |
| `register-nfc-device.ts` | `register-nfc-device` |
| `sync-toggl-category-task.ts` | `sync-toggl-category-task` |
| `sync-toggl-time-sessions.ts` | `sync-toggl-time-sessions` |
| `test-toggl-connection.ts` | `test-toggl-connection` |

Store the Toggl API token in Supabase Secrets as:

```text
TOGGL_API_TOKEN
```

The temporary `set-auth-password-once` function is not part of the working system and should not be deployed again.

## Running the macOS focus bridge

The Python file is kept in an existing `Bed_Detection` folder on the Mac. 

Activate the existing virtual environment and install the dependency if needed:

```bash
cd /path/to/Bed_Detection
source venv/bin/activate
pip install paho-mqtt
```

Run the bridge:

```bash
python bed_dimmer_focus.py
```

Use `bed_dimmer_focus.py`

The bridge listens locally at:

```text
http://127.0.0.1:8765/focus
http://127.0.0.1:8765/status
```

Mosquitto must be running on the Mac. The MQTT topic is:

```text
anne/bed/state
```

The interface's **Start focus session** button arms the radar-based behaviour. It does not dim immediately. The display dims only when the radar reports that the bed zone is occupied.

## Running the web interface

The interface is a single HTML file. Serve it over HTTP because Supabase Auth callbacks do not work reliably from a `file://` URL.

From the folder containing `nfc-toggl-interface.html`, run:

```bash
python3 -m http.server 8000
```

Open:

```text
http://localhost:8000/nfc-toggl-interface.html
```

Sign in using the Supabase Auth account. Use the Supabase project URL and publishable/anon key in the interface. Never use the service-role key.

## Refresh versus Sync Toggl

### Refresh

```text
Supabase -> interface
```

Refresh reloads tasks, tags, assignments, sessions, and statuses from Supabase. It does not call Toggl and does not use Toggl API quota.

### Individual task Sync

```text
Toggl -> Supabase -> interface
```

Use the sync button on an individual task only when its Toggl timing has changed or its local session is stale. A task with several sessions may use one Toggl API request per session. Avoid broad repeated syncs because the Toggl free plan has a limited API quota.

## Task and timer behaviour

Task status and timer/session status are separate:

- `planned`: task has not started.
- `in_progress`: work has started, but the task is not marked done.
- `completed`: the user clicked the check mark.
- `cancelled`: the user confirmed cancellation.

Stopping a Toggl session does not automatically complete the task. A task can contain several sessions, which supports breaks and Pomodoro-style work.
