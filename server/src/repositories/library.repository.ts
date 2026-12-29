import { Injectable } from '@nestjs/common';
import { sql, type Insertable, type Kysely, type Selectable, type Updateable } from 'kysely';
import { jsonObjectFrom } from 'kysely/helpers/postgres';
import { InjectKysely } from 'nestjs-kysely';
import { basename } from 'node:path';
import z from 'zod';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { SystemConfig } from 'src/dtos/config.dto.js';
import {
  LibraryAssetSnapshotDto,
  LibraryFileReferencesDto,
  LibraryFileReferencesResponseDto,
  LibraryStatsResponseDto,
} from 'src/dtos/library.dto.js';
import {
  AlbumUserRole,
  AssetFileType,
  AssetType,
  AssetVisibility,
  ChecksumAlgorithm,
  LibrarySharedLinkPolicy,
} from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import { LibraryTable } from 'src/schema/tables/library.table.js';

type MoveLibrary = Pick<Selectable<LibraryTable>, 'id' | 'ownerId' | 'importPaths' | 'exclusionPatterns'>;
type SidecarOptions = {
  library: MoveLibrary;
  sourceLibrary: MoveLibrary;
  fileId: string;
  asset: LibraryAssetSnapshotDto;
  sourcePath: string;
  destinationPath?: string;
  verifyFiles: () => Promise<void>;
};
const assetSnapshotColumns = [
  'asset.id',
  'asset.ownerId',
  'asset.libraryId',
  'asset.originalPath',
  'asset.livePhotoVideoId',
  'asset.stackId',
  'asset.duplicateId',
] as const;
const referenceCursorSchema = z.object({
  libraryId: z.uuid(),
  path: z.string(),
  recursive: z.boolean(),
  snapshot: z.string(),
  kind: z.enum(['asset', 'sidecar']),
  id: z.uuid(),
});

type MoveAssetOptions = {
  sourceLibrary: MoveLibrary;
  destinationLibrary: MoveLibrary;
  sourcePath: string;
  destinationPath: string;
  assetId?: string;
  checksum: Buffer;
  fileModifiedAt: Date;
  fileManagement: SystemConfig['library']['fileManagement'];
  preserveSidecars?: boolean;
};
type MoveAssetResult = { assetId: string; faceIds: string[]; detectFaces: boolean } | { error: string };

@Injectable()
export class LibraryRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  @GenerateSql({ params: [DummyValue.UUID] })
  get(id: string, withDeleted = false) {
    return this.db
      .selectFrom('library')
      .selectAll('library')
      .where('library.id', '=', id)
      .$if(!withDeleted, (qb) => qb.where('library.deletedAt', 'is', null))
      .executeTakeFirst();
  }

  @GenerateSql({ params: [] })
  getAll(withDeleted = false) {
    return this.db
      .selectFrom('library')
      .selectAll('library')
      .orderBy('createdAt', 'asc')
      .$if(!withDeleted, (qb) => qb.where('library.deletedAt', 'is', null))
      .execute();
  }

  @GenerateSql()
  getAllDeleted() {
    return this.db
      .selectFrom('library')
      .selectAll('library')
      .where('library.deletedAt', 'is not', null)
      .orderBy('createdAt', 'asc')
      .execute();
  }

  create(library: Insertable<LibraryTable>) {
    return this.db.insertInto('library').values(library).returningAll().executeTakeFirstOrThrow();
  }

  async delete(id: string) {
    await this.db.deleteFrom('library').where('library.id', '=', id).execute();
  }

  async softDelete(id: string) {
    await this.db.updateTable('library').set({ deletedAt: new Date() }).where('library.id', '=', id).execute();
  }

  update(id: string, library: Updateable<LibraryTable>) {
    return this.db
      .updateTable('library')
      .set(library)
      .where('library.id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  getFileReferences(
    libraryId: string,
    dto: LibraryFileReferencesDto,
  ): Promise<LibraryFileReferencesResponseDto | { error: string }> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (tx) => {
        const { snapshot } = await tx
          .selectNoFrom(sql<string>`pg_current_snapshot()::text`.as('snapshot'))
          .executeTakeFirstOrThrow();
        let cursor: z.infer<typeof referenceCursorSchema> | undefined;
        if (dto.cursor) {
          try {
            cursor = referenceCursorSchema.parse(JSON.parse(Buffer.from(dto.cursor, 'base64url').toString('utf8')));
          } catch {
            return { error: 'Invalid reference cursor; restart enumeration' };
          }
          if (
            cursor.libraryId !== libraryId ||
            cursor.path !== dto.path ||
            cursor.recursive !== dto.recursive ||
            cursor.snapshot !== snapshot
          ) {
            return { error: 'Reference cursor is stale or belongs to another query; restart enumeration' };
          }
        }
        const limit = dto.limit ?? 250;
        const prefix = dto.path.endsWith('/') ? dto.path : `${dto.path}/`;
        const assets =
          cursor?.kind === 'sidecar'
            ? []
            : await tx
                .selectFrom('asset')
                .select(assetSnapshotColumns)
                .select(sql<boolean>`"asset"."deletedAt" is not null`.as('isTrashed'))
                .where((eb) =>
                  eb.or([
                    eb('originalPath', '=', dto.path),
                    ...(dto.recursive ? [sql<boolean>`starts_with(${eb.ref('originalPath')}, ${prefix})`] : []),
                  ]),
                )
                .$if(!!cursor, (qb) => qb.where('asset.id', '>', cursor!.id))
                .orderBy('asset.id')
                .limit(limit + 1)
                .execute();
        const remaining = limit - Math.min(assets.length, limit);
        const sidecars =
          assets.length > limit
            ? []
            : await tx
                .selectFrom('asset_file')
                .select(['asset_file.id', 'asset_file.assetId', 'asset_file.path'])
                .select((eb) =>
                  jsonObjectFrom(
                    eb
                      .selectFrom('asset')
                      .select(assetSnapshotColumns)
                      .select(sql<boolean>`"asset"."deletedAt" is not null`.as('isTrashed'))
                      .whereRef('asset.id', '=', 'asset_file.assetId'),
                  )
                    .$notNull()
                    .as('asset'),
                )
                .where('asset_file.type', '=', AssetFileType.Sidecar)
                .where((eb) =>
                  eb.or([
                    eb('path', '=', dto.path),
                    ...(dto.recursive ? [sql<boolean>`starts_with(${eb.ref('path')}, ${prefix})`] : []),
                  ]),
                )
                .$if(cursor?.kind === 'sidecar', (qb) => qb.where('asset_file.id', '>', cursor!.id))
                .orderBy('asset_file.id')
                .limit(remaining + 1)
                .execute();
        const hasMore = assets.length + sidecars.length > limit;
        const pageAssets = assets.slice(0, limit);
        const pageSidecars = sidecars.slice(0, remaining);
        const lastSidecar = pageSidecars.at(-1);
        const lastAsset = pageAssets.at(-1);
        const nextCursor = hasMore
          ? Buffer.from(
              JSON.stringify({
                libraryId,
                path: dto.path,
                recursive: dto.recursive,
                snapshot,
                kind: lastSidecar ? 'sidecar' : 'asset',
                id: lastSidecar?.id ?? lastAsset!.id,
              }),
            ).toString('base64url')
          : null;
        return { assets: pageAssets, sidecars: pageSidecars, nextCursor };
      });
  }

  syncSidecar(options: SidecarOptions): Promise<{ error: string } | { userIds: string[] }> {
    const { library, sourceLibrary, asset: expected, fileId, sourcePath, destinationPath } = options;
    return this.db.transaction().execute(async (tx) => {
      const libraries = await tx
        .selectFrom('library')
        .selectAll()
        .where('id', 'in', [library.id, sourceLibrary.id])
        .orderBy('id')
        .forUpdate()
        .execute();
      for (const previous of [library, sourceLibrary]) {
        const current = libraries.find(({ id }) => id === previous.id);
        if (
          !current ||
          current.deletedAt ||
          current.ownerId !== previous.ownerId ||
          JSON.stringify(current.importPaths) !== JSON.stringify(previous.importPaths) ||
          JSON.stringify(current.exclusionPatterns) !== JSON.stringify(previous.exclusionPatterns)
        ) {
          return { error: 'Library settings changed; verify the libraries before retrying' };
        }
      }
      await sql`lock table asset, asset_file in share row exclusive mode`.execute(tx);
      const asset = await tx
        .selectFrom('asset')
        .selectAll()
        .where('id', '=', expected.id)
        .forUpdate()
        .executeTakeFirst();
      if (
        !asset ||
        !asset.isExternal ||
        asset.libraryId !== library.id ||
        asset.ownerId !== library.ownerId ||
        asset.ownerId !== expected.ownerId ||
        asset.libraryId !== expected.libraryId ||
        asset.originalPath !== expected.originalPath ||
        asset.livePhotoVideoId !== expected.livePhotoVideoId ||
        asset.stackId !== expected.stackId ||
        asset.duplicateId !== expected.duplicateId ||
        !!asset.deletedAt !== expected.isTrashed
      ) {
        return { error: 'Asset identity or associations changed; no sidecar associations were modified' };
      }
      const file = await tx
        .selectFrom('asset_file')
        .selectAll()
        .where('id', '=', fileId)
        .forUpdate()
        .executeTakeFirst();
      if (
        (file &&
          (file.assetId !== expected.id ||
            file.type !== AssetFileType.Sidecar ||
            (file.path !== sourcePath && (!destinationPath || file.path !== destinationPath)))) ||
        (!file && destinationPath)
      ) {
        return { error: 'Sidecar identity or path changed; no associations were modified' };
      }
      const paths = destinationPath ? [sourcePath, destinationPath] : [sourcePath];
      const originalReference = await tx
        .selectFrom('asset')
        .select('id')
        .where('originalPath', 'in', paths)
        .executeTakeFirst();
      const otherSidecar = await tx
        .selectFrom('asset_file')
        .select('id')
        .where('type', '=', AssetFileType.Sidecar)
        .where('id', '!=', fileId)
        .where('path', 'in', paths)
        .executeTakeFirst();
      if (originalReference || otherSidecar) {
        return { error: 'An original or another sidecar still references this path' };
      }
      await options.verifyFiles();
      if (file) {
        if (destinationPath) {
          if (file.path !== destinationPath) {
            await tx.updateTable('asset_file').set({ path: destinationPath }).where('id', '=', fileId).execute();
          }
        } else {
          await tx.deleteFrom('asset_file').where('id', '=', fileId).execute();
        }
      }
      const albumUsers = await tx
        .selectFrom('album_asset')
        .innerJoin('album_user', 'album_user.albumId', 'album_asset.albumId')
        .select('album_user.userId')
        .where('album_asset.assetId', '=', expected.id)
        .execute();
      const partners = await tx
        .selectFrom('partner')
        .select('sharedWithId')
        .where('sharedById', '=', asset.ownerId)
        .execute();
      return {
        userIds: [
          ...new Set([
            asset.ownerId,
            ...albumUsers.map(({ userId }) => userId),
            ...partners.map(({ sharedWithId }) => sharedWithId),
          ]),
        ],
      };
    });
  }

  moveAsset(options: MoveAssetOptions): Promise<MoveAssetResult> {
    const { sourceLibrary, destinationLibrary, sourcePath, destinationPath, fileManagement } = options;
    return this.db.transaction().execute(async (tx): Promise<MoveAssetResult> => {
      const libraries = await tx
        .selectFrom('library')
        .selectAll()
        .where('id', 'in', [sourceLibrary.id, destinationLibrary.id])
        .orderBy('id')
        .forUpdate()
        .execute();
      for (const expected of [sourceLibrary, destinationLibrary]) {
        const current = libraries.find(({ id }) => id === expected.id);
        if (
          !current ||
          current.deletedAt ||
          current.ownerId !== expected.ownerId ||
          JSON.stringify(current.importPaths) !== JSON.stringify(expected.importPaths) ||
          JSON.stringify(current.exclusionPatterns) !== JSON.stringify(expected.exclusionPatterns)
        ) {
          return { error: 'Library settings changed during the move; retry after verifying both libraries' };
        }
      }
      const assets = await tx
        .selectFrom('asset')
        .selectAll()
        .where((eb) =>
          eb.or([
            eb.and([eb('libraryId', '=', sourceLibrary.id), eb('originalPath', '=', sourcePath)]),
            eb.and([eb('libraryId', '=', destinationLibrary.id), eb('originalPath', '=', destinationPath)]),
          ]),
        )
        .orderBy('id')
        .forUpdate()
        .execute();
      const source = assets.find((asset) => asset.libraryId === sourceLibrary.id && asset.originalPath === sourcePath);
      const destination = assets.find(
        (asset) => asset.libraryId === destinationLibrary.id && asset.originalPath === destinationPath,
      );
      if (!source) {
        if (destination && options.assetId === destination.id && destination.ownerId === destinationLibrary.ownerId) {
          const faces = await tx
            .selectFrom('asset_face')
            .select('id')
            .where('assetId', '=', destination.id)
            .where('personGroupId', 'is', null)
            .where('deletedAt', 'is', null)
            .execute();
          const status = await tx
            .selectFrom('asset_job_status')
            .select('facesRecognizedAt')
            .where('assetId', '=', destination.id)
            .executeTakeFirst();
          return {
            assetId: destination.id,
            faceIds: faces.map(({ id }) => id),
            detectFaces: !status?.facesRecognizedAt,
          };
        }
        return { error: 'Source asset not found; supply the original assetId to retry a completed move safely' };
      }
      if (destination || (options.assetId && options.assetId !== source.id)) {
        return { error: 'Destination already has an asset or the source asset ID changed; no assets were removed' };
      }
      if (!source.isExternal || source.ownerId !== sourceLibrary.ownerId) {
        return { error: 'Source asset no longer belongs to the expected external library owner' };
      }

      const ownershipChanged = sourceLibrary.ownerId !== destinationLibrary.ownerId;
      let faceIds: string[] = [];
      let detectFaces = false;
      if (ownershipChanged) {
        if (!fileManagement.allowOwnershipTransfer) {
          return { error: 'Cross-owner moves are disabled' };
        }
        const livePhoto = await tx
          .selectFrom('asset')
          .select('id')
          .where('livePhotoVideoId', '=', source.id)
          .executeTakeFirst();
        if (source.stackId || source.livePhotoVideoId || livePhoto) {
          return { error: 'Unstack the asset and unlink live-photo components before transferring ownership' };
        }
        if (fileManagement.addAlbumEditor) {
          const albums = await tx
            .selectFrom('album_asset')
            .select('albumId')
            .where('assetId', '=', source.id)
            .execute();
          if (albums.length > 0) {
            await tx
              .insertInto('album_user')
              .values(
                albums.map(({ albumId }) => ({
                  albumId,
                  userId: destinationLibrary.ownerId,
                  role: AlbumUserRole.Editor,
                })),
              )
              .onConflict((oc) =>
                oc
                  .columns(['albumId', 'userId'])
                  .doUpdateSet({ role: AlbumUserRole.Editor })
                  .where('album_user.role', '=', AlbumUserRole.Viewer),
              )
              .execute();
          }
        } else {
          await tx
            .updateTable('album')
            .set({ albumThumbnailAssetId: null })
            .where('albumThumbnailAssetId', '=', source.id)
            .execute();
          await tx.deleteFrom('album_asset').where('assetId', '=', source.id).execute();
        }
        if (fileManagement.sharedLinkPolicy === LibrarySharedLinkPolicy.Delete) {
          await tx
            .deleteFrom('shared_link')
            .where(
              'id',
              'in',
              tx.selectFrom('shared_link_asset').select('sharedLinkId').where('assetId', '=', source.id),
            )
            .execute();
        } else if (fileManagement.sharedLinkPolicy === LibrarySharedLinkPolicy.Detach) {
          await tx.deleteFrom('shared_link_asset').where('assetId', '=', source.id).execute();
        } else {
          const links = await tx
            .selectFrom('shared_link')
            .select('id')
            .where(
              'id',
              'in',
              tx.selectFrom('shared_link_asset').select('sharedLinkId').where('assetId', '=', source.id),
            )
            .orderBy('id')
            .forUpdate()
            .execute();
          const linkIds = links.map(({ id }) => id);
          for (const linkId of linkIds) {
            const linkedAssets = await tx
              .selectFrom('shared_link_asset')
              .innerJoin('asset', 'asset.id', 'shared_link_asset.assetId')
              .select(['asset.id', 'asset.ownerId'])
              .where('shared_link_asset.sharedLinkId', '=', linkId)
              .execute();
            const hasOtherOwner = linkedAssets.some(
              ({ id, ownerId }) => id !== source.id && ownerId !== destinationLibrary.ownerId,
            );
            if (hasOtherOwner) {
              await tx
                .deleteFrom('shared_link_asset')
                .where('sharedLinkId', '=', linkId)
                .where('assetId', '=', source.id)
                .execute();
            } else {
              await tx
                .updateTable('shared_link')
                .set({ userId: destinationLibrary.ownerId })
                .where('id', '=', linkId)
                .execute();
            }
          }
        }
        await tx.deleteFrom('tag_asset').where('assetId', '=', source.id).execute();
        await tx.deleteFrom('memory_asset').where('assetId', '=', source.id).execute();
        await tx
          .updateTable('person')
          .set({ faceAssetId: null, thumbnailPath: '' })
          .where('ownerId', '=', source.ownerId)
          .where('faceAssetId', 'in', tx.selectFrom('asset_face').select('id').where('assetId', '=', source.id))
          .execute();
        if (fileManagement.transferFaces) {
          await tx
            .deleteFrom('asset_face')
            .where('assetId', '=', source.id)
            .where('deletedAt', 'is not', null)
            .execute();
          const faces = await tx
            .updateTable('asset_face')
            .set({ personGroupId: null })
            .where('assetId', '=', source.id)
            .where('deletedAt', 'is', null)
            .returning('id')
            .execute();
          faceIds = faces.map(({ id }) => id);
          const status = await tx
            .selectFrom('asset_job_status')
            .select('facesRecognizedAt')
            .where('assetId', '=', source.id)
            .executeTakeFirst();
          detectFaces = !status?.facesRecognizedAt;
        } else {
          await tx.deleteFrom('asset_face').where('assetId', '=', source.id).execute();
          await tx
            .updateTable('asset_job_status')
            .set({ facesRecognizedAt: null })
            .where('assetId', '=', source.id)
            .execute();
          detectFaces = true;
        }
        await tx.insertInto('asset_audit').values({ assetId: source.id, ownerId: source.ownerId }).execute();
      }
      if (!options.preserveSidecars) {
        await tx
          .deleteFrom('asset_file')
          .where('assetId', '=', source.id)
          .where('type', '=', AssetFileType.Sidecar)
          .execute();
      }
      await tx
        .updateTable('asset')
        .set({
          libraryId: destinationLibrary.id,
          ownerId: destinationLibrary.ownerId,
          originalPath: destinationPath,
          originalFileName: basename(destinationPath),
          checksum: options.checksum,
          checksumAlgorithm: ChecksumAlgorithm.sha1Path,
          fileModifiedAt: options.fileModifiedAt,
          isOffline: false,
          deletedAt: null,
          ...(ownershipChanged && { isFavorite: false, duplicateId: null }),
        })
        .where('id', '=', source.id)
        .execute();
      return { assetId: source.id, faceIds, detectFaces };
    });
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async getStatistics(id: string): Promise<LibraryStatsResponseDto | undefined> {
    const stats = await this.db
      .selectFrom('library')
      .innerJoin('asset', 'asset.libraryId', 'library.id')
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .select((eb) =>
        eb.fn
          .countAll<number>()
          .filterWhere((eb) =>
            eb.and([eb('asset.type', '=', AssetType.Image), eb('asset.visibility', '!=', AssetVisibility.Hidden)]),
          )
          .as('photos'),
      )
      .select((eb) =>
        eb.fn
          .countAll<number>()
          .filterWhere((eb) =>
            eb.and([eb('asset.type', '=', AssetType.Video), eb('asset.visibility', '!=', AssetVisibility.Hidden)]),
          )
          .as('videos'),
      )
      .select((eb) => eb.fn.coalesce((eb) => eb.fn.sum('asset_exif.fileSizeInByte'), eb.lit(0)).as('usage'))
      .where('asset.deletedAt', 'is', null)
      .groupBy('library.id')
      .where('library.id', '=', id)
      .executeTakeFirst();

    // possibly a new library with 0 assets
    if (!stats) {
      const zero = sql<number>`0::int`;
      return this.db
        .selectFrom('library')
        .select(zero.as('photos'))
        .select(zero.as('videos'))
        .select(zero.as('usage'))
        .select(zero.as('total'))
        .where('library.id', '=', id)
        .executeTakeFirst();
    }

    return {
      photos: stats.photos,
      videos: stats.videos,
      usage: stats.usage,
      total: stats.photos + stats.videos,
    };
  }

  streamAssetIds(libraryId: string) {
    return this.db.selectFrom('asset').select(['id']).where('libraryId', '=', libraryId).stream();
  }
}
