const rawUrl = process.env.TEST_DATABASE_URL;
if (!rawUrl || !URL.canParse(rawUrl)) {
  throw new Error("Set TEST_DATABASE_URL to a local PostgreSQL test database.");
}

const database = new URL(rawUrl);
const loopback = new Set(["localhost", "127.0.0.1"]);
if (
  !["postgresql:", "postgres:"].includes(database.protocol) ||
  !loopback.has(database.hostname) ||
  !/^\/[a-zA-Z0-9_-]+_test$/.test(database.pathname) ||
  [...database.searchParams.keys()].some(key => /host|socket/i.test(key))
) {
  throw new Error(
    "TEST_DATABASE_URL must point to localhost or 127.0.0.1, use a database " +
    "ending in _test and omit host and socket query parameters."
  );
}

// Import this module before Prisma so a developer's DATABASE_URL is never used.
process.env.DATABASE_URL = database.href;
process.env.ASAAS_API_URL = "https://asaas.test/v3";
process.env.ASAAS_API_KEY = "test-api-key";
process.env.ASAAS_WEBHOOK_TOKEN = "test-webhook-token";

// Allow local HTTP integration tests. Calls to a payment API must be mocked.
const localFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (!loopback.has(url.hostname)) {
    throw new Error("External HTTP requests are disabled in tests.");
  }
  return localFetch(input, { ...init, redirect: "error" });
};
