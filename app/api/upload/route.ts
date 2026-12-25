import { NextRequest, NextResponse } from "next/server";

export const runtime = "nodejs";
export const maxDuration = 60;

const PINATA_API_KEY = process.env.PINATA_API_KEY || "";
const PINATA_SECRET = process.env.PINATA_SECRET_API_KEY || "";
const PINATA_JWT = process.env.PINATA_JWT || "";

const MAX_SIZE = 10 * 1024 * 1024;
const MAX_REQUEST_SIZE = MAX_SIZE + 1024 * 1024;
const ALLOWED_TYPES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/jpg",
  "application/zip",
  "application/x-zip-compressed",
]);

function isAllowedOrigin(request: NextRequest): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;

  try {
    const parsed = new URL(origin);
    const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
    return parsed.host === host && parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function hasValidSignature(type: string, bytes: Uint8Array): boolean {
  if (type === "application/pdf") {
    return bytes.length >= 5 && String.fromCharCode(...bytes.slice(0, 5)) === "%PDF-";
  }
  if (type === "image/png") {
    return bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => bytes[i] === v);
  }
  if (type === "image/jpeg" || type === "image/jpg") {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (type === "application/zip" || type === "application/x-zip-compressed") {
    return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b &&
      [0x03, 0x05, 0x07].includes(bytes[2]) && [0x04, 0x06, 0x08].includes(bytes[3]);
  }
  return false;
}

export async function POST(request: NextRequest) {
  if (!isAllowedOrigin(request) || request.headers.get("sec-fetch-site") === "cross-site") {
    return NextResponse.json({ error: "Cross-origin upload requests are not allowed." }, { status: 403 });
  }

  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > MAX_REQUEST_SIZE) {
    return NextResponse.json({ error: "Request too large. Maximum file size is 10 MB." }, { status: 413 });
  }

  if (!PINATA_JWT && (!PINATA_API_KEY || !PINATA_SECRET)) {
    return NextResponse.json({ error: "IPFS upload is not configured." }, { status: 503 });
  }

  try {
    const formData = await request.formData();
    const file = formData.get("file");
    if (!(file instanceof File)) {
      return NextResponse.json({ error: "A file is required." }, { status: 400 });
    }
    if (file.size === 0 || file.size > MAX_SIZE) {
      return NextResponse.json({ error: "File must be between 1 byte and 10 MB." }, { status: 400 });
    }
    if (!ALLOWED_TYPES.has(file.type)) {
      return NextResponse.json({ error: "Only PDF, PNG, JPG, and ZIP files are accepted." }, { status: 415 });
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!hasValidSignature(file.type, bytes)) {
      return NextResponse.json({ error: "File contents do not match the declared file type." }, { status: 415 });
    }

    const pinataForm = new FormData();
    pinataForm.append("file", new Blob([bytes], { type: file.type }), file.name.replace(/[\\/\\0]/g, "_"));

    const headers: Record<string, string> = PINATA_JWT
      ? { Authorization: `Bearer ${PINATA_JWT}` }
      : { pinata_api_key: PINATA_API_KEY, pinata_secret_api_key: PINATA_SECRET };

    const response = await fetch("https://api.pinata.cloud/pinning/pinFileToIPFS", {
      method: "POST",
      headers,
      body: pinataForm,
      signal: AbortSignal.timeout(45_000),
      cache: "no-store",
    });

    if (!response.ok) {
      // Never log Pinata response bodies; they may contain account or request details.
      console.error("Pinata upload failed with status:", response.status);
      return NextResponse.json({ error: "IPFS upload provider rejected the request." }, { status: 502 });
    }

    const data: unknown = await response.json();
    if (
      typeof data !== "object" || data === null ||
      !("IpfsHash" in data) || typeof data.IpfsHash !== "string" ||
      !/^[a-zA-Z0-9]{20,}$/.test(data.IpfsHash)
    ) {
      return NextResponse.json({ error: "IPFS provider returned an invalid response." }, { status: 502 });
    }

    const result = data as { IpfsHash: string; PinSize?: number; Timestamp?: string };
    return NextResponse.json({
      ipfsHash: result.IpfsHash,
      pinSize: result.PinSize,
      timestamp: result.Timestamp,
      url: `https://gateway.pinata.cloud/ipfs/${result.IpfsHash}`,
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      return NextResponse.json({ error: "IPFS upload timed out. Please retry." }, { status: 504 });
    }
    console.error("Upload API request failed.");
    return NextResponse.json({ error: "Unable to process upload." }, { status: 500 });
  }
}

/*
 * Rate limiting must be implemented with a shared store (for example Vercel
 * Firewall or Redis/Upstash). An in-memory Map is not a security control in
 * serverless deployments because instances do not share state.
 */
