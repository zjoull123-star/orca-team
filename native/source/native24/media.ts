// In a phone browser this adapter is the page's shell. Serve upstream's media verbs
// (createNativeMediaVerbServer + MediaHandleRegistry) with the browser's file input
// standing in for the Expo pickers, so photos and files attach as in the native app.
import { createNativeMediaVerbServer } from "mobile-src/platform/media-picking/native-media";
import { MediaHandleRegistry } from "mobile-src/mobile-web-shell/native-capabilities/media-handle-registry";
import {
  decodeBase64Bytes,
  encodeBase64Bytes,
} from "mobile-src/transport/encryption/base64-byte-codec";
import { CLIPBOARD_IMAGE_MAX_SOURCE_BYTES } from "orca-shared/clipboard/clipboard-image";

export const MEDIA_GRANTS = [
  "native.media.pick",
  "native.media.read",
  "native.media.release",
  "native.media.name",
  "native.media.skipped",
];

const PREFIX = "team-media:";

export function browserMedia() {
  // Bytes are read when picked; upstream's server reads ranges synchronously.
  // Over-ceiling files keep only their size, so upstream refuses them as too large.
  const staged = new Map<string, { size: number; bytes: Uint8Array | null }>();
  let minted = 0;
  const keep = (size: number, bytes: Uint8Array | null) => {
    const uri = PREFIX + ++minted;
    staged.set(uri, { size, bytes });
    return uri;
  };
  const discard = (uri: string) => void staged.delete(uri);
  const registry = new MediaHandleRegistry({ now: Date.now, discard });

  // Browsers open the chooser only while the tap that asked for it is still being handled,
  // and may not report a dismissed or never-shown chooser. Besides change and cancel, end
  // the pick as canceled when the page is focused or tapped again and no files follow.
  const SETTLE_MS = 1500;
  const choose = (accept: string, multiple: boolean) =>
    new Promise<{ canceled: boolean; assets?: { uri: string; mimeType: string | null; name: string }[] }>(
      (resolve, reject) => {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = accept;
        input.multiple = multiple;
        input.tabIndex = -1;
        input.setAttribute("aria-hidden", "true");
        input.style.cssText = "position:fixed;left:-100px;top:0;width:1px;height:1px;opacity:0";
        document.body.append(input);
        let done = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = () => {
          done = true;
          clearTimeout(timer);
          window.removeEventListener("focus", later);
          document.removeEventListener("pointerdown", later, true);
          input.remove();
        };
        const cancel = () => {
          if (done) return;
          finish();
          resolve({ canceled: true });
        };
        function later() {
          clearTimeout(timer);
          timer = setTimeout(cancel, SETTLE_MS);
        }
        input.addEventListener("cancel", cancel, { once: true });
        input.addEventListener(
          "change",
          async () => {
            if (done) return;
            clearTimeout(timer);
            done = true;
            try {
              const assets = [];
              for (const file of Array.from(input.files ?? [])) {
                const fits = file.size <= CLIPBOARD_IMAGE_MAX_SOURCE_BYTES;
                const bytes = fits ? new Uint8Array(await file.arrayBuffer()) : null;
                assets.push({ uri: keep(file.size, bytes), mimeType: file.type || null, name: file.name });
              }
              resolve({ canceled: assets.length === 0, assets });
            } catch (error) {
              reject(error);
            } finally {
              finish();
            }
          },
          { once: true },
        );
        input.click();
        // Listen after click(): the tap that opened the chooser must not count as a return.
        window.addEventListener("focus", later);
        document.addEventListener("pointerdown", later, true);
      },
    );

  const readClipboardImage = async () => {
    try {
      for (const item of await navigator.clipboard.read()) {
        const type = item.types.find((t) => t.startsWith("image/"));
        if (!type) continue;
        const bytes = new Uint8Array(await (await item.getType(type)).arrayBuffer());
        return { data: encodeBase64Bytes(bytes) };
      }
    } catch {}
    return null;
  };

  const serve = createNativeMediaVerbServer({
    registry,
    launchLibrary: ({ multiple }) => choose("image/*", multiple),
    launchFiles: ({ multiple }) => choose("*/*", multiple),
    readClipboardImage,
    stageBase64: (base64) => {
      const bytes = decodeBase64Bytes(base64);
      return keep(bytes.byteLength, bytes);
    },
    openFile: (uri) => {
      const file = staged.get(uri);
      if (!file) throw Error("Staged media is gone");
      return {
        size: file.size,
        open: () => {
          let offset = 0;
          return {
            get offset() {
              return offset;
            },
            set offset(value) {
              offset = value ?? 0;
            },
            readBytesSync: (length) => {
              if (!file.bytes) throw Error("Staged media was not read");
              const chunk = file.bytes.subarray(offset, offset + length);
              offset += chunk.byteLength;
              return chunk;
            },
            close: () => {},
          };
        },
      };
    },
    ownsStagedUri: (uri) => uri.startsWith(PREFIX),
    copyIntoCache: () => {
      throw Error("Unowned media");
    },
    discard,
    reportsSkipped: () => true,
  });
  return { serve, dispose: () => registry.releaseAll() };
}
