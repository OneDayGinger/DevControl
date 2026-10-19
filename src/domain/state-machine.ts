import { InvalidTransitionError } from '../util/errors.js';

export type TransitionTable<S extends string> = Readonly<Record<S, readonly S[]>>;

export type StateMachine<S extends string> = {
  readonly name: string;
  readonly states: readonly S[];
  canTransition(from: S, to: S): boolean;
  /** Throws InvalidTransitionError when `from -> to` is not allowed. */
  assertTransition(from: S, to: S): void;
  isTerminal(state: S): boolean;
  isState(value: string): value is S;
};

export function createStateMachine<S extends string>(
  name: string,
  table: TransitionTable<S>,
): StateMachine<S> {
  const states = Object.keys(table) as S[];
  const allowedFrom = (from: S): readonly S[] => table[from] ?? [];
  return {
    name,
    states,
    canTransition: (from, to) => allowedFrom(from).includes(to),
    assertTransition(from, to) {
      if (!allowedFrom(from).includes(to)) {
        const allowed = allowedFrom(from).length ? allowedFrom(from).join(', ') : 'none (terminal state)';
        throw new InvalidTransitionError(
          `${name} cannot transition from ${from} to ${to} (allowed: ${allowed})`,
          {
            from,
            to,
          },
        );
      }
    },
    isTerminal: (state) => allowedFrom(state).length === 0,
    isState: (value): value is S => (states as string[]).includes(value),
  };
}
