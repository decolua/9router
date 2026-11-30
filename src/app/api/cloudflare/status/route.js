import { NextResponse } from "next/server";

export async function GET(request) {
  try {
    const cfCtx = globalThis[Symbol.for("__cloudflare-context__")];
    const cfRay = request.headers.get("cf-ray") || null;
    const colo = cfRay && cfRay.includes("-") ? cfRay.split("-")[1] : null;
    const country = request.headers.get("cf-ipcountry") || null;
    const clientIp = request.headers.get("cf-connecting-ip") || null;
    const isCloudflare = Boolean(
      cfCtx ||
      process.env.CF_PAGES ||
      process.env.CLOUDFLARE_WORKERS ||
      cfRay
    );
    const hasD1 = Boolean(cfCtx?.env?.DB);
    const hasAssets = Boolean(cfCtx?.env?.ASSETS);

    return NextResponse.json({
      ok: true,
      isCloudflare,
      runtime: isCloudflare ? "Cloudflare Workers (OpenNext)" : `Node.js (${process.version})`,
      platform: isCloudflare ? "cloudflare-edge" : process.platform,
      cfRay,
      colo,
      country,
      clientIp,
      bindings: {
        d1: hasD1,
        assets: hasAssets,
      },
      env: process.env.NODE_ENV || "development",
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    return NextResponse.json({
      ok: false,
      isCloudflare: false,
      runtime: `Node.js (${process.version})`,
      platform: process.platform,
      error: error.message,
      timestamp: new Date().toISOString(),
    });
  }
}
