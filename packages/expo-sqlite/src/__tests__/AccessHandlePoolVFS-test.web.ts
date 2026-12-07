import { TextDecoder, TextEncoder } from 'util';

const { AccessHandlePoolVFS } = require('../../web/wa-sqlite/AccessHandlePoolVFS');
const VFS = require('../../web/wa-sqlite/VFS');

// jsdom has no TextEncoder.
Object.assign(globalThis, { TextEncoder, TextDecoder });

const describeWeb = typeof window !== 'undefined' ? describe : describe.skip;

/** An OPFS directory in memory: files with sync access handles, as the pool uses them. */
function mockOriginPrivateFileSystem() {
  const files = new Map<string, Uint8Array>();
  const storage = { files, quotaExceeded: false };
  const createSyncAccessHandle = async (name: string) => ({
    read(buffer: ArrayBufferView, { at }: { at: number }) {
      const target = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      const source = (files.get(name) ?? new Uint8Array()).subarray(at, at + target.byteLength);
      target.set(source);
      return source.byteLength;
    },
    write(buffer: ArrayBufferView, { at }: { at: number }) {
      if (storage.quotaExceeded) {
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      }
      const source = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      let data = files.get(name) ?? new Uint8Array();
      if (data.byteLength < at + source.byteLength) {
        const grown = new Uint8Array(at + source.byteLength);
        grown.set(data);
        data = grown;
      }
      data.set(source, at);
      files.set(name, data);
      return source.byteLength;
    },
    truncate(size: number) {
      const data = new Uint8Array(size);
      data.set((files.get(name) ?? new Uint8Array()).subarray(0, size));
      files.set(name, data);
    },
    getSize: () => files.get(name)?.byteLength ?? 0,
    flush() {},
    close() {},
  });
  const fileHandle = (name: string) => ({
    kind: 'file',
    createSyncAccessHandle: () => createSyncAccessHandle(name),
  });
  const directory = {
    async *[Symbol.asyncIterator]() {
      for (const name of files.keys()) {
        yield [name, fileHandle(name)];
      }
    },
    async getFileHandle(name: string) {
      if (!files.has(name)) files.set(name, new Uint8Array());
      return fileHandle(name);
    },
    async removeEntry(name: string) {
      files.delete(name);
    },
  };
  Object.defineProperty(globalThis.navigator, 'storage', {
    configurable: true,
    value: {
      getDirectory: async () => ({
        getDirectoryHandle: async () => directory,
      }),
    },
  });
  return storage;
}

const CREATE_MAIN_DB = VFS.SQLITE_OPEN_CREATE | VFS.SQLITE_OPEN_READWRITE | VFS.SQLITE_OPEN_MAIN_DB;
const openFile = (vfs: typeof AccessHandlePoolVFS, path: string, fileId: number) =>
  vfs.jOpen(path, fileId, CREATE_MAIN_DB, new DataView(new ArrayBuffer(4)));

describeWeb('AccessHandlePoolVFS', () => {
  afterEach(() => {
    delete (globalThis.navigator as unknown as { storage?: unknown }).storage;
    jest.restoreAllMocks();
  });

  it('should close access handles that opened when another file is locked', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const accessHandle = {
      close: jest.fn(),
      read: jest.fn(() => 0),
      write: jest.fn(),
      flush: jest.fn(),
      truncate: jest.fn(),
    };
    let releaseFirst: (handle: typeof accessHandle) => void = () => {};
    const firstOpened = new Promise<typeof accessHandle>((resolve) => {
      releaseFirst = resolve;
    });
    const directory = {
      async *[Symbol.asyncIterator]() {
        yield ['pool-a', { kind: 'file', createSyncAccessHandle: () => firstOpened }];
        yield [
          'pool-b',
          {
            kind: 'file',
            createSyncAccessHandle: () => Promise.reject(new Error('locked')),
          },
        ];
      },
    };
    Object.defineProperty(globalThis.navigator, 'storage', {
      configurable: true,
      value: {
        getDirectory: async () => ({
          getDirectoryHandle: async () => directory,
        }),
      },
    });

    const created = AccessHandlePoolVFS.create('expo-sqlite', {});
    // The rejected open fails the pool while the other open is still pending.
    await new Promise((resolve) => setTimeout(resolve, 0));
    releaseFirst(accessHandle);
    await expect(created).rejects.toThrow(/locked/);
    expect(accessHandle.close).toHaveBeenCalledTimes(1);
  });

  it('should add files before the pool runs out of them', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockOriginPrivateFileSystem();
    const vfs = await AccessHandlePoolVFS.create('expo-sqlite', {});
    for (let i = 1; i <= vfs.getCapacity(); i++) {
      expect(openFile(vfs, `/db-${i}`, i)).toBe(VFS.SQLITE_OK);
    }
    expect(openFile(vfs, '/db-7', 7)).toBe(VFS.SQLITE_CANTOPEN);
    expect(consoleError).toHaveBeenCalledWith('cannot create file: 6 of 6 files in use');

    await expect(vfs.ensureFreeCapacity(4)).resolves.toBe(6);

    expect(vfs.getCapacity()).toBe(12);
    expect(openFile(vfs, '/db-7', 7)).toBe(VFS.SQLITE_OK);
    // Enough files are free now: nothing to add
    await expect(vfs.ensureFreeCapacity(4)).resolves.toBe(0);
    expect(vfs.getCapacity()).toBe(12);
  });

  it('should leave the pool as it was when adding a file fails', async () => {
    const storage = mockOriginPrivateFileSystem();
    const vfs = await AccessHandlePoolVFS.create('expo-sqlite', {});
    for (let i = 1; i <= 3; i++) {
      expect(openFile(vfs, `/db-${i}`, i)).toBe(VFS.SQLITE_OK);
    }
    storage.quotaExceeded = true;

    await expect(vfs.ensureFreeCapacity(4)).rejects.toThrow('The quota has been exceeded.');

    expect(vfs.getCapacity()).toBe(6);
    expect(storage.files.size).toBe(6);
    // The next call tries again, and succeeds once there is room
    storage.quotaExceeded = false;
    await expect(vfs.ensureFreeCapacity(4)).resolves.toBe(6);
    expect(vfs.getCapacity()).toBe(12);
  });

  it('should report an I/O error for a file whose open failed', async () => {
    mockOriginPrivateFileSystem();
    const vfs = await AccessHandlePoolVFS.create('expo-sqlite', {});
    // SQLite calls the file's methods after a failed open inside a transaction.
    const unknownFileId = 42;

    expect(vfs.jRead(unknownFileId, new Uint8Array(8), 0)).toBe(VFS.SQLITE_IOERR_READ);
    expect(vfs.jWrite(unknownFileId, new Uint8Array(8), 0)).toBe(VFS.SQLITE_IOERR_WRITE);
    expect(vfs.jTruncate(unknownFileId, 0)).toBe(VFS.SQLITE_IOERR_TRUNCATE);
    expect(vfs.jSync(unknownFileId, 0)).toBe(VFS.SQLITE_IOERR_FSYNC);
    expect(vfs.jFileSize(unknownFileId, new DataView(new ArrayBuffer(8)))).toBe(
      VFS.SQLITE_IOERR_FSTAT
    );
  });
});
