# syntax=docker/dockerfile:1
# LEV-005 deploy spec §5: the nightly backup job (levyrail-backup, a Render cron job). PostgreSQL 17
# client tools (the dump must come from a client at least as new as the server), gnupg for the
# encryption to the public key, rclone for the off-site copy. Build from the repository root:
#   docker build -f infra/backup/Dockerfile -t levyrail-backup:dev .
# No key, no credential and no remote setting is in the image; they come from the service's
# environment. The private key is never here. The drill (drill.sh, verify-restore.sh) needs Node and the
# migration journal and runs from a checkout, not in this image.
FROM postgres:17-bookworm
RUN apt-get update \
    && apt-get install -y --no-install-recommends gnupg rclone ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/levyrail
COPY infra/backup/backup.sh infra/backup/daily.sh infra/backup/restore.sh ./infra/backup/
USER postgres
# The postgres image's entrypoint would try to start a server; this image only runs the job.
ENTRYPOINT []
CMD ["/opt/levyrail/infra/backup/daily.sh"]
