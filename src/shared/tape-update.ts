export type TapeUpdateAction = 'status' | 'check' | 'download' | 'install' | 'rollback' | 'enable' | 'disable' | 'releases' | 'feedback';
export interface TapeUpdateState {
  automatic: boolean;
  current: string;
  checkedAt?: string;
  available?: string;
  ready?: string;
  previous?: string;
  busy?: boolean;
  issue?: 'offline' | 'unpublished' | 'invalid' | 'active' | 'manual' | 'handoff';
}
