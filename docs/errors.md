# Error codes

Every error from the API is an RFC 9457 `application/problem+json` body with a stable `code` (ADR 0012):

```json
{
  "type": "https://github.com/mmart1n/blog-backend/blob/main/docs/errors.md#route_not_found",
  "title": "Route not found",
  "status": 404,
  "code": "ROUTE_NOT_FOUND",
  "instance": "urn:uuid:0199a8f2-7c41-7e3a-9b1d-4f6e2a8c5d10"
}
```

- **`code`** is what clients branch on. It never changes once released; new codes are only added. `title` and `detail` are for people and get translated, so never compare them in code.
- **`type`** links to the code's section on this page.
- **`instance`** is the request's correlation id, also sent as the `X-Request-Id` header. Quote it when reporting a problem: it finds every log line of that request.

The codes are defined in `libs/contracts/src/lib/errors/error-code.ts`. Adding one means adding its section here, with a heading that is exactly the code: GitHub turns `## SOME_CODE` into the anchor `#some_code`, which is where `type` points.

## ROUTE_NOT_FOUND

**Status:** 404

No route matches the method and path of the request. Check the URL, the `/api/v1` prefix and the HTTP method. This is not the code for a missing resource on an existing route (for example a post that does not exist): those get their own codes.

## INTERNAL_ERROR

**Status:** 500

Something failed on the server that the client could not have caused or fixed. The response has no `detail`, on purpose: the real error can contain internal details (queries, file paths, hostnames), so it is only logged on the server, on the request's log line. Retrying later may work. If it keeps happening, report the `instance` value.
