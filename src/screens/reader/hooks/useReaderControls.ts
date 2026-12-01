import { useChapterGeneralSettings } from '@hooks/persisted';
import NativeVolumeButtonListener from '@modules/native-volume-button-listener';
import { useEventListener } from 'expo';
import defaultTo from 'lodash-es/defaultTo';
import { RefObject, useEffect, useRef } from 'react';
import { Dimensions } from 'react-native';
import WebView from 'react-native-webview';

/**
 * The reader that turned the volume buttons on. A novel link leaves the reader
 * mounted under a second one, so a reader that goes away must not turn them
 * off for the reader that is in front again.
 */
let volumeButtonsOwner: object | null = null;

/**
 * Binds reader-only hardware controls. Speech has its own owner in
 * `useTtsSession` because speech may outlive focus for background playback.
 */
export default function useReaderControls(
  webViewRef: RefObject<WebView | null>,
  isFocused: boolean,
) {
  const {
    autoScroll,
    autoScrollInterval,
    autoScrollOffset,
    useVolumeButtons,
    volumeButtonsOffset,
    pageReader,
    pageReaderInvertVolumeButtons,
  } = useChapterGeneralSettings();

  const volumeButtonOffset = defaultTo(
    volumeButtonsOffset,
    Math.round(Dimensions.get('window').height * 0.75),
  );

  const volumeUpDelta = pageReaderInvertVolumeButtons ? 1 : -1;
  const volumeDownDelta = pageReaderInvertVolumeButtons ? -1 : 1;

  const turnPage = (pageDelta: number, scrollDirection: number) => {
    // Every mounted reader gets the key events.
    if (!isFocused) {
      return;
    }
    webViewRef.current?.injectJavaScript(`(()=>{
      const isPaged = ${Boolean(pageReader)};
      if (isPaged && window.pageReader) {
        window.pageReader.movePage((window.pageReader.page?.val ?? 0) ${
          pageDelta >= 0 ? '+' : '-'
        } 1);
      } else {
        window.scrollBy({top: ${
          volumeButtonOffset * scrollDirection
        }, behavior: window.reader?.scrollBehavior?.() ?? 'smooth'});
      }
    })()`);
  };

  useEventListener(NativeVolumeButtonListener, 'VolumeUp', () => {
    turnPage(volumeUpDelta, -1);
  });
  useEventListener(NativeVolumeButtonListener, 'VolumeDown', () => {
    turnPage(volumeDownDelta, 1);
  });
  useEventListener(NativeVolumeButtonListener, 'PageUp', () => {
    turnPage(-1, -1);
  });
  useEventListener(NativeVolumeButtonListener, 'PageDown', () => {
    turnPage(1, 1);
  });

  useEffect(() => {
    if (!isFocused) {
      return;
    }
    const owner = {};
    volumeButtonsOwner = owner;
    NativeVolumeButtonListener.setActive(useVolumeButtons);
    return () => {
      if (volumeButtonsOwner === owner) {
        volumeButtonsOwner = null;
        NativeVolumeButtonListener.setActive(false);
      }
    };
  }, [isFocused, useVolumeButtons]);

  const scrollInterval = useRef<ReturnType<typeof setInterval> | null>(null);
  useEffect(() => {
    if (!autoScroll || !isFocused) {
      return undefined;
    }

    scrollInterval.current = setInterval(() => {
      webViewRef.current?.injectJavaScript(`(()=>{
        window.scrollBy({top:${defaultTo(
          autoScrollOffset,
          Dimensions.get('window').height,
        )},behavior:window.reader?.scrollBehavior?.() ?? 'smooth'})
      })()`);
    }, autoScrollInterval * 1000);

    return () => {
      if (scrollInterval.current) {
        clearInterval(scrollInterval.current);
        scrollInterval.current = null;
      }
    };
  }, [autoScroll, autoScrollInterval, autoScrollOffset, isFocused, webViewRef]);
}
