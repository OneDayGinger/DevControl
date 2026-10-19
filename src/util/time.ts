/** Injectable clock so tests can control timestamps. */
export type Clock = () => Date;
export const systemClock: Clock = () => new Date();
export const isoNow = (clock: Clock = systemClock): string => clock().toISOString();
