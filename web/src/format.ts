/** Money arrives as integer minor units; 100 units = 1.00 credit. */
export const credits = (units: number) =>
  (units / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const signed = (units: number) => `${units > 0 ? '+' : units < 0 ? '−' : ''}${credits(Math.abs(units))}`;

/** Parses what a person typed ("12.5") into minor units, or null if it is not a valid amount. */
export function toUnits(text: string): number | null {
  if (!/^\d+(\.\d{1,2})?$/.test(text.trim())) return null;
  return Math.round(parseFloat(text) * 100);
}

export const percent = (x: number, digits = 2) => `${(x * 100).toFixed(digits)}%`;
export const times = (m: number) => `${m.toFixed(2)}×`;

export const dateTime = (iso: string) =>
  new Date(iso).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });

export function duration(ms: number) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

export const shortHash = (hash: string) => `${hash.slice(0, 10)}…${hash.slice(-6)}`;
