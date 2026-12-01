import type { ChapterRow } from '@modules/nitro-chapter-list';
import {
  type ChapterListSnapshot,
  planChapterListSync,
} from '../chapterListSync';

const row = (id: number, name = `Chapter ${id}`): ChapterRow => ({
  id,
  name,
  numberText: String(id),
  releaseText: '',
  scanlator: '',
  progress: 0,
  unread: true,
  bookmarked: false,
  downloaded: false,
});

const rows = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => row(from + i));

const snapshot = (
  list: ChapterRow[],
  total = 2500,
  key = 'novel-1',
): ChapterListSnapshot => ({ key, total, rows: list });

describe('planChapterListSync', () => {
  it('resets and writes the first batch on the first sync', () => {
    const first = rows(1, 3);
    expect(planChapterListSync(null, snapshot(first))).toEqual([
      { type: 'reset', total: 2500 },
      { type: 'setRows', start: 0, rows: first },
    ]);
  });

  it('appends a newly loaded batch with one setRows', () => {
    const prev = rows(1, 1000);
    const next = [...prev, ...rows(1001, 2000)];
    expect(planChapterListSync(snapshot(prev), snapshot(next))).toEqual([
      { type: 'setRows', start: 1000, rows: next.slice(1000) },
    ]);
  });

  it('folds a total change into the batch append instead of resetting', () => {
    const prev = rows(1, 1000);
    const next = [...prev, ...rows(1001, 2000)];
    expect(
      planChapterListSync(snapshot(prev, 2500), snapshot(next, 2502)),
    ).toEqual([
      {
        type: 'replaceRows',
        start: 1000,
        rows: next.slice(1000),
        deltaCount: 2,
      },
    ]);
  });

  it('does nothing when the same rows are synced again', () => {
    const list = rows(1, 10);
    expect(planChapterListSync(snapshot(list), snapshot([...list]))).toEqual(
      [],
    );
  });

  it('patches edited rows by id without touching the rest', () => {
    const prev = rows(1, 5);
    const next = [...prev];
    next[1] = { ...prev[1], unread: false };
    next[3] = { ...prev[3] }; // new object, same content
    expect(planChapterListSync(snapshot(prev), snapshot(next))).toEqual([
      { type: 'updateRows', rows: [next[1]] },
    ]);
  });

  it('patches and appends in one sync', () => {
    const prev = rows(1, 2);
    const edited = { ...prev[0], downloaded: true };
    const next = [edited, prev[1], row(3)];
    expect(planChapterListSync(snapshot(prev), snapshot(next))).toEqual([
      { type: 'updateRows', rows: [edited] },
      { type: 'setRows', start: 2, rows: [row(3)] },
    ]);
  });

  it('inserts a pinned chapter at the top with one replaceRows, no reset', () => {
    const prev = rows(1, 5);
    const pinned = row(0, 'Pinned chapter');
    const next = [pinned, ...prev];
    expect(planChapterListSync(snapshot(prev), snapshot(next, 2501))).toEqual([
      {
        type: 'replaceRows',
        start: 0,
        rows: [pinned],
        deltaCount: 1,
      },
    ]);
  });

  it('deletes a chapter in the middle with one replaceRows, no reset', () => {
    const prev = rows(1, 5);
    const next = [prev[0], prev[1], prev[3], prev[4]];
    expect(planChapterListSync(snapshot(prev), snapshot(next, 2499))).toEqual([
      { type: 'replaceRows', start: 2, rows: [], deltaCount: -1 },
    ]);
  });

  it('reorders same-length rows by overwriting the changed segment', () => {
    const prev = rows(1, 3);
    const next = [prev[1], prev[0], prev[2]];
    expect(planChapterListSync(snapshot(prev), snapshot(next))).toEqual([
      {
        type: 'replaceRows',
        start: 0,
        rows: [prev[1], prev[0]],
        deltaCount: 0,
      },
    ]);
  });

  it('keeps read and download state on the rows shifted by an insert', () => {
    const read = { ...row(3), unread: false, downloaded: true };
    const prev = [row(1), row(2), read, row(4)];
    const next = [row(0), prev[0], prev[1], read, prev[3]];
    expect(planChapterListSync(snapshot(prev), snapshot(next, 2501))).toEqual([
      {
        type: 'replaceRows',
        start: 0,
        rows: [row(0)],
        deltaCount: 1,
      },
    ]);
  });

  it('shifts a reloaded first batch after a top insert without resetting', () => {
    // A refresh re-fetches just the first batch, so the loaded prefix stays the
    // same length while every row moved by one. Native owns the shifted tail.
    const prev = rows(1, 5);
    const next = [row(0), ...rows(1, 4)];
    expect(
      planChapterListSync(snapshot(prev, 2500), snapshot(next, 2501)),
    ).toEqual([
      { type: 'replaceRows', start: 0, rows: [row(0)], deltaCount: 1 },
    ]);
  });

  it('shifts a reloaded first batch after a middle delete without resetting', () => {
    const prev = rows(1, 5);
    const next = [...rows(1, 2), ...rows(4, 5)];
    expect(
      planChapterListSync(snapshot(prev, 2500), snapshot(next, 2499)),
    ).toEqual([{ type: 'replaceRows', start: 2, rows: [], deltaCount: -1 }]);
  });

  it('replaces the list when the key changes', () => {
    const next = snapshot(rows(1, 3), 2500, 'novel-2');
    const ops = planChapterListSync(snapshot(rows(1, 3)), next);
    expect(ops[0]).toEqual({ type: 'reset', total: next.total });
    expect(ops[1]).toEqual({ type: 'setRows', start: 0, rows: next.rows });
  });

  it('keeps the same rows when only the total changes', () => {
    expect(
      planChapterListSync(snapshot(rows(1, 3)), snapshot(rows(1, 3), 2600)),
    ).toEqual([]);
  });

  it('keeps native rows when the same list is reloaded with fewer batches', () => {
    // The novel store's getChapters (run after downloads) goes back to batch 0.
    const prev = rows(1, 3000);
    const next = prev.slice(0, 1000).map(r => ({ ...r }));
    next[4] = { ...next[4], downloaded: true };

    expect(planChapterListSync(snapshot(prev), snapshot(next))).toEqual([
      { type: 'updateRows', rows: [next[4]] },
      { type: 'staleRows', start: 1000, end: 3000 },
    ]);
  });

  it('only resets when the replacement list has no loaded rows yet', () => {
    expect(
      planChapterListSync(snapshot(rows(1, 3)), snapshot([], 0, 'novel-2')),
    ).toEqual([{ type: 'reset', total: 0 }]);
  });
});
