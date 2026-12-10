import { getLog, updateLog } from "~/models/log.server";
import { findOrCreateMechanic } from "~/models/mechanic.server";

export function parseLogEditFields(data: FormData) {
  try {
    function text(name: string) {
      const value = data.get(name);
      if (value != null && typeof value !== "string") {
        throw new Error(`Invalid ${name}`);
      }
      return (value ?? "").trim();
    }
    function number(name: string) {
      const value = text(name);
      if (!value) return null;
      if (
        !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value) ||
        !Number.isFinite(Number(value))
      ) {
        throw new Error(`Invalid ${name}`);
      }
      return Number(value);
    }
    function date(name: string, required = false) {
      const value = text(name);
      if (!value && !required) return null;
      const parsed = new Date(`${value}T00:00:00.000Z`);
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
        !Number.isFinite(parsed.getTime()) ||
        parsed.toISOString().slice(0, 10) !== value
      ) {
        throw new Error(
          `Invalid ${name === "servicedAt" ? "completion date" : "start date"}`,
        );
      }
      return parsed;
    }
    const vehicleId = text("vehicleId");
    const logId = text("logId");
    const title = text("title");
    if (!vehicleId || !logId) return { error: "Missing log" };
    if (!title) return { error: "Title is required" };
    const servicedAt = date("servicedAt", true);
    if (!servicedAt) return { error: "Completion date is required" };
    return {
      vehicleId,
      logId,
      title,
      notes: text("notes") || null,
      type: text("type") || null,
      cost: number("cost"),
      odometer: number("odometer"),
      serviceStartedAt: date("serviceStartedAt"),
      servicedAt,
      selfService: data.get("selfService") === "on",
      shopName: text("shopName"),
    };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Invalid log" };
  }
}

export async function saveLogEdits(data: FormData, userId: string) {
  const fields = parseLogEditFields(data);
  if ("error" in fields) return { error: fields.error };
  const { vehicleId, logId, shopName, ...values } = fields;
  try {
    const existing = await getLog({ id: logId, vehicleId, userId });
    if (!existing) return { error: "Log not found" };
    const mechanicId =
      shopName === existing.mechanicName
        ? existing.mechanicId
        : shopName
          ? (await findOrCreateMechanic({ name: shopName })).id
          : null;
    // Date inputs only edit the UTC calendar day, not the original time of day.
    function preserveTime(value: Date | null, original: Date | null) {
      return value &&
        original &&
        value.toISOString().slice(0, 10) === original.toISOString().slice(0, 10)
        ? original
        : value;
    }
    const updated = await updateLog({
      id: logId,
      vehicleId,
      userId,
      ...values,
      mechanicId,
      servicedAt:
        preserveTime(values.servicedAt, existing.servicedAt) ??
        values.servicedAt,
      serviceStartedAt: preserveTime(
        values.serviceStartedAt,
        existing.serviceStartedAt,
      ),
    });
    return { vehicleId, logId: updated.id };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Failed to save" };
  }
}
