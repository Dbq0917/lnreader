import dayjs from 'dayjs';
import calendar from 'dayjs/plugin/calendar';
import type { ChapterRow, ChapterRowFormat } from '@modules/nitro-chapter-list';
import type { ChapterInfo } from '@database/types';
import { getString, localization } from '@i18n/translations';
import type { DateFormat } from '@utils/dateFormat';

export interface ChapterRowSettings {
  showChapterTitles: boolean;
  dateFormat: DateFormat;
  relativeTimestamps: boolean;
}

/**
 * A chapter's raw row values. Native formats the text when the row is bound;
 * JS only parses the release time, with the same dayjs parsing `formatDate`
 * uses, because sources store it as free-form text.
 */
export const toChapterRow = (chapter: ChapterInfo): ChapterRow => {
  let releaseTime: number | undefined;
  let releaseText = '';
  if (chapter.releaseTime) {
    const date = dayjs(chapter.releaseTime);
    if (date.isValid()) {
      releaseTime = date.valueOf();
    } else {
      releaseText = chapter.releaseTime;
    }
  }
  return {
    id: chapter.id,
    name: chapter.name,
    numberText:
      chapter.chapterNumber === null || chapter.chapterNumber === undefined
        ? ''
        : String(chapter.chapterNumber),
    releaseTime,
    releaseText,
    scanlator: chapter.scanlator ?? '',
    progress: chapter.progress ?? 0,
    unread: !!chapter.unread,
    bookmarked: !!chapter.bookmark,
    downloaded: !!chapter.isDownloaded,
  };
};

dayjs.extend(calendar);

const DAYS_IN_WEEK = 7;

/**
 * Everything native needs to format rows exactly like `ChapterItem`:
 * translated templates, and the relative-date labels and month names produced
 * by the same dayjs calls `formatDate` makes. The labels depend only on the
 * weekday, so native can pick them for any "today".
 */
export const buildChapterRowFormat = ({
  showChapterTitles,
  dateFormat,
  relativeTimestamps,
}: ChapterRowSettings): ChapterRowFormat => {
  // Any day works; dayjs' calendar labels depend only on the day offset and
  // the weekday, never on the date or time.
  const reference = dayjs(new Date(2024, 0, 10, 12));
  const lastWeek: string[] = [];
  const nextWeek: string[] = [];
  for (let i = 0; i < DAYS_IN_WEEK; i++) {
    const day = reference.add(i, 'day');
    lastWeek[day.day()] = day.calendar(day.add(3, 'day'));
    nextWeek[day.day()] = day.calendar(day.subtract(3, 'day'));
  }
  return {
    showChapterTitles,
    chapterTitleTemplate: getString('novelScreen.chapterChapnum', {
      num: '%{num}',
    }),
    progressTemplate: getString('novelScreen.progress', {
      progress: '%{progress}',
    }),
    dateFormat,
    relativeDates: relativeTimestamps,
    locale: localization,
    sameDay: reference.calendar(reference),
    lastDay: reference.subtract(1, 'day').calendar(reference),
    nextDay: reference.add(1, 'day').calendar(reference),
    lastWeek,
    nextWeek,
    monthsShort: Array.from({ length: 12 }, (_, month) =>
      dayjs(new Date(2024, month, 15)).format('MMM'),
    ),
  };
};

const sameRow = (a: ChapterRow, b: ChapterRow) =>
  a === b ||
  (a.id === b.id &&
    a.name === b.name &&
    a.numberText === b.numberText &&
    a.releaseTime === b.releaseTime &&
    a.releaseText === b.releaseText &&
    a.scanlator === b.scanlator &&
    a.progress === b.progress &&
    a.unread === b.unread &&
    a.bookmarked === b.bookmarked &&
    a.downloaded === b.downloaded);

/** What the native store currently holds, as last synced. */
export interface ChapterListSnapshot {
  /** Changes whenever the list is replaced (novel, page, sort, filter). */
  key: string;
  total: number;
  rows: readonly ChapterRow[];
}

export type ChapterListOp =
  | { type: 'reset'; total: number }
  | { type: 'setRows'; start: number; rows: ChapterRow[] }
  /**
   * Overwrites positions `start..start+rows.length-1` with `rows`, then
   * removes or grows the list by `deltaCount` right after them. One native
   * call, so RecyclerView keeps its scroll anchor through inserts and
   * deletions (stable ids map the visible rows to their new positions).
   */
  | {
      type: 'replaceRows';
      start: number;
      rows: ChapterRow[];
      /** Negative when rows were removed, positive when inserted, 0 when only overwritten. */
      deltaCount: number;
    }
  | { type: 'updateRows'; rows: ChapterRow[] }
  /**
   * Not a store call: native still shows rows `start..end-1` from before JS
   * reloaded a shorter prefix of the same list. They should be reloaded.
   */
  | { type: 'staleRows'; start: number; end: number };

/**
 * The fewest store calls that turn `prev` into `next`.
 *
 * Loaded rows are always a prefix of the list, so a new batch is an append
 * (`setRows`) and edits keep positions (`updateRows`). Inserts and deletes (a
 * source pins a chapter at the top, or drops one in the middle) shift every
 * row after them; the common prefix and suffix stay id-stable, and only the
 * segment in between is rewritten with one `replaceRows`, which overwrites the
 * changed rows, reorders the shared tail in order and grows or shrinks the list
 * by the right amount, even though the total changed. Rows carry their
 * read/download state with them, and RecyclerView's stable ids keep the scroll
 * anchor. Reloading a shorter prefix of the same list (the novel store does
 * this after downloads) keeps the rows native already shows and reports them
 * as `staleRows`, instead of blanking them. A whole-list reset is only allowed
 * for a new key; any same-key change is some combination of edited rows, an
 * appended batch and one rewritten middle segment.
 */
export const planChapterListSync = (
  prev: ChapterListSnapshot | null,
  next: ChapterListSnapshot,
): ChapterListOp[] => {
  const replace = (): ChapterListOp[] => {
    const ops: ChapterListOp[] = [{ type: 'reset', total: next.total }];
    if (next.rows.length > 0) {
      ops.push({ type: 'setRows', start: 0, rows: next.rows.slice() });
    }
    return ops;
  };

  if (!prev || prev.key !== next.key) {
    return replace();
  }

  // Common prefix: rows with the same id keep their position.
  const shared = Math.min(prev.rows.length, next.rows.length);
  let prefix = 0;
  while (prefix < shared && prev.rows[prefix]?.id === next.rows[prefix]?.id) {
    prefix++;
  }

  // Common suffix by id, not by position. After an insert/delete the whole
  // loaded batch can shift by one (a refresh re-fetches just the first batch),
  // so the tail's ids match while every position is off. Anchor on the last
  // row's previous position and walk backwards while the order is intact.
  const prevPositionById = new Map<number, number>();
  prev.rows.forEach((row, index) => prevPositionById.set(row.id, index));
  let suffix = 0;
  const anchor = prevPositionById.get(next.rows[next.rows.length - 1]?.id);
  if (anchor !== undefined && anchor >= prefix) {
    let prevIndex = anchor;
    let nextIndex = next.rows.length - 1;
    while (
      nextIndex >= prefix &&
      prevIndex >= prefix &&
      prev.rows[prevIndex]?.id === next.rows[nextIndex]?.id
    ) {
      suffix++;
      prevIndex--;
      nextIndex--;
    }
  }

  const updated: ChapterRow[] = [];
  for (let i = 0; i < prefix; i++) {
    const before = prev.rows[i];
    const after = next.rows[i];
    if (before !== after && !sameRow(before, after)) {
      updated.push(after);
    }
  }

  const ops: ChapterListOp[] = [];
  if (updated.length > 0) {
    ops.push({ type: 'updateRows', rows: updated });
  }

  const prevSegmentEnd = prev.rows.length - suffix;
  const nextSegmentEnd = next.rows.length - suffix;
  const oldSegmentLength = prevSegmentEnd - prefix;
  const newSegmentLength = nextSegmentEnd - prefix;
  const lengthDelta = next.rows.length - prev.rows.length;
  // Native's list size tracks the filtered total, not just the loaded prefix:
  // a refresh hands back one batch either way, so the structural size change
  // comes from the total, while `lengthDelta` only tells append from reload.
  const totalDelta = next.total - prev.total;

  if (suffix > 0 && oldSegmentLength + newSegmentLength > 0) {
    // A shared suffix has to move to a new position: rewrite the middle segment
    // in one structural call (overwrite + size delta) so the tail rows keep
    // their id and RecyclerView's stable ids hold the scroll anchor.
    ops.push({
      type: 'replaceRows',
      start: prefix,
      rows: next.rows.slice(prefix, prefix + newSegmentLength),
      deltaCount: totalDelta,
    });
  } else if (lengthDelta > 0 && prefix === prev.rows.length) {
    // Pure append (a freshly loaded batch): nothing was replaced, only added.
    if (totalDelta === 0) {
      ops.push({
        type: 'setRows',
        start: prev.rows.length,
        rows: next.rows.slice(prev.rows.length),
      });
    } else {
      // The source also changed the total while the batch loaded: fold the size
      // change into the append so native's count stays equal to the total.
      ops.push({
        type: 'replaceRows',
        start: prev.rows.length,
        rows: next.rows.slice(prev.rows.length),
        deltaCount: totalDelta,
      });
    }
  } else if (
    lengthDelta < 0 &&
    prev.total === next.total &&
    prefix === next.rows.length
  ) {
    // The same list was reloaded with fewer loaded batches: native still shows
    // the dropped rows and the total is unchanged, so ask for them again
    // rather than remove them. A real delete shrinks the total and is handled
    // by the `replaceRows` branch above.
    ops.push({
      type: 'staleRows',
      start: next.rows.length,
      end: prev.rows.length,
    });
  }
  return ops;
};

/** True when both sets hold the same ids. */
export const sameIdSet = (
  a: ReadonlySet<number> | null,
  b: ReadonlySet<number>,
) => {
  if (!a || a.size !== b.size) {
    return false;
  }
  for (const id of b) {
    if (!a.has(id)) {
      return false;
    }
  }
  return true;
};
