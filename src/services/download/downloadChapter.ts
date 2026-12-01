import * as cheerio from 'cheerio';
import { NOVEL_STORAGE } from '@utils/Storages';
import { Plugin, PluginError } from '@plugins/types';
import { downloadFile } from '@plugins/helpers/fetch';
import { getPlugin } from '@plugins/pluginManager';
import { getString } from '@i18n/translations';
import {
  getChapter,
  resetChapterDownloaded,
} from '@database/queries/ChapterQueries';
import { sleep } from '@utils/sleep';
import { getChapterDownloadCooldownMs } from '@hooks/persisted/useSettings';
import { getNovelById } from '@database/queries/NovelQueries';
import { dbManager } from '@database/db';
import { chapterSchema } from '@database/schema';
import type {
  BackgroundTaskExecutionContext,
  TaskProgressUpdater,
} from '@services/backgroundTasks/contracts';
import NativeFile from '@modules/native-file';
import { eq } from 'drizzle-orm';
import { parseDownloadCheckpoint } from './downloadCheckpoint';

export const getChapterFolderPath = (
  pluginId: string,
  novelId: number,
  chapterId: number,
): string => `${NOVEL_STORAGE}/${pluginId}/${novelId}/${chapterId}`;

export const getChapterIndexPath = (
  pluginId: string,
  novelId: number,
  chapterId: number,
): string => `${getChapterFolderPath(pluginId, novelId, chapterId)}/index.html`;

const createChapterFolder = async (data: {
  pluginId: string;
  novelId: number;
  chapterId: number;
}): Promise<string> => {
  const { pluginId, novelId, chapterId } = data;
  const chapterFolder = getChapterFolderPath(pluginId, novelId, chapterId);
  await NativeFile.mkdir(chapterFolder);
  const nomediaPath = chapterFolder + '/.nomedia';
  await NativeFile.writeFile(nomediaPath, ',');
  return chapterFolder;
};

const downloadFiles = async (
  html: string,
  plugin: Plugin,
  novelId: number,
  chapterId: number,
): Promise<void> => {
  const folder = await createChapterFolder({
    pluginId: plugin.id,
    novelId,
    chapterId,
  });
  const loadedCheerio = cheerio.load(html);
  const imgs = loadedCheerio('img').toArray();
  for (let i = 0; i < imgs.length; i++) {
    const elem = loadedCheerio(imgs[i]);
    const url = elem.attr('src');
    if (url) {
      const fileurl = `${folder}/${i}.b64.png`;
      elem.attr('src', 'file://' + fileurl);
      try {
        const absoluteURL = new URL(url, plugin.site).href;
        await downloadFile(absoluteURL, fileurl, plugin.imageRequestInit);
      } catch (e) {
        elem.attr('alt', String(e));
      }
    }
  }
  await NativeFile.writeFile(folder + '/index.html', loadedCheerio.html());
};

const downloadChapter = async (chapterId: number) => {
  const chapter = await getChapter(chapterId);
  if (!chapter) {
    throw new Error('Chapter not found with id: ' + chapterId);
  }
  if (chapter.isDownloaded) {
    return;
  }
  const novel = await getNovelById(chapter.novelId);
  if (!novel) {
    throw new Error('Novel not found for chapter: ' + chapter.name);
  }
  const plugin = getPlugin(novel.pluginId);
  if (!plugin) {
    throw new Error(getString('downloadScreen.pluginNotFound'));
  }
  const chapterText = await plugin.parseChapter(chapter.path);
  if (chapterText && chapterText.length) {
    await downloadFiles(chapterText, plugin, novel.id, chapter.id);

    await dbManager.write(async tx => {
      tx.update(chapterSchema)
        .set({ isDownloaded: true })
        .where(eq(chapterSchema.id, chapter.id))
        .run();
    });

    await sleep(getChapterDownloadCooldownMs());
  } else {
    throw new Error(getString('downloadScreen.chapterEmptyOrScrapeError'));
  }
};

const isRateLimitError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const { code, status } = error as { code?: unknown; status?: unknown };
  return code === PluginError.RateLimited || status === 429;
};

const formatErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

type DownloadBatchChapter = {
  chapterId: number;
  chapterName: string;
};

/**
 * Reconciles the batch against the chapter directories before the
 * checkpointed run continues. A task killed mid-download followed by system
 * cleanup can leave chapters the checkpoint already passed marked downloaded
 * while their `index.html` is gone, so the reader opens blank pages.
 * Missing files clear the stale downloaded flag in place; checkpoint-passed
 * indices are returned for replay, while chapters with intact files are
 * untouched. Indices the forward loop has not reached yet are repaired via
 * the flag reset alone.
 */
const reconcileMissingChapterFiles = async (
  chapters: DownloadBatchChapter[],
  nextIndex: number,
  taskLocation: { pluginId?: string; novelId?: number },
): Promise<number[]> => {
  let pluginId = taskLocation.pluginId;
  let novelId = taskLocation.novelId;

  // Tasks persisted before pluginId/novelId were added to the payload only
  // carry chapter ids, so resolve the shared novel location from the first
  // chapter row.
  if ((!pluginId || novelId === undefined) && chapters.length > 0) {
    const firstChapter = await getChapter(chapters[0].chapterId);
    novelId ??= firstChapter?.novelId;
    if (!pluginId && novelId !== undefined) {
      const novel = await getNovelById(novelId);
      pluginId = novel?.pluginId;
    }
  }

  if (!pluginId || novelId === undefined) {
    return [];
  }

  const repairIndices: number[] = [];

  for (let index = 0; index < chapters.length; index += 1) {
    const chapterId = chapters[index].chapterId;
    const indexPath = getChapterIndexPath(pluginId, novelId, chapterId);

    let hasIndexFile = false;
    try {
      hasIndexFile = await NativeFile.exists(indexPath);
    } catch {
      // A failed inspection is treated as missing so the chapter is repaired
      // through the normal download path instead of staying stale.
      hasIndexFile = false;
    }

    if (hasIndexFile) {
      continue;
    }

    const chapter = await getChapter(chapterId);
    if (chapter?.isDownloaded) {
      await resetChapterDownloaded(chapterId);
    }

    if (index < nextIndex) {
      repairIndices.push(index);
    }
  }

  return repairIndices;
};

export const downloadChapters = async (
  {
    novelName,
    chapters,
    pluginId,
    novelId,
  }: {
    novelName: string;
    chapters: { chapterId: number; chapterName: string }[];
    pluginId?: string;
    novelId?: number;
  },
  setMeta: TaskProgressUpdater,
  context: BackgroundTaskExecutionContext,
) => {
  if (!chapters.length) return;

  const checkpoint = parseDownloadCheckpoint(
    context.checkpoint,
    chapters.length,
  );
  const failures = [...checkpoint.failures];

  const repairIndices = await reconcileMissingChapterFiles(
    chapters,
    checkpoint.nextIndex,
    { pluginId, novelId },
  );

  const processChapter = async (
    index: number,
    checkpointNextIndex: number,
  ): Promise<void> => {
    const chapter = chapters[index];
    let firstFailure: string | undefined;
    const recordFailure = (error: unknown) => {
      const failure = `${chapter.chapterName}: ${formatErrorMessage(error)}`;
      if (failures.length === 0) firstFailure = failure;
      failures.push(failure);
    };

    setMeta(meta => ({
      ...meta,
      isRunning: true,
      progress: index / chapters.length,
      progressText: `${index + 1}/${chapters.length} · ${chapter.chapterName}`,
    }));

    try {
      await downloadChapter(chapter.chapterId);
    } catch (error) {
      if (isRateLimitError(error)) {
        await sleep(Math.max(getChapterDownloadCooldownMs() * 2, 3500));
        setMeta(meta => ({
          ...meta,
          isRunning: true,
          progress: index / chapters.length,
          progressText: `${index + 1}/${chapters.length} · ${
            chapter.chapterName
          }`,
        }));
        try {
          await downloadChapter(chapter.chapterId);
        } catch (retryError) {
          recordFailure(retryError);
        }
      } else {
        recordFailure(error);
      }
    }

    await context.updateCheckpoint(
      JSON.stringify({ nextIndex: checkpointNextIndex, failures }),
    );
    if (firstFailure !== undefined) {
      await context.postWarning(
        getString('notifications.chapterDownloadFailed', { novelName }),
        firstFailure,
      );
    }
  };

  // Replay wiped chapters behind the checkpoint high-water mark first, keeping
  // the persisted cursor at checkpoint.nextIndex so later progress is never
  // rolled back. Failed repairs still land in `failures` and the checkpoint.
  for (const index of repairIndices) {
    await processChapter(index, checkpoint.nextIndex);
  }

  for (let index = checkpoint.nextIndex; index < chapters.length; index += 1) {
    await processChapter(index, index + 1);
  }

  setMeta(meta => ({
    ...meta,
    progress: 1,
    isRunning: false,
  }));

  if (failures.length) {
    throw new Error(
      `${failures.length} of ${
        chapters.length
      } chapters failed: ${failures.join('; ')}`,
    );
  }
};
