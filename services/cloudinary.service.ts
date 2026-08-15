// src/services/cloudinary.service.ts (or similar)

import cloudinary from "../lib/cloudinary.js";
import streamifier from "streamifier";
type CloudinaryUploadResult = {
  url: string;
  public_id: string;
  //asset_id?: string;
};

export async function uploadToCloudinary(
  buffer: Buffer,
  options: {
    folder?: string;
    public_id?: string;
    resource_type?: "image" | "video" | "raw" | "auto";
  } = {}
): Promise<CloudinaryUploadResult> {
  const { folder = "chat", resource_type = "auto" } = options;

  return new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      {
        folder,
        resource_type,
        // you can add transformation, tags, etc.
      },
      (error, result) => {
        if (error) return reject(error);
        if (!result?.secure_url) return reject(new Error("No secure_url"));
        resolve({ url: result.secure_url, public_id: result.public_id });
      }
    );

    streamifier.createReadStream(buffer).pipe(uploadStream);
  });
}
