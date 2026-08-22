// src/routes/upload.ts  (or wherever you register routes)

import type { FastifyInstance } from "fastify";
import cloudinary from "../lib/cloudinary.js";
import { detectAllowedType } from "../lib/media-types.js";

export async function uploadRoutes(fastify: FastifyInstance) {
  fastify.post<{
    Reply: {
      success: boolean;
      url?: string;
      public_id?: string;
      fileName?: string;
      mimeType?: string;
      size?: number;
      error?: string;
    };
  }>(
    "/upload",
    { preHandler: fastify.requireAuth },
    async (request, reply) => {
      const data = await request.file();

      if (!data) {
        return reply.code(400).send({ success: false, error: "No file provided" });
      }

      if (data.file.truncated) {
        return reply.code(413).send({ success: false, error: "File too large (max 10MB)" });
      }

      try {
        const buffer = await data.toBuffer();

        if (buffer.length === 0) {
          return reply.code(400).send({ success: false, error: "Empty file" });
        }

        // Detect the real type from content bytes — never trust the
        // client-declared MIME type (same guard as the WS upload path).
        const mediaType = await detectAllowedType(buffer);
        if (!mediaType) {
          return reply.code(415).send({
            success: false,
            error: "File type not allowed",
          });
        }
        const resourceType = mediaType.resourceType;

        // Unpredictable public_id (no overwrite) prevents collisions and
        // clobbering other uploads.
        const publicId = `chat-${crypto.randomUUID()}`;

        const uploadResult = await new Promise<any>((resolve, reject) => {
          const uploadStream = cloudinary.uploader.upload_stream(
            {
              folder: "chat-app", // optional: organize in folder
              resource_type: resourceType,
              public_id: publicId,
            },
            (error, result) => {
              if (error) reject(error);
              else resolve(result);
            },
          );

          uploadStream.end(buffer);
        });

        return reply.send({
          success: true,
          url: uploadResult.secure_url,
          public_id: uploadResult.public_id,
          fileName: data.filename,
          mimeType: mediaType.mime,
          size: buffer.length,
        });
      } catch (err: any) {
        fastify.log.error(err);
        return reply.code(500).send({
          success: false,
          error: "Upload failed",
        });
      }
    },
  );
}
