#!/bin/sh
# Checks both modules without a cloud account: formatting, types, and plans against made-up answers.
# Needs only Docker. Usage: infra/check.sh [aws|azure]
set -eu

image=ghcr.io/opentofu/opentofu:1.13.13
root=$(cd "$(dirname "$0")" && pwd)

for module in ${1:-aws azure}; do
  echo "== $module"
  docker run --rm --entrypoint /bin/sh -v "$root/$module:/module:ro" "$image" -euc '
    tofu -chdir=/module fmt -check -diff -recursive
    # A copy, so that nothing is written to the repository.
    cp -R /module /tmp/module
    cd /tmp/module
    rm -rf .terraform
    # Tests delete what they pretend to create, which prevent_destroy rightly refuses.
    sed -i "/prevent_destroy/d" ./*.tf
    tofu init -backend=false -lockfile=readonly -input=false -no-color >/dev/null
    tofu validate -no-color
    tofu test -no-color
  '
done
