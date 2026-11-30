import os
import unittest
import json
import tempfile
from pathlib import Path
from unittest.mock import patch
import enroll
import operate
import provision

OWNER = "123456789012"
ENV = {"AWS_PROFILE": "owner", "INSTALL_ACCOUNT_ID": OWNER}


class InstallationTests(unittest.TestCase):
    def test_mocked_enrollment_checks_both_providers_and_only_stores_secrets_in_ssm(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "config").mkdir()
            (root / "config/sync.example.json").write_text('{"mode":"paused","accountMappings":[]}')
            results = [{"access_token": "short-lived"}, {"data": {"accounts": [{"id": "example"}]}},
                       {"data": {"plans": [{"id": "plan-one", "name": "Example plan"}]}}]
            with patch.dict(os.environ, ENV, clear=True), patch.object(enroll, "ROOT", root), patch.object(
                    enroll, "guard"), patch.object(enroll.sys.stdin, "isatty", return_value=True), patch.object(
                    enroll.sys.stderr, "isatty", return_value=True), patch.object(enroll, "api", side_effect=results) as providers, patch.object(
                    enroll, "hidden", side_effect=["example-id", "example-secret", "example-bank-key", "example-pat", ""]), patch(
                    "builtins.input", return_value="1"), patch.object(enroll.subprocess, "run") as cli, patch.object(enroll, "aws") as ssm:
                cli.return_value.returncode = 1
                cli.return_value.stdout = ""
                enroll.enroll()
                self.assertEqual(providers.call_count, 3)
                seed = root / "private/seed.json"
                self.assertEqual(seed.stat().st_mode & 0o777, 0o600)
                self.assertEqual(json.loads(seed.read_text()), {"mode": "paused", "planId": "plan-one", "accountMappings": []})
                self.assertNotIn("example-pat", str(ssm.call_args.args))
                self.assertIn("--no-overwrite", ssm.call_args.args)
                self.assertEqual(json.loads(ssm.call_args.kwargs["body"])["ynab"]["personalAccessToken"], "example-pat")

    def test_account_mismatch_or_root_never_passes_guard(self):
        with patch.dict(os.environ, ENV, clear=True):
            for identity in ({"Account": OWNER, "Arn": "arn:aws:iam::" + OWNER + ":root"},
                             {"Account": "000000000000", "Arn": "role/example"}):
                with patch.object(enroll, "aws", return_value=identity), self.assertRaises(SystemExit):
                    enroll.guard()

    def test_environment_keys_block_before_aws(self):
        with patch.dict(os.environ, {**ENV, "AWS_ACCESS_KEY_ID": "fake"}, clear=True), patch.object(enroll, "aws") as aws:
            with self.assertRaises(SystemExit):
                enroll.guard()
            aws.assert_not_called()

    def test_secrets_do_not_enter_command_or_error(self):
        with patch.dict(os.environ, ENV, clear=True), patch.object(enroll.subprocess, "run") as run:
            run.return_value.returncode = 1
            run.return_value.stderr = "error including fake-secret"
            with self.assertRaises(SystemExit) as err:
                enroll.aws("ssm", "put-parameter", "--value", "file:///dev/stdin", body="fake-secret")
            self.assertNotIn("fake-secret", str(run.call_args.args))
            self.assertNotIn("fake-secret", str(err.exception))
            self.assertEqual(run.call_args.kwargs["input"], "fake-secret")

    def test_existing_stack_is_not_redeployed(self):
        with patch.dict(os.environ, ENV, clear=True), patch.object(provision, "guard"), patch.object(
                provision, "aws", return_value={"StackSummaries": [{"StackName": "InvestecYnabStack", "StackStatus": "CREATE_COMPLETE"}]}), patch.object(provision.subprocess, "run") as run:
            provision.provision("owner@example.test", True)
            run.assert_not_called()

    def test_operator_uses_verified_outputs(self):
        outputs = dict(LedgerTableName="ledger", WorkQueueUrl="queue", SchedulerName="schedule", HeartbeatAlarmName="alarm")
        stack = {"StackStatus": "CREATE_COMPLETE", "Outputs": [{"OutputKey": k, "OutputValue": v} for k,v in outputs.items()]}
        with patch.dict(os.environ, {**ENV, "TABLE_NAME": "wrong"}, clear=True), patch.object(operate, "guard"), patch.object(
                operate, "aws", return_value={"Stacks": [stack]}), patch.object(operate.subprocess, "run") as run:
            operate.main(["status"])
            self.assertEqual(run.call_args.kwargs["env"]["TABLE_NAME"], "ledger")
