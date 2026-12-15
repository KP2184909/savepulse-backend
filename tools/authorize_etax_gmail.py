"""Authorize the registered SavePulse mailbox for the server's e-Tax sender."""

import argparse
import base64
import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import secrets
import time
from urllib.error import URLError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import Request, urlopen


MAILBOX = "savepulse.cloud@gmail.com"
SEND = "https://www.googleapis.com/auth/gmail.send"
EMAIL = "https://www.googleapis.com/auth/userinfo.email"
TOKEN_URL = "https://oauth2.googleapis.com/token"


def authorize(client):
    verifier = secrets.token_urlsafe(64)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest()).rstrip(b"=").decode("ascii")
    state = secrets.token_urlsafe(32)
    callback = {}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_GET(self):
            url = urlsplit(self.path)
            params = parse_qs(url.query)
            good = url.path == "/oauth2callback" and secrets.compare_digest(params.get("state", [""])[0], state)
            if good:
                callback.update(code=params.get("code", [None])[0])
            self.send_response(200 if good else 404)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(b"Authorization response received. Return to the Terminal." if good else b"Not found.")

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        server.timeout = 1
        redirect = f"http://127.0.0.1:{server.server_port}/oauth2callback"
        query = urlencode({
            "client_id": client["client_id"], "redirect_uri": redirect, "response_type": "code",
            "scope": f"{SEND} {EMAIL}", "access_type": "offline", "prompt": "consent",
            "login_hint": MAILBOX, "state": state, "code_challenge": challenge, "code_challenge_method": "S256",
        })
        print(f"Open this Google authorization page in your browser:\nhttps://accounts.google.com/o/oauth2/v2/auth?{query}", flush=True)
        deadline = time.monotonic() + 600
        while not callback and time.monotonic() < deadline:
            server.handle_request()
    if not callback.get("code"):
        raise ValueError("Google authorization did not complete")
    payload = urlencode({
        "code": callback["code"], "client_id": client["client_id"], "client_secret": client["client_secret"],
        "redirect_uri": redirect, "grant_type": "authorization_code", "code_verifier": verifier,
    }).encode("ascii")
    with urlopen(Request(TOKEN_URL, data=payload), timeout=15) as response:
        token = json.load(response)
    if not token.get("refresh_token") or SEND not in token.get("scope", "").split():
        raise ValueError("Google did not grant offline send permission")
    userinfo = Request("https://openidconnect.googleapis.com/v1/userinfo",
                       headers={"Authorization": f"Bearer {token['access_token']}"})
    with urlopen(userinfo, timeout=15) as response:
        account = json.load(response)
    if account.get("email") != MAILBOX or account.get("email_verified") is not True:
        raise ValueError("Google authorized a different mailbox")
    return {
        "ETAX_GMAIL_CLIENT_ID": client["client_id"],
        "ETAX_GMAIL_CLIENT_SECRET": client["client_secret"],
        "ETAX_GMAIL_REFRESH_TOKEN": token["refresh_token"],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("desktop_client_json", type=Path)
    parser.add_argument("private_output", type=Path)
    args = parser.parse_args()
    if args.private_output.exists():
        parser.error("choose a new private output file to avoid overwriting a credential")
    try:
        client = json.loads(args.desktop_client_json.read_text(encoding="utf-8"))["installed"]
        values = authorize(client)
        fd = os.open(args.private_output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            json.dump(values, output)
        print("The registered mailbox was authorized. The deployment secrets were saved to the private file.")
    except (OSError, KeyError, ValueError, URLError):
        parser.exit(1, "Authorization failed. Check the Desktop client, Gmail API setting, and selected mailbox.\n")


if __name__ == "__main__":
    main()
