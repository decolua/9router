// Legacy /favicon.ico requests (browsers, crawlers) -> the Agentopia Hub SVG mark.
export function GET(request) {
  return Response.redirect(new URL("/favicon.svg", request.url), 308);
}
