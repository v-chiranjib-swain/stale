export interface IStalePullRequestCacheStorage {
  restore(key: string): Promise<string | undefined>;
  save(key: string, value: string): Promise<boolean>;
  delete(key: string): Promise<boolean>;
  listKeys(prefix: string): Promise<string[] | undefined>;
}
