import { createHash } from 'node:crypto';

/** The cookie value route tests sign in with: `hourchit_session=test-token`. */
export const TEST_SESSION = 'test-token';
export const TEST_USER = 'tester@example.invalid';

const TEST_SESSION_HASH = createHash('sha256').update(TEST_SESSION).digest('hex');

/**
 * Give a hand-written D1 stub one signed-in session, answering only the lookup
 * requireAuth makes and passing everything else through.
 */
export function withTestSession<T extends object>(db: T): T {
  return new Proxy(db, {
    get(target, key) {
      if (key !== 'prepare') return Reflect.get(target, key);
      return (sql: string) => {
        if (!/FROM sessions\b/.test(sql)) return (target as any).prepare(sql);
        return {
          bind: (...args: unknown[]) => ({
            first: async () => (args.includes(TEST_SESSION_HASH) ? { email: TEST_USER } : null),
          }),
        };
      };
    },
  });
}
