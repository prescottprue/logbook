import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createDb } from "~/db/client";
import { mechanics, users, vehicleMembers } from "~/db/schema";
import {
  addLogAttachment,
  listLogAttachments,
} from "~/models/attachment.server";
import { createLog, getLog, searchLogs, updateLog } from "~/models/log.server";
import { createVehicle } from "~/models/vehicle.server";
import type { Storage } from "~/storage.server";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
const { db, close } = createDb(url);
let userId: string;
let memberId: string;
let strangerId: string;
let vehicleId: string;
let otherVehicleId: string;

beforeAll(async () => {
  const people = await db
    .insert(users)
    .values(
      ["owner", "member", "stranger"].map((role) => ({
        email: `log-update-${role}-${crypto.randomUUID()}@example.com`,
      })),
    )
    .returning();
  [userId, memberId, strangerId] = people.map((person) => person.id) as [
    string,
    string,
    string,
  ];
  const vehicle = await createVehicle({
    userId,
    make: "Test",
    model: "Edit",
    year: 2020,
  });
  vehicleId = vehicle.id;
  otherVehicleId = (
    await createVehicle({ userId, make: "Test", model: "Other", year: 2020 })
  ).id;
  await db
    .insert(vehicleMembers)
    .values({ userId: memberId, vehicleId, role: "member" });
});
afterAll(async () => {
  for (const id of [userId, memberId, strangerId])
    await db.delete(users).where(eq(users.id, id));
  await close();
});

describe("updateLog", () => {
  it("updates every editable field in place, preserves attachment bytes, and refreshes search", async () => {
    const original = await createLog({
      userId,
      vehicleId,
      title: "Uncorrectedreceipt",
      notes: "Oldreceiptwords",
    });
    const files = new Map<string, { body: Uint8Array; contentType: string }>();
    const storage: Storage = {
      async upload(key, body, contentType) {
        files.set(key, { body: new Uint8Array(body), contentType });
      },
      async read(key) {
        return files.get(key) ?? null;
      },
      async exists(key) {
        return files.has(key);
      },
      async delete(key) {
        files.delete(key);
      },
    };
    const bytes = new Uint8Array([1, 2, 3]);
    const attachment = await addLogAttachment({
      logId: original.id,
      userId,
      vehicleId,
      body: bytes,
      contentType: "image/png",
      originalName: "receipt.png",
      storage,
    });
    const [mechanic] = await db
      .insert(mechanics)
      .values({ name: "Update test shop", location: "" })
      .returning();
    if (!mechanic) throw new Error("Missing shop");
    try {
      const fields = {
        title: "Correctedreceipt",
        notes: "Newreceiptwords",
        type: "Custom legacy job",
        cost: 0,
        odometer: 0,
        serviceStartedAt: new Date("2024-02-28"),
        servicedAt: new Date("2024-02-29"),
        selfService: true,
        mechanicId: mechanic.id,
      };
      const updated = await updateLog({
        id: original.id,
        userId,
        vehicleId,
        ...fields,
      });
      expect(updated).toMatchObject({
        ...fields,
        id: original.id,
        userId,
        vehicleId,
        createdAt: original.createdAt,
      });
      expect(updated.updatedAt.getTime()).toBeGreaterThan(
        original.updatedAt.getTime(),
      );
      expect(
        await searchLogs({ userId, query: "Newreceiptwords" }),
      ).toHaveLength(1);
      expect(
        await searchLogs({ userId, query: "Oldreceiptwords" }),
      ).toHaveLength(0);
      expect(
        await listLogAttachments({ logId: original.id, userId, vehicleId }),
      ).toEqual([attachment]);
      expect((await storage.read(attachment.path))?.body).toEqual(bytes);
      const cleared = await updateLog({
        id: original.id,
        userId: memberId,
        vehicleId,
        title: "Crew correction",
        notes: null,
        type: null,
        cost: null,
        odometer: null,
        serviceStartedAt: null,
        servicedAt: updated.servicedAt,
        selfService: false,
        mechanicId: null,
      });
      expect(cleared).toMatchObject({
        userId,
        notes: null,
        type: null,
        cost: null,
        odometer: null,
        serviceStartedAt: null,
        mechanicId: null,
        selfService: false,
      });
    } finally {
      await db.delete(mechanics).where(eq(mechanics.id, mechanic.id));
    }
  });

  it("rejects strangers, missing logs and mismatched vehicle/log pairs", async () => {
    const original = await createLog({ userId, vehicleId, title: "Unchanged" });
    const input = {
      id: original.id,
      userId,
      vehicleId,
      title: "Tampered",
      notes: null,
      type: null,
      cost: null,
      odometer: null,
      serviceStartedAt: null,
      servicedAt: original.servicedAt,
      selfService: false,
      mechanicId: null,
    };
    await expect(updateLog({ ...input, userId: strangerId })).rejects.toThrow(
      "Vehicle not found",
    );
    await expect(updateLog({ ...input, id: "missing" })).rejects.toThrow(
      "Log not found",
    );
    await expect(
      updateLog({ ...input, vehicleId: otherVehicleId }),
    ).rejects.toThrow("Log not found");
    expect((await getLog({ id: original.id, vehicleId, userId }))?.title).toBe(
      "Unchanged",
    );
  });
});
