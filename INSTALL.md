# Installation and handover

One AWS account, one stack, one YNAB plan, one writer. Use a local checkout on macOS, Linux, or WSL2 with a private interactive terminal. The agent runs the commands. The owner performs sign-ins on the official sites and enters secrets in their own terminal, outside the agent session. Do not ask for screenshots of credentials or approval emails.

## 1. Local checks and AWS access

1. Clone the public repository into a new local directory. Install Git, Node 24, npm 11, Python 3, AWS CLI v2, Docker with Compose, and start Docker. Use the project's CDK, not a global copy. Run `npm run verify:local` in the clone. It uses local DynamoDB and test credentials. Resolve failures locally; don't run a GitHub workflow.
2. No AWS account? Guide the owner through [AWS account signup](https://portal.aws.amazon.com/billing/signup). They enter their own email, contact, payment and verification details, choose their plan and support tier, and enable root MFA. Do not obtain root API keys. Discuss costs before provisioning: the minute schedule, Lambda, DynamoDB, backups, monitoring and optional AI may incur charges. Budgets notify; they don't cap the bill.
3. Enable **Africa (Cape Town)** under AWS Account settings, AWS Regions. Wait until enabled. For a fresh dedicated account, guide the owner through [IAM Identity Center](https://docs.aws.amazon.com/singlesignon/latest/userguide/enable-identity-center.html): choose an organization instance for account access, enable Organizations if requested and approved, add the owner's named user, require MFA, assign the user to **their own AWS account** with an administrator permission set for bootstrap, and accept the invitation. If the owner already has a non-root deployment role with the required IAM, CDK, CloudFormation, Budget and service permissions, use that. Do not change an employer's organization.
4. In a local shell, run `aws configure sso --profile ynab-owner`. Use their access portal start URL and the **Identity Center region**, which may differ from Cape Town. Select their account and deployment role. Then set these non-secret values in **both** the agent shell and the owner's credential-entry terminal:

   ```sh
   export AWS_PROFILE=ynab-owner AWS_REGION=af-south-1
   export INSTALL_ACCOUNT_ID=YOUR_OWN_12_DIGIT_AWS_ACCOUNT_ID
   aws sso login --profile "$AWS_PROFILE"
   aws sts get-caller-identity --profile "$AWS_PROFILE"
   ```

   Compare the returned account with the account shown in the owner's console. Stop on mismatch, root, expired access or inherited AWS environment credentials. Never take the expected ID from STS without checking it independently. [AWS CLI SSO setup](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-sso.html).

## 2. Owner-only credential entry

1. In [Investec Online](https://developer.investec.com/individuals), the main account holder opens **Manage → Bank integrations → Direct API**, accepts the terms if needed, opens the connection tile and creates a dedicated API key. Select the accounts to sync and read permissions for accounts, balances and transactions only. They need the client ID, client secret and API key. The worker obtains and refreshes the short-lived OAuth token itself.
2. In the [YNAB web app](https://api.ynab.com/#personal-access-tokens), open **Account Settings → Developer Settings → Personal Access Tokens → New Token**. Use the owner's personal token for the owner's self-hosted instance only. Check the intended plan currency is ZAR and create any missing destination accounts in that plan. No account number in a YNAB name or note is needed.
3. Optional AI: ask whether the owner wants external merchant lookup and accepts the provider charges and data sharing. Without a key, ordinary sync, payee matching and category learning still work. For AI, use only the owner's own funded API project. No shared key. The merchant lookup may send redacted merchant tokens and candidate names to OpenAI; it never chooses transfer accounts.
4. Ask the owner to run this in their own terminal **from the clone with the two variables above set**:

   ```sh
   python3 scripts/enroll.py
   ```

   Hidden prompts show no typing. It checks Investec account access and lists YNAB plans for the owner to choose from, writes only the non-secret plan seed to ignored `private/seed.json`, and creates a Standard SSM SecureString at `/investec-ynab/provider-credentials`. No bank passwords, secret files, GitHub secrets or plaintext shell arguments. Never read the parameter back for verification. If enrollment stops after writing the seed, inspect **metadata only** with SSM DescribeParameters. If the parameter exists, confirm ownership and resume; if it does not, rename the seed privately and rerun. Never overwrite another installation's parameter. For rotation, use the owner's private AWS console to replace the same SecureString with the same JSON structure documented in scripts/enroll.py. Warm workers may cache it for an hour.

## 3. Deploy and verify alert delivery

Get explicit approval for AWS resources and the owner's chosen alert email. Check for existing installs, fixed-name resources and existing cost controls first. No automatic import, deletion or replacement of an existing stack. Preview with `npm run synth -- --quiet`. Then run:

```sh
python3 scripts/provision.py --email 'OWNER_EMAIL'
```

The helper bootstraps CDK for this account, deploys budget and anomaly alerts in us-east-1 and the worker in af-south-1, and skips existing completed stacks. Review the CDK IAM prompt. If the owner already has suitable cost controls, use `--existing-cost-controls` to skip that stack. A new billing account may need Cost Explorer enabled; on failure inspect stack events, resolve the cause and review any rolled-back stack before retrying. Activate the Project cost allocation tag in Billing for tag-based reporting. No GitHub deployment role is created.

The schedule starts disabled. Ask the owner to confirm the newest SNS subscription email for the workload stack's **AlertTopicArn**. Check its email subscription has a real subscription ARN, not PendingConfirmation. With the owner's approval, publish one clearly labelled test to that topic, and confirm receipt. Don't send repeated tests. Confirm the budget email separately if AWS requests it.

## 4. Discover and configure the owner's accounts

Use this helper for operational commands. It verifies the account and loads CloudFormation outputs each time. For routine use, assign the workload's **OperatorPolicyArn** to a separate operator role/permission set. It cannot read provider secrets. Keep the installer role for deployments and billing instead of giving the routine operator admin rights.

```sh
op() { python3 scripts/operate.py "$@"; }
op setup --config private/seed.json
op discover
op status
```

Wait for a fresh successful discovery report. A queued job is not a result. Show the owner a short table of bank last-four hints and open YNAB account names; omit full numbers and private details from chat. Ask which pairs to enable. Never infer a pair from similar balances. With one argument per confirmed pair:

```sh
op init-config --output private/config.json --map=INVESTEC_ID=YNAB_ID
```

Edit **only** the ignored config. Set enabled=true on the confirmed pairs. Check currency, account type and on-budget flag. Leave mode paused, epoch initial and liveBaselineComplete false. The config schema is in src/adapters/aws/config-store.ts; cross-field checks are in src/application/config.ts. Ask about these switches before the first shadow run:

| Feature               | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pending               | `enabled_for_proven_classes` handles eligible pending as uncleared and promotes on settlement. Use `observe_only` if requested.                                                                                                                                                                                                                                                                                                                                                 |
| Transfers             | Set `transferEnabled` and add each approved **direction** to `transferRoutes`: sourceInvestecAccountId, destinationInvestecAccountId, currency, maximumPostingDays, and any verified evidenceAliases. Reverse direction needs its own entry. For budget/tracking routes confirm the category ID. External transfers need a confirmed off-budget YNAB destination, distinctive reference aliases and a category in `externalTransferRoutes`. Don't invent aliases or categories. |
| Smart merchants       | Use their own YNAB history. For opt-in search with a funded key set aiSuggestions.enabled and webSearchEnabled true, choose a supported model they can access, and agree on maxMonthlyUsd (schema maximum 10). The current worker supports gpt-6-luna for both fields; confirm access before claiming parity. A key alone enables nothing. Never copy the maintainer's mappings.                                                                                                |
| Weekly reconciliation | With permission set weeklyReconciliation.enabled true, weekday 7 and localHour 20 for Sunday at 20:00 Johannesburg time, or their preferred slot. It only reconciles cleared rows if the posted bank and cleared YNAB balances match to the cent. No adjusting entries.                                                                                                                                                                                                         |

```sh
op setup --config private/config.json
op doctor
op doctor --remote
op status
```

Require a new successful remote doctor report with the expected enabled account count. If anything is missing or ambiguous, resolve it before proceeding. The initial setup command refuses to reset an installation that has left the initial epoch.

## 5. Prove shadow, then cut over

1. Run `op resume --shadow`. Let the scheduler trigger at least two runs on its own; inspect `op status`, `op runs`, and `op attention list`. Require fresh successful runs for this epoch, real source coverage, no YNAB writes, no fatal pause or backlog, and confirmed alert delivery. End the first session with **shadow running** if the live gates aren't met. Record the commit, epoch, local start time, mapping count, consented policy choices and earliest review date in ignored `private/handoff.md`. Do not include secrets. The owner can close their laptop.
2. Allow seven complete shadow days. Review pending/posting, transfers in the directions used, duplicates, payee/category decisions, any held records and provider failures against the owner's bank and YNAB. For bounded historical evidence use `op backfill --from YYYY-MM-DD --to YYYY-MM-DD` **in shadow only**. Explain differences; passing another owner's tests does not validate this owner's mappings. No unattended promotion to live.
3. Once verified, get explicit approval for live YNAB writes. Pause hard (`op pause --hard`), check the schedule is disabled, and verify visible, delayed and in-flight SQS counts are zero on repeated samples. Stop other importers for these accounts (n8n, linked direct import, file import) with owner consent; wait for active runs to finish. Compare opening/posted and cleared balances and resolve missing history before cutover. The baseline tracks already visible eligible transactions; **it does not import missing history or fix balances**.
4. Run `op baseline` **once**. Wait for `op status` to show the new live epoch, mode paused and liveBaselineComplete true. A queue acknowledgement alone is insufficient. Never edit the flag manually or retry by minting another epoch while a baseline is in flight.
5. Run `op resume --live --canary`, then `op run --live`. This is one manual **run**, not necessarily one mutation; the configured run limit still applies. Inspect its completion, pending/posted status and any new YNAB rows. Zero changes can be correct after a fresh baseline. Don't manufacture a payment.
6. Once accepted, run `op resume --live`. Verify new successful **scheduled** runs in the live epoch, no growing queue, and the next genuine eligible purchase appears once in YNAB. Report separately whether a real end-to-end transaction has been observed. Live runs independently of the chat, GitHub and laptop.

## If something fails or you return later

Restore the profile and expected account from step 1. Run `op status`, `op runs` and `op attention list` first. Check CloudWatch logs under `/aws/lambda/investec-ynab-worker` and stack alarms. Check expired/revoked access and provider throttling before retrying. Explain a single posted item with `op explain INVESTEC_ACCOUNT_ID UUID`. Do not export raw financial payloads to troubleshoot.

To stop imports: `op pause --hard`, verify the schedule is disabled and wait for any in-flight run. This does not erase YNAB data or stop all AWS charges. Never re-enable a previous importer without reconciling what this worker already wrote. Do not destroy or reseed the ledger. For an upgrade, pull a reviewed release, run the local gate, inspect `npx --no-install cdk diff InvestecYnabStack`, pause and drain, then deploy the workload with the same parameters and profile. Verify and deliberately resume the existing epoch. Preserve the ledger, secret and account mappings; do not rerun enrollment or baseline.
