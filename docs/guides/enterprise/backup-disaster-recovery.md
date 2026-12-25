# Backup & Disaster Recovery

SecureYeoman keeps its data in PostgreSQL. There are two ways to back it up:

- **`pg_dump`** works with every installation. With `sy-core`, the Rust server, it is the only way: `sy-core` cannot take, restore or download backups and answers 501 to those requests.
- **The backup API of the TypeScript gateway** runs `pg_dump` and `pg_restore` for you and keeps a list of the backups.

---

## Backup with pg_dump

The combined container image has the database and its tools inside. Run the dump in the container, from outside:

```bash
docker exec -u postgres <container> pg_dump -Fc secureyeoman > secureyeoman-$(date +%Y%m%d).dump
```

If the server uses an external database, run it against that host:

```bash
pg_dump -Fc -h <db-host> -U secureyeoman secureyeoman > secureyeoman-$(date +%Y%m%d).dump
```

A dump holds the database only. Keep a copy of these as well:

- The environment file of the server. It has the JWT secret and `SECUREYEOMAN_SIGNING_KEY`. Without `SECUREYEOMAN_SIGNING_KEY`, `sy-core` derives the key of the audit chain from the JWT secret, so older audit entries verify only while that secret stays the same. The gateway keeps its token secret, signing key and encryption key in the database, so they are in the dump. If you set `SECUREYEOMAN_TOKEN_ENCRYPTION_KEY`, keep that too: stored OAuth tokens and SSO client secrets cannot be read without it.
- The volume mounted at `/home/secureyeoman/.secureyeoman`. If you set no JWT secret, database password or MCP key, the container generated them there.

### Restoring

> **Warning**: A restore replaces the tables in the dump. All data written to them after the backup will be lost.

```bash
docker exec -i -u postgres <container> pg_restore --clean --if-exists -d secureyeoman < secureyeoman-20261225.dump
docker restart <container>
```

Tables that were created after the backup are not in the dump and stay. `pg_restore` then reports that it cannot drop their schema or an extension they use, ignores that and ends with an error code, although the data of the dump was restored.

It is different when something newer than the backup hangs on a table of the dump, such as a table with a foreign key to it or a view. `pg_restore` can then not drop that table, and its data is **not** restored: the new data stays, or both are in the table. Look for `cannot drop table` in the messages. Restore into a new, empty database to avoid all this.

---

## Built-in Backups (TypeScript Gateway)

### Prerequisites

- `pg_dump` and `pg_restore` must be available in the server's `PATH`. The published container image has them.
- The server must have write access to its data directory. The files are written to `backups/` in it (`~/.secureyeoman/data/backups/` by default).
- All backup operations need the admin role.

The dashboard has no button to take or restore a backup. **Administration → Backup** lists the recorded backups and can delete them.

### Creating a Backup

```bash
curl -X POST https://your-instance/api/v1/admin/backups \
  -H "Authorization: Bearer <admin-jwt>" \
  -H "Content-Type: application/json" \
  -d '{ "label": "pre-migration" }'
```

Response (202):

```json
{
  "backup": {
    "id": "01936f3c-…",
    "label": "pre-migration",
    "status": "running",
    "sizeBytes": null,
    "filePath": null,
    "error": null,
    "pgDumpVersion": null,
    "createdBy": "admin",
    "createdAt": 1709123456789,
    "completedAt": null
  }
}
```

The backup runs in the background. Poll `GET /api/v1/admin/backups/<id>` until `status` is `completed`. If it is `failed`, `error` says why.

### Listing Backups

```bash
curl -H "Authorization: Bearer <admin-jwt>" \
  "https://your-instance/api/v1/admin/backups?limit=50&offset=0"
```

Returns `{ backups, total, limit, offset }`, newest first. `limit` is 50 by default and at most 200.

### Downloading a Backup

```bash
curl -H "Authorization: Bearer <admin-jwt>" \
  https://your-instance/api/v1/admin/backups/<id>/download \
  --output secureyeoman-backup.pgdump
```

The file streams as a binary `application/octet-stream`. Store it in a safe off-instance location (S3, GCS, NFS, etc.) for true disaster recovery.

### Restoring a Backup

> **Warning**: Restore is destructive. It replaces the tables in the backup file. All data written to them after the backup was taken will be lost.

```bash
curl -X POST https://your-instance/api/v1/admin/backups/<id>/restore \
  -H "Authorization: Bearer <admin-jwt>" \
  -H "Content-Type: application/json" \
  -d '{ "confirm": "RESTORE" }'
```

The `confirm: "RESTORE"` field is required to prevent accidental restores. The restore runs synchronously and returns `{ "message": "Restore completed successfully" }`. If schemas or extensions stayed because something newer than the backup uses them, the answer has their messages in `kept`.

If a table could not be replaced, or `pg_restore` failed in another way, the answer is a 500 and the messages of `pg_restore` are in the log of the server. The database can then be a mixture of old and new data: restore the file into an empty database, as described [above](#restoring).

The API restores only backups that are in its list. The list is in the database as well: backups that are newer than the restored one disappear from it, although their files stay in `backups/` below `core.dataDir`. Use `pg_restore` for a file from another installation.

After a successful restore, restart the server to reinitialize in-memory state.

### Deleting a Backup

Removes both the database record and the `.pgdump` file. `sy-core` can do this too.

```bash
curl -X DELETE -H "Authorization: Bearer <admin-jwt>" \
  https://your-instance/api/v1/admin/backups/<id>
```

### API Reference

| Method   | Path                                 | Description                             | `sy-core` |
| -------- | ------------------------------------ | --------------------------------------- | --------- |
| `POST`   | `/api/v1/admin/backups`              | Trigger a new backup                    | 501       |
| `GET`    | `/api/v1/admin/backups`              | List all backups                        | Yes       |
| `GET`    | `/api/v1/admin/backups/:id`          | Get single backup (status, size)        | Yes       |
| `GET`    | `/api/v1/admin/backups/:id/download` | Stream backup file                      | 501       |
| `POST`   | `/api/v1/admin/backups/:id/restore`  | Restore (requires `confirm: "RESTORE"`) | 501       |
| `DELETE` | `/api/v1/admin/backups/:id`          | Delete backup record + file             | Yes       |

---

## Recommended Backup Schedule

SecureYeoman does not include an automated backup scheduler — use an external mechanism appropriate for your deployment.

### Cron with pg_dump

```bash
# /etc/cron.d/secureyeoman-backup — one line; cron needs \% for %
0 2 * * * root docker exec -u postgres <container> pg_dump -Fc secureyeoman > /var/backups/secureyeoman-$(date +\%Y\%m\%d).dump
```

### Cron with the backup API

A login token expires after an hour, so use an API key with the admin role (`POST /api/v1/auth/api-keys`) for scheduled requests:

```bash
# /etc/cron.d/secureyeoman-backup
SECUREYEOMAN_API_KEY=<api-key>
0 2 * * * root curl -sf -X POST https://localhost/api/v1/admin/backups -H "X-API-Key: ${SECUREYEOMAN_API_KEY}" -H "Content-Type: application/json" -d '{"label":"nightly"}' >/dev/null
```

### Kubernetes CronJob

The Helm chart uses an external database, so the job can dump it directly:

```yaml
apiVersion: batch/v1
kind: CronJob
metadata:
  name: secureyeoman-backup
spec:
  schedule: '0 2 * * *'
  jobTemplate:
    spec:
      template:
        spec:
          containers:
            - name: backup
              image: pgvector/pgvector:pg17
              env:
                - name: PGPASSWORD
                  valueFrom:
                    secretKeyRef:
                      name: <release secret>
                      key: POSTGRES_PASSWORD
              command: ['sh', '-c']
              args:
                - pg_dump -Fc -h <db-host> -U secureyeoman secureyeoman > /backup/secureyeoman-$(date +%Y%m%d).dump
              volumeMounts:
                - name: backup
                  mountPath: /backup
          restartPolicy: OnFailure
          volumes:
            - name: backup
              persistentVolumeClaim:
                claimName: <your backup volume>
```

`pg_dump` must not be older than the database server.

### Off-Instance Sync

After creating a backup with the API, download and upload it to durable storage:

```bash
#!/usr/bin/env bash
set -euo pipefail
BASE=https://your-instance/api/v1/admin/backups
AUTH="X-API-Key: $SECUREYEOMAN_API_KEY"

ID=$(curl -sf -X POST "$BASE" -H "$AUTH" \
  -H "Content-Type: application/json" -d '{}' | jq -r '.backup.id')

# Wait for completion
while STATUS=$(curl -sf -H "$AUTH" "$BASE/$ID" | jq -r '.backup.status'); [ "$STATUS" = "running" ]; do
  sleep 2
done
[ "$STATUS" = "completed" ]

curl -sf -H "$AUTH" "$BASE/$ID/download" -o "backup-$ID.pgdump"
aws s3 cp "backup-$ID.pgdump" s3://my-backups/secureyeoman/
rm "backup-$ID.pgdump"
```

---

## Disaster Recovery Testing

Test your DR procedure regularly — at minimum quarterly:

1. **Create a test backup** on production
2. **Stand up a staging instance** with the same PostgreSQL version and the same server version
3. **Restore the backup** to staging with `pg_restore`
4. **Verify data integrity**: spot-check personalities, audit entries, and recent memories
5. **Confirm service health**: `GET /health/ready` on `sy-core`, `GET /health/deep` on the gateway
6. **Document RTO/RPO**: note how long the restore took and how much data was lost relative to the backup age

---

## Security Considerations

- Backup files are not encrypted. They contain conversations and memories in plaintext, and secrets of the server. Store them encrypted at rest (use S3 server-side encryption, disk encryption, or `gpg -e` before uploading). See [Encryption at Rest](../security/security-model.md#encryption-at-rest) for what is encrypted in the database
- The restore confirmation string (`RESTORE`) prevents accidental API misuse but is not a substitute for access control: every administrator can restore
- Use an API key of its own for automated backups, so that you can revoke it independently from the admin's
