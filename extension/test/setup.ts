/** Minimal fake of the extension APIs that modules may touch. */
function createStorageArea() {
  const data = new Map<string, unknown>();
  return {
    async get(keys?: string | string[] | null) {
      const wanted = keys == null ? [...data.keys()] : [keys].flat();
      return Object.fromEntries(wanted.filter((key) => data.has(key)).map((key) => [key, data.get(key)]));
    },
    async set(items: Record<string, unknown>) {
      Object.entries(items).forEach(([key, value]) => data.set(key, value));
    },
    async remove(keys: string | string[]) {
      [keys].flat().forEach((key) => data.delete(key));
    }
  };
}

Object.assign(globalThis, {
  chrome: {
    storage: {
      local: createStorageArea(),
      session: createStorageArea(),
      onChanged: { addListener() {}, removeListener() {} }
    },
    runtime: {
      id: 'test-extension',
      getURL: (path: string) => `chrome-extension://test-extension/${path}`,
      async sendMessage() {},
      onMessage: { addListener() {}, removeListener() {} }
    }
  }
});
