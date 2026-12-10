import * as cache from '@actions/cache';
import * as core from '@actions/core';
import {context, getOctokit} from '@actions/github';
import {retry as octokitRetry} from '@octokit/plugin-retry';
import {createHash} from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {IStalePullRequestCacheStorage} from '../../interfaces/state/stale-pull-request-cache-storage.js';

const STATE_DIRECTORY = 'stale-pr-heads';
const STATE_FILE = 'head.json';

type CacheClient = {
  restoreCache(
    paths: string[],
    primaryKey: string
  ): Promise<string | undefined>;
  saveCache(paths: string[], key: string): Promise<number>;
};

type ActionsCacheApi = {
  deleteActionsCacheByKey(params: {
    owner: string;
    repo: string;
    key: string;
    ref?: string;
  }): Promise<unknown>;
  getActionsCacheList(params: {
    owner: string;
    repo: string;
    key: string;
    ref?: string;
    per_page: number;
    page: number;
  }): Promise<{
    data: {
      actions_caches?: {key?: string}[];
      total_count?: number;
    };
  }>;
};

const unlinkSafely = (filePath: string): void => {
  try {
    fs.unlinkSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
};

export class StalePullRequestCacheStorage implements IStalePullRequestCacheStorage {
  private readonly directoryPrefix: string;

  constructor(
    namespace: string,
    private readonly ref = process.env.GITHUB_REF,
    private readonly cacheClient: CacheClient = cache,
    private readonly actionsCacheApiFactory?: () => ActionsCacheApi
  ) {
    const namespaceHash = createHash('sha256')
      .update(namespace)
      .digest('hex')
      .slice(0, 20);
    this.directoryPrefix = path.join(
      os.tmpdir(),
      `${STATE_DIRECTORY}-${namespaceHash}-`
    );
  }

  async restore(key: string): Promise<string | undefined> {
    const directory = this._directoryForKey(key);
    const filePath = path.join(directory, STATE_FILE);
    fs.mkdirSync(directory, {recursive: true});
    unlinkSafely(filePath);

    try {
      const restoredCache = await this.cacheClient.restoreCache(
        [directory],
        key
      );
      if (restoredCache !== key || !fs.existsSync(filePath)) {
        return undefined;
      }

      return fs.readFileSync(filePath, {encoding: 'utf8'});
    } catch (error) {
      core.warning(
        `Restoring stale PR head state was not successful: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      return undefined;
    } finally {
      unlinkSafely(filePath);
    }
  }

  async save(key: string, value: string): Promise<boolean> {
    const directory = this._directoryForKey(key);
    const filePath = path.join(directory, STATE_FILE);
    fs.mkdirSync(directory, {recursive: true});
    fs.writeFileSync(filePath, value);

    try {
      const cacheId = await this.cacheClient.saveCache([directory], key);
      return cacheId >= 0;
    } catch (error) {
      core.warning(
        `Saving stale PR head state was not successful: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      return false;
    } finally {
      unlinkSafely(filePath);
    }
  }

  async delete(key: string): Promise<boolean> {
    try {
      const actionsCacheApi = this._getActionsCacheApi();
      await actionsCacheApi.deleteActionsCacheByKey({
        owner: context.repo.owner,
        repo: context.repo.repo,
        key,
        ref: this.ref
      });
      return true;
    } catch (error) {
      const status = (error as {status?: number}).status;
      if (status === 404) {
        return true;
      }
      core.warning(
        `Deleting stale PR head cache entry was not successful: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      return false;
    }
  }

  async listKeys(prefix: string): Promise<string[] | undefined> {
    try {
      const actionsCacheApi = this._getActionsCacheApi();
      const keys: string[] = [];
      let page = 1;
      let totalCount = Number.POSITIVE_INFINITY;

      while (keys.length < totalCount) {
        const response = await actionsCacheApi.getActionsCacheList({
          owner: context.repo.owner,
          repo: context.repo.repo,
          key: prefix,
          ref: this.ref,
          per_page: 100,
          page
        });
        const caches = response.data['actions_caches'] || [];
        totalCount = response.data['total_count'] || 0;
        keys.push(
          ...caches
            .map(entry => entry.key)
            .filter((key): key is string => key?.startsWith(prefix) ?? false)
        );
        if (caches.length < 100) {
          break;
        }
        page += 1;
      }

      return keys;
    } catch (error) {
      core.warning(
        `Listing stale PR head cache entries was not successful: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      return undefined;
    }
  }

  private _getActionsCacheApi(): ActionsCacheApi {
    if (this.actionsCacheApiFactory) {
      return this.actionsCacheApiFactory();
    }

    const actions = getOctokit(
      core.getInput('repo-token'),
      undefined,
      octokitRetry
    ).rest.actions;
    return {
      deleteActionsCacheByKey: params =>
        actions.deleteActionsCacheByKey(params),
      getActionsCacheList: params => actions.getActionsCacheList(params)
    };
  }

  private _directoryForKey(key: string): string {
    const keyHash = createHash('sha256').update(key).digest('hex').slice(0, 20);
    return `${this.directoryPrefix}${keyHash}`;
  }
}
