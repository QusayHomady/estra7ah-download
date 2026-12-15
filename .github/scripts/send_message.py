"""Send one broadcast notification to every installed copy (FCM topic)."""

import json
import os
import sys

import requests
from google.auth.transport.requests import Request
from google.oauth2 import service_account

TOPIC = os.environ.get("FCM_TOPIC", "app-updates")
TITLE = os.environ.get("MESSAGE_TITLE", "").strip()
BODY = os.environ.get("MESSAGE_BODY", "").strip()


def main():
    if not BODY:
        sys.exit("The message text is empty.")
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
    title = TITLE or "استراحة"
    message = {
        "message": {
            "topic": TOPIC,
            "notification": {"title": title, "body": BODY},
            # FCM data values must be strings.
            "data": {"type": "message", "title": title, "body": BODY},
            "android": {"priority": "HIGH", "ttl": "86400s"},
        }
    }
    r = requests.post(
        f"https://fcm.googleapis.com/v1/projects/{info['project_id']}/messages:send",
        headers={"Authorization": f"Bearer {creds.token}"},
        json=message,
        timeout=30,
    )
    if not r.ok:
        sys.exit(f"FCM refused the message: HTTP {r.status_code} {r.text}")
    line = f"Sent to topic '{TOPIC}': {title} — {BODY}"
    print(line)
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as f:
            f.write(line + "\n")


if __name__ == "__main__":
    main()
