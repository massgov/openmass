#!/bin/bash
# Stops MySQL, saves its container as an image and removes the container.
# Usage: commit-image.sh <registry>/<repository>:<tag>
set -euo pipefail

image="${1:?Pass the image reference, e.g. <registry>/massgov/mysql-sanitized:latest}"
container=ddev-mass-dbmass

docker stop -t 60 "${container}"
# docker stop succeeds even when it had to kill MySQL, and a killed server
# leaves a data directory that needs crash recovery.
exit_code="$(docker inspect -f '{{.State.ExitCode}}' "${container}")"
if [[ "${exit_code}" != 0 ]]; then
  echo "MySQL exited with code ${exit_code} instead of shutting down cleanly." >&2
  exit 1
fi

# The image inherits the labels of the container. `ddev delete` and `ddev delete
# images` remove every image whose com.docker.compose.project is a DDEV project,
# also this one on developers' machines, so set another value.
docker commit --change 'LABEL com.docker.compose.project=mysql-rebuild' "${container}" "${image}"

# The stopped container holds a second copy of the database. Without this the
# push runs out of disk on the super-sanitized image.
docker rm -v "${container}"
