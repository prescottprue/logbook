import { faker } from "@faker-js/faker";
import { expect, type Page, test } from "@playwright/test";

import { deleteTestUser } from "./helpers/test-user";

function generateTestEmail() {
  return `${faker.internet.username().toLowerCase()}+${Date.now()}@example.com`;
}

const TEST_PASSWORD = "myreallystrongpassword";
// Error banners are <p> with a bg-danger token (or legacy red on auth pages).
const ERROR_SELECTOR = 'p[class*="bg-danger"], [class*="bg-red"]';

async function expectNoErrors(page: Page) {
  await expect(page.locator(ERROR_SELECTOR)).not.toBeVisible();
}

/**
 * Auth forms submit via JS (createServerFn), so a click before hydration
 * falls back to a native GET submit and loses the input. Wait for the
 * network to go idle (dev-server bundles included) before interacting.
 */
async function waitForHydration(page: Page) {
  await page.waitForLoadState("networkidle");
}

test.describe("smoke tests", () => {
  let testEmail: string;

  test.afterEach(async () => {
    if (testEmail) {
      await deleteTestUser(testEmail).catch(() => {});
    }
  });

  test("should allow you to register and login", async ({ page }) => {
    testEmail = generateTestEmail();

    await page.goto("/");
    await page.getByRole("link", { name: /sign up/i }).click();

    await waitForHydration(page);
    await page.getByLabel(/email/i).fill(testEmail);
    await page.getByLabel(/password/i).fill(TEST_PASSWORD);
    await page.getByRole("button", { name: /create account/i }).click();

    await page.waitForURL("**/vehicles**");
    await expect(
      page.getByRole("heading", { name: /the garage/i }),
    ).toBeVisible();
    await expectNoErrors(page);

    await waitForHydration(page);
    await page.getByRole("button", { name: /^[A-Z]$/ }).click();
    await page.getByRole("link", { name: /log out/i }).click();
    await page.waitForURL("**/");
    await expect(
      page.getByRole("link", { name: /sign in|log in/i }),
    ).toBeVisible();
  });

  test("should allow you to log in with existing credentials", async ({
    page,
  }) => {
    testEmail = generateTestEmail();

    // Register a new account
    await page.goto("/join");
    await waitForHydration(page);
    await page.getByLabel(/email/i).fill(testEmail);
    await page.getByLabel(/password/i).fill(TEST_PASSWORD);
    await page.getByRole("button", { name: /create account/i }).click();
    await page.waitForURL("**/vehicles**");

    // Log out (via the avatar menu)
    await waitForHydration(page);
    await page.getByRole("button", { name: /^[A-Z]$/ }).click();
    await page.getByRole("link", { name: /log out/i }).click();
    await page.waitForURL("**/");

    // Log back in with the same credentials
    await page.getByRole("link", { name: /sign in|log in/i }).click();
    await page.getByLabel(/email/i).fill(testEmail);
    await page.getByLabel(/password/i).fill(TEST_PASSWORD);
    await page.getByRole("button", { name: /sign in/i }).click();

    await page.waitForURL("**/vehicles**");
    await expect(
      page.getByRole("heading", { name: /the garage/i }),
    ).toBeVisible();
    await expectNoErrors(page);
  });

  test.use({ timezoneId: "America/Los_Angeles" });

  test("should allow you to create, correct and delete a service log", async ({
    page,
  }) => {
    testEmail = generateTestEmail();
    const vehicleMake = faker.vehicle.manufacturer();
    const vehicleModel = faker.vehicle.model();
    const vehicleYear = String(faker.number.int({ min: 2000, max: 2026 }));
    const logTitle = faker.lorem.words(3);
    const logNotes = faker.lorem.sentence();

    // Register via UI
    await page.goto("/join");
    await waitForHydration(page);
    await page.getByLabel(/email/i).fill(testEmail);
    await page.getByLabel(/password/i).fill(TEST_PASSWORD);
    await page.getByRole("button", { name: /create account/i }).click();
    await page.waitForURL("**/vehicles**");
    await expectNoErrors(page);

    // Empty state
    await expect(page.getByText(/the garage is empty/i)).toBeVisible();

    // Create vehicle
    await page.getByRole("link", { name: /add vehicle/i }).click();
    await waitForHydration(page);
    await page.getByLabel(/make/i).fill(vehicleMake);
    await page.getByLabel(/model/i).fill(vehicleModel);
    await page.getByLabel(/year/i).fill(vehicleYear);
    await page.getByRole("button", { name: /save/i }).click();

    // Verify redirect to the vehicle dashboard (no error flash). The
    // dashboard URL is /vehicles/<id> — exclude /vehicles/new so a failed
    // submit that stays on the form can't satisfy this wait.
    await page.waitForURL(/\/vehicles\/(?!new$)[^/]+$/);
    await expectNoErrors(page);
    await page.getByRole("link", { name: /^logs$/i }).click();

    // Logs empty state
    await expect(page.getByText(/nothing logged yet/i)).toBeVisible();

    // Create log via quick capture
    await page.getByRole("link", { name: /log work/i }).click();
    await waitForHydration(page);
    await page.getByLabel(/title/i).fill(logTitle);
    await page.getByLabel(/notes/i).fill(logNotes);
    await page.getByLabel(/odometer/i).fill("98412");
    await page.getByLabel(/cost/i).fill("123.45");
    await page.getByRole("button", { name: "Minor", exact: true }).click();
    await page.getByLabel(/shop/i).fill("Original receipt shop");
    await page.getByLabel(/started/i).fill("2026-06-01");
    await page.getByLabel(/completed/i).fill("2026-06-02");
    await page.getByLabel(/ourselves/i).uncheck();
    await page.getByRole("button", { name: /save it/i }).click();

    // Saving lands on the dashboard with the log in "Recent work"
    await expect(page.getByText(logTitle)).toBeVisible();
    await expectNoErrors(page);

    // Open the log detail and verify notes
    await page.getByRole("link", { name: logTitle }).click();
    await expect(page.getByText(logNotes)).toBeVisible();
    const originalUrl = page.url();
    const receiptBytes = Buffer.from("%PDF-1.4\nOriginal receipt bytes\n%%EOF");
    await page.getByLabel("Add photos or PDFs to this log").setInputFiles({
      name: "receipt.pdf",
      mimeType: "application/pdf",
      buffer: receiptBytes,
    });
    const receipt = page.getByTitle("receipt.pdf", { exact: true });
    await expect(receipt).toBeVisible();
    const receiptUrl = await receipt.getAttribute("href");

    await page.getByRole("link", { name: "Edit", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Edit log" })).toBeVisible();
    await page.reload();
    await waitForHydration(page);
    await expect(page.getByLabel("Title", { exact: true })).toHaveValue(
      logTitle,
    );
    await expect(
      page.getByRole("textbox", { name: "Notes", exact: true }),
    ).toHaveValue(logNotes);
    await expect(page.getByLabel(/odometer/i)).toHaveValue("98412");
    await expect(page.getByLabel(/cost/i)).toHaveValue("123.45");
    await expect(page.getByLabel("Job size")).toHaveValue("Minor");
    await expect(page.getByLabel(/shop/i)).toHaveValue("Original receipt shop");
    await expect(page.getByLabel(/started/i)).toHaveValue("2026-06-01");
    await expect(page.getByLabel(/completed/i)).toHaveValue("2026-06-02");
    await expect(page.getByLabel(/ourselves/i)).not.toBeChecked();

    await page.getByLabel("Title", { exact: true }).fill("   ");
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByRole("alert")).toHaveText("Title is required");
    await expect(page.getByLabel(/notes/i)).toHaveValue(logNotes);
    const correctedTitle = `Corrected ${logTitle}`;
    await page.getByLabel("Title", { exact: true }).fill(correctedTitle);
    await page
      .getByRole("textbox", { name: "Notes", exact: true })
      .fill("Corrected receipt notes");
    await page.getByLabel(/cost/i).fill("98.76");
    await page.getByLabel(/odometer/i).fill("98421");
    await page.getByLabel("Job size").fill("Legacy receipt category");
    await page.getByLabel(/shop/i).fill("Corrected receipt shop");
    await page.getByLabel(/started/i).fill("2026-06-03");
    await page.getByLabel(/completed/i).fill("2026-06-04");
    await page.getByLabel(/ourselves/i).check();
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page).toHaveURL(originalUrl);
    await page.reload();
    await expect(
      page.getByRole("heading", { name: correctedTitle }),
    ).toBeVisible();
    await expect(
      page.getByText("Corrected receipt notes", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("$98.76", { exact: true })).toBeVisible();
    await expect(page.getByText("98,421 mi", { exact: true })).toBeVisible();
    await expect(receipt).toHaveAttribute("href", receiptUrl ?? "");
    const response = await page.request.get(receiptUrl ?? "");
    expect(response.ok()).toBeTruthy();
    expect(await response.body()).toEqual(receiptBytes);

    await page.getByRole("link", { name: "Edit", exact: true }).click();
    await expect(page.getByLabel("Title", { exact: true })).toHaveValue(
      correctedTitle,
    );
    await expect(page.getByLabel(/notes/i)).toHaveValue(
      "Corrected receipt notes",
    );
    await expect(page.getByLabel(/cost/i)).toHaveValue("98.76");
    await expect(page.getByLabel(/odometer/i)).toHaveValue("98421");
    await expect(page.getByLabel("Job size")).toHaveValue(
      "Legacy receipt category",
    );
    await expect(page.getByLabel(/shop/i)).toHaveValue(
      "Corrected receipt shop",
    );
    await expect(page.getByLabel(/started/i)).toHaveValue("2026-06-03");
    await expect(page.getByLabel(/completed/i)).toHaveValue("2026-06-04");
    await expect(page.getByLabel(/ourselves/i)).toBeChecked();
    await page.getByLabel("Title", { exact: true }).fill("Discard this change");
    await page.getByRole("link", { name: "Cancel", exact: true }).click();
    await expect(page).toHaveURL(originalUrl);
    await expect(
      page.getByRole("heading", { name: correctedTitle }),
    ).toBeVisible();

    await page.getByRole("link", { name: "Edit", exact: true }).click();
    for (const name of [
      "notes",
      "cost",
      "odometer",
      "type",
      "shopName",
      "serviceStartedAt",
    ]) {
      await page.locator(`[name="${name}"]`).fill("");
    }
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page).toHaveURL(originalUrl);
    await page.getByRole("link", { name: "Edit", exact: true }).click();
    for (const name of [
      "notes",
      "cost",
      "odometer",
      "type",
      "shopName",
      "serviceStartedAt",
    ]) {
      await expect(page.locator(`[name="${name}"]`)).toHaveValue("");
    }
    await page.getByRole("link", { name: "Cancel", exact: true }).click();
    await expect(receipt).toBeVisible();

    // Delete the same row; an accidental duplicate would prevent the empty state.
    page.on("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "Delete", exact: true }).click();

    // Verify empty state again
    await expect(page.getByText(/nothing logged yet/i)).toBeVisible();
  });

  test("should allow editing a vehicle and adding an odometer reading", async ({
    page,
  }) => {
    testEmail = generateTestEmail();

    // Register + create a vehicle (same flow as the CRUD test).
    await page.goto("/join");
    await waitForHydration(page);
    await page.getByLabel(/email/i).fill(testEmail);
    await page.getByLabel(/password/i).fill(TEST_PASSWORD);
    await page.getByRole("button", { name: /create account/i }).click();
    await page.waitForURL("**/vehicles**");

    await page.getByRole("link", { name: /add vehicle/i }).click();
    await waitForHydration(page);
    await page.getByLabel(/^year/i).fill("2024");
    await page.getByLabel(/^make/i).fill("Jeep");
    await page.getByLabel(/^model/i).fill("Wrangler");
    await page.getByRole("button", { name: /^save$/i }).click();
    await page.waitForURL("**/vehicles/**");
    await expectNoErrors(page);

    // Edit: rename + add an engine. Works offline from vPIC (free text).
    await page.getByRole("link", { name: /edit vehicle/i }).click();
    await waitForHydration(page);
    await page.getByLabel(/name \(optional\)/i).fill("Rally Rig");
    await page.getByLabel(/engine \(optional\)/i).fill("3.6L V6");
    await page.getByRole("button", { name: /save changes/i }).click();
    await expect(
      page.getByRole("heading", { name: "Rally Rig" }),
    ).toBeVisible();
    await expect(page.getByText("3.6L V6")).toBeVisible();
    await expectNoErrors(page);

    // Odometer: chip → page → add a reading → both update.
    await page.getByRole("link", { name: /last odometer/i }).click();
    await waitForHydration(page);
    await page.getByLabel(/miles/i).fill("42000");
    await page.getByRole("button", { name: /add reading/i }).click();
    await expect(page.getByText("42,000 mi").first()).toBeVisible();
    await expectNoErrors(page);
  });
});
