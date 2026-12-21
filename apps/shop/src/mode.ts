export const shopModes = [
  'ok',
  'down',
  'broken',
  'missing',
  'rejecting',
  'busy',
  'losing',
] as const;

export type ShopMode = (typeof shopModes)[number];
