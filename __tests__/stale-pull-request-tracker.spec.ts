import {describe, expect, test} from '@jest/globals';
import {StalePullRequestTracker} from '../src/classes/state/stale-pull-request-tracker.js';
import {IStalePullRequestCacheStorage} from '../src/interfaces/state/stale-pull-request-cache-storage.js';

class MemoryCacheStorage implements IStalePullRequestCacheStorage {
  readonly entries = new Map<string, string>();
  failRestore = false;
  failSave = false;
  failDelete = false;
  failList = false;
  beforeSave?: () => Promise<void>;

  async restore(key: string): Promise<string | undefined> {
    if (this.failRestore) {
      throw new Error('restore failed');
    }
    return this.entries.get(key);
  }

  async save(key: string, value: string): Promise<boolean> {
    if (this.failSave) {
      throw new Error('save failed');
    }
    const alreadyExists = this.entries.has(key);
    await this.beforeSave?.();
    if (alreadyExists || this.entries.has(key)) {
      return false;
    }
    this.entries.set(key, value);
    return true;
  }

  async delete(key: string): Promise<boolean> {
    if (this.failDelete) {
      return false;
    }
    this.entries.delete(key);
    return true;
  }

  async listKeys(prefix: string): Promise<string[] | undefined> {
    if (this.failList) {
      return undefined;
    }
    return [...this.entries.keys()].filter(key => key.startsWith(prefix));
  }
}

describe('StalePullRequestTracker', (): void => {
  test('isolates baselines by workflow, PR, and stale-label episode', async (): Promise<void> => {
    const storage = new MemoryCacheStorage();
    const workflowA = new StalePullRequestTracker(
      storage,
      'owner/repo',
      'owner/repo/.github/workflows/stale.yml@refs/heads/main'
    );
    const workflowB = new StalePullRequestTracker(
      storage,
      'owner/repo',
      'owner/repo/.github/workflows/cleanup.yml@refs/heads/main'
    );
    const anotherBranch = new StalePullRequestTracker(
      storage,
      'owner/repo',
      'owner/repo/.github/workflows/stale.yml@refs/heads/main',
      'refs/heads/another-branch'
    );

    await workflowA.save(1, 'Stale', '2025-01-01T00:00:00Z', 'a'.repeat(40));
    await workflowA.save(2, 'Stale', '2025-01-01T00:00:00Z', 'b'.repeat(40));
    await workflowB.save(1, 'Stale', '2025-01-01T00:00:00Z', 'c'.repeat(40));

    await expect(
      workflowA.get(1, 'Stale', '2025-01-01T00:00:00Z')
    ).resolves.toMatchObject({headSha: 'a'.repeat(40)});
    await expect(
      workflowA.get(2, 'Stale', '2025-01-01T00:00:00Z')
    ).resolves.toMatchObject({headSha: 'b'.repeat(40)});
    await expect(
      workflowB.get(1, 'Stale', '2025-01-01T00:00:00Z')
    ).resolves.toMatchObject({headSha: 'c'.repeat(40)});
    await expect(
      workflowA.get(1, 'Stale', '2025-02-01T00:00:00Z')
    ).resolves.toBeUndefined();
    await expect(
      anotherBranch.get(1, 'Stale', '2025-01-01T00:00:00Z')
    ).resolves.toBeUndefined();
  });

  test('falls back to missing state when cache restore fails', async (): Promise<void> => {
    const storage = new MemoryCacheStorage();
    storage.failRestore = true;
    const tracker = new StalePullRequestTracker(storage, 'owner/repo', 'test');

    await expect(
      tracker.get(1, 'Stale', '2025-01-01T00:00:00Z')
    ).resolves.toBeUndefined();
  });

  test('reports failed baseline persistence', async (): Promise<void> => {
    const storage = new MemoryCacheStorage();
    storage.failSave = true;
    const tracker = new StalePullRequestTracker(storage, 'owner/repo', 'test');

    await expect(
      tracker.save(1, 'Stale', '2025-01-01T00:00:00Z', 'a'.repeat(40))
    ).resolves.toBe(false);
  });

  test('keeps the first immutable baseline when overlapping runs save the same episode', async (): Promise<void> => {
    const storage = new MemoryCacheStorage();
    let arrivals = 0;
    let releaseSaves = (): void => {};
    const saveBarrier = new Promise<void>(resolve => {
      releaseSaves = resolve;
    });
    storage.beforeSave = async (): Promise<void> => {
      arrivals += 1;
      if (arrivals === 2) {
        releaseSaves();
      }
      await saveBarrier;
    };
    const trackerA = new StalePullRequestTracker(storage, 'owner/repo', 'test');
    const trackerB = new StalePullRequestTracker(storage, 'owner/repo', 'test');

    const results = await Promise.all([
      trackerA.save(1, 'Stale', '2025-01-01T00:00:00Z', 'a'.repeat(40)),
      trackerB.save(1, 'Stale', '2025-01-01T00:00:00Z', 'b'.repeat(40))
    ]);

    expect(results.sort()).toEqual([false, true]);
    const snapshot = await trackerA.get(1, 'Stale', '2025-01-01T00:00:00Z');
    expect(['a'.repeat(40), 'b'.repeat(40)]).toContain(snapshot?.headSha);
  });

  test('documents the race where an older completed scan prunes a concurrently created baseline', async (): Promise<void> => {
    const storage = new MemoryCacheStorage();
    const scanA = new StalePullRequestTracker(storage, 'owner/repo', 'test');
    const runB = new StalePullRequestTracker(storage, 'owner/repo', 'test');
    scanA.observe(1, false, 'Stale');
    await runB.save(1, 'Stale', '2025-01-01T00:00:00Z', 'a'.repeat(40));

    await scanA.prune();

    expect(storage.entries.size).toBe(0);
    await expect(
      runB.get(1, 'Stale', '2025-01-01T00:00:00Z')
    ).resolves.toBeUndefined();
  });

  test('prunes state when a PR is observed without its stale label', async (): Promise<void> => {
    const storage = new MemoryCacheStorage();
    const tracker = new StalePullRequestTracker(storage, 'owner/repo', 'test');
    await tracker.save(1, 'Stale', '2025-01-01T00:00:00Z', 'a'.repeat(40));

    tracker.observe(1, false, 'Stale');
    await tracker.prune();

    expect(storage.entries.size).toBe(0);
  });

  test('retains state when a PR is observed with its stale label', async (): Promise<void> => {
    const storage = new MemoryCacheStorage();
    const tracker = new StalePullRequestTracker(storage, 'owner/repo', 'test');
    await tracker.save(1, 'Stale', '2025-01-01T00:00:00Z', 'a'.repeat(40));

    tracker.observe(1, true, 'Stale');
    await tracker.prune();

    expect(storage.entries.size).toBe(1);
  });

  test('ignores malformed cache payloads', async (): Promise<void> => {
    const storage = new MemoryCacheStorage();
    const tracker = new StalePullRequestTracker(storage, 'owner/repo', 'test');
    await tracker.save(1, 'Stale', '2025-01-01T00:00:00Z', 'a'.repeat(40));
    const [key] = storage.entries.keys();
    storage.entries.set(key, '{invalid');

    await expect(
      tracker.get(1, 'Stale', '2025-01-01T00:00:00Z')
    ).resolves.toBeUndefined();
  });

  test('does not remove an existing baseline before a replacement save succeeds', async (): Promise<void> => {
    const storage = new MemoryCacheStorage();
    const tracker = new StalePullRequestTracker(storage, 'owner/repo', 'test');
    await tracker.save(1, 'Stale', '2025-01-01T00:00:00Z', 'a'.repeat(40));
    storage.failSave = true;

    await expect(
      tracker.save(1, 'Stale', '2025-02-01T00:00:00Z', 'b'.repeat(40))
    ).resolves.toBe(false);
    expect(await tracker.get(1, 'Stale', '2025-01-01T00:00:00Z')).toMatchObject(
      {headSha: 'a'.repeat(40)}
    );
  });

  test('prunes cache for a manually closed PR absent from a complete open-PR scan', async (): Promise<void> => {
    const storage = new MemoryCacheStorage();
    const tracker = new StalePullRequestTracker(storage, 'owner/repo', 'test');
    await tracker.save(100, 'Stale', '2025-01-01T00:00:00Z', 'a'.repeat(40));

    await tracker.prune();

    expect(storage.entries.size).toBe(0);
  });

  test('preserves entries if cache listing fails during cleanup', async (): Promise<void> => {
    const storage = new MemoryCacheStorage();
    const tracker = new StalePullRequestTracker(storage, 'owner/repo', 'test');
    await tracker.save(100, 'Stale', '2025-01-01T00:00:00Z', 'a'.repeat(40));
    storage.failList = true;

    await tracker.prune();

    expect(storage.entries.size).toBe(1);
  });

  test('retains failed deletion and can retry it in a later complete scan', async (): Promise<void> => {
    const storage = new MemoryCacheStorage();
    const tracker = new StalePullRequestTracker(storage, 'owner/repo', 'test');
    await tracker.save(100, 'Stale', '2025-01-01T00:00:00Z', 'a'.repeat(40));
    storage.failDelete = true;

    await tracker.prune();
    expect(storage.entries.size).toBe(1);

    storage.failDelete = false;
    await tracker.prune();
    expect(storage.entries.size).toBe(0);
  });
});
