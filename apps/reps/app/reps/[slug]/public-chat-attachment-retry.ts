type Submission = {
  slug: string;
  draftScope: string;
  accountScope: string | null;
  message: string;
  files: readonly File[];
};
type Receipt = { id: string; acknowledge(): void };
const chunk = 512 * 1024;

async function fingerprint(description: string, files: readonly File[]) {
  // Hash fixed-size slices sequentially instead of duplicating a whole file
  // batch in the browser. File sizes and order are part of the description.
  const hash = async (bytes: ArrayBuffer) => Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    value => value.toString(16).padStart(2, "0"),
  ).join("");
  const parts = [description];
  for (const file of files) {
    for (let offset = 0; offset < file.size; offset += chunk) {
      parts.push(await hash(await file.slice(offset, offset + chunk).arrayBuffer()));
    }
  }
  return "delegate:chat-attachments:" + await hash(new TextEncoder().encode(JSON.stringify(parts)).buffer);
}

// In insecure contexts there is no WebCrypto. For a reselected file with
// identical metadata compare the retained bytes, never the filename alone.
async function sameBytes(previous: readonly File[], files: readonly File[]) {
  for (const [index, file] of files.entries()) {
    const old = previous[index]!;
    if (file === old) continue;
    for (let offset = 0; offset < file.size; offset += chunk) {
      const a = new Uint8Array(await old.slice(offset, offset + chunk).arrayBuffer());
      const b = new Uint8Array(await file.slice(offset, offset + chunk).arrayBuffer());
      if (a.length !== b.length || a.some((byte, i) => byte !== b[i])) return false;
    }
  }
  return true;
}

// This is a request identifier, never authorization. Persist only a digest and
// random id for this browser audience. The server verifies the upload again.
export function createAttachmentRetry() {
  let pending: { description: string; files: readonly File[]; key: string; receipt: Receipt } | undefined;
  return async (input: Submission, newId: string): Promise<Receipt> => {
    const { slug, draftScope, accountScope, message, files } = input;
    const description = JSON.stringify([slug, draftScope, accountScope, message,
      files.map(file => [file.name, file.type, file.size])]);
    const previous = pending?.description === description ? pending : undefined;
    if (previous && files.every((file, i) => file === previous.files[i])) return previous.receipt;
    let key = "";
    let id = newId;
    try {
      if (draftScope && globalThis.crypto?.subtle) {
        key = await fingerprint(description, files);
        if (previous?.key === key) return previous.receipt;
        id = sessionStorage.getItem(key) || newId;
        sessionStorage.setItem(key, id);
      } else if (previous && await sameBytes(previous.files, files)) {
        return previous.receipt;
      }
    } catch {
      // A denied storage write still leaves a scoped in-memory receipt.
    }
    const receipt = {
      id,
      acknowledge() {
        if (pending?.receipt === receipt) pending = undefined;
        try {
          if (key && sessionStorage.getItem(key) === id) sessionStorage.removeItem(key);
        } catch {
          // A storage policy change must not turn an accepted send into a failure.
        }
      },
    };
    pending = { description, files, key, receipt };
    return receipt;
  };
}
