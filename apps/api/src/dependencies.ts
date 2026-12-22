import type {
  ControlDependencies,
  DestinationOverview,
  ReceiveDependencies,
} from '@webhook-rescue/core';

export type ApiDependencies = ReceiveDependencies &
  ControlDependencies & { overview: DestinationOverview };

export const apiDependencies = Symbol('apiDependencies');
