"""Push to every device when app_release.json changes in a way they must see.

New release (versionCode went up, or FORCE=true):
1. Wait until Cloudflare serves app_release.json with that versionCode.
2. Download every APK from its first source and from its GitHub `url`, and
   check each is the exact size app_release.json gives.
3. Send one message to the FCM topic. The app treats it as "check now" and
   reads app_release.json itself.

Maintenance switched on, off, or its message/date edited (admin panel):
1. Wait until Cloudflare serves the new maintenance state.
2. Send "check now" so open apps stop (or come back) at once. Coming back
   also shows a notification when the commit message has [notify].
"""

import json
import os
import subprocess
import sys
import time

import requests
from google.auth.transport.requests import Request
from google.oauth2 import service_account

SITE = os.environ["SITE"].rstrip("/")
TOPIC = os.environ.get("FCM_TOPIC", "app-updates")
FORCE = os.environ.get("FORCE", "false").lower() == "true"
DEADLINE = time.time() + 15 * 60
SUMMARY = os.environ.get("GITHUB_STEP_SUMMARY")


def log(line):
    print(line, flush=True)
    if SUMMARY:
        with open(SUMMARY, "a", encoding="utf-8") as f:
            f.write(line + "\n\n")


def previous_config():
    try:
        old = subprocess.run(
            ["git", "show", "HEAD~1:app_release.json"],
            capture_output=True, check=True, text=True, encoding="utf-8",
        ).stdout
        return json.loads(old)
    except Exception:
        return {}


def commit_message():
    try:
        return subprocess.run(
            ["git", "log", "-1", "--format=%B"],
            capture_output=True, check=True, text=True, encoding="utf-8",
        ).stdout
    except Exception:
        return ""


def maintenance_state(cfg):
    on = bool(cfg.get("maintenance"))
    if not on:
        return (False,)
    return (True, cfg.get("maintenanceMessage") or "", cfg.get("maintenanceUntil") or "")


def wait_for_config(what, matches):
    while time.time() < DEADLINE:
        try:
            r = requests.get(
                f"{SITE}/app_release.json",
                params={"t": int(time.time())},
                headers={"Cache-Control": "no-cache"},
                timeout=20,
            )
            if r.ok and matches(r.json()):
                log(f"Cloudflare serves {what}.")
                return
            log(f"Cloudflare not updated yet (HTTP {r.status_code}); waiting.")
        except Exception as e:
            log(f"Cloudflare check failed ({e}); waiting.")
        time.sleep(10)
    sys.exit(f"Cloudflare never served {what}; no push sent.")


def downloaded_size(url):
    with requests.get(url, stream=True, timeout=60) as r:
        if r.status_code != 200:
            return None, r.status_code
        size = sum(len(chunk) for chunk in r.iter_content(1 << 16))
        return size, 200


def wait_for_apk(url, expected):
    while time.time() < DEADLINE:
        try:
            size, status = downloaded_size(url)
            if size == expected:
                log(f"OK {url} ({size} bytes)")
                return
            log(f"Not ready: {url} (HTTP {status}, {size} of {expected} bytes)")
        except Exception as e:
            log(f"Not ready: {url} ({e})")
        time.sleep(15)
    sys.exit(f"{url} never matched {expected} bytes; no push sent.")


def fcm_send(message):
    raw = os.environ.get("FIREBASE_SERVICE_ACCOUNT", "").strip()
    if not raw:
        sys.exit(
            "Secret FIREBASE_SERVICE_ACCOUNT is missing: add the Firebase "
            "service-account JSON under Settings > Secrets and variables > Actions."
        )
    info = json.loads(raw)
    creds = service_account.Credentials.from_service_account_info(
        info, scopes=["https://www.googleapis.com/auth/firebase.messaging"]
    )
    creds.refresh(Request())
    r = requests.post(
        f"https://fcm.googleapis.com/v1/projects/{info['project_id']}/messages:send",
        headers={"Authorization": f"Bearer {creds.token}"},
        json={"message": {"topic": TOPIC, **message}},
        timeout=30,
    )
    if not r.ok:
        sys.exit(f"FCM refused the push: HTTP {r.status_code} {r.text}")
    log(f"Push sent to topic '{TOPIC}': {r.json().get('name')}")


def send_maintenance_push(on, notify):
    if on:
        # Data only: open apps switch to the maintenance screen, nobody gets
        # a notification about it.
        message = {
            "data": {"type": "app_update", "reason": "maintenance"},
            "android": {"priority": "HIGH", "ttl": "3600s"},
        }
    else:
        message = {"data": {"type": "app_update", "reason": "maintenance_off"}}
        message["android"] = {"priority": "HIGH", "ttl": "3600s"}
        if notify:
            message["notification"] = {
                "title": "عادت استراحة للعمل ✅",
                "body": "انتهت الصيانة. افتح التطبيق وتابع المشاهدة.",
            }
            message["android"].update(
                {"collapse_key": "maintenance", "notification": {"tag": "maintenance"}}
            )
    fcm_send(message)


def send_push(cfg):
    name = cfg.get("versionName") or str(cfg["versionCode"])
    required = bool(cfg.get("required"))
    fcm_send(
        {
            "notification": {
                "title": "تحديث جديد لاستراحة",
                "body": (
                    f"الإصدار {name} جاهز. حدّث التطبيق لمتابعة الاستخدام."
                    if required
                    else f"الإصدار {name} جاهز للتحميل."
                ),
            },
            # FCM data values must be strings.
            "data": {
                "type": "app_update",
                "versionCode": str(cfg["versionCode"]),
                "versionName": name,
                "required": "true" if required else "false",
            },
            "android": {
                "priority": "HIGH",
                "ttl": "604800s",
                "collapse_key": "app-update",
                "notification": {"tag": "app-update"},
            },
        }
    )


def main():
    with open("app_release.json", encoding="utf-8") as f:
        cfg = json.load(f)
    code = int(cfg["versionCode"])
    prev = previous_config()
    before = int(prev.get("versionCode", 0) or 0)
    state = maintenance_state(cfg)
    maintenance_changed = state != maintenance_state(prev)
    new_release = code > before or FORCE

    if maintenance_changed and (state[0] or not new_release):
        log(f"Maintenance {'on' if state[0] else 'off'}.")
        wait_for_config(
            "the new maintenance state",
            lambda c: maintenance_state(c) == state and int(c.get("versionCode", 0)) == code,
        )
        send_maintenance_push(state[0], "[notify]" in commit_message())
        return
    if state[0]:
        log("Maintenance is on; no update push.")
        return
    if not new_release:
        log(f"versionCode {code} did not go up (was {before}); no push.")
        return
    log(f"New release: versionCode {before} -> {code} ({cfg.get('versionName')}).")

    wait_for_config(f"versionCode {code}", lambda c: int(c.get("versionCode", 0)) == code)
    checked = set()
    for abi, apk in (cfg.get("apks") or {}).items():
        expected = int(apk["size"])
        urls = [(apk.get("sources") or [None])[0], apk.get("url")]
        for url in filter(None, urls):
            if url not in checked:
                checked.add(url)
                wait_for_apk(url, expected)
    if cfg.get("apkUrl") and cfg.get("apkSize") and cfg["apkUrl"] not in checked:
        wait_for_apk(cfg["apkUrl"], int(cfg["apkSize"]))

    send_push(cfg)


if __name__ == "__main__":
    main()
