#!/usr/bin/env bash
# Runs the row audit in the account's CodeBuild job (audit-stack.yml) and downloads the counts file into
# .equivalence-local/. Uses the shell's AWS credentials; the job needs the stack deployed in that account.
#
#   equivalence/local/aws/run-audit.sh EQUIVALENCE_ACCOUNT=<id> EQUIVALENCE_PROJECT=<p> EQUIVALENCE_STAGE=<s> \
#     [EQUIVALENCE_AUDIT_RCU=… EQUIVALENCE_AUDIT_PARALLEL=… EQUIVALENCE_AUDIT_SEGMENT_BYTES=… EQUIVALENCE_AUDIT_MAX_SEGMENTS=…]
#
# The zip holds the committed repo (git archive HEAD) and .equivalence-local/new without node_modules.
set -euo pipefail
pkg="$(cd "$(dirname "$0")/../../.." && pwd)"
root="$(git -C "$pkg" rev-parse --show-toplevel)"
stack=orm-equivalence-audit
# AUDIT_BUCKET names the bucket of a job made without the stack (same resources, created by hand).
bucket="${AUDIT_BUCKET:-$(aws cloudformation describe-stacks --stack-name "$stack" --query 'Stacks[0].Outputs[?OutputKey==`Bucket`].OutputValue' --output text)}"

env='[]'
for pair in "$@"; do
  [[ $pair == EQUIVALENCE_*=* ]] || { echo "not an EQUIVALENCE_ variable: $pair" >&2; exit 1; }
  env="$(jq -c --arg n "${pair%%=*}" --arg v "${pair#*=}" '. + [{name: $n, value: $v, type: "PLAINTEXT"}]' <<<"$env")"
done
stage="$(jq -r '.[] | select(.name == "EQUIVALENCE_STAGE") | .value' <<<"$env")"
[[ -n $stage ]] || { echo 'EQUIVALENCE_STAGE is required' >&2; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work" "$work.zip"' EXIT
git -C "$root" archive --format=tar HEAD | tar -x -C "$work"
mkdir -p "$work/packages/dynamodb-orm/.equivalence-local/new"
cp "$pkg"/.equivalence-local/new/{models.mjs,package.json,pnpm-lock.yaml} "$work/packages/dynamodb-orm/.equivalence-local/new/"
(cd "$work" && python3 -m zipfile -c "$work.zip" $(ls -A))
aws s3 cp --quiet "$work.zip" "s3://$bucket/source.zip"

id="$(aws codebuild start-build --project-name "$stack" --environment-variables-override "$env" --query build.id --output text)"
echo "build $id"
while :; do
  status="$(aws codebuild batch-get-builds --ids "$id" --query 'builds[0].buildStatus' --output text)"
  [[ $status == IN_PROGRESS ]] || break
  sleep 30
done
echo "status $status"
aws s3 cp --quiet "s3://$bucket/results/audit/audit-$stage.json" "$pkg/.equivalence-local/audit-$stage.json" \
  && echo "saved .equivalence-local/audit-$stage.json"
[[ $status == SUCCEEDED ]]
