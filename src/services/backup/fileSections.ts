import { NOVEL_STORAGE, PLUGIN_STORAGE } from '@utils/Storages';
import type { BackupOptions } from './options';
import { ZipBackupName } from './types';
import NativeFile from '@modules/native-file';
import type { RestoredNovelMapping } from '@database/types';

export type BackupFileSection = {
  archiveName: ZipBackupName;
  storagePath: string;
};

export const getSelectedBackupFileSections = (
  options: BackupOptions,
): BackupFileSection[] => {
  const sections: BackupFileSection[] = [];

  if (options.plugins) {
    sections.push({
      archiveName: ZipBackupName.PLUGINS,
      storagePath: PLUGIN_STORAGE,
    });
  }
  if (options.downloadedFiles) {
    sections.push({
      archiveName: ZipBackupName.NOVEL_FILES,
      storagePath: NOVEL_STORAGE,
    });
  }

  return sections;
};

export const EMPTY_SECTION_MARKER = '.lnreader-empty-section';

const containsFile = async (directory: string): Promise<boolean> => {
  if (!(await NativeFile.exists(directory))) {
    return false;
  }
  for (const item of await NativeFile.readDir(directory)) {
    if (!item.isDirectory || (await containsFile(item.path))) {
      return true;
    }
  }
  return false;
};

// Android 9 and older cannot write (or open) a zip with no entries, so an empty
// section is archived with one marker file; restore removes the marker again.
export const getBackupSectionSource = async (
  section: BackupFileSection,
): Promise<string> => {
  if (await containsFile(section.storagePath)) {
    return section.storagePath;
  }
  const stagingPath = `${NativeFile.ExternalCachesDirectoryPath}/BackupEmptySection-${section.archiveName}`;
  if (await NativeFile.exists(stagingPath)) {
    await NativeFile.unlink(stagingPath);
  }
  await NativeFile.mkdir(stagingPath);
  await NativeFile.writeFile(`${stagingPath}/${EMPTY_SECTION_MARKER}`, '');
  return stagingPath;
};

export const extractSectionArchive = async (
  extract: () => Promise<unknown>,
) => {
  try {
    await extract();
  } catch (error: any) {
    // Android 9 and older refuse to open a zip with no entries.
    if (error?.message !== 'No entries') {
      throw error;
    }
  }
};

export const removeEmptySectionMarker = async (destination: string) => {
  const markerPath = `${destination}/${EMPTY_SECTION_MARKER}`;
  if (await NativeFile.exists(markerPath)) {
    await NativeFile.unlink(markerPath);
  }
};

export const getNovelFilesRestorePath = (cacheDirPath: string) =>
  `${cacheDirPath}/RestoredNovelFiles`;

export const getLegacyFilesRestorePath = (cacheDirPath: string) =>
  `${cacheDirPath}/RestoredLegacyFiles`;

export const PENDING_NOVEL_FILES_JOURNAL = '.lnreader-pending-novel-files.json';
export const PENDING_NOVEL_FILES_JOURNAL_VERSION = 1;

/**
 * A non-empty archived chapter directory that no chapter mapping could place.
 * It is left at its staging path and recorded so a retry with a complete
 * mapping (or manual reconciliation) can consume it instead of the staging
 * cleanup deleting its offline images and text files.
 */
export type PendingNovelChapter = {
  pluginId: string;
  backupNovelId: number;
  /** Chapter directory name as archived, i.e. the backup chapter id/number. */
  chapterKey: string;
  /** Chapter directory left untouched inside the staging area. */
  stagingChapterPath: string;
  /** Resource files still inside the chapter directory, relative to it. */
  files: string[];
};

export type PendingNovelFilesJournal = {
  version: number;
  stagingPath: string;
  updatedAt: string;
  entries: PendingNovelChapter[];
};

export type RestoreNovelFilesResult = {
  /** Resource files whose move actually settled on disk in this run. */
  movedFileCount: number;
  /** Same-named destination resources were kept instead of overwritten. */
  keptExistingFileCount: number;
  /** Non-empty chapter groups the mapping could not place; left in staging. */
  pendingChapters: PendingNovelChapter[];
  /** The staging root was fully consumed and removed. */
  stagingCleared: boolean;
};

type MergeCounters = {
  movedFileCount: number;
  keptExistingFileCount: number;
};

const listRelativeFiles = async (
  directory: string,
  prefix = '',
): Promise<string[]> => {
  const files: string[] = [];
  for (const item of await NativeFile.readDir(directory)) {
    const relativePath = prefix ? `${prefix}/${item.name}` : item.name;
    if (item.isDirectory) {
      files.push(...(await listRelativeFiles(item.path, relativePath)));
    } else {
      files.push(relativePath);
    }
  }
  return files;
};

/**
 * Merges a source tree into a destination tree. At every level an incoming
 * file is moved only when no same-named child already exists at the
 * destination: the reader's later downloads must win over the archive's
 * older copies. Counters increase only after a native move settles, so a
 * replay reports what this run actually wrote without a full rescan.
 */
const mergeDirectoryContents = async (
  source: string,
  destination: string,
  counters: MergeCounters,
): Promise<void> => {
  if (!(await NativeFile.exists(source))) {
    return;
  }
  await NativeFile.mkdir(destination);
  const existingNames = new Set(
    (await NativeFile.readDir(destination)).map(item => item.name),
  );

  for (const item of await NativeFile.readDir(source)) {
    const destinationPath = `${destination}/${item.name}`;
    if (item.isDirectory) {
      await mergeDirectoryContents(item.path, destinationPath, counters);
      continue;
    }
    if (existingNames.has(item.name)) {
      counters.keptExistingFileCount += 1;
      continue;
    }
    await NativeFile.moveFile(item.path, destinationPath);
    counters.movedFileCount += 1;
  }
};

export const restoreNovelFiles = async (
  stagingPath: string,
  novelMappings: RestoredNovelMapping[],
): Promise<RestoreNovelFilesResult> => {
  const counters: MergeCounters = {
    movedFileCount: 0,
    keptExistingFileCount: 0,
  };
  const pendingChapters: PendingNovelChapter[] = [];

  for (const mapping of novelMappings) {
    const sourceNovelPath = `${stagingPath}/${mapping.pluginId}/${mapping.backupNovelId}`;
    if (!(await NativeFile.exists(sourceNovelPath))) {
      continue;
    }

    const destinationNovelPath = `${NOVEL_STORAGE}/${mapping.pluginId}/${mapping.restoredNovelId}`;
    await NativeFile.mkdir(destinationNovelPath);
    const existingNovelEntryNames = new Set(
      (await NativeFile.readDir(destinationNovelPath)).map(item => item.name),
    );
    const restoredChapterIdByKey = new Map(
      mapping.chapters.map(chapter => [
        String(chapter.backupChapterId),
        chapter.restoredChapterId,
      ]),
    );

    for (const item of await NativeFile.readDir(sourceNovelPath)) {
      if (!item.isDirectory) {
        if (existingNovelEntryNames.has(item.name)) {
          counters.keptExistingFileCount += 1;
          continue;
        }
        await NativeFile.moveFile(
          item.path,
          `${destinationNovelPath}/${item.name}`,
        );
        counters.movedFileCount += 1;
        existingNovelEntryNames.add(item.name);
        continue;
      }

      const restoredChapterId = restoredChapterIdByKey.get(item.name);
      if (restoredChapterId !== undefined) {
        await mergeDirectoryContents(
          item.path,
          `${destinationNovelPath}/${restoredChapterId}`,
          counters,
        );
        continue;
      }

      // The mapping does not cover this archived chapter directory. Keep its
      // resources at their original staging path and record a pending item;
      // the staging root is cleared only once no such group remains.
      const files = await listRelativeFiles(item.path);
      if (files.length > 0) {
        pendingChapters.push({
          pluginId: mapping.pluginId,
          backupNovelId: mapping.backupNovelId,
          chapterKey: item.name,
          stagingChapterPath: item.path,
          files,
        });
      }
    }
  }

  if (pendingChapters.length > 0) {
    const journal: PendingNovelFilesJournal = {
      version: PENDING_NOVEL_FILES_JOURNAL_VERSION,
      stagingPath,
      updatedAt: new Date().toISOString(),
      entries: pendingChapters,
    };
    await NativeFile.writeFile(
      `${stagingPath}/${PENDING_NOVEL_FILES_JOURNAL}`,
      JSON.stringify(journal, null, 2),
    );
    return {
      ...counters,
      pendingChapters,
      stagingCleared: false,
    };
  }

  // Any error above throws before this point, leaving the staging tree
  // intact so the same call can be replayed against the remaining files.
  if (await NativeFile.exists(stagingPath)) {
    await NativeFile.unlink(stagingPath);
  }
  return {
    ...counters,
    pendingChapters: [],
    stagingCleared: true,
  };
};

export const restoreLegacyFiles = async (
  stagingPath: string,
  novelMappings: RestoredNovelMapping[],
): Promise<void> => {
  await mergeDirectoryContents(`${stagingPath}/Plugins`, PLUGIN_STORAGE, {
    movedFileCount: 0,
    keptExistingFileCount: 0,
  });
  const result = await restoreNovelFiles(
    `${stagingPath}/Novels`,
    novelMappings,
  );
  if (result.stagingCleared && (await NativeFile.exists(stagingPath))) {
    await NativeFile.unlink(stagingPath);
  }
};
