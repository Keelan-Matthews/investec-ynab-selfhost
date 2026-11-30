"""Resolve this owner's workload outputs afresh for every operational command."""
import os
import subprocess
import sys
from enroll import ROOT, REGION, guard, aws


def main(args):
    if not args:
        raise SystemExit("Usage: python3 scripts/operate.py status | <worker CLI command>")
    guard()
    stack = aws("cloudformation", "describe-stacks", "--stack-name", "InvestecYnabStack")["Stacks"][0]
    if stack["StackStatus"] not in ("CREATE_COMPLETE", "UPDATE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE"):
        raise SystemExit("Workload stack is not ready. Check CloudFormation events.")
    outputs = {o["OutputKey"]: o["OutputValue"] for o in stack["Outputs"]}
    env = dict(os.environ, AWS_REGION=REGION, TABLE_NAME=outputs["LedgerTableName"],
               WORK_QUEUE_URL=outputs["WorkQueueUrl"], SCHEDULE_NAME=outputs["SchedulerName"],
               HEARTBEAT_ALARM_NAME=outputs["HeartbeatAlarmName"])
    return subprocess.run(["npm", "run", "--silent", "cli", "--", *args], cwd=ROOT, env=env).returncode


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
