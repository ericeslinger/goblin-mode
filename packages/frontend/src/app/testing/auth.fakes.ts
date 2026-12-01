// Spec-support helpers; never imported from production code.
import { signal } from '@angular/core';
import type { User } from 'firebase/auth';
import type { FirebaseHandles } from '../firebase';

export function fakeFirebase(usingEmulators: boolean): FirebaseHandles {
  return {
    app: {},
    auth: {},
    db: {},
    storage: {},
    functions: {},
    usingEmulators,
  } as unknown as FirebaseHandles;
}

/** A stand-in for AuthService with a settable user. */
export class FakeAuthService {
  readonly user = signal<User | null | undefined>(null);
  readonly signedInBefore = signal(false);
  usingEmulators = true;
  signInWithGoogle = vi.fn(() => Promise.resolve());
  signInForDev = vi.fn((_email: string, _password: string) => Promise.resolve());
  signOut = vi.fn(() => Promise.resolve());

  signInAs(email: string): void {
    this.user.set({ email } as User);
  }
}

/** A Firestore Timestamp as a snapshot gives one: its parts, and toMillis. */
export function stamp(ms: number) {
  return {
    seconds: Math.floor(ms / 1000),
    nanoseconds: (ms % 1000) * 1e6,
    toMillis: () => ms,
  };
}
