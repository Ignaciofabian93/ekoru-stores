/** The alert level a product gets when its store sets none. */
export const DEFAULT_LOW_STOCK_THRESHOLD = 5;

/**
 * Whether a product is running low: at or under its alert level, or sold out
 * when it has none. Whatever changes the stock stores this with it, since the
 * cards show it ("last units").
 */
export const isLowStock = (stock: number, threshold?: number | null) =>
  stock <= (threshold ?? 0);
