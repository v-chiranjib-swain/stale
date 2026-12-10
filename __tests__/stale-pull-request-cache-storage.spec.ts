import {describe, expect, jest, test} from '@jest/globals';
import * as github from '@actions/github';
import {StalePullRequestCacheStorage} from '../src/classes/state/stale-pull-request-cache-storage.js';

describe('StalePullRequestCacheStorage', (): void => {
  test('treats a cache service reservation failure as a failed save', async (): Promise<void> => {
    const saveCache = jest.fn(async (_paths: string[], _key: string) => -1);
    const storage = new StalePullRequestCacheStorage(
      'cache-save-failure-test',
      'refs/heads/main',
      {restoreCache: async () => undefined, saveCache}
    );

    await expect(storage.save('key', 'value')).resolves.toBe(false);
    expect(saveCache).toHaveBeenCalledWith(expect.any(Array), 'key');
  });

  test('does not accept a prefix cache match as the requested baseline', async (): Promise<void> => {
    const restoreCache = jest.fn(
      async (_paths: string[], _key: string) => 'some-other-prefix-key'
    );
    const storage = new StalePullRequestCacheStorage(
      'cache-restore-prefix-test',
      'refs/heads/main',
      {restoreCache, saveCache: async () => 1}
    );

    await expect(storage.restore('exact-key')).resolves.toBeUndefined();
    expect(restoreCache).toHaveBeenCalledWith(expect.any(Array), 'exact-key');
  });

  test('uses stable but per-key temporary paths for cache operations', async (): Promise<void> => {
    const restoredPaths: string[][] = [];
    const savedPaths: string[][] = [];
    const storage = new StalePullRequestCacheStorage(
      'cache-path-isolation-test',
      'refs/heads/main',
      {
        restoreCache: async paths => {
          restoredPaths.push(paths);
          return undefined;
        },
        saveCache: async paths => {
          savedPaths.push(paths);
          return 1;
        }
      }
    );

    await storage.restore('episode-one');
    await storage.save('episode-one', 'baseline');
    await storage.restore('episode-two');

    expect(savedPaths[0]).toEqual(restoredPaths[0]);
    expect(restoredPaths[1]).not.toEqual(restoredPaths[0]);
  });

  test('surfaces cache restore and save failures as unavailable state', async (): Promise<void> => {
    const storage = new StalePullRequestCacheStorage(
      'cache-operation-failures-test',
      'refs/heads/main',
      {
        restoreCache: async () => {
          throw new Error('restore denied');
        },
        saveCache: async () => {
          throw new Error('save denied');
        }
      }
    );

    await expect(storage.restore('key')).resolves.toBeUndefined();
    await expect(storage.save('key', 'value')).resolves.toBe(false);
  });

  test('scopes cache deletion and listing to the current ref', async (): Promise<void> => {
    const originalRepository = process.env.GITHUB_REPOSITORY;
    process.env.GITHUB_REPOSITORY = 'owner/repo';
    const deleteCalls: unknown[] = [];
    const listCalls: unknown[] = [];
    const storage = new StalePullRequestCacheStorage(
      'cache-ref-scope-test',
      'refs/heads/main',
      {restoreCache: async () => undefined, saveCache: async () => 1},
      () => ({
        deleteActionsCacheByKey: async params => {
          deleteCalls.push(params);
          return {} as never;
        },
        getActionsCacheList: async params => {
          listCalls.push(params);
          return {
            data: {actions_caches: [], total_count: 0}
          } as never;
        }
      })
    );

    try {
      await expect(storage.delete('key')).resolves.toBe(true);
      await expect(storage.listKeys('prefix')).resolves.toEqual([]);

      expect(deleteCalls).toEqual([
        {
          owner: github.context.repo.owner,
          repo: github.context.repo.repo,
          key: 'key',
          ref: 'refs/heads/main'
        }
      ]);
      expect(listCalls).toEqual([
        {
          owner: github.context.repo.owner,
          repo: github.context.repo.repo,
          key: 'prefix',
          ref: 'refs/heads/main',
          per_page: 100,
          page: 1
        }
      ]);
    } finally {
      if (originalRepository === undefined) {
        delete process.env.GITHUB_REPOSITORY;
      } else {
        process.env.GITHUB_REPOSITORY = originalRepository;
      }
    }
  });

  test('reports permission failures for cache listing and deletion', async (): Promise<void> => {
    const originalRepository = process.env.GITHUB_REPOSITORY;
    process.env.GITHUB_REPOSITORY = 'owner/repo';
    const storage = new StalePullRequestCacheStorage(
      'cache-permission-failure-test',
      'refs/heads/main',
      {restoreCache: async () => undefined, saveCache: async () => 1},
      () => ({
        deleteActionsCacheByKey: async () => {
          throw Object.assign(new Error('permission denied'), {status: 403});
        },
        getActionsCacheList: async () => {
          throw Object.assign(new Error('permission denied'), {status: 403});
        }
      })
    );

    try {
      await expect(storage.delete('key')).resolves.toBe(false);
      await expect(storage.listKeys('prefix')).resolves.toBeUndefined();
    } finally {
      if (originalRepository === undefined) {
        delete process.env.GITHUB_REPOSITORY;
      } else {
        process.env.GITHUB_REPOSITORY = originalRepository;
      }
    }
  });
});
