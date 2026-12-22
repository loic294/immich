> [!CAUTION]
> Make sure to use the docker-compose.yml of the current release:
> https://github.com/immich-app/immich/releases/latest/download/docker-compose.yml
> 
> The compose file on main may not be compatible with the latest release.

## Fork image: v4.0.1

The `External library API image` workflow publishes `ghcr.io/loic294/immich-server:external-library-api-v4.0.1` for amd64 and arm64. Deploy the immutable `external-library-api-v4.0.1-<commit>` tag or manifest digest, and pair it with `ghcr.io/immich-app/immich-machine-learning:v4.0.1`.

Before upgrading an existing deployment, follow the [v4 migration guide](https://immich.app/blog/v4-migration):

- Back up the database, configuration, and media; retain the previous image digest. Server schema migrations require restoring a database backup to roll back.
- Upgrade VectorChord to at least 0.4. PostgreSQL 19 is recommended upstream but is not required for v4.0.1; do not start a different PostgreSQL major against an existing data directory without its supported upgrade procedure.
- Preserve the existing persistent `/data` mount and external-library mounts, and add a persistent `/cache` mount on fast storage. Check for data in anonymous volumes before changing mounts.
- Pin the machine-learning service to v4.0.1, preserve its model cache, and allow it to download revision `v2` models.
- Review layered configuration: environment variables override file values, which override database values. Previously hidden database settings may become active. Preserve the fork's API file-management policy explicitly.
- Helmet headers are enabled by default. Check custom map hosts and reverse-proxy behavior; retain the security headers.
- Update mobile clients to v3 or v4. Custom API clients must send JSON, handle cursor pagination and the v4 response changes, and support OpenAPI 3.1.

Update the primary Compose file used by Komodo rather than introducing an override deployment. Upgrade one instance at a time and verify startup migrations, health, version, library endpoints, and machine learning before proceeding to the other.
