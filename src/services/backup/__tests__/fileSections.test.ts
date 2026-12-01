import NativeFile from '@modules/native-file';
import {
  PENDING_NOVEL_FILES_JOURNAL,
  restoreLegacyFiles,
  restoreNovelFiles,
} from '../fileSections';

jest.mock('@utils/Storages', () => ({
  NOVEL_STORAGE: '/storage/Novels',
  PLUGIN_STORAGE: '/storage/Plugins',
}));

describe('restoreNovelFiles', () => {
  it('moves downloaded files to remapped novel and chapter IDs', async () => {
    jest.mocked(NativeFile.exists).mockResolvedValue(true);
    jest.mocked(NativeFile.mkdir).mockResolvedValue(undefined);
    jest.mocked(NativeFile.moveFile).mockResolvedValue(undefined);
    jest.mocked(NativeFile.unlink).mockResolvedValue(undefined);
    jest.mocked(NativeFile.readDir).mockImplementation(async path => {
      if (path === '/staging/source/1') {
        return [
          {
            name: 'cover.png',
            path: '/staging/source/1/cover.png',
            isDirectory: false,
          },
          {
            name: '10',
            path: '/staging/source/1/10',
            isDirectory: true,
          },
          {
            name: '20',
            path: '/staging/source/1/20',
            isDirectory: true,
          },
        ];
      }
      if (path === '/staging/source/1/10') {
        return [
          {
            name: 'index.html',
            path: '/staging/source/1/10/index.html',
            isDirectory: false,
          },
        ];
      }
      return [];
    });

    await restoreNovelFiles('/staging', [
      {
        pluginId: 'source',
        backupNovelId: 1,
        restoredNovelId: 7,
        chapters: [{ backupChapterId: 10, restoredChapterId: 99 }],
      },
    ]);

    expect(NativeFile.moveFile).toHaveBeenCalledWith(
      '/staging/source/1/cover.png',
      '/storage/Novels/source/7/cover.png',
    );
    expect(NativeFile.moveFile).toHaveBeenCalledWith(
      '/staging/source/1/10/index.html',
      '/storage/Novels/source/7/99/index.html',
    );
    expect(NativeFile.moveFile).not.toHaveBeenCalledWith(
      expect.stringContaining('/20/'),
      expect.any(String),
    );
    expect(NativeFile.unlink).toHaveBeenCalledWith('/staging');
  });
});

type MemoryFsNode = { kind: 'directory' } | { kind: 'file'; content: string };

type MemoryDirEntry = {
  name: string;
  path: string;
  isDirectory: boolean;
};

type MemoryFs = {
  moveFailures: Set<string>;
  exists: (path: string) => Promise<boolean>;
  mkdir: (path: string) => Promise<void>;
  readDir: (path: string) => Promise<MemoryDirEntry[]>;
  writeFile: (path: string, content: string) => Promise<void>;
  readFile: (path: string) => Promise<string>;
  moveFile: (source: string, destination: string) => Promise<void>;
  unlink: (path: string) => Promise<void>;
  getFileContent: (path: string) => string | undefined;
  pathExists: (path: string) => boolean;
};

const normalizeMemoryPath = (path: string): string => {
  const trimmed = path.replace(/\/+$/, '');
  return trimmed.length === 0 ? '/' : trimmed;
};

const parentMemoryPath = (path: string): string => {
  const normalized = normalizeMemoryPath(path);
  const separatorIndex = normalized.lastIndexOf('/');
  return separatorIndex <= 0 ? '/' : normalized.slice(0, separatorIndex);
};

const childNameIn = (parent: string, childPath: string): string => {
  const prefix = parent === '/' ? '/' : `${parent}/`;
  return childPath.startsWith(prefix)
    ? childPath.slice(prefix.length)
    : childPath;
};

// A tiny ordered in-memory filesystem so merge, overwrite, cleanup and replay
// semantics exercise the real NativeFile call surface instead of static mocks.
const createMemoryFs = (initialFiles: Record<string, string>): MemoryFs => {
  const nodes = new Map<string, MemoryFsNode>();
  const moveFailures = new Set<string>();

  const ensureDirectory = (path: string) => {
    const normalized = normalizeMemoryPath(path);
    if (normalized === '/') {
      if (!nodes.has('/')) {
        nodes.set('/', { kind: 'directory' });
      }
      return;
    }
    let current = '';
    for (const part of normalized.split('/').filter(Boolean)) {
      current += `/${part}`;
      if (!nodes.has(current)) {
        nodes.set(current, { kind: 'directory' });
      }
    }
  };

  for (const [path, content] of Object.entries(initialFiles)) {
    const normalized = normalizeMemoryPath(path);
    ensureDirectory(parentMemoryPath(normalized));
    nodes.set(normalized, { kind: 'file', content });
  }

  return {
    moveFailures,
    exists: async path => nodes.has(normalizeMemoryPath(path)),
    mkdir: async path => {
      ensureDirectory(path);
    },
    readDir: async path => {
      const parent = normalizeMemoryPath(path);
      const entries: MemoryDirEntry[] = [];
      for (const [childPath, node] of nodes) {
        if (parentMemoryPath(childPath) !== parent) {
          continue;
        }
        entries.push({
          name: childNameIn(parent, childPath),
          path: childPath,
          isDirectory: node.kind === 'directory',
        });
      }
      return entries;
    },
    writeFile: async (path, content) => {
      const normalized = normalizeMemoryPath(path);
      ensureDirectory(parentMemoryPath(normalized));
      nodes.set(normalized, { kind: 'file', content });
    },
    readFile: async path => {
      const node = nodes.get(normalizeMemoryPath(path));
      return node?.kind === 'file' ? node.content : '';
    },
    moveFile: async (source, destination) => {
      const sourcePath = normalizeMemoryPath(source);
      const destinationPath = normalizeMemoryPath(destination);
      if (moveFailures.delete(sourcePath)) {
        throw new Error(`injected move failure: ${sourcePath}`);
      }
      const sourceNode = nodes.get(sourcePath);
      if (!sourceNode || sourceNode.kind !== 'file') {
        throw new Error(`ENOENT: ${source}`);
      }
      ensureDirectory(parentMemoryPath(destinationPath));
      nodes.delete(sourcePath);
      nodes.set(destinationPath, sourceNode);
    },
    unlink: async path => {
      const target = normalizeMemoryPath(path);
      for (const key of [...nodes.keys()]) {
        if (key === target || key.startsWith(`${target}/`)) {
          nodes.delete(key);
        }
      }
    },
    getFileContent: path => {
      const node = nodes.get(normalizeMemoryPath(path));
      return node?.kind === 'file' ? node.content : undefined;
    },
    pathExists: path => nodes.has(normalizeMemoryPath(path)),
  };
};

const installMemoryFs = (fs: MemoryFs): MemoryFs => {
  jest.mocked(NativeFile.exists).mockImplementation(fs.exists);
  jest.mocked(NativeFile.mkdir).mockImplementation(fs.mkdir);
  jest.mocked(NativeFile.readDir).mockImplementation(fs.readDir);
  jest.mocked(NativeFile.writeFile).mockImplementation(fs.writeFile);
  jest.mocked(NativeFile.readFile).mockImplementation(fs.readFile);
  jest.mocked(NativeFile.moveFile).mockImplementation(fs.moveFile);
  jest.mocked(NativeFile.unlink).mockImplementation(fs.unlink);
  return fs;
};

const singleNovelMapping = [
  {
    pluginId: 'source',
    backupNovelId: 1,
    restoredNovelId: 7,
    chapters: [{ backupChapterId: 10, restoredChapterId: 99 }],
  },
];

describe('restoreNovelFiles chapter merge', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('keeps same-named destination resources and moves only missing files', async () => {
    const fs = installMemoryFs(
      createMemoryFs({
        '/staging/source/1/10/index.html': 'archive-old-html',
        '/staging/source/1/10/images/cover.jpg': 'archive-image',
        '/storage/Novels/source/7/99/index.html': 'reader-newer-html',
        '/storage/Novels/source/7/99/notes.txt': 'reader-notes',
      }),
    );

    const result = await restoreNovelFiles('/staging', singleNovelMapping);

    expect(result.movedFileCount).toBe(1);
    expect(result.keptExistingFileCount).toBe(1);
    expect(result.pendingChapters).toEqual([]);
    expect(result.stagingCleared).toBe(true);
    expect(fs.getFileContent('/storage/Novels/source/7/99/index.html')).toBe(
      'reader-newer-html',
    );
    expect(
      fs.getFileContent('/storage/Novels/source/7/99/images/cover.jpg'),
    ).toBe('archive-image');
    expect(NativeFile.moveFile).not.toHaveBeenCalledWith(
      '/staging/source/1/10/index.html',
      '/storage/Novels/source/7/99/index.html',
    );
    expect(NativeFile.unlink).toHaveBeenCalledWith('/staging');
  });

  it('records unmapped non-empty chapters as pending and keeps them in staging', async () => {
    const fs = installMemoryFs(
      createMemoryFs({
        '/staging/source/1/cover.png': 'cover-bytes',
        '/staging/source/1/10/index.html': 'chapter-ten',
        '/staging/source/1/20/chapter.html': 'chapter-twenty-html',
        '/staging/source/1/20/images/page-1.png': 'chapter-twenty-image',
      }),
    );

    const result = await restoreNovelFiles('/staging', singleNovelMapping);

    expect(result.movedFileCount).toBe(2);
    expect(result.keptExistingFileCount).toBe(0);
    expect(result.stagingCleared).toBe(false);
    expect(result.pendingChapters).toHaveLength(1);
    expect(result.pendingChapters[0]).toEqual({
      pluginId: 'source',
      backupNovelId: 1,
      chapterKey: '20',
      stagingChapterPath: '/staging/source/1/20',
      files: ['chapter.html', 'images/page-1.png'],
    });

    const journalCalls = jest.mocked(NativeFile.writeFile).mock.calls;
    expect(journalCalls).toHaveLength(1);
    expect(journalCalls[0][0]).toBe(`/staging/${PENDING_NOVEL_FILES_JOURNAL}`);
    const journal = JSON.parse(journalCalls[0][1] as string);
    expect(journal.version).toBe(1);
    expect(journal.stagingPath).toBe('/staging');
    expect(journal.entries[0].chapterKey).toBe('20');

    expect(NativeFile.unlink).not.toHaveBeenCalledWith('/staging');
    expect(fs.getFileContent('/staging/source/1/20/chapter.html')).toBe(
      'chapter-twenty-html',
    );
    expect(fs.getFileContent('/staging/source/1/20/images/page-1.png')).toBe(
      'chapter-twenty-image',
    );
    expect(fs.getFileContent('/storage/Novels/source/7/cover.png')).toBe(
      'cover-bytes',
    );
    expect(fs.getFileContent('/storage/Novels/source/7/99/index.html')).toBe(
      'chapter-ten',
    );
  });

  it('replays after a mid-run failure and counts only moves settled on retry', async () => {
    const fs = installMemoryFs(
      createMemoryFs({
        '/staging/source/1/cover.png': 'cover-bytes',
        '/staging/source/1/10/index.html': 'chapter-ten-html',
        '/staging/source/1/10/image.png': 'chapter-ten-image',
        '/staging/source/1/20/old.html': 'chapter-twenty-html',
      }),
    );
    fs.moveFailures.add('/staging/source/1/10/image.png');

    await expect(
      restoreNovelFiles('/staging', singleNovelMapping),
    ).rejects.toThrow('injected move failure');
    expect(NativeFile.unlink).not.toHaveBeenCalledWith('/staging');
    expect(fs.getFileContent('/storage/Novels/source/7/cover.png')).toBe(
      'cover-bytes',
    );
    expect(fs.getFileContent('/storage/Novels/source/7/99/index.html')).toBe(
      'chapter-ten-html',
    );
    expect(fs.getFileContent('/staging/source/1/10/image.png')).toBe(
      'chapter-ten-image',
    );

    const retryResult = await restoreNovelFiles('/staging', singleNovelMapping);
    expect(retryResult.movedFileCount).toBe(1);
    expect(retryResult.keptExistingFileCount).toBe(0);
    expect(
      retryResult.pendingChapters.map(chapter => chapter.chapterKey),
    ).toEqual(['20']);
    expect(retryResult.stagingCleared).toBe(false);
    expect(fs.getFileContent('/storage/Novels/source/7/99/image.png')).toBe(
      'chapter-ten-image',
    );

    const completeMapping = [
      {
        ...singleNovelMapping[0],
        chapters: [
          { backupChapterId: 10, restoredChapterId: 99 },
          { backupChapterId: 20, restoredChapterId: 98 },
        ],
      },
    ];
    const finalResult = await restoreNovelFiles('/staging', completeMapping);
    expect(finalResult.movedFileCount).toBe(1);
    expect(finalResult.pendingChapters).toEqual([]);
    expect(finalResult.stagingCleared).toBe(true);
    expect(fs.getFileContent('/storage/Novels/source/7/98/old.html')).toBe(
      'chapter-twenty-html',
    );
    expect(fs.pathExists('/staging')).toBe(false);
  });

  it('merges the legacy Plugins section and only removes the legacy root when consumed', async () => {
    const fs = installMemoryFs(
      createMemoryFs({
        '/legacy/Plugins/index.js': 'plugin-code',
        '/legacy/Novels/source/1/10/index.html': 'legacy-chapter',
      }),
    );

    await restoreLegacyFiles('/legacy', singleNovelMapping);

    expect(fs.getFileContent('/storage/Plugins/index.js')).toBe('plugin-code');
    expect(fs.getFileContent('/storage/Novels/source/7/99/index.html')).toBe(
      'legacy-chapter',
    );
    expect(NativeFile.unlink).toHaveBeenCalledWith('/legacy/Novels');
    expect(NativeFile.unlink).toHaveBeenCalledWith('/legacy');
    expect(fs.pathExists('/legacy')).toBe(false);
  });
});
