import { NextRequest, NextResponse } from "next/server";
import { NO_STORE_CACHE_CONTROL } from "@/lib/server/cache-control";

export async function GET(request: NextRequest) {
  const canonicalCallbackUrl = new URL("/auth/twitch/callback", request.url);
  canonicalCallbackUrl.search = request.nextUrl.search;
  const response = NextResponse.redirect(canonicalCallbackUrl);
  response.headers.set("Cache-Control", NO_STORE_CACHE_CONTROL);
  return response;
}
