// CORS preflight, answered by the Worker (src/worker.ts).
//
// The site and the API are on different domains, so browsers send an extra
// "may I?" request before each signed-in API call. Sending that all the way to
// the container doubled the wait on every call (~300 ms, 2026-12-30). The
// rules match app.ts's cors() setup; anything not on the allowed list returns
// null and still goes to the container. No imports: shared with the Worker.
export const PREFLIGHT_MAX_AGE_SECONDS = 7200; // the longest Chrome allows

export function preflightResponse(
  request: Request,
  env: { CORS_ALLOWED_ORIGINS?: string; CORS_ALLOW_CREDENTIALS?: string },
): Response | null {
  if (request.method !== "OPTIONS" || !request.headers.has("access-control-request-method")) return null;
  const origin = request.headers.get("origin");
  const allowed = (env.CORS_ALLOWED_ORIGINS ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  if (!origin || !allowed.includes(origin)) return null;
  const headers = new Headers({
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS",
    "access-control-allow-headers": "Authorization,Content-Type",
    "access-control-max-age": String(PREFLIGHT_MAX_AGE_SECONDS),
    vary: "Origin",
  });
  if (env.CORS_ALLOW_CREDENTIALS === "true") headers.set("access-control-allow-credentials", "true");
  return new Response(null, { status: 204, headers });
}
