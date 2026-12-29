# External library

import ComposeBuilder from '/docs/partials/_compose-builder.mdx';

This guide walks you through adding an [External Library](/features/libraries).
This guide assumes you are running Immich in Docker and that the files you wish to access are stored
in a directory on the same machine.

# Mount the directory into the containers.

<ComposeBuilder query="storage.externalLibraries.0.path=&storage.externalLibraries.0.readOnly=true" />

Edit `docker-compose.yml` to add one or more new mount points in the section `immich-server:` under `volumes:`.
If you want Immich to be able to delete the images in the external library or add metadata ([XMP sidecars](/features/xmp-sidecars)), remove `:ro` from the end of the mount point.

```diff
immich-server:
    volumes:
        - ${UPLOAD_LOCATION}:/data
+       - /home/user/photos1:/home/user/photos1:ro
+       - /mnt/photos2:/mnt/photos2:ro # you can delete this line if you only have one mount point, or you can add more lines if you have more than two
```

Restart Immich by running `docker compose up -d`.

# Create the library

:::info
External library management requires administrator access and the steps below assume you are using an admin account.
:::

In the Immich web UI:

- click the **Administration** link in the upper right corner.
  <img src={require('./img/administration-link.webp').default} width="50%" title="Administration link" />

- Select the **External Libraries** tab and click the **Create Library** button
  <img src={require('./img/create-external-library.webp').default} width="80%" title="Create Library button" />

- In the dialog, select which user should own the new library
  <img src={require('./img/library-owner.webp').default} width="50%" title="Library owner dialog" />

- You are now entering the library management page.
  <img src={require('./img/library-management-page.webp').default} width="80%" title="Library management page" />

- Click `Add` in the Folder section to specify a path for scanning and enter **/home/user/photos1** as the path and click Add
  <img src={require('./img/edit-import-path.webp').default} width="50%" title="Add an import path" />

- Click the three-dots menu and select **Scan New Library Files**
  <img src={require('./img/scan-new-library-files.webp').default} width="50%" title="Scan New Library Files menu option" />

# Confirm jobs are running

- Click **Administration**
  <img src={require('./img/administration-link.webp').default} width="50%" title="Administration link" />

- Select the **Jobs** tab
  <img src={require('./img/jobs-tab.webp').default} width="50%" title="Jobs tab" />

- You should see non-zero Active jobs for
  Library, Generate Thumbnails, and Extract Metadata.

# API-managed file recovery

The fork's external-library file-management endpoints require an administrator, the `library.update` API-key permission, and `library.fileManagement.enabled`. They synchronize database associations after filesystem changes; the sidecar endpoints never move or delete files, originals, or assets.

`POST /api/libraries/:id/files/references` accepts `{path, recursive, cursor?, limit?}` and returns `{assets, sidecars, nextCursor}`. The path must be absolute and inside the route library's import paths. Excluded paths are allowed for recovery. Results include original and sidecar references across **all** owners and libraries, including uploads and trashed assets. Recursive queries match the exact path and directory descendants, not similarly named neighbors or wildcard patterns.

The default page size is 250, with a maximum of 1,000 combined references. Follow every `nextCursor` until it is `null`. Cursors are opaque and bound to the query and PostgreSQL snapshot. A concurrent database write, including an unrelated write, can invalidate pagination: on HTTP 409, discard all collected pages and restart. An enumeration describes a database snapshot, not a reservation against subsequent writes; coordinate recovery with other filesystem writers and library jobs.

Each asset snapshot contains `id`, `ownerId`, `libraryId`, `originalPath`, `livePhotoVideoId`, `stackId`, `duplicateId`, and `isTrashed`. A sidecar snapshot contains `id`, `assetId`, `path`, and the owning `asset` snapshot.

`POST /api/libraries/:id/files/sidecars/move` accepts `{fileId, asset, sourcePath, destinationPath, sourceLibraryId?}`. The route library is the asset's current destination library; `sourceLibraryId` optionally identifies the previous library for source-path validation. The source must be absent and the destination must be a regular file, not a symlink.

`POST /api/libraries/:id/files/sidecars/remove` accepts `{fileId, asset, path}` after the sidecar has been quarantined and its original path is absent. It deletes only the expected sidecar association.

Both sidecar writes return HTTP 204. They lock and recheck library settings, the complete expected asset snapshot, retained sidecar identity, and conflicting original/sidecar references across owners and libraries. Stale or foreign references return HTTP 409. A move retry requires the same retained file ID at its destination. A removal retry with an absent association succeeds only while the expected asset still matches and no replacement association or conflicting reference exists at that path.

For original-first moves, send `preserveSidecars: true` to the existing `POST /api/libraries/:id/files/move` endpoint. This retains sidecar IDs and defers the automatically queued sidecar discovery. Refresh the asset snapshot from the destination original path, then move each retained sidecar association using the destination library route and, for cross-library moves, `sourceLibraryId`. Cross-owner moves also require `library.fileManagement.allowOwnershipTransfer`. Independently queued scans and sidecar jobs can still race with recovery; pause them or handle identity conflicts rather than replacing the expected file ID. Run sidecar discovery or metadata extraction after explicit recovery as appropriate.
