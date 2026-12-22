import {
  describeOverdueMessagesContract,
  MemoryDeliveryState,
  MemoryOverdueMessages,
} from '../testing/index.ts';

describeOverdueMessagesContract('memory', () => {
  const state = new MemoryDeliveryState();
  return {
    state,
    overdue: new MemoryOverdueMessages(state),
    store: (ref, now) => {
      state.store(ref, now);
      return Promise.resolve();
    },
  };
});
