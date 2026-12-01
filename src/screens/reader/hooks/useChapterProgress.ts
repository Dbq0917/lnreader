import { getChapter as getDbChapter } from '@database/queries/ChapterQueries';
import { insertHistory } from '@database/queries/HistoryQueries';
import { ChapterInfo, NovelInfo } from '@database/types';
import {
  useAppSettings,
  useLibrarySettings,
  useTrackedNovel,
  useTracker,
} from '@hooks/persisted';
import { runWhenIdle } from '@utils/runWhenIdle';
import { parseChapterNumber } from '@utils/parseChapterNumber';
import { RefObject, useCallback, useEffect, useRef } from 'react';
import useTimeTracking from './useTimeTracking';

type UseChapterProgressOptions = {
  chapter: ChapterInfo;
  chapterRef: RefObject<ChapterInfo>;
  documentChaptersRef: RefObject<Map<number, ChapterInfo>>;
  novel: NovelInfo;
  isFocused: boolean;
  setLastRead: (chapter: ChapterInfo) => void;
  markChapterRead: (chapterId: number) => void;
  updateChapterProgress: (chapterId: number, progress: number) => void;
  increaseTimeSpent: (chapterId: number, elapsed: number) => void;
};

/**
 * Owns every database write made while reading: progress, read state, tracker
 * progress, history, last-read and elapsed reading time.
 */
export default function useChapterProgress({
  chapter,
  chapterRef,
  documentChaptersRef,
  novel,
  isFocused,
  setLastRead,
  markChapterRead,
  updateChapterProgress,
  increaseTimeSpent,
}: UseChapterProgressOptions) {
  const { incognitoMode } = useLibrarySettings();
  const { timeTrackingEnabled, inactivityTimeoutMs } = useAppSettings();
  const { tracker } = useTracker();
  const { trackedNovel, updateAllTrackedNovels } = useTrackedNovel(novel.id);

  const { onUserInteraction, isTTSReadingRef } = useTimeTracking(
    chapter.id,
    incognitoMode || false,
    inactivityTimeoutMs,
    timeTrackingEnabled,
    increaseTimeSpent,
    isFocused,
  );

  const updateTracker = useCallback(
    (chapterName: string) => {
      const chapterNumber = parseChapterNumber(novel.name, chapterName);
      if (tracker && trackedNovel && chapterNumber > trackedNovel.progress) {
        updateAllTrackedNovels({ progress: chapterNumber });
      }
    },
    [novel.name, trackedNovel, tracker, updateAllTrackedNovels],
  );

  const markedReadRef = useRef<number | undefined>(undefined);
  /**
   * `chapterId` names the chapter the progress belongs to, which is not
   * necessarily the current one: infinite scrolling reports a chapter as read
   * as the reader scrolls out of it.
   */
  const saveProgress = useCallback(
    (percentage: number, chapterId?: number) => {
      const target =
        chapterId === undefined
          ? chapterRef.current
          : documentChaptersRef.current.get(chapterId);
      // Unknown ids come from a document that has since been replaced.
      if (!target) {
        return;
      }
      const progress = percentage > 100 ? 100 : percentage;
      // The latest position, even after scrolling back and in incognito mode:
      // a rebuilt reader document restores where the reader actually is.
      const updated = { ...target, progress };
      documentChaptersRef.current.set(updated.id, updated);
      if (chapterRef.current.id === updated.id) {
        chapterRef.current = updated;
      }
      if (incognitoMode) {
        return;
      }
      updateChapterProgress(target.id, progress);

      // Progress is reported repeatedly while reading the end of a chapter;
      // marking it read (and pushing it to the tracker, which is a network
      // call) only has to happen once.
      if (percentage >= 97 && markedReadRef.current !== target.id) {
        // a relative number
        markedReadRef.current = target.id;
        markChapterRead(target.id);
        updateTracker(target.name);
      }
    },
    [
      chapterRef,
      documentChaptersRef,
      incognitoMode,
      markChapterRead,
      updateChapterProgress,
      updateTracker,
    ],
  );

  // Keep the history/last-read entry up to date, off the critical path of the
  // chapter load: neither write is needed to render the chapter.
  useEffect(() => {
    if (incognitoMode) {
      return undefined;
    }

    const chapterId = chapter.id;
    let started = false;
    const cancel = runWhenIdle(() => {
      started = true;
      insertHistory(chapterId);
      getDbChapter(chapterId).then(result => result && setLastRead(result));
    });

    return () => {
      cancel();
      if (!started) {
        insertHistory(chapterId);
      }
      getDbChapter(chapterId).then(result => result && setLastRead(result));
    };
  }, [incognitoMode, setLastRead, chapter.id]);

  return { saveProgress, onUserInteraction, isTTSReadingRef };
}
