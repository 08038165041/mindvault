import type { NextFunction, Request, Response } from "express";
import { extractDownloadToken, verifyDownloadToken } from "../lib/downloadToken.js";
import { getResourceById } from "../services/resourceService.js";

/**
 * Allows interrupted buyers to resume paid file downloads with a valid
 * short-lived signed download token without hitting the x402 402 paywall again.
 *
 * When no download token is supplied, delegates directly to the next middleware
 * (`dynamicPaywall`).
 */
export async function downloadTokenAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const token = extractDownloadToken({
    headers: req.headers as Record<string, unknown>,
    query: req.query as Record<string, unknown>,
  });

  if (!token) {
    next();
    return;
  }

  const resourceId = req.params.id as string;
  const verification = verifyDownloadToken(token, { expectedResourceId: resourceId });

  if (!verification.valid) {
    const isExpired = verification.reason === "expired";
    res.status(401).json({
      error: isExpired ? "download_token_expired" : "invalid_download_token",
      reason: verification.reason,
      message: isExpired
        ? "Download token has expired. Initiate a new paid request to obtain a fresh download token."
        : "Download token is invalid or does not match the requested resource.",
    });
    return;
  }

  const resource = await getResourceById(resourceId);
  if (!resource) {
    res.status(404).json({ error: "Resource not found" });
    return;
  }

  if (!resource.listed) {
    res.status(404).json({ error: "Resource not listed" });
    return;
  }

  (req as any).resource = resource;
  (req as any).downloadToken = verification.payload;
  next();
}
