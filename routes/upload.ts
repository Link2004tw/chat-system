// src/routes/upload.ts  (or wherever you register routes)

import type { FastifyInstance } from "fastify";
import cloudinary from "../lib/cloudinary.js";
import streamifier from "streamifier";

const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

export async function uploadRoutes(fastify: FastifyInstance) {
  fastify.post<{
    Reply: {
      success: boolean;
      url?: string;
      public_id?: string;
      fileName?: string;
      error?: string;
    };
  }>("/api/upload", async (request, reply) => {
    const data = await request.file();

    if (!data) {
      return reply
        .code(400)
        .send({ success: false, error: "No file provided" });
    }

    // Basic validations
    if (data.file.truncated || data.file.file.truncated) {
      return reply
        .code(413)
        .send({ success: false, error: "File too large (max 10MB)" });
    }

    try {
      const uploadResult = await new Promise<any>((resolve, reject) => {
        const uploadStream = cloudinary.uploader.upload_stream(
          {
            folder: "chat-app", // optional: organize in folder
            resource_type: "auto", // auto detect image/video/raw
            public_id: `chat-${Date.now()}`, // or generate uuid
            overwrite: true,
            // You can add tags, transformation, etc.
          },
          (error, result) => {
            if (error) reject(error);
            else resolve(result);
          }
        );

        // Pipe buffer → stream → Cloudinary
        streamifier.createReadStream(data.file).pipe(uploadStream);
      });

      return reply.send({
        success: true,
        url: uploadResult.secure_url,
        public_id: uploadResult.public_id,
        fileName: data.filename,
        mimeType: data.mimetype,
        size: data.file.file.bytesRead,
      });
    } catch (err: any) {
      fastify.log.error(err);
      return reply.code(500).send({
        success: false,
        error: "Upload failed: " + (err.message || "Unknown error"),
      });
    }
  });
}
