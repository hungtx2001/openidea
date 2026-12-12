/** What a window's Commit view would commit: per repository, the options `vcsCommit` gets. */
import type { CommitOptions, IpcPath } from "@/bindings";

export interface CommitSelectionRepo {
  root: IpcPath;
  options: CommitOptions;
}

export interface CommitSelection {
  /** Changes whenever the message, the included changes or Amend do. */
  revision: number;
  message: string;
  amend: boolean;
  repositories: CommitSelectionRepo[];
}
