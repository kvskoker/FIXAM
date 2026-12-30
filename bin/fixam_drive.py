#!/usr/bin/env python3
"""
Signs in to Google Drive for the weekly backup and writes rclone's settings.

Used by "fixam backup drive". FIXAM asks only for the "drive.file" permission,
so it can see the files it made itself and nothing else in the account.

    fixam_drive.py CLIENT_JSON RCLONE_CONF
"""
import base64
import hashlib
import json
import os
import secrets
import sys
from datetime import datetime, timedelta, timezone
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import urlopen

SCOPE = "https://www.googleapis.com/auth/drive.file"
REDIRECT = "http://localhost:53682/"


def exchange(fields):
    try:
        with urlopen("https://oauth2.googleapis.com/token", urlencode(fields).encode(), timeout=60) as r:
            return json.load(r)
    except HTTPError as e:
        try:
            detail = json.load(e)
        except ValueError:
            detail = {}
        sys.exit(f"ERROR: Google refused the sign-in: {detail.get('error_description') or detail.get('error') or e.code}")
    except URLError as e:
        sys.exit(f"ERROR: Could not reach Google: {e.reason}")


def main(client_file, conf_file, ask=input):
    with open(client_file, encoding="utf-8") as f:
        data = json.load(f)
    client = data.get("installed") or data.get("web")
    if not client or not client.get("client_id"):
        sys.exit(f"ERROR: {client_file} is not a Google client file.")
    verifier, state = secrets.token_urlsafe(48), secrets.token_hex(16)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    print("Open this link on your computer and allow access:\n")
    print("https://accounts.google.com/o/oauth2/v2/auth?" + urlencode({
        "client_id": client["client_id"], "redirect_uri": REDIRECT, "response_type": "code", "scope": SCOPE,
        "access_type": "offline", "prompt": "consent", "state": state,
        "code_challenge": challenge, "code_challenge_method": "S256"}))
    print("\nYour browser then shows a page that cannot be opened. That is expected.")
    try:
        pasted = ask("Paste the whole address of that page here: ").strip()
    except EOFError:
        sys.exit("ERROR: No address was given.")
    reply = {k: v[0] for k, v in parse_qs(urlsplit(pasted).query).items()}
    if reply.get("error"):
        sys.exit(f"ERROR: Google did not allow access ({reply['error']}).")
    if reply.get("state") != state or not reply.get("code"):
        sys.exit("ERROR: That address belongs to another attempt. Run the command again and use the new link.")
    token = exchange({
        "client_id": client["client_id"], "client_secret": client.get("client_secret", ""), "code": reply["code"],
        "code_verifier": verifier, "grant_type": "authorization_code", "redirect_uri": REDIRECT})
    if not token.get("refresh_token"):
        sys.exit("ERROR: Google did not return a lasting sign-in. Run the command again.")
    if SCOPE not in token.get("scope", "").split():
        sys.exit("ERROR: Access to Google Drive was not ticked on the Google page. Run the command again and tick it.")
    if token.get("refresh_token_expires_in"):
        print("WARNING: Google will end this sign-in soon. Publish the app in Google Cloud Console, then run this again.")

    expiry = datetime.now(timezone.utc) + timedelta(seconds=token.get("expires_in", 0))
    saved = json.dumps({"access_token": token["access_token"], "token_type": "Bearer",
                        "refresh_token": token["refresh_token"], "expiry": expiry.strftime("%Y-%m-%dT%H:%M:%SZ")})
    # Without use_trash, removed copies would fill the account for 30 more days.
    lines = ["[fixamdrive]", "type = drive", "scope = drive.file", f"client_id = {client['client_id']}",
             f"client_secret = {client.get('client_secret', '')}", "use_trash = false", f"token = {saved}", ""]
    temp = conf_file + ".new"
    with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
    os.replace(temp, conf_file)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2])
