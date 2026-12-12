/** Shape of the MongoDB driver error thrown when a session/transaction isn't supported by the deployment. */
interface MongoTransactionsUnsupportedError extends Error {
  code?: number;
  originalError?: unknown;
}

/** MongoDB's `IllegalOperation` code — what a standalone `mongod` answers to a transaction number. */
const ILLEGAL_OPERATION_CODE = 20;

/**
 * Messages a standalone `mongod` failure surfaces with: the server's own, and the one the driver
 * substitutes for it when the failed operation was a retryable write.
 */
const TRANSACTIONS_UNSUPPORTED_MESSAGE = /replica set member or mongos|does not support retryable writes/i;

/**
 * True when `error` is MongoDB's "transactions require a replica set (or mongos)" failure —
 * thrown as soon as a session-scoped operation runs against a standalone `mongod` instance.
 * Code 20 (`IllegalOperation`) is the driver's own code for this; the message check is a
 * belt-and-suspenders fallback across server/driver versions that may not set `code`.
 *
 * With retryable writes on (the driver default), a write inside the transaction does not surface
 * that error as-is: the driver replaces it with a code-less "This MongoDB deployment does not
 * support retryable writes" error and keeps the server's one in `originalError`. Both are
 * recognized.
 *
 * Exported as a standalone, dependency-free predicate — MDA itself uses it internally
 * (`BaseService.deleteWithCascade`) to fall back to a non-transactional cascade delete when the
 * deployment doesn't support sessions, but the check is equally useful for any application code
 * that runs its own `session.withTransaction(...)` outside MDA's generated routes and wants the
 * same environment-aware fallback.
 *
 * @example
 * ```typescript
 * import { isTransactionsUnsupportedError } from 'mongodb-dynamic-api';
 *
 * try {
 *   await session.withTransaction(async () => { ... });
 * } catch (error) {
 *   if (!isTransactionsUnsupportedError(error)) {
 *     throw error;
 *   }
 *   // Standalone mongod — fall back to a plain, non-transactional write.
 *   await doWithoutTransaction();
 * }
 * ```
 */
function isTransactionsUnsupportedError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  const { code, originalError } = error as MongoTransactionsUnsupportedError;

  return code === ILLEGAL_OPERATION_CODE
    || TRANSACTIONS_UNSUPPORTED_MESSAGE.test(error.message)
    || isTransactionsUnsupportedError(originalError);
}

export { isTransactionsUnsupportedError };
