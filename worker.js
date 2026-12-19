export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, apikey, Authorization, x-edit-pin"
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const supabaseUrl = (env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
    const supabaseKey = (env.SUPABASE_KEY || "").trim();

    function json(data, status = 200) {
      return new Response(JSON.stringify(data), {
        status,
        headers: {
          ...corsHeaders,
          "Content-Type": "application/json",
          "Cache-Control": "no-store"
        }
      });
    }

    if (!supabaseUrl || !supabaseKey) {
      return json({ error: "Missing SUPABASE_URL or SUPABASE_KEY in Worker secrets" }, 500);
    }

    const sbHeaders = {
      "apikey": supabaseKey,
      "Content-Type": "application/json",
      "Prefer": "return=representation"
    };

    if (!supabaseKey.startsWith("sb_publishable_")) {
      sbHeaders["Authorization"] = `Bearer ${supabaseKey}`;
    }

    function checkPinValid() {
      const expectedPin = (env.EDIT_PIN || "").trim();
      if (!expectedPin) return true;
      const pin = (request.headers.get("x-edit-pin") || "").trim();
      return pin === expectedPin;
    }

    function requirePin() {
      if (!checkPinValid()) {
        return json({ error: "Invalid edit PIN" }, 401);
      }
      return null;
    }

    try {
      if (url.pathname === "/api/health" && request.method === "GET") {
        return json({ ok: true });
      }

      if (url.pathname === "/api/pin-check" && request.method === "GET") {
        if (!checkPinValid()) {
          return json({ valid: false, error: "Invalid edit PIN" }, 401);
        }
        return json({ valid: true });
      }

      // GET /api/week?week=2026-11-30
      if (url.pathname === "/api/week" && request.method === "GET") {
        const week = (url.searchParams.get("week") || "").trim();
        if (!week) return json({ error: "week is required" }, 400);

        const [daysRes, shiftsRes] = await Promise.all([
          fetch(`${supabaseUrl}/rest/v1/roster_days?week_start=eq.${encodeURIComponent(week)}&order=shift_date.asc`, { headers: sbHeaders }),
          fetch(`${supabaseUrl}/rest/v1/roster_shifts?week_start=eq.${encodeURIComponent(week)}&order=sort_order.asc,shift_date.asc`, { headers: sbHeaders })
        ]);

        if (!daysRes.ok) {
          return json({ error: "Failed reading roster_days", detail: await daysRes.text() }, daysRes.status);
        }
        if (!shiftsRes.ok) {
          return json({ error: "Failed reading roster_shifts", detail: await shiftsRes.text() }, shiftsRes.status);
        }

        const days = await daysRes.json();
        const shifts = await shiftsRes.json();
        return json({ week_start: week, days, shifts });
      }

      // POST /api/week  { week_start, days: [...], shifts: [...] }
      if (url.pathname === "/api/week" && request.method === "POST") {
        const pinError = requirePin();
        if (pinError) return pinError;

        const body = await request.json();
        if (!body || !body.week_start) {
          return json({ error: "week_start is required" }, 400);
        }

        const weekStart = String(body.week_start).trim();
        const nowIso = new Date().toISOString();

        const daysPayload = (Array.isArray(body.days) ? body.days : []).map(d => ({
          shift_date: String(d.shift_date).trim(),
          week_start: weekStart,
          event_title: String(d.event_title ?? ""),
          programmes: String(d.programmes ?? ""),
          do_am: String(d.do_am ?? "-"),
          do_pm: String(d.do_pm ?? "-"),
          updated_at: nowIso
        }));

        const shiftsPayload = (Array.isArray(body.shifts) ? body.shifts : []).map((s, idx) => ({
          id: String(s.id),
          week_start: weekStart,
          shift_date: String(s.shift_date).trim(),
          staff_name: String(s.staff_name).trim(),
          sort_order: Number.isFinite(Number(s.sort_order)) ? Number(s.sort_order) : idx + 1,
          is_hourly: Boolean(s.is_hourly),
          shift_text: String(s.shift_text ?? ""),
          updated_at: nowIso
        }));

        if (daysPayload.length > 0) {
          const dRes = await fetch(`${supabaseUrl}/rest/v1/roster_days?on_conflict=shift_date`, {
            method: "POST",
            headers: { ...sbHeaders, "Prefer": "resolution=merge-duplicates,return=representation" },
            body: JSON.stringify(daysPayload)
          });
          if (!dRes.ok) {
            return json({ error: "Failed saving roster_days", detail: await dRes.text() }, dRes.status);
          }
        }

        if (shiftsPayload.length > 0) {
          const sRes = await fetch(`${supabaseUrl}/rest/v1/roster_shifts?on_conflict=id`, {
            method: "POST",
            headers: { ...sbHeaders, "Prefer": "resolution=merge-duplicates,return=representation" },
            body: JSON.stringify(shiftsPayload)
          });
          if (!sRes.ok) {
            return json({ error: "Failed saving roster_shifts", detail: await sRes.text() }, sRes.status);
          }
        }

        return json({ ok: true, week_start: weekStart, daysCount: daysPayload.length, shiftsCount: shiftsPayload.length });
      }

      return json({ error: "Not found" }, 404);
    } catch (err) {
      return json({ error: err.message }, 500);
    }
  }
};