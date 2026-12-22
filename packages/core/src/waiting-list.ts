export type PickMode = 'probe' | 'drain';

export interface WaitingList {
  pick(destinationId: string, count: number, mode: PickMode): Promise<readonly string[]>;
}
