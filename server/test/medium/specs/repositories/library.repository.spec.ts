import { Kysely } from 'kysely';
import { defaults } from 'src/dtos/config.dto.js';
import { LibraryAssetSnapshotDto } from 'src/dtos/library.dto.js';
import { AlbumUserRole, AssetFileType, LibrarySharedLinkPolicy, SharedLinkType } from 'src/enum.js';
import { LibraryRepository } from 'src/repositories/library.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { newEmbedding } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let db: Kysely<DB>;
beforeAll(async () => {
  db = await getKyselyDB();
});
afterAll(async () => {
  await db?.destroy();
});

const setup = async () => {
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const sut = ctx.get(LibraryRepository);
  const { user: sourceOwner } = await ctx.newUser({ email: `source-${crypto.randomUUID()}@photos.example` });
  const { user: destinationOwner } = await ctx.newUser({ email: `destination-${crypto.randomUUID()}@photos.example` });
  const sourceLibrary = await sut.create({
    name: 'Source library',
    ownerId: sourceOwner.id,
    importPaths: ['/mnt/source'],
    exclusionPatterns: [],
  });
  const destinationLibrary = await sut.create({
    name: 'Destination library',
    ownerId: destinationOwner.id,
    importPaths: ['/mnt/destination'],
    exclusionPatterns: [],
  });
  const { asset } = await ctx.newAsset({
    ownerId: sourceOwner.id,
    libraryId: sourceLibrary.id,
    isExternal: true,
    originalPath: '/mnt/source/photo.jpg',
    isFavorite: true,
  });
  const { album } = await ctx.newAlbum({ ownerId: sourceOwner.id, albumName: 'Example album' }, [asset.id]);
  const { person } = await ctx.newPerson({ ownerId: sourceOwner.id, name: 'Example person' });
  const { assetFace } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });
  await db.insertInto('face_search').values({ faceId: assetFace.id, embedding: newEmbedding() }).execute();
  await db.insertInto('asset_job_status').values({ assetId: asset.id, facesRecognizedAt: new Date() }).execute();
  const link = await db
    .insertInto('shared_link')
    .values({
      userId: sourceOwner.id,
      key: Buffer.from(crypto.randomUUID()),
      type: SharedLinkType.Individual,
      allowUpload: false,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  await db.insertInto('shared_link_asset').values({ sharedLinkId: link.id, assetId: asset.id }).execute();
  await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Sidecar, path: '/mnt/source/photo.jpg.xmp' });
  const options = {
    sourceLibrary,
    destinationLibrary,
    sourcePath: asset.originalPath,
    destinationPath: '/mnt/destination/photo.jpg',
    assetId: asset.id,
    checksum: Buffer.from(`destination-${asset.id}`),
    fileModifiedAt: new Date(),
    fileManagement: { ...defaults.library.fileManagement, enabled: true, allowOwnershipTransfer: true },
  };
  return {
    ctx,
    sut,
    sourceOwner,
    destinationOwner,
    sourceLibrary,
    destinationLibrary,
    asset,
    album,
    person,
    assetFace,
    link,
    options,
  };
};

describe('cross-library move transactions', () => {
  it('retains the sidecar file identity when explicit sidecar synchronization is requested', async () => {
    const { sut, options, asset } = await setup();
    const file = await db
      .selectFrom('asset_file')
      .selectAll()
      .where('assetId', '=', asset.id)
      .executeTakeFirstOrThrow();
    expect(await sut.moveAsset({ ...options, preserveSidecars: true })).toHaveProperty('assetId', asset.id);
    expect(await db.selectFrom('asset_file').selectAll().where('id', '=', file.id).executeTakeFirst()).toEqual(file);
  });

  it('keeps owner-specific data for moves between libraries with the same owner', async () => {
    const { sut, options, asset, sourceOwner, assetFace } = await setup();
    const destinationLibrary = await sut.update(options.destinationLibrary.id, { ownerId: sourceOwner.id });
    expect(
      await sut.moveAsset({
        ...options,
        destinationLibrary,
        fileManagement: defaults.library.fileManagement,
      }),
    ).toEqual({ assetId: asset.id, faceIds: [], detectFaces: false });
    expect(await db.selectFrom('album_asset').selectAll().where('assetId', '=', asset.id).execute()).toHaveLength(1);
    expect(await db.selectFrom('asset_face').select('id').where('id', '=', assetFace.id).execute()).toHaveLength(1);
  });

  describe('guarded sidecar transactions and path references', () => {
    const setupSidecar = async () => {
      const fixture = await setup();
      const { sut, asset, sourceLibrary } = fixture;
      const root = `/mnt/source/${crypto.randomUUID()}`;
      await db
        .updateTable('asset')
        .set({ originalPath: `${root}/photo.jpg` })
        .where('id', '=', asset.id)
        .execute();
      const file = await db
        .updateTable('asset_file')
        .set({ path: `${root}/photo.xmp` })
        .where('assetId', '=', asset.id)
        .where('type', '=', AssetFileType.Sidecar)
        .returningAll()
        .executeTakeFirstOrThrow();
      const expected: LibraryAssetSnapshotDto = {
        id: asset.id,
        ownerId: asset.ownerId,
        libraryId: sourceLibrary.id,
        originalPath: `${root}/photo.jpg`,
        livePhotoVideoId: null,
        stackId: null,
        duplicateId: null,
        isTrashed: false,
      };
      const options = {
        library: sourceLibrary,
        sourceLibrary,
        asset: expected,
        fileId: file.id,
        sourcePath: file.path,
        destinationPath: `${root}/moved.xmp`,
        verifyFiles: vitest.fn<() => Promise<void>>().mockResolvedValue(),
      };
      return { ...fixture, file, expected, root, sidecarOptions: options, sut };
    };

    it('enumerates foreign, uploaded and trashed references with literal path boundaries and bounded pages', async () => {
      const { ctx, sut, sourceLibrary, destinationLibrary, destinationOwner, root, expected, file } =
        await setupSidecar();
      const queryPath = `${root}/folder%_`;
      await db
        .updateTable('asset')
        .set({ originalPath: `${queryPath}/photo.jpg` })
        .where('id', '=', expected.id)
        .execute();
      await db
        .updateTable('asset_file')
        .set({ path: `${queryPath}/photo.xmp` })
        .where('id', '=', file.id)
        .execute();
      const { asset: foreign } = await ctx.newAsset({
        ownerId: destinationOwner.id,
        libraryId: destinationLibrary.id,
        originalPath: queryPath,
        isExternal: true,
        deletedAt: new Date(),
      });
      const { asset: uploaded } = await ctx.newAsset({
        ownerId: destinationOwner.id,
        originalPath: `${queryPath}/uploaded.jpg`,
        libraryId: null,
      });
      const { asset: neighbor } = await ctx.newAsset({
        ownerId: destinationOwner.id,
        originalPath: `${queryPath}-neighbor/photo.jpg`,
      });
      await ctx.newAssetFile({ assetId: foreign.id, type: AssetFileType.Sidecar, path: `${queryPath}/foreign.xmp` });
      const assets: LibraryAssetSnapshotDto[] = [];
      const sidecars: { id: string; assetId: string; path: string; asset: LibraryAssetSnapshotDto }[] = [];
      let cursor: string | undefined;
      do {
        const page = await sut.getFileReferences(sourceLibrary.id, {
          path: queryPath,
          recursive: true,
          limit: 1,
          cursor,
        });
        assert(!('error' in page));
        expect(page.assets.length + page.sidecars.length).toBe(1);
        assets.push(...page.assets);
        sidecars.push(...page.sidecars);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      expect(assets.map(({ id }) => id).sort()).toEqual([expected.id, foreign.id, uploaded.id].sort());
      expect(assets).not.toContainEqual(expect.objectContaining({ id: neighbor.id }));
      expect(assets).toContainEqual(
        expect.objectContaining({ id: foreign.id, isTrashed: true, ownerId: destinationOwner.id }),
      );
      expect(sidecars).toHaveLength(2);
      expect(sidecars).toContainEqual(
        expect.objectContaining({ assetId: foreign.id, asset: expect.objectContaining({ isTrashed: true }) }),
      );
      const exact = await sut.getFileReferences(sourceLibrary.id, { path: queryPath, recursive: false });
      assert(!('error' in exact));
      expect(exact.assets.map(({ id }) => id)).toEqual([foreign.id]);
      expect(exact.sidecars).toEqual([]);
    });

    it('rejects malformed, query-mismatched and stale cursors instead of silently skipping changes', async () => {
      const { sut, sourceLibrary, root, expected } = await setupSidecar();
      const query = { path: root, recursive: true, limit: 1 };
      const page = await sut.getFileReferences(sourceLibrary.id, query);
      assert(!('error' in page) && page.nextCursor !== null);
      expect(await sut.getFileReferences(sourceLibrary.id, { ...query, cursor: 'not-a-cursor' })).toHaveProperty(
        'error',
      );
      expect(
        await sut.getFileReferences(sourceLibrary.id, { ...query, path: `${root}/other`, cursor: page.nextCursor }),
      ).toHaveProperty('error');
      await db.updateTable('asset').set({ isFavorite: true }).where('id', '=', expected.id).execute();
      expect(await sut.getFileReferences(sourceLibrary.id, { ...query, cursor: page.nextCursor })).toHaveProperty(
        'error',
      );
    });

    it('moves and retries only the retained file identity without changing originals', async () => {
      const { sut, sidecarOptions, file, expected } = await setupSidecar();
      expect(await sut.syncSidecar(sidecarOptions)).toHaveProperty('userIds');
      expect(await sut.syncSidecar(sidecarOptions)).toHaveProperty('userIds');
      expect(await db.selectFrom('asset_file').selectAll().where('id', '=', file.id).executeTakeFirst()).toMatchObject({
        assetId: expected.id,
        path: sidecarOptions.destinationPath,
      });
      expect(
        await db.selectFrom('asset').select('originalPath').where('id', '=', expected.id).executeTakeFirst(),
      ).toEqual({ originalPath: expected.originalPath });
      expect(await sut.syncSidecar({ ...sidecarOptions, fileId: crypto.randomUUID() })).toHaveProperty('error');
    });

    it('does not interfere with an unrelated edited sidecar on the same asset', async () => {
      const { ctx, sut, sidecarOptions, expected, root } = await setupSidecar();
      await ctx.newAssetFile({
        assetId: expected.id,
        type: AssetFileType.Sidecar,
        path: `${root}/edited.xmp`,
        isEdited: true,
      });
      expect(await sut.syncSidecar(sidecarOptions)).toHaveProperty('userIds');
      expect(
        await db
          .selectFrom('asset_file')
          .select('path')
          .where('assetId', '=', expected.id)
          .where('isEdited', '=', true)
          .executeTakeFirst(),
      ).toEqual({ path: `${root}/edited.xmp` });
    });

    it.each<Partial<LibraryAssetSnapshotDto>>([
      { ownerId: crypto.randomUUID() },
      { libraryId: crypto.randomUUID() },
      { originalPath: '/mnt/source/replaced.jpg' },
      { livePhotoVideoId: crypto.randomUUID() },
      { stackId: crypto.randomUUID() },
      { duplicateId: crypto.randomUUID() },
      { isTrashed: true },
    ])('rejects stale snapshot fields: %j', async (changed) => {
      const { sut, sidecarOptions } = await setupSidecar();
      expect(
        await sut.syncSidecar({ ...sidecarOptions, asset: { ...sidecarOptions.asset, ...changed } }),
      ).toHaveProperty('error');
      expect(sidecarOptions.verifyFiles).not.toHaveBeenCalled();
    });

    it('rejects foreign original and sidecar references even when they are trashed or outside the route library', async () => {
      const { ctx, sut, sidecarOptions, destinationOwner, destinationLibrary } = await setupSidecar();
      const { asset: foreign } = await ctx.newAsset({
        ownerId: destinationOwner.id,
        libraryId: destinationLibrary.id,
        originalPath: sidecarOptions.destinationPath,
        isExternal: true,
        deletedAt: new Date(),
      });
      expect(await sut.syncSidecar(sidecarOptions)).toHaveProperty('error');
      await db
        .updateTable('asset')
        .set({ originalPath: '/mnt/destination/unrelated.jpg' })
        .where('id', '=', foreign.id)
        .execute();
      await ctx.newAssetFile({ assetId: foreign.id, type: AssetFileType.Sidecar, path: sidecarOptions.sourcePath });
      expect(await sut.syncSidecar(sidecarOptions)).toHaveProperty('error');
      expect(sidecarOptions.verifyFiles).not.toHaveBeenCalled();
    });

    it('rolls back on filesystem validation failure and rejects changed library settings', async () => {
      const { sut, sidecarOptions, file } = await setupSidecar();
      sidecarOptions.verifyFiles.mockRejectedValue(new Error('File still exists'));
      await expect(sut.syncSidecar(sidecarOptions)).rejects.toThrow('File still exists');
      expect(await db.selectFrom('asset_file').select('path').where('id', '=', file.id).executeTakeFirst()).toEqual({
        path: file.path,
      });
      await sut.update(sidecarOptions.library.id, { importPaths: ['/mnt/replaced'] });
      expect(await sut.syncSidecar(sidecarOptions)).toHaveProperty('error');
    });

    it('removes only the expected association and permits absent retries only while the asset still matches', async () => {
      const { sut, sidecarOptions, expected } = await setupSidecar();
      const options = { ...sidecarOptions, destinationPath: undefined };
      expect(await sut.syncSidecar(options)).toHaveProperty('userIds');
      expect(await sut.syncSidecar(options)).toHaveProperty('userIds');
      expect(await db.selectFrom('asset').select('id').where('id', '=', expected.id).executeTakeFirst()).toEqual({
        id: expected.id,
      });
      await db
        .updateTable('asset')
        .set({ originalPath: '/mnt/source/replaced.jpg' })
        .where('id', '=', expected.id)
        .execute();
      expect(await sut.syncSidecar(options)).toHaveProperty('error');
    });
  });

  it('rejects stacked ownership transfers without modifying the stack', async () => {
    const { ctx, sut, options, asset, sourceOwner } = await setup();
    const { asset: other } = await ctx.newAsset({ ownerId: sourceOwner.id });
    const { stack } = await ctx.newStack({ ownerId: sourceOwner.id }, [asset.id, other.id]);
    expect(await sut.moveAsset(options)).toHaveProperty('error');
    expect(await db.selectFrom('asset').select('stackId').where('id', '=', asset.id).executeTakeFirst()).toEqual({
      stackId: stack.id,
    });
  });

  it('preserves asset identity and metadata while clearing private owner associations by default', async () => {
    const { sut, options, asset, album, assetFace, sourceOwner, destinationOwner, link } = await setup();
    expect(await sut.moveAsset(options)).toEqual({ assetId: asset.id, faceIds: [], detectFaces: true });
    const moved = await db.selectFrom('asset').selectAll().where('id', '=', asset.id).executeTakeFirstOrThrow();
    expect(moved).toMatchObject({
      ownerId: destinationOwner.id,
      libraryId: options.destinationLibrary.id,
      originalPath: options.destinationPath,
      isFavorite: false,
      isOffline: false,
      deletedAt: null,
      fileCreatedAt: asset.fileCreatedAt,
    });
    expect(await db.selectFrom('album_asset').selectAll().where('assetId', '=', asset.id).execute()).toEqual([]);
    expect(await db.selectFrom('shared_link_asset').selectAll().where('assetId', '=', asset.id).execute()).toEqual([]);
    expect(await db.selectFrom('shared_link').select('userId').where('id', '=', link.id).executeTakeFirst()).toEqual({
      userId: sourceOwner.id,
    });
    expect(await db.selectFrom('asset_face').selectAll().where('id', '=', assetFace.id).execute()).toEqual([]);
    expect(await db.selectFrom('face_search').selectAll().where('faceId', '=', assetFace.id).execute()).toEqual([]);
    expect(await db.selectFrom('asset_file').selectAll().where('assetId', '=', asset.id).execute()).toEqual([]);
    expect(
      await db
        .selectFrom('album_user')
        .select('role')
        .where('albumId', '=', album.id)
        .where('userId', '=', sourceOwner.id)
        .executeTakeFirst(),
    ).toEqual({ role: AlbumUserRole.Owner });
    expect(
      await db.selectFrom('asset_audit').select('ownerId').where('assetId', '=', asset.id).executeTakeFirst(),
    ).toEqual({ ownerId: sourceOwner.id });
  });

  it('optionally retains album access, transfers an individual shared link, and reuses detections', async () => {
    const { ctx, sut, options, asset, album, assetFace, person, sourceOwner, destinationOwner, link } = await setup();
    options.fileManagement = {
      enabled: true,
      allowOwnershipTransfer: true,
      addAlbumEditor: true,
      sharedLinkPolicy: LibrarySharedLinkPolicy.Transfer,
      transferFaces: true,
    };
    await ctx.newAlbumUser({ albumId: album.id, userId: destinationOwner.id, role: AlbumUserRole.Viewer });
    expect(await sut.moveAsset(options)).toEqual({ assetId: asset.id, faceIds: [assetFace.id], detectFaces: false });
    expect(
      await db
        .selectFrom('album_user')
        .select('role')
        .where('albumId', '=', album.id)
        .where('userId', '=', sourceOwner.id)
        .executeTakeFirst(),
    ).toEqual({ role: AlbumUserRole.Owner });
    expect(
      await db
        .selectFrom('album_user')
        .select('role')
        .where('albumId', '=', album.id)
        .where('userId', '=', destinationOwner.id)
        .executeTakeFirst(),
    ).toEqual({ role: AlbumUserRole.Editor });
    expect(await db.selectFrom('album_asset').selectAll().where('assetId', '=', asset.id).execute()).toHaveLength(1);
    expect(await db.selectFrom('shared_link_asset').selectAll().where('assetId', '=', asset.id).execute()).toHaveLength(
      1,
    );
    expect(await db.selectFrom('shared_link').select('userId').where('id', '=', link.id).executeTakeFirst()).toEqual({
      userId: destinationOwner.id,
    });
    expect(
      await db
        .selectFrom('asset_face')
        .select(['ownerId', 'personGroupId'])
        .where('id', '=', assetFace.id)
        .executeTakeFirst(),
    ).toEqual({ ownerId: destinationOwner.id, personGroupId: null });
    expect(
      await db.selectFrom('face_search').select('faceId').where('faceId', '=', assetFace.id).execute(),
    ).toHaveLength(1);
    expect(
      await db
        .selectFrom('person')
        .selectAll()
        .where('ownerId', '=', destinationOwner.id)
        .where('personGroupId', '=', person.personGroupId)
        .execute(),
    ).toEqual([]);
  });

  it('detaches a moved asset while a shared link still has assets owned by another user', async () => {
    const { ctx, sut, options, asset, sourceOwner, destinationOwner, link } = await setup();
    const { asset: other } = await ctx.newAsset({ ownerId: sourceOwner.id });
    await db.insertInto('shared_link_asset').values({ sharedLinkId: link.id, assetId: other.id }).execute();
    options.fileManagement.sharedLinkPolicy = LibrarySharedLinkPolicy.Transfer;

    await sut.moveAsset(options);

    expect(
      await db.selectFrom('shared_link_asset').select('assetId').where('sharedLinkId', '=', link.id).execute(),
    ).toEqual([{ assetId: other.id }]);
    expect(await db.selectFrom('shared_link').select('userId').where('id', '=', link.id).executeTakeFirst()).toEqual({
      userId: sourceOwner.id,
    });
    expect(await db.selectFrom('asset').select('ownerId').where('id', '=', asset.id).executeTakeFirst()).toEqual({
      ownerId: destinationOwner.id,
    });
  });

  it('transfers a shared link when its other assets already belong to the destination owner', async () => {
    const { ctx, sut, options, asset, destinationOwner, link } = await setup();
    const { asset: transferred } = await ctx.newAsset({
      ownerId: destinationOwner.id,
      libraryId: options.destinationLibrary.id,
    });
    await db.insertInto('shared_link_asset').values({ sharedLinkId: link.id, assetId: transferred.id }).execute();
    options.fileManagement.sharedLinkPolicy = LibrarySharedLinkPolicy.Transfer;

    await sut.moveAsset(options);

    expect(
      await db.selectFrom('shared_link_asset').select('assetId').where('sharedLinkId', '=', link.id).execute(),
    ).toEqual(expect.arrayContaining([{ assetId: transferred.id }, { assetId: asset.id }]));
    expect(await db.selectFrom('shared_link').select('userId').where('id', '=', link.id).executeTakeFirst()).toEqual({
      userId: destinationOwner.id,
    });
  });

  it('deletes affected individual shared links', async () => {
    const { sut, options, link } = await setup();
    options.fileManagement.sharedLinkPolicy = LibrarySharedLinkPolicy.Delete;

    await sut.moveAsset(options);

    expect(
      await db.selectFrom('shared_link').select('id').where('id', '=', link.id).executeTakeFirst(),
    ).toBeUndefined();
  });

  it('never downgrades an existing destination album owner to editor', async () => {
    const { ctx, sut, options, asset, destinationOwner } = await setup();
    const { album } = await ctx.newAlbum({ ownerId: destinationOwner.id }, [asset.id]);
    options.fileManagement.addAlbumEditor = true;
    await sut.moveAsset(options);
    expect(
      await db
        .selectFrom('album_user')
        .select('role')
        .where('albumId', '=', album.id)
        .where('userId', '=', destinationOwner.id)
        .executeTakeFirst(),
    ).toEqual({ role: AlbumUserRole.Owner });
  });

  it('rejects destination collisions without deleting either asset', async () => {
    const { ctx, sut, options, asset, destinationOwner } = await setup();
    const { asset: destination } = await ctx.newAsset({
      ownerId: destinationOwner.id,
      libraryId: options.destinationLibrary.id,
      originalPath: options.destinationPath,
    });
    expect(await sut.moveAsset(options)).toHaveProperty('error');
    expect(
      await db.selectFrom('asset').select('id').where('id', 'in', [asset.id, destination.id]).execute(),
    ).toHaveLength(2);
    expect(await db.selectFrom('album_asset').selectAll().where('assetId', '=', asset.id).execute()).toHaveLength(1);
  });

  it('retries only the original moved asset and does not repeat private association changes', async () => {
    const { sut, options, asset } = await setup();
    await sut.moveAsset(options);
    expect(await sut.moveAsset(options)).toMatchObject({ assetId: asset.id });
    expect(await sut.moveAsset({ ...options, assetId: undefined })).toHaveProperty('error');
    expect(await db.selectFrom('asset_audit').selectAll().where('assetId', '=', asset.id).execute()).toHaveLength(1);
  });

  it('rolls back association changes if updating the asset fails', async () => {
    const { ctx, sut, options, asset, assetFace, sourceOwner, destinationOwner } = await setup();
    await ctx.newAsset({
      ownerId: destinationOwner.id,
      libraryId: options.destinationLibrary.id,
      originalPath: '/mnt/destination/other.jpg',
      checksum: options.checksum,
    });
    await expect(sut.moveAsset(options)).rejects.toThrow();
    expect(await db.selectFrom('asset').select('ownerId').where('id', '=', asset.id).executeTakeFirst()).toEqual({
      ownerId: sourceOwner.id,
    });
    expect(await db.selectFrom('album_asset').selectAll().where('assetId', '=', asset.id).execute()).toHaveLength(1);
    expect(await db.selectFrom('asset_face').select('id').where('id', '=', assetFace.id).execute()).toHaveLength(1);
    expect(await db.selectFrom('asset_audit').selectAll().where('assetId', '=', asset.id).execute()).toEqual([]);
  });

  it('fails closed when library settings change after path validation', async () => {
    const { sut, options, destinationLibrary } = await setup();
    await sut.update(destinationLibrary.id, { importPaths: ['/mnt/changed'] });
    expect(await sut.moveAsset(options)).toHaveProperty('error');
  });
});
