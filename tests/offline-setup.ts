/** Real model calls belong only in explicitly invoked scripts, never automated tests. */
globalThis.fetch = async () => {
  throw new Error("Network disabled in tests; install a mock fetch explicitly");
};
