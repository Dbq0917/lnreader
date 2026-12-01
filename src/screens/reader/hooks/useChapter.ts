import { ChapterInfo, NovelInfo } from '@database/types';
import { useNovelActions, useNovelValue } from '@screens/novel/NovelContext';
import { useFullscreenMode } from '@hooks';
import { useIsFocused } from '@react-navigation/native';
import {
  RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import WebView from 'react-native-webview';
import useChapterLoader from './useChapterLoader';
import useChapterProgress from './useChapterProgress';
import useReaderControls from './useReaderControls';

export default function useChapter(
  webViewRef: RefObject<WebView | null>,
  initialChapter: ChapterInfo,
  novel: NovelInfo,
) {
  const {
    setLastRead,
    markChapterRead,
    updateChapterProgress,
    increaseTimeSpent,
    chapterTextCache,
  } = useNovelActions();
  const novelSettings = useNovelValue('novelSettings');
  const isFocused = useIsFocused();

  const [hidden, setHidden] = useState(true);
  const hiddenRef = useRef(hidden);
  const { setImmersiveMode, showStatusAndNavBar } =
    useFullscreenMode(hiddenRef);

  const {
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
  } = useChapterLoader({
    initialChapter,
    novel,
    chapterTextCache,
    excludedScanlators: novelSettings?.excludedScanlators,
  });

  const { saveProgress, onUserInteraction, isTTSReadingRef } =
    useChapterProgress({
      chapter,
      chapterRef,
      documentChaptersRef,
      novel,
      isFocused,
      setLastRead,
      markChapterRead,
      updateChapterProgress,
      increaseTimeSpent,
    });

  useReaderControls(webViewRef, isFocused);

  useEffect(() => {
    hiddenRef.current = hidden;
  }, [hidden]);

  const searchChapterText = useCallback(
    (text: string) => {
      webViewRef.current?.injectJavaScript(
        `window.readerSearch?.search(${JSON.stringify(text)}); true;`,
      );
    },
    [webViewRef],
  );

  const clearChapterSearch = useCallback(() => {
    webViewRef.current?.injectJavaScript('window.readerSearch?.clear(); true;');
  }, [webViewRef]);

  const navigateChapterSearch = useCallback(
    (direction: 'NEXT' | 'PREV', text: string) => {
      const method = direction === 'NEXT' ? 'next' : 'previous';
      webViewRef.current?.injectJavaScript(
        `window.readerSearch?.${method}(${JSON.stringify(text)}); true;`,
      );
    },
    [webViewRef],
  );

  const hideHeader = useCallback(() => {
    const nextHidden = !hiddenRef.current;
    // Updated here as well as in the effect below so two taps within the same
    // tick cannot both read the pre-toggle value.
    hiddenRef.current = nextHidden;
    webViewRef.current?.injectJavaScript(
      `reader.hidden.val = ${nextHidden ? 'true' : 'false'}`,
    );
    if (nextHidden) {
      setImmersiveMode();
    } else {
      showStatusAndNavBar();
    }
    setHidden(nextHidden);
  }, [setImmersiveMode, showStatusAndNavBar, webViewRef]);

  /**
   * Everything except `hidden`, which toggles on every tap on the page. Keeping
   * it out of this object is what lets the WebView, the drawer and the searchbar
   * skip re-rendering when the reader UI is shown or hidden.
   */
  const chapterContext = useMemo(
    () => ({
      chapter,
      nextChapter,
      prevChapter,
      error,
      loading,
      chapterText,
      documentChapter,
      hiddenRef,
      setHidden,
      saveProgress,
      activateChapter,
      loadChapterAfter,
      getRebuildTarget,
      dropChapters,
      hideHeader,
      navigateChapter,
      navigateChapterSearch,
      searchChapterText,
      clearChapterSearch,
      refetch,
      setChapter,
      setLoading,
      getChapter,
      onUserInteraction,
      isTTSReadingRef,
    }),
    [
      chapter,
      nextChapter,
      prevChapter,
      error,
      loading,
      chapterText,
      documentChapter,
      saveProgress,
      activateChapter,
      loadChapterAfter,
      getRebuildTarget,
      dropChapters,
      hideHeader,
      navigateChapter,
      navigateChapterSearch,
      searchChapterText,
      clearChapterSearch,
      refetch,
      getChapter,
      setChapter,
      setLoading,
      onUserInteraction,
      isTTSReadingRef,
    ],
  );

  return { hidden, chapterContext };
}
