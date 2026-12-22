import {
  describeWaitingListContract,
  MemoryDeliveryState,
  MemoryWaitingList,
} from '../testing/index.ts';

describeWaitingListContract('memory', () => {
  const state = new MemoryDeliveryState();
  return { state, waiting: new MemoryWaitingList(state) };
});
