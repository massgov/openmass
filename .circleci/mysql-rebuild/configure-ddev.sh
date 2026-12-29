#!/bin/bash
# Prepares the throwaway CI checkout for the database rebuild: DDEV as in the
# test job, but with an empty MySQL and the tools import-backup.sh needs.
set -euo pipefail

# docker-compose.mysql-rebuild.yaml replaces the database image.
.circleci/ddev/configure-ddev.sh mysql-rebuild
cp .circleci/mysql-rebuild/docker-compose.mysql-rebuild.yaml .ddev/

cat >> .ddev/config.ci.yaml <<'YAML'
webimage_extra_packages:
  - gawk
  - pigz
YAML
