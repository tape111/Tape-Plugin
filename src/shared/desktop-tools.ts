export type GitOperation =
  | { kind: 'git' | 'checks' | 'pullRequest' }
  | { kind: 'comments'; number:number }
  | { kind: 'branch'; branch: string }
  | { kind: 'commit'; title: string; tree: string; head: string }
  | { kind: 'push'; branch: string; head: string; origin:string }
  | { kind: 'file'; path: string; action: 'stage' | 'unstage' }
  | { kind: 'hunk'; path: string; index: number; diff: string; action: 'stage' | 'unstage' | 'discard' }
  | { kind: 'isolate'; title: string }
  | { kind: 'treePreview'; treeId:string; head:string }
  | { kind: 'integrate' | 'removeTree'; treeId: string; head: string; tip:string; paths?:string[] };
export interface TreeInfo {
  id: string;
  branch: string;
  path: string;
  base: string;
  sessionId: string;
}
export interface RepositoryState {
  branch: string;
  head: string;
  tree: string;
  origin?: string;
  staged: string[];
  changes: string[];
  trees: TreeInfo[];
}
export type DesktopOperation = GitOperation
  | { kind: 'resume'; messageId: string; agent: import('./types').AgentId; model?: string; fingerprint: string }
  | { kind: 'checkpoint'; messageId: string }
  | { kind: 'termStart' | 'termRead' | 'termStop' | 'pageClose' | 'pageSnapshot' }
  | { kind: 'termWrite'; data: string }
  | { kind: 'termResize'; cols: number; rows: number }
  | { kind: 'pageOpen'; url: string }
  | { kind: 'pageCheck'; selector: string; contains: string; click?: boolean };
export type DesktopResult = {
  repo?: RepositoryState;
  preview?: {tip:string; files:string[]; fastForward:boolean; conflicts:string[]};
  sessionId?: string;
  note?: string;
  image?: string;
  logs?: string[];
  fingerprint?: string;
  prompt?: string;
  terminal?: string;
  exit?: number;
  running?: boolean;
};
export type TerminalUpdate = {sessionId: string; data?: string; exit?: number};
