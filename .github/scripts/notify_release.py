"""Send the FCM update push once a new release is really downloadable.

1. Skip unless versionCode went up since the previous commit (or FORCE=true).
2. Wait until Cloudflare serves app_release.json with that versionCode.
3. Download every APK from its first source and from its GitHub `url`, and
   check each is the exact size app_release.json gives.
4. Send one message to the FCM topic. The app treats it as "check now" and
   reads app_release.json itself.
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


def previous_version_code():
    try:
        old = subprocess.run(
            ["git", "show", "HEAD~1:app_release.json"],
            capture_output=True, check=True, text=True, encoding="utf-8",
        ).stdout
        return int(json.loads(old).get("versionCode", 0))
    except Exception:
        return 0


def wait_for_config(code):
    while time.time() < DEADLINE:
        try:
            r = requests.get(
                f"{SITE}/app_release.json",
                params={"t": int(time.time())},
                headers={"Cache-Control": "no-cache"},
                timeout=20,
            )
            if r.ok and int(r.json().get("versionCode", 0)) == code:
                log(f"Cloudflare serves versionCode {code}.")
                return
            log(f"Cloudflare not updated yet (HTTP {r.status_code}); waiting.")
        except Exception as e:
            log(f"Cloudflare check failed ({e}); waiting.")
        time.sleep(15)
    sys.exit(f"Cloudflare never served versionCode {code}; no push sent.")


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


def send_push(cfg):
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
    name = cfg.get("versionName") or str(cfg["versionCode"])
    required = bool(cfg.get("required"))
    message = {
        "message": {
            "topic": TOPIC,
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
    }
    r = requests.post(
        f"https://fcm.googleapis.com/v1/projects/{info['project_id']}/messages:send",
        headers={"Authorization": f"Bearer {creds.token}"},
        json=message,
        timeout=30,
    )
    if not r.ok:
        sys.exit(f"FCM refused the push: HTTP {r.status_code} {r.text}")
    log(f"Push sent to topic '{TOPIC}': {r.json().get('name')}")


def main():
    with open("app_release.json", encoding="utf-8") as f:
        cfg = json.load(f)
    code = int(cfg["versionCode"])
    before = previous_version_code()
    if cfg.get("maintenance"):
        log("Maintenance is on; no update push.")
        return
    if code <= before and not FORCE:
        log(f"versionCode {code} did not go up (was {before}); no push.")
        return
    log(f"New release: versionCode {before} -> {code} ({cfg.get('versionName')}).")

    wait_for_config(code)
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
