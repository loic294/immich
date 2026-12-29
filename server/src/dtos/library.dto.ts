import { createZodDto } from '@immich/nestjs-standard-schema/zod';
import z from 'zod';
import { Library } from 'src/database.js';
import { isoDatetimeToDate } from 'src/validation.js';

const stringArrayMax128 = z
  .array(z.string())
  .max(128)
  .refine((arr) => arr.every((s) => s.trim() !== ''), 'Array items must not be empty')
  .refine((arr) => new Set(arr).size === arr.length, 'Array must have unique items');

const LibraryScanSchema = z
  .object({
    path: z.string().min(1).optional().describe('Folder to scan within the library import paths'),
  })
  .meta({ id: 'LibraryScanDto' });

const LibraryFilePathSchema = z
  .object({
    path: z.string().min(1).describe('Absolute file path within the library import paths'),
  })
  .meta({ id: 'LibraryFilePathDto' });

const LibraryFileMoveSchema = z
  .object({
    sourcePath: z.string().min(1).describe('Absolute source file path within the library import paths'),
    destinationPath: z.string().min(1).describe('Absolute destination file path within the library import paths'),
    destinationLibraryId: z.uuidv4().optional().describe('Destination library ID; defaults to the source library'),
    assetId: z.uuidv4().optional().describe('Expected asset ID; supply for safe cross-library move retries'),
    preserveSidecars: z
      .boolean()
      .optional()
      .describe('Retain sidecar identities and defer sidecar discovery for explicit sidecar synchronization'),
  })
  .meta({ id: 'LibraryFileMoveDto' });

const LibraryAssetSnapshotSchema = z
  .object({
    id: z.uuid(),
    ownerId: z.uuid(),
    libraryId: z.uuid().nullable(),
    originalPath: z.string().min(1),
    livePhotoVideoId: z.uuid().nullable(),
    stackId: z.uuid().nullable(),
    duplicateId: z.uuid().nullable(),
    isTrashed: z.boolean(),
  })
  .meta({ id: 'LibraryAssetSnapshotDto' });

const LibrarySidecarSnapshotSchema = z
  .object({
    id: z.uuid(),
    assetId: z.uuid(),
    path: z.string(),
    asset: LibraryAssetSnapshotSchema,
  })
  .meta({ id: 'LibrarySidecarSnapshotDto' });

export class LibraryAssetSnapshotDto extends createZodDto(LibraryAssetSnapshotSchema) {}

export class LibraryFileReferencesDto extends createZodDto({
  path: z.string().min(1).describe('Absolute path within the route library import paths'),
  recursive: z.boolean().describe('Include descendants at exact directory boundaries'),
  cursor: z.string().min(1).max(8192).optional().describe('Opaque cursor from the preceding page'),
  limit: z.int().min(1).max(1000).optional().describe('Maximum references per page; defaults to 250'),
}) {}

export class LibraryFileReferencesResponseDto extends createZodDto({
  assets: z.array(LibraryAssetSnapshotSchema),
  sidecars: z.array(LibrarySidecarSnapshotSchema),
  nextCursor: z.string().nullable(),
}) {}

export class LibrarySidecarMoveDto extends createZodDto({
  fileId: z.uuid().describe('Retained sidecar association ID'),
  asset: LibraryAssetSnapshotSchema.describe('Expected current asset identity and associations'),
  sourcePath: z.string().min(1),
  destinationPath: z.string().min(1),
  sourceLibraryId: z
    .uuid()
    .optional()
    .describe('Previous library for validating the source path after an original move'),
}) {}

export class LibrarySidecarRemoveDto extends createZodDto({
  fileId: z.uuid().describe('Expected sidecar association ID'),
  asset: LibraryAssetSnapshotSchema.describe('Expected current asset identity and associations'),
  path: z.string().min(1).describe('Original sidecar path, which must already be absent from the filesystem'),
}) {}

export interface CrawlOptionsDto {
  pathsToCrawl: string[];
  includeHidden?: boolean;
  exclusionPatterns?: string[];
}

export interface MatchOptionsDto extends CrawlOptionsDto {
  extensions?: string[];
}

export interface WalkOptionsDto extends CrawlOptionsDto {
  take: number;
}

const ValidateLibraryImportPathResponseSchema = z
  .object({
    importPath: z.string().describe('Import path'),
    isValid: z.boolean().describe('Is valid'),
    message: z.string().optional().describe('Validation message'),
  })
  .meta({ id: 'ValidateLibraryImportPathResponseDto' });

export class CreateLibraryDto extends createZodDto({
  ownerId: z.uuidv4().describe('Owner user ID'),
  name: z.string().min(1).optional().describe('Library name'),
  importPaths: stringArrayMax128.optional().describe('Import paths (max 128)'),
  exclusionPatterns: stringArrayMax128.optional().describe('Exclusion patterns (max 128)'),
}) {}

export class UpdateLibraryDto extends createZodDto({
  name: z.string().min(1).optional().describe('Library name'),
  importPaths: stringArrayMax128.optional().describe('Import paths (max 128)'),
  exclusionPatterns: stringArrayMax128.optional().describe('Exclusion patterns (max 128)'),
}) {}

export class ValidateLibraryDto extends createZodDto({
  importPaths: stringArrayMax128.optional().describe('Import paths to validate (max 128)'),
  exclusionPatterns: stringArrayMax128.optional().describe('Exclusion patterns (max 128)'),
}) {}

export class ValidateLibraryResponseDto extends createZodDto({
  importPaths: z
    .array(ValidateLibraryImportPathResponseSchema)
    .optional()
    .describe('Validation results for import paths'),
}) {}

export class LibraryScanDto extends createZodDto(LibraryScanSchema) {}
export class LibraryFilePathDto extends createZodDto(LibraryFilePathSchema) {}
export class LibraryFileMoveDto extends createZodDto(LibraryFileMoveSchema) {}
export class ValidateLibraryImportPathResponseDto extends createZodDto(ValidateLibraryImportPathResponseSchema) {}

export class LibraryResponseDto extends createZodDto({
  id: z.uuidv4().describe('Library ID'),
  ownerId: z.uuidv4().describe('Owner user ID'),
  name: z.string().describe('Library name'),
  assetCount: z.int().describe('Number of assets'),
  importPaths: z.array(z.string()).describe('Import paths'),
  exclusionPatterns: z.array(z.string()).describe('Exclusion patterns'),
  createdAt: isoDatetimeToDate.describe('Creation date'),
  updatedAt: isoDatetimeToDate.describe('Last update date'),
  refreshedAt: isoDatetimeToDate.nullable().describe('Last refresh date'),
}) {}

export class LibraryStatsResponseDto extends createZodDto({
  photos: z.int().describe('Number of photos'),
  videos: z.int().describe('Number of videos'),
  total: z.int().describe('Total number of assets'),
  usage: z.int().describe('Storage usage in bytes'),
}) {}

export function mapLibrary(entity: Library): LibraryResponseDto {
  const assetCount = entity.assets ? entity.assets.length : 0;
  return {
    id: entity.id,
    ownerId: entity.ownerId,
    name: entity.name,
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
    refreshedAt: entity.refreshedAt,
    assetCount,
    importPaths: entity.importPaths,
    exclusionPatterns: entity.exclusionPatterns,
  };
}
