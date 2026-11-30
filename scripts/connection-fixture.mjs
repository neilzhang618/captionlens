export async function setConnectionFixture(worker, key, settings) {
  await worker.evaluate(async ({ key, settings }) => {
    const epoch = crypto.randomUUID();
    const stored = { url: settings.url, model: settings.model ?? "", apiKey: "", apiKeyRequired: !!settings.apiKey, credentialVersion: 1, credentialEpoch: epoch };
    if (settings.url) {
      const candidate = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
      const master = await new Promise((resolve, reject) => {
        const request = indexedDB.open("captionlens-credentials", 1);
        request.onupgradeneeded = () => request.result.createObjectStore("keys");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const database = request.result;
          const transaction = database.transaction("keys", "readwrite");
          const store = transaction.objectStore("keys");
          const read = store.get("master");
          let selected;
          read.onsuccess = () => { selected = read.result ?? candidate; if (!read.result) store.put(candidate, "master"); };
          transaction.oncomplete = () => { database.close(); resolve(selected); };
          transaction.onabort = transaction.onerror = () => { database.close(); reject(transaction.error); };
        };
      });
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const context = JSON.stringify([1, key, stored.url, stored.model, stored.apiKeyRequired, epoch]);
      const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(context) }, master, new TextEncoder().encode(settings.apiKey));
      stored.encryptedCredential = { version: 1, iv: [...iv], ciphertext: [...new Uint8Array(ciphertext)] };
    }
    await chrome.storage.local.set({ [key]: stored });
  }, { key, settings });
}
