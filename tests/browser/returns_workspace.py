"""Returns & Reverse Logistics Workspace Playwright Integration Test.
Run: python tests/browser/returns_workspace.py
"""
import copy
import json
import os
import re
import subprocess
import tempfile
import time
import urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parent.parent.parent
BASE = "http://127.0.0.1:5180"

MOCK_RETURNS = [
    {
        "id": 101,
        "orderId": 2001,
        "returnWaybillNumber": "REV-DEL-888999",
        "returnReason": "Wrong size received",
        "returnStatus": "PICKUP_SCHEDULED",
        "qcStatus": None,
        "qcRemark": None,
        "refundStatus": "NONE",
        "refundAmount": 1499,
        "isExchange": False,
        "pickupAutomatic": True,
        "carrier": "Delhivery",
        "trackingStatus": "Pending",
        "trackingLocation": "Surat Hub",
        "pickupIssue": "Courier: Pending (Customer not available)",
        "pickupAction": {
            "issue": "Courier: Pending (Customer not available)",
            "reraise": {"enabled": True, "reason": "Courier: Pending (Customer not available)"},
            "reschedule": {"enabled": True, "reason": "Courier: Pending (Customer not available)"},
        },
        "forwardWaybill": "301008100111",
        "createdAt": "2026-10-29T10:00:00Z",
        "order": {
            "shopifyOrderName": "#26YOU2001",
            "customerName": "Ramesh Kumar",
            "paymentMethod": "COD",
            "paymentGateway": "Cash on Delivery",
            "financialStatus": "pending",
            "status": "DELIVERED",
            "totalAmount": 1499,
        },
    },
    {
        "id": 102,
        "orderId": 2002,
        "returnWaybillNumber": "REV-VEL-777888",
        "returnReason": "Size replacement request",
        "returnStatus": "DELIVERED",
        "qcStatus": "APPROVED",
        "qcRemark": "Item in pristine condition",
        "refundStatus": "NONE",
        "refundAmount": 0,
        "isExchange": True,
        "pickupAutomatic": True,
        "trackingStatus": "Delivered to Warehouse",
        "trackingLocation": "Surat Warehouse",
        "forwardWaybill": "374645218888",
        "createdAt": "2026-10-28T09:30:00Z",
        "order": {
            "shopifyOrderName": "#26YOU2002",
            "customerName": "Pooja Patel",
            "paymentMethod": "PREPAID",
            "paymentGateway": "Razorpay",
            "financialStatus": "paid",
            "status": "DELIVERED",
            "totalAmount": 2199,
        },
    },
    {
        "id": 103,
        "orderId": 2003,
        "returnWaybillNumber": "REV-DEL-555666",
        "returnReason": "Color faded / damaged",
        "returnStatus": "DELIVERED",
        "qcStatus": "APPROVED",
        "qcRemark": "Verified manufacturing defect",
        "refundStatus": "NONE",
        "refundAmount": 1850,
        "isExchange": False,
        "pickupAutomatic": True,
        "trackingStatus": "Delivered to Warehouse",
        "trackingLocation": "Surat Warehouse",
        "forwardWaybill": "301008100222",
        "createdAt": "2026-10-27T14:15:00Z",
        "order": {
            "shopifyOrderName": "#26YOU2003",
            "customerName": "Suresh Raina",
            "paymentMethod": "COD",
            "paymentGateway": "manual_cod",
            "financialStatus": "pending",
            "status": "DELIVERED",
            "totalAmount": 1850,
        },
    },
    {
        "id": 104,
        "orderId": 2004,
        "returnWaybillNumber": "REV-VEL-111222",
        "returnReason": "Fabric torn",
        "returnStatus": "DELIVERED",
        "qcStatus": "APPROVED",
        "qcRemark": "QC verified",
        "refundStatus": "PROCESSED",
        "refundAmount": 999,
        "isExchange": False,
        "pickupAutomatic": True,
        "trackingStatus": "Delivered",
        "trackingLocation": "Surat Warehouse",
        "forwardWaybill": "374645219999",
        "createdAt": "2026-10-25T11:00:00Z",
        "order": {
            "shopifyOrderName": "#26YOU2004",
            "customerName": "Ananya Sen",
            "paymentMethod": "PREPAID",
            "paymentGateway": "Shopify Payments",
            "financialStatus": "refunded",
            "status": "REFUNDED",
            "totalAmount": 999,
        },
    },
    {
        "id": 105,
        "orderId": 2005,
        "returnWaybillNumber": "30100810055555",
        "returnReason": "Damaged",
        "returnStatus": "RECEIVED",
        "qcStatus": "PARTIAL",
        "qcRemark": "Missing dupatta",
        "refundStatus": "NONE",
        "refundAmount": 1200,
        "isExchange": False,
        "carrier": "Delhivery",
        "receivedAt": "2026-11-29T10:00:00Z",
        "createdAt": "2026-11-20T10:00:00Z",
        "order": {
            "shopifyOrderName": "#26YOU2005",
            "customerName": "Meera Shah",
            "paymentMethod": "PREPAID",
            "paymentGateway": "Easebuzz",
            "financialStatus": "paid",
            "status": "RETURN_RECEIVED",
            "totalAmount": 1200,
        },
    },
    {
        "id": 106,
        "orderId": 2006,
        "returnWaybillNumber": "30100810066666",
        "returnReason": "Size issue",
        "returnStatus": "PICKUP_SCHEDULED",
        "qcStatus": None,
        "refundStatus": "NONE",
        "refundAmount": 899,
        "isExchange": False,
        "carrier": "Delhivery",
        "trackingStatus": "Pickup scheduled",
        "createdAt": "2026-11-30T10:00:00Z",
        "pickupAction": {
            "issue": None,
            "reraise": {"enabled": False, "reason": "Enabled after a failed pickup attempt, a courier exception, or 72h without pickup."},
            "reschedule": {"enabled": False, "reason": "Enabled after a failed pickup attempt, a courier exception, or 72h without pickup."},
        },
        "order": {
            "shopifyOrderName": "#26YOU2006",
            "customerName": "Kabir Rao",
            "paymentMethod": "PREPAID",
            "paymentGateway": "Easebuzz",
            "financialStatus": "paid",
            "status": "RETURN_REQUESTED",
            "totalAmount": 899,
        },
    },
]


def build_paginated_returns():
    """Add 42 extra RECEIVED returns (45 total in RECEIVED) so multi-page pagination is exercised."""
    items = copy.deepcopy(MOCK_RETURNS)
    for idx in range(1, 43):
        rid = 200 + idx
        items.append({
            "id": rid,
            "orderId": 3000 + idx,
            "returnWaybillNumber": f"VELR9000{idx:04d}",
            "returnReason": "Fit not good",
            "returnStatus": "DELIVERED",
            "qcStatus": "APPROVED",
            "qcRemark": "Verified OK",
            "refundStatus": "PROCESSED" if idx > 1 else "NONE",
            "refundGatewayStatus": "SETTLED" if idx > 1 else None,
            "refundRrn": f"RRN6000{idx:04d}" if idx > 1 else None,
            "refundAmount": 1100 + idx * 10,
            "isExchange": False,
            "carrier": "Velocity",
            "receivedAt": f"2026-12-{1 + (idx % 18):02d}T09:00:00Z",
            "createdAt": f"2026-12-{1 + (idx % 18):02d}T08:00:00Z",
            "order": {
                "shopifyOrderName": f"#26YOU{3000 + idx}",
                "customerName": f"Buyer {idx}",
                "paymentMethod": "PREPAID",
                "paymentGateway": "GoKwik",
                "financialStatus": "paid" if idx == 1 else "refunded",
                "status": "RETURN_RECEIVED" if idx == 1 else "REFUNDED",
                "totalAmount": 1100 + idx * 10,
            },
        })
    return items


def run():
    artifacts = Path(os.environ.get("ORDER_UI_ARTIFACT_DIR") or tempfile.mkdtemp(prefix="returns-workspace-"))
    artifacts.mkdir(parents=True, exist_ok=True)
    checks = []

    with (artifacts / "vite.log").open("w") as log:
        server = subprocess.Popen(
            [
                "node",
                str(ROOT / "frontend/node_modules/vite/bin/vite.js"),
                "--host",
                "127.0.0.1",
                "--port",
                "5180",
                "--strictPort",
            ],
            cwd=ROOT / "frontend",
            stdout=log,
            stderr=subprocess.STDOUT,
        )

        try:
            for _ in range(60):
                if server.poll() is not None:
                    raise RuntimeError(f"Vite exited: {artifacts / 'vite.log'}")
                try:
                    with urllib.request.urlopen(BASE, timeout=1):
                        break
                except OSError:
                    time.sleep(0.5)
            else:
                raise RuntimeError("Vite did not start")

            with sync_playwright() as pw:
                browser = pw.chromium.launch()
                context = browser.new_context(viewport={"width": 1440, "height": 900})

                context.route(
                    "**/src/context/AuthContext.tsx*",
                    lambda route: route.fulfill(
                        content_type="application/javascript",
                        body="export const AuthProvider=({children})=>children; export const useAuth=()=>"
                        "({isAuthenticated:true,loading:false,user:{name:'Test Operator',avatar:'TO',role:'Operations'},logout:async()=>{}});",
                    ),
                )
                context.route(
                    "**/src/firebase.ts*",
                    lambda route: route.fulfill(
                        content_type="application/javascript",
                        body="export const auth={currentUser:null}; export const googleProvider={};",
                    ),
                )
                context.add_init_script("""
                    localStorage.setItem('youthnic_theme','light');
                    window.__opened=[]; window.__copied=[]; window.__confirm=true;
                    window.confirm=()=>window.__confirm;
                    window.open=(url)=>{window.__opened.push(url); return null;};
                """)

                calls = []
                dataset_ref = {"returns": MOCK_RETURNS}

                def handle_api(route):
                    url = route.request.url
                    method = route.request.method
                    body = None
                    try:
                        body = route.request.post_data_json
                    except Exception:
                        pass
                    calls.append((method, url, body))

                    if "/api/returns" in url and method == "GET":
                        route.fulfill(
                            status=200,
                            content_type="application/json",
                            body=json.dumps({"returns": dataset_ref["returns"]}),
                        )
                    elif "/api/returns/scan" in url and method == "POST":
                        route.fulfill(
                            status=200,
                            content_type="application/json",
                            body=json.dumps({
                                "success": True,
                                "message": f"Package {body.get('waybillNumber')} scanned successfully.",
                                "refundProcessed": False,
                            }),
                        )
                    elif "/reraise-pickup" in url and method == "POST":
                        route.fulfill(
                            status=200,
                            content_type="application/json",
                            body=json.dumps({"success": True, "oldWaybill": "REV-DEL-888999", "newWaybill": "30100810077777", "carrier": "Delhivery"}),
                        )
                    elif "/issue-decision" in url and method == "POST":
                        route.fulfill(
                            status=200,
                            content_type="application/json",
                            body=json.dumps({"success": True, "decision": body.get("decision"), "codPayoutDue": False, "refund": {"success": True, "refundAmount": body.get("amount")}}),
                        )
                    elif "/refunds/manual" in url and method == "POST":
                        route.fulfill(
                            status=200,
                            content_type="application/json",
                            body=json.dumps({
                                "success": True,
                                "event": {
                                    "id": 999,
                                    "eventType": "REFUND_MANUAL",
                                    "amount": body.get("amount"),
                                    "status": "COMPLETED",
                                    "accountUsed": body.get("accountUsed"),
                                    "externalReference": body.get("externalReference"),
                                },
                            }),
                        )
                    elif "/refund" in url and method == "POST":
                        route.fulfill(
                            status=200,
                            content_type="application/json",
                            body=json.dumps({"success": True, "moneyMoved": True, "refundAmount": 1110}),
                        )
                    elif "/api/auth/me" in url:
                        route.fulfill(
                            status=200,
                            content_type="application/json",
                            body=json.dumps({"id": 1, "email": "test@youthnic.com", "role": "admin"}),
                        )
                    else:
                        route.fulfill(status=200, content_type="application/json", body="[]")

                context.route("**/api/**", handle_api)

                page = context.new_page()
                page.goto(f"{BASE}/returns")

                # Heading, initial barcode scan autofocus, and the three segments
                expect(page.get_by_role("heading", name="Returns & Refunds")).to_be_visible()
                waybill_input = page.get_by_placeholder("Scan or enter waybill (press Enter)")
                expect(waybill_input).to_be_focused()
                cards = page.locator(".returns-metric-card")
                expect(cards).to_have_count(3)
                expect(cards.nth(0)).to_contain_text("Return in Transit")
                expect(cards.nth(0)).to_contain_text("2")
                expect(cards.nth(0)).to_contain_text("1 with pickup issue")
                expect(cards.nth(1)).to_contain_text("Return Received")
                expect(cards.nth(1)).to_contain_text("3")
                expect(cards.nth(2)).to_contain_text("Received with Issue")
                expect(cards.nth(2)).to_contain_text("1")
                checks.append("three segments rendered with counts")

                # Typography & sentence-case audit
                typo = page.evaluate("""() => {
                    const h1 = document.querySelector('.returns-workspace h1');
                    const th = document.querySelector('.returns-table thead th');
                    const segLabel = document.querySelector('.returns-metric-label');
                    const chip = document.querySelector('.returns-workspace .waybill-chip');
                    const smallText = Array.from(document.querySelectorAll('.returns-workspace *'))
                        .filter(el => el.offsetParent !== null && el.childNodes.length === 1 && el.childNodes[0].nodeType === 3 && el.textContent.trim().length > 0)
                        .map(el => ({ text: el.textContent.trim().slice(0, 24), size: parseFloat(getComputedStyle(el).fontSize) }))
                        .filter(x => x.size < 12);
                    return {
                        h1Font: getComputedStyle(h1).fontFamily,
                        thTransform: getComputedStyle(th).textTransform,
                        segTransform: getComputedStyle(segLabel).textTransform,
                        chipFont: getComputedStyle(chip).fontFamily,
                        smallText,
                    };
                }""")
                assert "Plus Jakarta Sans" in typo["h1Font"], typo
                assert "JetBrains Mono" in typo["chipFont"], typo
                assert typo["thTransform"] == "none", typo
                assert typo["segTransform"] == "none", typo
                assert len(typo["smallText"]) == 0, typo
                checks.append("typography & sentence-case audit passed")

                # A: Return in Transit (default) with pickup issue actions
                expect(page.get_by_text("#26YOU2001")).to_be_visible()
                expect(page.get_by_text("#26YOU2003")).to_have_count(0)
                expect(page.get_by_text("Pickup Issue", exact=True)).to_be_visible()
                reraise_buttons = page.get_by_role("button", name="Cancel & Re-raise")
                expect(reraise_buttons).to_have_count(2)
                expect(reraise_buttons.nth(0)).to_be_enabled()  # issue rows sort first
                expect(reraise_buttons.nth(1)).to_be_disabled()
                expect(page.locator("span[title^='Enabled after a failed pickup attempt']").first).to_be_visible()
                reraise_buttons.nth(0).click()
                dialog = page.get_by_role("dialog")
                expect(dialog.get_by_role("heading", name="Cancel and re-raise this pickup?")).to_be_visible()
                confirm = dialog.get_by_role("button", name="Cancel & Re-raise")
                expect(confirm).to_be_disabled()
                dialog.get_by_placeholder("e.g. Customer confirmed availability on call").fill("Customer available after 4pm")
                confirm.click()
                expect(page.get_by_text(re.compile("Pickup re-raised: new AWB 30100810077777"))).to_be_visible()
                reraise_calls = [c for c in calls if "/reraise-pickup" in c[1]]
                assert len(reraise_calls) == 1 and "/api/returns/101/" in reraise_calls[0][1]
                assert reraise_calls[0][2]["reason"] == "Customer available after 4pm"
                checks.append("pickup issue badge, disabled tooltip, confirmation modal and re-raise call")

                # B: Return Received, with the COD refund pending list
                cards.nth(1).click()
                expect(page.get_by_text("#26YOU2002")).to_be_visible()
                expect(page.get_by_text("#26YOU2003")).to_be_visible()
                expect(page.get_by_text("#26YOU2004")).to_be_visible()
                expect(page.get_by_text("#26YOU2001")).to_have_count(0)
                page.get_by_role("button", name=re.compile("^COD refund pending")).click()
                expect(page.get_by_text("#26YOU2003")).to_be_visible()
                expect(page.get_by_text("#26YOU2002")).to_have_count(0)
                checks.append("Return Received segment and COD refund pending list")

                # Test Warehouse Scan Box with Barcode gun Enter key
                waybill_input = page.get_by_placeholder("Scan or enter waybill (press Enter)")
                waybill_input.fill("REV-DEL-888999")
                waybill_input.press("Enter")

                page.wait_for_timeout(500)
                scan_calls = [c for c in calls if "/api/returns/scan" in c[1]]
                assert len(scan_calls) == 1
                assert scan_calls[0][2]["waybillNumber"] == "REV-DEL-888999"
                assert scan_calls[0][2]["qcStatus"] == "APPROVED"
                checks.append("barcode gun Enter key automatically triggers scan intake mutation")

                # Test Manual Refund Modal Escape + validation + submit
                page.get_by_role("button", name="Record COD Refund").click()
                expect(page.get_by_role("heading", name="Record Manual COD Refund")).to_be_visible()
                expect(page.get_by_text("Log verified payment payout for order #26YOU2003")).to_be_visible()
                page.keyboard.press("Escape")
                expect(page.get_by_role("heading", name="Record Manual COD Refund")).to_have_count(0)
                page.get_by_role("button", name="Record COD Refund").click()

                page.get_by_role("button", name="Confirm & Record Refund").click()
                expect(page.get_by_text(re.compile("Payment proof is required"))).to_be_visible()

                page.get_by_label(re.compile("^Payment Reference")).fill("UTR-TEST-SURAT-999")
                page.get_by_role("button", name="Confirm & Record Refund").click()

                page.wait_for_timeout(500)
                payout_calls = [c for c in calls if "/refunds/manual" in c[1]]
                assert len(payout_calls) == 1
                assert payout_calls[0][2]["externalReference"] == "UTR-TEST-SURAT-999"
                assert payout_calls[0][2]["amount"] == 1850
                checks.append("manual COD refund modal Escape close, proof validation, and payout submit")

                # C: Received with Issue -> owner decision
                cards.nth(2).click()
                expect(page.get_by_text("#26YOU2005")).to_be_visible()
                expect(page.get_by_text("QC Note: Missing dupatta")).to_be_visible()
                expect(page.get_by_text("Awaiting owner decision")).to_be_visible()
                page.get_by_role("button", name="Decide", exact=True).click()
                dialog = page.get_by_role("dialog")
                dialog.get_by_label(re.compile("^Decision")).select_option("PARTIAL_REFUND")
                dialog.get_by_label(re.compile("^Refund amount")).fill("300")
                dialog.get_by_label(re.compile("^Reason")).fill("Dupatta missing from the set")
                dialog.get_by_role("button", name="Save decision").click()
                expect(page.get_by_text(re.compile("Decision saved"))).to_be_visible()
                decision_calls = [c for c in calls if "/issue-decision" in c[1]]
                assert len(decision_calls) == 1 and "/api/returns/105/" in decision_calls[0][1]
                assert decision_calls[0][2]["decision"] == "PARTIAL_REFUND"
                assert decision_calls[0][2]["amount"] == 300
                assert decision_calls[0][2]["reason"] == "Dupatta missing from the set"
                checks.append("owner decision modal submits partial refund with reason")

                # D: Multi-page Pagination, Sorting, Refund Modal & URL Page Persistence
                dataset_ref["returns"] = build_paginated_returns()
                page.goto(f"{BASE}/returns?tab=RECEIVED&page=2")
                expect(page.locator(".returns-pagination-info")).to_contain_text("Showing 21–40 of 45 returns")
                expect(page.get_by_role("button", name="Page 2")).to_have_attribute("aria-current", "page")

                # Navigate Next -> Page 3 (41–45; Next becomes disabled), then Prev back to Page 1 (Prev becomes disabled)
                # Focus must move deliberately to .returns-queue-region rather than dropping to document.body.
                page.get_by_role("button", name="Next page").click()
                expect(page.locator(".returns-pagination-info")).to_contain_text("Showing 41–45 of 45 returns")
                expect(page.locator(".returns-queue-region")).to_be_focused()

                # Client-side URL ?page= updates (or popstate) while mounted must sync page cleanly
                page.evaluate("""() => {
                    window.history.pushState({}, '', '/returns?tab=RECEIVED&page=2');
                    window.dispatchEvent(new PopStateEvent('popstate'));
                }""")
                expect(page.locator(".returns-pagination-info")).to_contain_text("Showing 21–40 of 45 returns")
                page.get_by_role("button", name="Previous page").click()
                expect(page.locator(".returns-pagination-info")).to_contain_text("Showing 1–20 of 45 returns")
                expect(page.locator(".returns-queue-region")).to_be_focused()

                # Sorting by Amount: high to low keeps ₹0.00 size-exchange row below positive-amount rows
                page.get_by_label("Sort returns").select_option("AMOUNT_DESC")
                first_row_amount = page.locator(".returns-table tbody tr .returns-amount-cell").first.inner_text()
                assert first_row_amount != "₹0.00", f"Expected positive amount first, got {first_row_amount}"
                page.get_by_label("Sort returns").select_option("DEFAULT")

                # Shopify Auto-Refund modal confirmation + Escape check
                page.get_by_role("button", name="Shopify Auto-Refund").first.click()
                expect(page.get_by_role("heading", name="Issue Shopify refund?")).to_be_visible()
                page.keyboard.press("Escape")
                expect(page.get_by_role("heading", name="Issue Shopify refund?")).to_have_count(0)

                # Switch page size to 50 -> shows all 45 on 1 page
                page.get_by_role("button", name="50", exact=True).click()
                expect(page.locator(".returns-pagination-info")).to_contain_text("Showing 1–45 of 45 returns")
                expect(page.get_by_role("navigation", name="Returns pagination")).to_have_count(0)

                # Back to 20 rows, test search resetting page
                page.get_by_role("button", name="20", exact=True).click()
                page.get_by_role("button", name="Page 3").click()
                expect(page.locator(".returns-pagination-info")).to_contain_text("Showing 41–45 of 45 returns")
                page.get_by_placeholder("Search order, waybill, customer…").fill("Buyer 12")
                expect(page.locator(".returns-pagination-info")).to_contain_text("Showing 1–1 of 1 return")
                page.get_by_role("button", name="Clear search").click()
                expect(page.locator(".returns-pagination-info")).to_contain_text("Showing 1–20 of 45 returns")
                checks.append("multi-page pagination, URL page load, page size switcher, search reset, and refund confirm modal")

                page.evaluate("window.scrollTo(0, 0)")
                page.wait_for_timeout(150)
                page.screenshot(path=str(artifacts / "returns_workspace_top.png"))
                page.locator(".returns-pagination-bar").scroll_into_view_if_needed()
                page.wait_for_timeout(150)
                page.screenshot(path=str(artifacts / "returns_workspace_complete.png"))

                # E: Dark mode desktop check + placeholder contrast token parity
                page.evaluate("window.scrollTo(0, 0)")
                page.locator(".theme-toggle-topbar").click()
                expect(page.locator("html")).to_have_attribute("data-theme", "dark")
                page.wait_for_timeout(300)
                dark_placeholder = page.evaluate("""() => {
                    const input = document.querySelector('.returns-search-field input');
                    return getComputedStyle(input, '::placeholder').color;
                }""")
                assert dark_placeholder == "rgb(148, 163, 184)", dark_placeholder
                page.screenshot(path=str(artifacts / "returns_workspace_dark.png"))
                checks.append("dark mode parity verified")

                # F: Mobile 390px layout & 44px tap targets check (including .search-clear-btn)
                page.set_viewport_size({"width": 390, "height": 844})
                page.locator(".theme-toggle-topbar").click()
                expect(page.locator("html")).to_have_attribute("data-theme", "light")
                page.get_by_placeholder("Search order, waybill, customer…").fill("Buyer 1")
                page.wait_for_timeout(300)
                mobile_metrics = page.evaluate("""() => {
                    const overflow = document.documentElement.scrollWidth > window.innerWidth;
                    const targets = Array.from(document.querySelectorAll('.returns-metric-card, .returns-tab-btn, .returns-page-btn, .scan-submit-btn, .search-clear-btn'))
                        .filter(el => el.offsetParent !== null)
                        .map(el => ({
                            name: el.getAttribute('aria-label') || el.textContent.trim().slice(0, 20),
                            w: Math.round(el.getBoundingClientRect().width),
                            h: Math.round(el.getBoundingClientRect().height),
                        }));
                    const clearBtn = document.querySelector('.search-clear-btn');
                    const clearRect = clearBtn ? clearBtn.getBoundingClientRect() : null;
                    const under44 = targets.filter(t => t.h < 44);
                    return {
                        overflow,
                        checkedCount: targets.length,
                        clearRect: clearRect ? { w: Math.round(clearRect.width), h: Math.round(clearRect.height) } : null,
                        under44,
                    };
                }""")
                assert not mobile_metrics["overflow"], mobile_metrics
                assert mobile_metrics["clearRect"] and mobile_metrics["clearRect"]["w"] >= 44 and mobile_metrics["clearRect"]["h"] >= 44, mobile_metrics
                assert mobile_metrics["checkedCount"] > 0 and len(mobile_metrics["under44"]) == 0, mobile_metrics
                page.get_by_role("button", name="Clear search").click()
                page.wait_for_timeout(150)
                page.screenshot(path=str(artifacts / "returns_workspace_mobile.png"))
                checks.append("390px mobile responsive layout and >=44px tap targets verified")

                browser.close()

            print(json.dumps({"result": "PASS", "checks": checks, "artifacts": str(artifacts)}, indent=2))

        finally:
            server.terminate()
            server.wait()


if __name__ == "__main__":
    run()
