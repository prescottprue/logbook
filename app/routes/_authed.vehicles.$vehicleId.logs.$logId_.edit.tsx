import {
  createFileRoute,
  Link,
  notFound,
  useNavigate,
  useRouter,
} from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { useState } from "react";

import { requireAuth } from "~/auth/session.server";
import {
  btnPrimary,
  btnSecondary,
  errorBox,
  input,
  label,
  textarea,
} from "~/components/ui";
import { getLog } from "~/models/log.server";
import { saveLogEdits } from "~/models/log-form.server";

const loadLogForEditFn = createServerFn({ method: "GET" })
  .inputValidator((data: { vehicleId: string; logId: string }) => data)
  .handler(async ({ data }) => {
    const userId = await requireAuth();
    return getLog({ id: data.logId, vehicleId: data.vehicleId, userId });
  });

const updateLogFn = createServerFn({ method: "POST" })
  .inputValidator((data: FormData) => data)
  .handler(async ({ data }) => {
    const userId = await requireAuth();
    return saveLogEdits(data, userId);
  });

export const Route = createFileRoute(
  "/_authed/vehicles/$vehicleId/logs/$logId_/edit",
)({
  loader: async ({ params }) => {
    const log = await loadLogForEditFn({ data: params });
    if (!log) throw notFound();
    return log;
  },
  component: EditLog,
});

function EditLog() {
  const log = Route.useLoaderData();
  const navigate = useNavigate();
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const params = { vehicleId: log.vehicleId, logId: log.id };

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setPending(true);
    const data = new FormData(event.currentTarget);
    data.set("vehicleId", log.vehicleId);
    data.set("logId", log.id);
    try {
      const result = await updateLogFn({ data });
      if ("error" in result) {
        setError(result.error ?? "Failed to save");
      } else {
        await router.invalidate();
        await navigate({ to: "/vehicles/$vehicleId/logs/$logId", params });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save");
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="mx-auto max-w-lg">
      <h2 className="text-xl font-bold text-ink">Edit log</h2>
      <form onSubmit={onSubmit} className="mt-4 space-y-5">
        {error ? (
          <p role="alert" className={errorBox}>
            {error}
          </p>
        ) : null}
        <fieldset disabled={pending} className="space-y-5">
          <label className={label}>
            Title
            <input
              name="title"
              defaultValue={log.title}
              required
              className={input}
            />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className={label}>
              Odometer (mi)
              <input
                name="odometer"
                type="number"
                step="any"
                defaultValue={log.odometer ?? ""}
                className={input}
              />
            </label>
            <label className={label}>
              Cost (USD)
              <input
                name="cost"
                type="number"
                step="any"
                defaultValue={log.cost ?? ""}
                className={input}
              />
            </label>
          </div>
          <label className={label}>
            Job size
            <input
              name="type"
              list="log-job-types"
              defaultValue={log.type ?? ""}
              className={input}
            />
            <datalist id="log-job-types">
              {["Minor", "Major", "Modify", "Check"].map((type) => (
                <option key={type} value={type} />
              ))}
            </datalist>
          </label>
          <label className={label}>
            Notes
            <textarea
              name="notes"
              rows={4}
              defaultValue={log.notes ?? ""}
              className={textarea}
            />
          </label>
          <label className={label}>
            Shop (if not DIY)
            <input
              name="shopName"
              defaultValue={log.mechanicName ?? ""}
              className={input}
            />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className={label}>
              Started (optional)
              <input
                name="serviceStartedAt"
                type="date"
                defaultValue={
                  log.serviceStartedAt?.toISOString().slice(0, 10) ?? ""
                }
                className={input}
              />
            </label>
            <label className={label}>
              Completed
              <input
                name="servicedAt"
                type="date"
                required
                defaultValue={log.servicedAt.toISOString().slice(0, 10)}
                className={input}
              />
            </label>
          </div>
          <label className="flex min-h-11 items-center gap-3 text-sm font-medium text-ink">
            <input
              type="checkbox"
              name="selfService"
              defaultChecked={log.selfService}
              className="h-6 w-6 rounded accent-(--app-accent)"
            />
            We did it ourselves
          </label>
          <div className="flex gap-3">
            <button type="submit" disabled={pending} className={btnPrimary}>
              {pending ? "Saving…" : "Save changes"}
            </button>
            <Link
              to="/vehicles/$vehicleId/logs/$logId"
              params={params}
              className={btnSecondary}
            >
              Cancel
            </Link>
          </div>
        </fieldset>
      </form>
    </section>
  );
}
