#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export AWS_ACCESS_KEY_ID=local AWS_SECRET_ACCESS_KEY=local AWS_REGION=af-south-1
export AWS_EC2_METADATA_DISABLED=true
unset AWS_PROFILE AWS_DEFAULT_PROFILE AWS_SESSION_TOKEN AWS_ENDPOINT_URL CDK_DEFAULT_ACCOUNT
compose=(docker compose -p "selfhost-test-$$" -f docker-compose.test.yml)
trap '"${compose[@]}" down' EXIT
"${compose[@]}" up -d
export DYNAMODB_ENDPOINT="http://$("${compose[@]}" port dynamodb 8000)"
npm ci
npm run audit:runtime
npm run format:check
npm run lint
npm run typecheck
python3 -m unittest discover -s scripts -p 'test_*.py'
npm test
npm run build
npm run synth -- --quiet
