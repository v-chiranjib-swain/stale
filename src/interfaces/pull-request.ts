export interface IPullRequest {
  number: number;
  head: {
    sha?: string;
    ref: string;
    repo: {
      full_name: string;
    } | null;
  };
  draft?: boolean;
}
