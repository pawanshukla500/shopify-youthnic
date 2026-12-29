"""Customer return portal (/r/:token) Playwright test at phone width, API mocked.
Run: python tests/browser/return_portal.py
"""
import copy
import json
import os
import subprocess
import tempfile
import time
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parent.parent.parent
BASE = "http://127.0.0.1:5181"
TOKEN = "7.1893456000.abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ"

VIEW = {
    "orderName": "#26YOU6301",
    "customerFirstName": "Riya",
    "status": "Pickup scheduled",
    "returnStatusCode": "PICKUP_SCHEDULED",
    "returnAwb": "30100810012345",
    "carrier": "Delhivery",
    "isExchange": False,
    "orderTotal": 769,
    "items": [
        {
            "title": "Maroon Cotton Blend Block Print Straight Kurta with Farshi Salwar Set",
            "variantTitle": "S",
            "quantity": 1,
            "imageUrl": None,
        }
    ],
    "pickup": {"canRespond": True, "issue": "The courier could not complete your pickup.", "response": None},
    "refund": {"cod": True, "refunded": False, "canShareDetails": True, "shared": None},
}


def run():
    artifacts = Path(os.environ.get("ORDER_UI_ARTIFACT_DIR") or tempfile.mkdtemp(prefix="return-portal-"))
    artifacts.mkdir(parents=True, exist_ok=True)
    checks = []

    with (artifacts / "vite-portal.log").open("w") as log:
        server = subprocess.Popen(
            ["node", str(ROOT / "frontend/node_modules/vite/bin/vite.js"), "--host", "127.0.0.1", "--port", "5181", "--strictPort"],
            cwd=ROOT / "frontend",
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        try:
            for _ in range(60):
                if server.poll() is not None:
                    raise RuntimeError("Vite exited")
                try:
                    with urllib.request.urlopen(BASE, timeout=1):
                        break
                except OSError:
                    time.sleep(0.5)
            else:
                raise RuntimeError("Vite did not start")

            with sync_playwright() as pw:
                browser = pw.chromium.launch()
                context = browser.new_context(viewport={"width": 375, "height": 812})
                # Staff auth must not be needed: the app's AuthProvider still loads, so stub Firebase.
                context.route(
                    "**/src/context/AuthContext.tsx*",
                    lambda route: route.fulfill(
                        content_type="application/javascript",
                        body="export const AuthProvider=({children})=>children; export const useAuth=()=>({isAuthenticated:false,loading:false,user:null,logout:async()=>{}});",
                    ),
                )
                context.route(
                    "**/src/firebase.ts*",
                    lambda route: route.fulfill(content_type="application/javascript", body="export const auth={currentUser:null}; export const googleProvider={};"),
                )

                view = copy.deepcopy(VIEW)
                calls = []

                def handle(route):
                    req = route.request
                    body = None
                    try:
                        body = req.post_data_json
                    except Exception:
                        pass
                    calls.append((req.method, req.url, body, req.headers.get("authorization")))
                    if req.method == "GET":
                        route.fulfill(status=200, content_type="application/json", body=json.dumps(view))
                    elif req.url.endswith("/upi-name"):
                        if body["upiId"].startswith("nobody@"):
                            route.fulfill(status=400, content_type="application/json", body=json.dumps({"error": "We could not find this UPI ID. Check it, or choose bank account."}))
                        else:
                            route.fulfill(status=200, content_type="application/json", body=json.dumps({"name": "RIYA SHAH"}))
                    elif req.url.endswith("/pickup"):
                        view["pickup"]["response"] = {"action": body["action"], "preferredDate": body.get("preferredDate"), "at": "2026-12-01T10:00:00Z"}
                        route.fulfill(status=200, content_type="application/json", body=json.dumps(view))
                    elif req.url.endswith("/refund-details"):
                        view["refund"]["shared"] = {"masked": "Riya Shah · UPI ri••••@okaxis", "at": "2026-12-01T10:00:00Z"}
                        view["refund"]["canShareDetails"] = False
                        view["refund"]["detailsLocked"] = True
                        route.fulfill(status=200, content_type="application/json", body=json.dumps(view))
                    else:
                        route.fulfill(status=404, content_type="application/json", body="{}")

                context.route("**/api/portal/**", handle)
                page = context.new_page()
                page.goto(f"{BASE}/r/{TOKEN}")

                # Pop-up on open when the pickup failed
                dialog = page.get_by_role("dialog")
                expect(dialog.get_by_role("heading", name="Your pickup was not completed")).to_be_visible()
                # Focus moves into the dialog and Tab stays inside it
                expect(dialog.get_by_role("button", name="Fix my pickup")).to_be_focused()
                page.keyboard.press("Tab")
                assert page.evaluate("document.querySelector('[role=dialog]').contains(document.activeElement)"), "focus left the dialog"
                dialog.get_by_role("button", name="Fix my pickup").click()
                expect(page.get_by_role("heading", name="Hi Riya")).to_be_visible()
                expect(page.get_by_text("30100810012345 · Delhivery")).to_be_visible()
                checks.append("pickup-issue pop-up on open, public page loads without staff login")

                # No horizontal scroll at phone width
                assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth"), "horizontal scroll at 375px"
                checks.append("no horizontal scroll at 375px")

                # Verify real Youthnic logo loads and radio dot is circular (never stretched oval)
                logo = page.locator("img.portal-brand-logo")
                expect(logo).to_be_visible()
                logo_ok = page.evaluate("() => { const img = document.querySelector('img.portal-brand-logo'); return Boolean(img && img.complete && img.naturalWidth > 0); }")
                assert logo_ok, "Youthnic logo failed to load"
                dot_box = page.locator(".portal-radio-dot").first.bounding_box()
                assert dot_box and abs(dot_box["width"] - 18) <= 2 and abs(dot_box["height"] - 18) <= 2, dot_box

                # No phone digits anywhere: the signed link is enough
                assert page.get_by_text("Last 4 digits").count() == 0
                page.screenshot(path=str(artifacts / "return_portal_pickup_mobile.png"), full_page=True)
                future_date = (datetime.now(timezone.utc) + timedelta(hours=5.5, days=2)).strftime("%Y-%m-%d")
                page.get_by_label("Pick up on another date").check()
                page.get_by_label("Pickup date").fill(future_date)
                page.get_by_role("button", name="Save pickup request").click()
                expect(page.get_by_text("Our team will update the courier pickup shortly.")).to_be_visible()
                pickup_calls = [c for c in calls if c[1].endswith("/pickup")]
                assert pickup_calls[-1][2] == {"action": "RESCHEDULE", "preferredDate": future_date}, pickup_calls[-1][2]
                checks.append("reschedule posts action + date, no phone digits")

                # COD refund by UPI: no name field, the registered name appears by itself
                save = page.get_by_role("button", name="Save UPI ID")
                assert page.get_by_label("Account holder name").count() == 0
                expect(save).to_be_disabled()
                page.locator("#portal-upi").fill("riya")
                page.locator("#portal-upi").blur()
                expect(page.get_by_text("Enter the UPI ID like name@okaxis.")).to_be_visible()
                page.locator("#portal-upi").fill("nobody@okaxis")
                expect(page.get_by_text("We could not find this UPI ID")).to_be_visible()
                expect(save).to_be_disabled()
                page.locator("#portal-upi").fill("riya@okaxis")
                expect(page.get_by_text("Registered to RIYA SHAH")).to_be_visible()
                expect(page.get_by_text("cannot be changed after you save")).to_be_visible()
                page.screenshot(path=str(artifacts / "return_portal_upi_mobile.png"), full_page=True)

                # Bank account still asks for the holder and flags a mistyped confirmation
                page.get_by_label("Bank account", exact=False).first.check()
                page.get_by_label("Account holder name").fill("Riya Shah")
                page.locator("#portal-acct").fill("123456789012")
                page.locator("#portal-acct2").fill("1299")
                expect(page.get_by_text("The two account numbers do not match.")).to_be_visible()
                expect(page.get_by_role("button", name="Save bank account")).to_be_disabled()
                page.locator("#portal-acct2").fill("123456789012")
                page.locator("#portal-ifsc").fill("hdfc0001234")
                expect(page.get_by_role("button", name="Save bank account")).to_be_enabled()
                page.locator('input[name="refund-method"][value="UPI"]').check()

                expect(save).to_be_enabled()
                save.click()
                expect(page.get_by_text("Riya Shah · UPI ri••••@okaxis")).to_be_visible()
                refund_calls = [c for c in calls if c[1].endswith("/refund-details")]
                assert refund_calls[0][2] == {"method": "UPI", "upiId": "riya@okaxis"}, refund_calls[0][2]
                assert all(c[3] is None for c in calls), "portal must not send a staff Authorization header"
                checks.append("UPI name lookup, bank validation and masked save; no staff token sent")

                # Wide screen: overview and action side by side, on a fresh load without a failed pickup
                view["refund"].update({"shared": None, "canShareDetails": True, "detailsLocked": False, "amount": 769})
                view.update({"returnStatusCode": "RECEIVED", "status": "Received at our warehouse", "pickup": {"canRespond": False, "issue": None, "response": None}})
                page.set_viewport_size({"width": 1440, "height": 900})
                page.reload()
                page.locator("#portal-upi").fill("riya@okaxis")
                expect(page.get_by_text("Registered to RIYA SHAH")).to_be_visible()
                cards = page.locator(".portal-columns > *")
                left, right = cards.nth(0).bounding_box(), cards.nth(1).bounding_box()
                assert right["x"] >= left["x"] + left["width"], (left, right)
                assert save.bounding_box()["y"] + save.bounding_box()["height"] <= 900, "save button is below the fold"
                expect(page.locator(".portal-step.is-current")).to_have_text("Quality check")
                checks.append("two columns on desktop with the form above the fold")
                page.screenshot(path=str(artifacts / "return_portal_desktop.png"), full_page=True)
                page.set_viewport_size({"width": 375, "height": 812})
                assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth"), "horizontal scroll at 375px"
                page.screenshot(path=str(artifacts / "return_portal_mobile.png"), full_page=True)
                browser.close()

            print(json.dumps({"result": "PASS", "checks": checks, "artifacts": str(artifacts)}, indent=2))
        finally:
            server.terminate()
            server.wait()


if __name__ == "__main__":
    run()
