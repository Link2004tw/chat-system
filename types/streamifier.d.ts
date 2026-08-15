declare module "streamifier" {
  import { Readable } from "node:stream";
  export function createReadStream(
    bufferOrStream: Buffer | Uint8Array | Readable,
  ): Readable;
}
