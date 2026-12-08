// TODO(next step): real anonymous website tracking ingestion endpoint.
//
// This would receive beacons from a small tracking snippet embedded on the
// marketing site, write a PageView row (visitorId from a first-party cookie,
// url, timestamp), and later retroactively set PageView.personId once the
// visitor identifies themselves (e.g. submits a form with their email) —
// that identification/backfill job is also not implemented yet.
//
// Needed to make this real:
//   - A `visitorId` cookie strategy (set on first hit, read on every hit)
//   - CORS handling (the snippet runs on a different origin than this app)
//   - A backfill job: on PageView.personId being null and a matching email
//     later appearing (e.g. a FORM_SUBMIT ActivityEvent), update all of that
//     visitor's historical PageViews with the resolved personId
//
// For now this just validates the shape and logs; it does NOT write to the
// database, so it is safe to call but has no effect yet.
export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  // Only the field names — a beacon may carry URLs, e-mails or visitor ids.
  const keys =
    body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body).slice(0, 20) : [];
  console.warn(
    `[track] /api/track received a beacon (fields: ${keys.join(", ") || "-"}) but ingestion is not implemented yet.`
  );

  return Response.json(
    {
      ok: false,
      message:
        "Tracking ingestion is a TODO for a future step; no PageView was recorded.",
    },
    { status: 501 }
  );
}
