import { describeDeliveryStateContract, MemoryDeliveryState } from '../testing/index.ts';

describeDeliveryStateContract('memory', () => new MemoryDeliveryState());
