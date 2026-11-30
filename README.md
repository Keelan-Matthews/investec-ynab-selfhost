# Investec to YNAB, in your own AWS account

Imports transactions from Investec South Africa into your YNAB plan. Runs every minute in AWS without a laptop, GitHub Actions, or access to the maintainer's accounts. It never initiates bank payments. Includes pending-to-posted matching, transfer pairing, payee reuse, category learning, optional web-backed merchant cleanup, and optional exact-balance weekly reconciliation. This is the sync service, not the maintainer's spending dashboard.

Accept your private GitHub invitation first. In a local Codex, Claude Code, or other coding-agent session, paste this:

> Clone https://github.com/Keelan-Matthews/investec-ynab-selfhost into a new directory and install it for me. Read AGENTS.md and INSTALL.md. Run the local checks, guide me through account creation and private credential entry, set up AWS in my own account, and verify a scheduled shadow run. Ask me before incurring costs, enabling AI, or switching on YNAB writes. Tell me what is running and what remains.

If cloning fails, sign in to GitHub as the invited user (`gh auth login`, then `gh repo clone Keelan-Matthews/investec-ynab-selfhost`). Never send the maintainer an AWS login, bank credentials, or a YNAB token.

The owner selects their own accounts, confirms email and signs in themselves. The first session can leave shadow running unattended. Shadow does not import into YNAB. [The installation guide](INSTALL.md) explains when and how to enable live imports. Budget alerts do not guarantee free operation.

This release is an isolated distribution of the worker at upstream revision `3f55e10`. Pulling an update does not deploy it to AWS. Instructions for safe upgrades and stopping the service are in the guide.
