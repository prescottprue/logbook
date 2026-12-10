import { beforeEach, describe, expect, it, vi } from "vitest";
import { getLog, updateLog } from "~/models/log.server";
import { parseLogEditFields, saveLogEdits } from "~/models/log-form.server";
import { findOrCreateMechanic } from "~/models/mechanic.server";

vi.mock("~/models/log.server", () => ({ getLog: vi.fn(), updateLog: vi.fn() }));
vi.mock("~/models/mechanic.server", () => ({ findOrCreateMechanic: vi.fn() }));

function form(values: Record<string, string> = {}) {
  const data = new FormData();
  for (const [key, value] of Object.entries({
    vehicleId: " vehicle ",
    logId: " log ",
    title: " Fixed receipt ",
    servicedAt: "2024-02-29",
    ...values,
  }))
    data.set(key, value);
  return data;
}

describe("parseLogEditFields", () => {
  it("normalizes blanks, trims identifiers, preserves zero and free-form types", () => {
    expect(
      parseLogEditFields(
        form({
          cost: "0",
          odometer: "0",
          notes: " ",
          type: " Legacy job ",
          shopName: " ",
        }),
      ),
    ).toMatchObject({
      vehicleId: "vehicle",
      logId: "log",
      title: "Fixed receipt",
      cost: 0,
      odometer: 0,
      notes: null,
      type: "Legacy job",
      shopName: "",
      serviceStartedAt: null,
      selfService: false,
      servicedAt: new Date("2024-02-29"),
    });
    expect(parseLogEditFields(form())).toMatchObject({
      cost: null,
      odometer: null,
      type: null,
    });
  });
  it.each([
    "NaN",
    "Infinity",
    "-Infinity",
    "12dollars",
    "1,000",
    "0x10",
    "1e999",
  ])("rejects malformed numeric input %s", (value) => {
    for (const name of ["cost", "odometer"])
      expect(parseLogEditFields(form({ [name]: value }))).toEqual({
        error: `Invalid ${name}`,
      });
  });
  it("keeps existing numeric sign and decimal semantics", () => {
    expect(
      parseLogEditFields(form({ cost: "-12.50", odometer: "1.5e3" })),
    ).toMatchObject({ cost: -12.5, odometer: 1500 });
  });
  it.each([
    "",
    "2023-02-29",
    "2024-02-30",
    "2024-13-01",
    "2024-2-01",
    "2024-01-01T12:00:00Z",
  ])("rejects invalid completion date %s", (value) => {
    expect(parseLogEditFields(form({ servicedAt: value }))).toEqual({
      error: "Invalid completion date",
    });
  });
  it("rejects impossible optional dates and whitespace titles/IDs", () => {
    expect(
      parseLogEditFields(form({ serviceStartedAt: "2024-04-31" })),
    ).toEqual({ error: "Invalid start date" });
    expect(parseLogEditFields(form({ title: " " }))).toEqual({
      error: "Title is required",
    });
    for (const key of ["vehicleId", "logId"])
      expect(parseLogEditFields(form({ [key]: " " }))).toEqual({
        error: "Missing log",
      });
  });
  it("rejects file values instead of stringifying them", () => {
    const data = form();
    data.set("title", new File(["bad"], "bad.txt"));
    expect(parseLogEditFields(data)).toEqual({ error: "Invalid title" });
  });
});

const existing = {
  id: "log",
  vehicleId: "vehicle",
  userId: "author",
  title: "Old",
  notes: null,
  type: null,
  cost: null,
  odometer: null,
  serviceStartedAt: new Date("2024-02-28T23:15:00Z"),
  servicedAt: new Date("2024-02-29T18:30:00Z"),
  selfService: false,
  mechanicId: "shop",
  mechanicName: "Original shop",
  authorName: "Author",
  searchTsv: "",
  createdAt: new Date(),
  updatedAt: new Date(),
};
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getLog).mockResolvedValue(existing);
  vi.mocked(updateLog).mockResolvedValue(existing);
});
describe("saveLogEdits", () => {
  it("does nothing on invalid input, denied access or missing/mismatched log", async () => {
    expect(
      await saveLogEdits(
        form({ title: " ", shopName: "Unauthorized shop" }),
        "viewer",
      ),
    ).toEqual({ error: "Title is required" });
    expect(getLog).not.toHaveBeenCalled();
    vi.mocked(getLog).mockRejectedValueOnce(new Error("Vehicle not found"));
    expect(
      await saveLogEdits(form({ shopName: "Unauthorized shop" }), "viewer"),
    ).toEqual({ error: "Vehicle not found" });
    vi.mocked(getLog).mockResolvedValueOnce(null);
    expect(
      await saveLogEdits(form({ shopName: "Unauthorized shop" }), "viewer"),
    ).toEqual({ error: "Log not found" });
    expect(findOrCreateMechanic).not.toHaveBeenCalled();
    expect(updateLog).not.toHaveBeenCalled();
  });
  it("preserves unchanged timestamps/shop and ignores protected or create-only fields", async () => {
    const data = form({
      shopName: "Original shop",
      serviceStartedAt: "2024-02-28",
      selfService: "on",
      userId: "attacker",
      id: "replacement",
      createdAt: "2000-01-01",
      mechanicId: "injected",
      reminderId: "do-not-complete",
    });
    expect(await saveLogEdits(data, "member")).toEqual({
      vehicleId: "vehicle",
      logId: "log",
    });
    expect(updateLog).toHaveBeenCalledWith({
      id: "log",
      userId: "member",
      vehicleId: "vehicle",
      title: "Fixed receipt",
      notes: null,
      type: null,
      cost: null,
      odometer: null,
      serviceStartedAt: existing.serviceStartedAt,
      servicedAt: existing.servicedAt,
      selfService: true,
      mechanicId: "shop",
    });
    expect(findOrCreateMechanic).not.toHaveBeenCalled();
  });
  it("clears only the shop association and optional start date", async () => {
    await saveLogEdits(form(), "member");
    expect(updateLog).toHaveBeenCalledWith(
      expect.objectContaining({ mechanicId: null, serviceStartedAt: null }),
    );
    expect(findOrCreateMechanic).not.toHaveBeenCalled();
  });
  it("resolves a changed shop only after authorization and uses UTC midnight for changed dates", async () => {
    vi.mocked(findOrCreateMechanic).mockResolvedValue({
      id: "new-shop",
      name: "New shop",
      email: null,
      location: "",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await saveLogEdits(
      form({
        shopName: " New shop ",
        serviceStartedAt: "2024-03-01",
        servicedAt: "2024-03-02",
      }),
      "member",
    );
    expect(findOrCreateMechanic).toHaveBeenCalledWith({ name: "New shop" });
    expect(vi.mocked(getLog).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(findOrCreateMechanic).mock.invocationCallOrder[0] ?? 0,
    );
    expect(updateLog).toHaveBeenCalledWith(
      expect.objectContaining({
        mechanicId: "new-shop",
        serviceStartedAt: new Date("2024-03-01"),
        servicedAt: new Date("2024-03-02"),
      }),
    );
  });
});
