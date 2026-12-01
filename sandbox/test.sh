#!/usr/bin/env bash

set -eu -o pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

bash "$SCRIPT_DIR/test-host.sh"
bash "$SCRIPT_DIR/test-container.sh"
