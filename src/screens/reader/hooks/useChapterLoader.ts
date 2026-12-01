import {
  getChapter as getDbChapter,
  getChapterCount,
  getNextChapter,
  getPrevChapter,
  insertChapters,
} from '@database/queries/ChapterQueries';
import { ChapterInfo, NovelInfo } from '@database/types';
import { ChapterTextCacheApi } from '@hooks/persisted/useNovel/store/novelStore.types';
import NativeFile from '@modules/native-file';
import { getString } from '@i18n/translations';
import { fetchChapter, fetchPage } from '@services/plugin/fetch';
import { NOVEL_STORAGE } from '@utils/Storages';
import { runWhenIdle } from '@utils/runWhenIdle';
import { showToast } from '@utils/showToast';
import { useCallback, useEffect, useRef, useState } from 'react';
import { markChapterRequest } from '../utils/readerShell';
import { sanitizeChapterText } from '../utils/sanitizeChapterText';

type AdjacentChapters = [
  nextChapter: ChapterInfo | undefined,
  prevChapter: ChapterInfo | undefined,
];

/** Stable identity so resetting the adjacent chapters never renders twice. */
const NO_ADJACENT_CHAPTERS: AdjacentChapters = [undefined, undefined];

type UseChapterLoaderOptions = {
  initialChapter: ChapterInfo;
  novel: NovelInfo;
  chapterTextCache: ChapterTextCacheApi;
  excludedScanlators?: string[];
};

/**
 * Owns the chapter document: the chapter being read, the HTML currently shown,
 * adjacent chapter lookups and the cache shared with infinite scrolling.
 */
export default function useChapterLoader({
  initialChapter,
  novel,
  chapterTextCache,
  excludedScanlators: initialExcludedScanlators,
}: UseChapterLoaderOptions) {
  /** The chapter being read. */
  const [chapter, setChapter] = useState(initialChapter);
  /**
   * The chapter the reader document was built for. It only differs from
   * `chapter` once infinite scrolling has carried the reader into a chapter
   * appended below it.
   */
  const [documentChapter, setDocumentChapter] = useState(initialChapter);
  const [loading, setLoading] = useState(true);
  const [chapterText, setChapterText] = useState('');
  const [error, setError] = useState<string>();

  const [[nextChapter, prevChapter], setAdjacentChapter] =
    useState<AdjacentChapters>(NO_ADJACENT_CHAPTERS);

  /**
   * Mirrors of state that async work reads. Keeping them in refs is what makes
   * the chapter actions referentially stable: an unstable action would
   * invalidate the whole ChapterContext value on every chapter change and
   * re-render the appbar, footer, drawer and WebView with it.
   */
  const chapterRef = useRef(chapter);
  const adjacentChapterRef = useRef<AdjacentChapters>(NO_ADJACENT_CHAPTERS);
  const excludedScanlatorsRef = useRef(initialExcludedScanlators);
  /** Increments on every load so a superseded load can never publish state. */
  const loadIdRef = useRef(0);
  /** Increments on every adjacent lookup so only the latest one publishes. */
  const adjacentRequestIdRef = useRef(0);
  /** Every chapter in the reader document, by id. */
  const documentChaptersRef = useRef(new Map<number, ChapterInfo>());
  const documentHtmlRef = useRef(new Map<number, string>());

  useEffect(() => {
    // Progress saved since `chapter` was set lives only on the ref.
    if (chapterRef.current.id !== chapter.id) {
      chapterRef.current = chapter;
    }
  }, [chapter]);

  useEffect(() => {
    adjacentChapterRef.current = [nextChapter, prevChapter];
  }, [nextChapter, prevChapter]);

  useEffect(() => {
    excludedScanlatorsRef.current = initialExcludedScanlators;
  }, [initialExcludedScanlators]);

  /**
   * Reads the chapter from local storage, falling back to the plugin when it
   * is not downloaded. A single `readFile` doubles as the existence check to
   * save a native round trip on the critical path of a downloaded chapter.
   */
  const loadChapterText = useCallback(
    async (chap: ChapterInfo) => {
      const filePath = `${NOVEL_STORAGE}/${novel.pluginId}/${chap.novelId}/${chap.id}/index.html`;
      try {
        return await NativeFile.readFile(filePath);
      } catch {
        return await fetchChapter(novel.pluginId, chap.path);
      }
    },
    [novel.pluginId],
  );

  /**
   * Returns render-ready (sanitized) chapter HTML, reusing the novel-scoped
   * cache. Sanitizing before caching keeps `sanitize-html` – which is the most
   * expensive synchronous step of a chapter load – off the critical path for
   * prefetched chapters. In-flight loads are cached as promises so the same
   * chapter is never loaded twice concurrently.
   */
  const loadChapterHtml = useCallback(
    (chap: ChapterInfo): string | Promise<string> => {
      const cached = chapterTextCache.read(chap.id);
      if (cached) {
        return cached;
      }

      const pending = loadChapterText(chap).then(text => {
        const sanitized = sanitizeChapterText(
          novel.pluginId,
          novel.name,
          chap.name,
          text,
        );
        if (!text.trim()) {
          chapterTextCache.remove(chap.id);
        }
        return sanitized;
      });
      chapterTextCache.write(chap.id, pending);
      // Never keep a failed load in the cache, otherwise a retry would
      // resolve instantly with the same failure.
      pending.catch(() => chapterTextCache.remove(chap.id));

      return pending;
    },
    [chapterTextCache, loadChapterText, novel.name, novel.pluginId],
  );

  const prefetchChapter = useCallback(
    (chap?: ChapterInfo) => {
      if (!chap || chapterTextCache.read(chap.id)) {
        return;
      }
      // Deliberately deferred: prefetching during the current chapter's load
      // competes with it for the JS thread, storage and the network.
      runWhenIdle(() => {
        const pending = loadChapterHtml(chap);
        if (typeof pending !== 'string') {
          pending.catch(() => {});
        }
      });
    },
    [chapterTextCache, loadChapterHtml],
  );

  /**
   * Materialises the first/last chapter of an adjacent source page, fetching
   * that page from the plugin when it is not in the database yet.
   */
  const loadPageBoundaryChapter = useCallback(
    async (
      chap: ChapterInfo,
      page: string,
      direction: 'NEXT' | 'PREV',
      excludedScanlators: string[],
    ) => {
      const count = await getChapterCount(chap.novelId, page);
      if (count === 0) {
        const sourcePage = await fetchPage(novel.pluginId, novel.path, page);
        await insertChapters(
          chap.novelId,
          sourcePage.chapters.map(ch => ({ ...ch, page })),
        );
      }
      const query = direction === 'NEXT' ? getNextChapter : getPrevChapter;
      return query(
        chap.novelId,
        chap.position!,
        chap.page ?? '',
        excludedScanlators,
      );
    },
    [novel.path, novel.pluginId],
  );

  /** Pulls in the next source page when `chap` is the last of its page. */
  const loadNextPageChapter = useCallback(
    (chap: ChapterInfo, excludedScanlators: string[]) => {
      const totalPages = novel.totalPages ?? 0;
      const currentPage = Number(chap.page);
      if (totalPages > 0 && currentPage < totalPages) {
        return loadPageBoundaryChapter(
          chap,
          String(currentPage + 1),
          'NEXT',
          excludedScanlators,
        );
      }
      return Promise.resolve(undefined);
    },
    [loadPageBoundaryChapter, novel.totalPages],
  );

  /**
   * Resolves the neighbouring chapters *after* the current one is on screen.
   * These queries (and the page-boundary fetch above, which can hit the
   * network) used to gate the first paint even for downloaded chapters.
   */
  const resolveAdjacentChapters = useCallback(
    async (chap: ChapterInfo) => {
      const excludedScanlators = excludedScanlatorsRef.current || [];
      const loadId = loadIdRef.current;
      const requestId = ++adjacentRequestIdRef.current;
      const isStale = () =>
        loadId !== loadIdRef.current ||
        requestId !== adjacentRequestIdRef.current;
      const publish = (adjacent: AdjacentChapters) => {
        if (!isStale()) {
          setAdjacentChapter(adjacent);
        }
      };

      try {
        const [nextChapResult, prevChapResult] = await Promise.all([
          getNextChapter(
            chap.novelId,
            chap.position!,
            chap.page ?? '',
            excludedScanlators,
          ),
          getPrevChapter(
            chap.novelId,
            chap.position!,
            chap.page ?? '',
            excludedScanlators,
          ),
        ]);
        if (isStale()) {
          return;
        }

        let nextChap = nextChapResult;
        let prevChap = prevChapResult;
        publish([nextChap, prevChap]);
        prefetchChapter(nextChap);

        const currentPage = Number(chap.page);

        // Pull in the adjacent source pages if we are at a page boundary.
        if (!nextChap) {
          nextChap = await loadNextPageChapter(chap, excludedScanlators).catch(
            () => undefined,
          );
          if (isStale()) {
            return;
          }
          if (nextChap) {
            publish([nextChap, prevChap]);
            prefetchChapter(nextChap);
          }
        }
        if (!prevChap && currentPage > 1) {
          prevChap = await loadPageBoundaryChapter(
            chap,
            String(currentPage - 1),
            'PREV',
            excludedScanlators,
          ).catch(() => undefined);
          if (isStale()) {
            return;
          }
          if (prevChap) {
            publish([nextChap, prevChap]);
          }
        }
      } catch {
        // Neighbouring chapters are optional; the current chapter stays usable.
      }
    },
    [loadNextPageChapter, loadPageBoundaryChapter, prefetchChapter],
  );

  const getChapter = useCallback(
    async (navChapter?: ChapterInfo, canCommit?: () => boolean) => {
      const loadId = ++loadIdRef.current;
      const isStale = () => loadId !== loadIdRef.current;
      const requested = navChapter ?? chapterRef.current;
      markChapterRequest();

      try {
        // Start the text load first: it is the only thing needed to paint.
        const htmlPromise = loadChapterHtml(requested);
        const [dbChapter, html] = await Promise.all([
          navChapter ? undefined : getDbChapter(requested.id),
          htmlPromise,
        ]);
        if (isStale() || canCommit?.() === false) {
          return;
        }

        const chap = dbChapter ?? requested;
        documentChaptersRef.current = new Map([[chap.id, chap]]);
        documentHtmlRef.current = new Map([[chap.id, html]]);
        chapterRef.current = chap;
        setChapter(chap);
        setDocumentChapter(chap);
        setChapterText(html);
        setAdjacentChapter(NO_ADJACENT_CHAPTERS);
        setLoading(false);

        void resolveAdjacentChapters(chap);
        return { chapter: chap, html };
      } catch (e: any) {
        if (isStale() || canCommit?.() === false) {
          return;
        }
        setError(e.message);
        setLoading(false);
        return undefined;
      }
    },
    [loadChapterHtml, resolveAdjacentChapters],
  );

  /**
   * Makes a chapter that infinite scrolling appended to the document the
   * current one, without reloading the document.
   */
  const activateChapter = useCallback(
    (chapterId: number) => {
      const chap = documentChaptersRef.current.get(chapterId);
      if (!chap || chap.id === chapterRef.current.id) {
        return;
      }
      chapterRef.current = chap;
      setChapter(chap);
      void resolveAdjacentChapters(chap);
    },
    [resolveAdjacentChapters],
  );

  /**
   * Loads the chapter after `chapterId` for infinite scrolling, resolving to
   * `null` when there is none.
   */
  const loadChapterAfter = useCallback(
    async (chapterId: number) => {
      const documentChapters = documentChaptersRef.current;
      const after = documentChapters.get(chapterId);
      if (!after) {
        throw new Error(`Chapter ${chapterId} is not in the reader`);
      }
      const excludedScanlators = excludedScanlatorsRef.current || [];
      const next =
        (await getNextChapter(
          after.novelId,
          after.position!,
          after.page ?? '',
          excludedScanlators,
        )) ?? (await loadNextPageChapter(after, excludedScanlators));
      if (!next) {
        return null;
      }
      const html = await loadChapterHtml(next);
      documentChapters.set(next.id, next);
      documentHtmlRef.current.set(next.id, html);
      return { chapter: next, html };
    },
    [loadChapterHtml, loadNextPageChapter],
  );

  /**
   * What a rebuilt reader document must be made of: the chapter being read,
   * at the progress reached so far, rather than the chapter it was first
   * built for.
   */
  const getRebuildTarget = useCallback(() => {
    const active = chapterRef.current;
    const html = documentHtmlRef.current.get(active.id);
    return html === undefined ? undefined : { chapter: active, html };
  }, []);

  /**
   * Forgets the chapters infinite scrolling has dropped from the reader
   * document, so a long session does not keep every chapter it went through.
   */
  const dropChapters = useCallback((chapterIds: number[]) => {
    for (const id of chapterIds) {
      if (id !== chapterRef.current.id) {
        documentChaptersRef.current.delete(id);
        documentHtmlRef.current.delete(id);
      }
    }
  }, []);

  const navigateChapter = useCallback(
    async (position: 'NEXT' | 'PREV', canCommit?: () => boolean) => {
      const [next, prev] = adjacentChapterRef.current;
      const navChapter = position === 'NEXT' ? next : prev;

      if (navChapter) {
        return await getChapter(navChapter, canCommit);
      } else {
        showToast(
          position === 'NEXT'
            ? getString('readerScreen.noNextChapter')
            : getString('readerScreen.noPreviousChapter'),
        );
        return undefined;
      }
    },
    [getChapter],
  );

  const initialLoadRef = useRef(false);
  useEffect(() => {
    if (initialLoadRef.current) {
      return;
    }
    initialLoadRef.current = true;
    void getChapter();
  }, [getChapter]);

  const refetch = useCallback(() => {
    chapterTextCache.remove(chapterRef.current.id);
    setLoading(true);
    setError('');
    void getChapter();
  }, [chapterTextCache, getChapter]);

  return {
    chapter,
    documentChapter,
    loading,
    chapterText,
    error,
    nextChapter,
    prevChapter,
    chapterRef,
    documentChaptersRef,
    setChapter,
    setLoading,
    getChapter,
    refetch,
    navigateChapter,
    activateChapter,
    loadChapterAfter,
    getRebuildTarget,
    dropChapters,
  };
}
