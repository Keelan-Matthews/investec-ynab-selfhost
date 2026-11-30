"""Run only in the owner's private local terminal. Python 3, AWS CLI v2."""
import base64
import getpass
import http.client
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import warnings

REGION = "af-south-1"
PARAM = "/investec-ynab/provider-credentials"
ROOT = Path(__file__).resolve().parents[1]


def aws(*args, body=None):
    command = ["aws", "--profile", os.environ["AWS_PROFILE"], "--region", REGION,
               "--no-cli-pager", "--output", "json", *args]
    result = subprocess.run(command, input=body, capture_output=True, text=True)
    if result.returncode:
        # AWS validation errors can quote the supplied value. Never relay stderr.
        code = re.search(r"An error occurred \(([a-zA-Z0-9.]+)\)", result.stderr)
        raise SystemExit("AWS request failed: " + (code[1] if code else "check profile, session and permissions"))
    return json.loads(result.stdout)


def guard():
    expected = os.getenv("INSTALL_ACCOUNT_ID", "")
    if not re.fullmatch(r"[0-9]{12}", expected) or not os.getenv("AWS_PROFILE"):
        raise SystemExit("Set AWS_PROFILE and the owner's 12-digit INSTALL_ACCOUNT_ID first.")
    if any(os.getenv(key) for key in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN")):
        raise SystemExit("Unset ambient AWS credentials and use the owner's named profile.")
    os.environ["AWS_IGNORE_CONFIGURED_ENDPOINT_URLS"] = "true"
    identity = aws("sts", "get-caller-identity")
    if identity["Account"] != expected or identity["Arn"].endswith(":root"):
        raise SystemExit("Wrong AWS account or root session. No changes made.")


def api(host, path, headers, body=None):
    conn = http.client.HTTPSConnection(host, timeout=20)
    try:
        conn.request("POST" if body else "GET", path, body=body, headers=headers)
        response = conn.getresponse()
        if response.status != 200:
            raise SystemExit(f"{host}: HTTP {response.status}; check access before continuing.")
        return json.load(response)
    finally:
        conn.close()


def hidden(prompt, optional=False):
    value = getpass.getpass(prompt + ": ").strip()
    if (not value and not optional) or any(ord(c) < 32 for c in value):
        raise SystemExit("Missing or invalid input. No credentials stored.")
    return value


def enroll():
    if not sys.stdin.isatty() or not sys.stderr.isatty():
        raise SystemExit("Run this yourself in a private interactive terminal.")
    warnings.simplefilter("error", getpass.GetPassWarning)
    guard()
    # AWS CLI history can capture API parameters, including SecureString submissions.
    for profile in {os.environ["AWS_PROFILE"], "default"}:
        hist = subprocess.run(["aws", "configure", "get", "cli_history", "--profile", profile],
                              capture_output=True, text=True)
        if hist.returncode not in (0, 1) or hist.stdout.strip().lower() == "enabled":
            raise SystemExit("Disable AWS CLI cli_history before enrolling.")
    private = ROOT / "private"
    private.mkdir(mode=0o700, exist_ok=True)
    seed = private / "seed.json"
    if seed.exists():
        raise SystemExit("Seed file exists. Resume setup; do not replace it.")
    bank = {"clientId": hidden("Investec client ID"), "clientSecret": hidden("Investec client secret"),
            "apiKey": hidden("Investec read-only API key")}
    token = hidden("YNAB personal access token")
    ai = hidden("Optional OpenAI key (Enter to skip)", optional=True)
    basic = base64.b64encode((bank["clientId"] + ":" + bank["clientSecret"]).encode()).decode()
    oauth = api("openapi.investec.com", "/identity/v2/oauth2/token",
                {"Authorization": "Basic " + basic, "x-api-key": bank["apiKey"],
                 "Content-Type": "application/x-www-form-urlencoded"}, "grant_type=client_credentials")
    accounts = api("openapi.investec.com", "/za/pb/v1/accounts",
                   {"Authorization": "Bearer " + oauth["access_token"], "x-api-key": bank["apiKey"]})
    if not accounts["data"]["accounts"]:
        raise SystemExit("Investec returned no accessible accounts. Check the key's permissions.")
    plans = api("api.ynab.com", "/v1/plans", {"Authorization": "Bearer " + token})["data"]["plans"]
    for i, plan in enumerate(plans, 1):
        print(i, ascii(plan["name"]))
    choice = input("Number of your ZAR plan: ").strip()
    if not choice.isdecimal() or not 1 <= int(choice) <= len(plans):
        raise SystemExit("No valid plan selected.")
    plan = plans[int(choice) - 1]
    if plan.get("currency_format", {}).get("iso_code") not in (None, "ZAR"):
        raise SystemExit("Selected plan is not ZAR.")
    config = json.loads((ROOT / "config/sync.example.json").read_text())
    config.update(planId=plan["id"], accountMappings=[])
    creds = {"investec": bank, "ynab": {"personalAccessToken": token}}
    if ai:
        creds["openai"] = {"apiKey": ai}
    # Save non-secret recovery state before the remote call. Never overwrite an SSM value.
    with open(seed, "x", opener=lambda p, f: os.open(p, f, 0o600)) as output:
        json.dump(config, output, indent=2)
    aws("ssm", "put-parameter", "--name", PARAM, "--type", "SecureString", "--tier", "Standard",
        "--value", "file:///dev/stdin", "--no-overwrite", "--query", "Version", body=json.dumps(creds))
    print("Provider access checked. Encrypted credentials stored. Paused discovery seed: private/seed.json")


if __name__ == "__main__":
    try:
        enroll()
    except (KeyError, ValueError, OSError, http.client.HTTPException, getpass.GetPassWarning):
        sys.exit("Enrollment stopped. Check the private terminal, provider response and network. Do not share credentials.")
