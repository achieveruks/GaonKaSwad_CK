import { FestiveEvent, Product } from '../types';

/**
 * Computes the UTC epoch millisecond timestamp representing 23:59:59.999 IST (+05:30)
 * on the given YYYY-MM-DD festival date. Returns null if invalid.
 */
export function getFestivalEndOfDayIstMs(festivalDate?: string | null): number | null {
  if (!festivalDate) return null;
  const match = String(festivalDate).trim().match(/^(\d{4}-\d{2}-\d{2})/);
  if (!match) return null;
  const ms = new Date(`${match[1]}T23:59:59.999+05:30`).getTime();
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Returns true once 11:59:59 PM IST on the event's festival date has elapsed.
 */
export function isFestiveEventExpired(
  event?: { festivalDate?: string | null; festival_date?: string | null } | null,
  nowMs = Date.now()
): boolean {
  if (!event) return false;
  const rawDate = event.festivalDate ?? event.festival_date;
  const endMs = getFestivalEndOfDayIstMs(rawDate);
  return endMs !== null && nowMs > endMs;
}

/**
 * Returns true if the event is currently active and its festival delivery date has not ended yet.
 */
export function isFestiveEventLiveOnStorefront(
  event?: FestiveEvent | null,
  nowMs = Date.now()
): boolean {
  if (!event) return false;
  return event.status === 'active' && !isFestiveEventExpired(event, nowMs);
}

/**
 * Shared predicate identifying dishes classified under Utsav Specials.
 */
export function isUtsavSpecialProduct(product?: Product | null): boolean {
  if (!product) return false;
  return (
    product.category === 'utsav_specials' ||
    product.category === 'utsav-specials' ||
    !!product.festiveProduct ||
    product.availabilityMode === 'prebook_only' ||
    !!product.festiveEventId
  );
}
