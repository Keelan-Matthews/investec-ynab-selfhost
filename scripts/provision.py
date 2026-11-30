"""Create only missing stacks, after explicit owner approval. Never update a running installation."""
import argparse
import os
import re
import subprocess
from enroll import ROOT, REGION, guard, aws, PARAM


def provision(email, existing_cost_controls):
    if not re.fullmatch(r"[^\s@=]+@[^\s@=]+\.[^\s@=]+", email):
        raise SystemExit("Supply the owner's alert email.")
    guard()
    account = os.environ["INSTALL_ACCOUNT_ID"]
    stacks = [("InvestecYnabStack", REGION, [f"CredentialParameterName={PARAM}"])]
    if not existing_cost_controls:
        stacks.insert(0, ("InvestecYnabBudgetStack", "us-east-1", []))
    for name, region, params in stacks:
        listing = aws("cloudformation", "list-stacks", "--region", region)["StackSummaries"]
        existing = [s for s in listing if s["StackName"] == name and s["StackStatus"] != "DELETE_COMPLETE"]
        if existing:
            if existing[0]["StackStatus"] not in ("CREATE_COMPLETE", "UPDATE_COMPLETE"):
                raise SystemExit(f"{name} already exists in an unexpected state; inspect stack events. No update attempted.")
            print(f"{name} exists; leaving it untouched. Confirm this is the intended installation.")
            continue
        cli = [str(ROOT / "node_modules/.bin/cdk")]
        def run(args):
            subprocess.run(cli + args + ["--profile", os.environ["AWS_PROFILE"]], cwd=ROOT,
                           env=dict(os.environ, AWS_REGION=region), check=True)
        run(["bootstrap", f"aws://{account}/{region}"])
        run(["deploy", name, "--require-approval", "broadening",
             "--parameters", f"AlertEmail={email}", *[s for p in params for s in ("--parameters", p)]])


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--email", required=True)
    parser.add_argument("--existing-cost-controls", action="store_true")
    args = parser.parse_args()
    provision(args.email, args.existing_cost_controls)
