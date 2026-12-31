"""Browser verification for Orders NDR queue accuracy, Velocity NDR API actions,
live NDR popup diagnostics, and Dashboard NDR queue integration.

Run: python tests/browser/orders_ndr.py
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
from order_detail import ROOT

BASE = "http://127.0.0.1:5181"


MOCK_ORDERS = [
    {
        "id": 701,
        "shopifyOrderId": "99701",
        "shopifyOrderName": "#26YOU6940",
        "shopifyOrderNumber": 6940,
        "customerName": "Riya Shah",
        "customerPhone": "9876543210",
        "customerEmail": "riya@example.com",
        "customerAddress": "12 Linking Road, Bandra",
        "customerCity": "Mumbai",
        "customerState": "Maharashtra",
        "customerPincode": "400050",
        "customerCountry": "India",
        "totalAmount": 1344.0,
        "currency": "INR",
        "paymentMethod": "COD",
        "paymentGateway": "Velocity COD",
        "financialStatus": "pending",
        "fulfillmentStatus": "fulfilled",
        "status": "FAILED_DELIVERY",
        "hasNdrException": True,
        "ndrReason": "Consignee not available",
        "ndrAttempts": 1,
        "rtoRiskLevel": "LOW",
        "shopifyCreatedAt": "2026-12-13T10:00:00Z",
        "createdAt": "2026-12-13T10:00:00Z",
        "items": [{"id": 1, "title": "Kurta Set", "sku": "K-101", "quantity": 1, "price": 1344}],
        "shipment": {
            "id": 801,
            "orderId": 701,
            "waybillNumber": "VELC9988399973",
            "courier": "Velocity",
            "status": "FAILED",
            "paymentMode": "COD",
            "trackingStatus": "Delivery Attempt Failed (NDR) · Consignee not available",
            "trackingLocation": "Mumbai Sub Hub",
            "trackingUpdatedAt": "2026-12-20T09:00:00Z",
        },
        "returns": [],
    },
    {
        "id": 702,
        "shopifyOrderId": "99702",
        "shopifyOrderName": "#26YOU6970",
        "shopifyOrderNumber": 6970,
        "customerName": "Binoo Kurian",
        "customerPhone": "9447038496",
        "customerEmail": "binoo@example.com",
        "customerAddress": "MG Road",
        "customerCity": "Thiruvananthapuram",
        "customerState": "Kerala",
        "customerPincode": "695003",
        "customerCountry": "India",
        "totalAmount": 539.10,
        "currency": "INR",
        "paymentMethod": "COD",
        "paymentGateway": "Velocity COD",
        "financialStatus": "pending",
        "fulfillmentStatus": "fulfilled",
        "status": "RTO_INITIATED",
        "hasNdrException": False,
        "rtoRiskLevel": "LOW",
        "shopifyCreatedAt": "2026-12-15T09:54:00Z",
        "createdAt": "2026-12-15T09:54:00Z",
        "items": [{"id": 2, "title": "Tunic", "sku": "T-202", "quantity": 1, "price": 539.1}],
        "shipment": {
            "id": 802,
            "orderId": 702,
            "waybillNumber": "VELC1207524659",
            "courier": "Velocity",
            "status": "RTO",
            "paymentMode": "COD",
            "trackingStatus": "Return to Origin Initiated",
            "trackingLocation": "Destination delivery center",
            "trackingUpdatedAt": "2026-12-20T11:00:00Z",
        },
        "returns": [],
    },
    {
        "id": 703,
        "shopifyOrderId": "99703",
        "shopifyOrderName": "#26YOU6985",
        "shopifyOrderNumber": 6985,
        "customerName": "Meera Nair",
        "customerPhone": "9820011223",
        "customerEmail": "meera@example.com",
        "customerAddress": "44 Indiranagar",
        "customerCity": "Bengaluru",
        "customerState": "Karnataka",
        "customerPincode": "560038",
        "customerCountry": "India",
        "totalAmount": 899.0,
        "currency": "INR",
        "paymentMethod": "Pre-paid",
        "paymentGateway": "GoKwik",
        "paymentVerified": True,
        "financialStatus": "paid",
        "fulfillmentStatus": "fulfilled",
        "status": "FAILED_DELIVERY",
        "hasNdrException": True,
        "ndrReason": "Customer requested reschedule",
        "ndrAttempts": 1,
        "rtoRiskLevel": "LOW",
        "shopifyCreatedAt": "2026-12-16T08:00:00Z",
        "createdAt": "2026-12-16T08:00:00Z",
        "items": [{"id": 3, "title": "Dupatta", "sku": "D-303", "quantity": 1, "price": 899}],
        "shipment": {
            "id": 803,
            "orderId": 703,
            "waybillNumber": "30100810077777",
            "courier": "Delhivery",
            "status": "FAILED",
            "paymentMode": "Prepaid",
            "trackingStatus": "Undelivered - Customer requested reschedule",
            "trackingLocation": "BLR Indiranagar",
            "trackingUpdatedAt": "2026-12-20T12:00:00Z",
        },
        "returns": [],
    },
    {
        "id": 704,
        "shopifyOrderId": "99704",
        "shopifyOrderName": "#26YOU6991",
        "shopifyOrderNumber": 6991,
        "customerName": "Kavya Menon",
        "customerPhone": "9811122233",
        "customerEmail": "kavya@example.com",
        "customerAddress": "Sector 18",
        "customerCity": "Noida",
        "customerState": "Uttar Pradesh",
        "customerPincode": "201301",
        "customerCountry": "India",
        "totalAmount": 1200.0,
        "currency": "INR",
        "paymentMethod": "Pre-paid",
        "paymentGateway": "PhonePe",
        "paymentVerified": True,
        "financialStatus": "paid",
        "fulfillmentStatus": "fulfilled",
        "status": "DELIVERED",
        "hasNdrException": False,
        "shopifyCreatedAt": "2026-12-10T08:00:00Z",
        "createdAt": "2026-12-10T08:00:00Z",
        "items": [{"id": 4, "title": "Dress", "sku": "DR-4", "quantity": 1, "price": 1200}],
        "shipment": {
            "id": 804,
            "orderId": 704,
            "waybillNumber": "VELC8888111122",
            "courier": "Velocity",
            "status": "DELIVERED",
            "trackingStatus": "Delivered (prior failed attempt)",
            "trackingLocation": "Noida",
            "trackingUpdatedAt": "2026-12-18T14:00:00Z",
        },
        "returns": [],
    },
]


def run():
    artifacts = Path(os.environ.get("ORDER_UI_ARTIFACT_DIR") or tempfile.mkdtemp(prefix="orders-ndr-"))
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
                "5181",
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
                context = browser.new_context(viewport={"width": 1440, "height": 920})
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
                context.add_init_script("localStorage.setItem('youthnic_theme','light');")

                orders_state = copy.deepcopy(MOCK_ORDERS)
                calls = []

                def handle_api(route):
                    url = route.request.url
                    method = route.request.method
                    body = None
                    try:
                        body = route.request.post_data_json
                    except Exception:
                        pass
                    calls.append((method, url, body))

                    if "/api/orders/tab-counts" in url:
                        route.fulfill(
                            status=200,
                            content_type="application/json",
                            body=json.dumps({"counts": {"all": len(orders_state), "transit": 2, "return": 1, "delivered": 1}}),
                        )
                    elif "/api/orders/sync-ndr" in url and method == "POST":
                        # Simulate live sync reconciling one Delhivery order to Delivered
                        for o in orders_state:
                            if o["id"] == 703:
                                o["status"] = "DELIVERED"
                                o["hasNdrException"] = False
                                o["shipment"]["status"] = "DELIVERED"
                                o["shipment"]["trackingStatus"] = "Delivered"
                        route.fulfill(
                            status=200,
                            content_type="application/json",
                            body=json.dumps({
                                "success": True,
                                "checked": 2,
                                "updated": 1,
                                "activeNdrs": 1,
                                "velocityOpenNdrs": 1,
                                "delhiveryChecked": 1,
                                "byCourier": {"velocity": 1, "delhivery": 0},
                            }),
                        )
                    elif "/ndr-details" in url and method == "GET":
                        oid = int(url.split("/api/orders/")[1].split("/")[0])
                        target = next((o for o in orders_state if o["id"] == oid), orders_state[0])
                        is_vel = target["shipment"]["courier"] == "Velocity"
                        is_active = target["status"] == "FAILED_DELIVERY"
                        route.fulfill(
                            status=200,
                            content_type="application/json",
                            body=json.dumps({
                                "success": True,
                                "details": {
                                    "orderId": target["id"],
                                    "shopifyOrderName": target["shopifyOrderName"],
                                    "orderStatus": target["status"],
                                    "isActiveNdr": is_active,
                                    "courier": "Velocity" if is_vel else "Delhivery",
                                    "subCarrier": "Ekart Standard" if is_vel else None,
                                    "waybillNumber": target["shipment"]["waybillNumber"],
                                    "shipmentStatus": target["shipment"]["status"],
                                    "trackingStatus": target["shipment"]["trackingStatus"],
                                    "trackingLocation": target["shipment"]["trackingLocation"],
                                    "trackingUpdatedAt": target["shipment"]["trackingUpdatedAt"],
                                    "ndrReason": target.get("ndrReason") or "Consignee not available",
                                    "attemptsCount": target.get("ndrAttempts") or 1,
                                    "maxReattempts": 2 if is_vel else 3,
                                    "supportedActions": ["RE-ATTEMPT", "EDIT_DETAILS", "RTO"] if (is_vel and is_active) else (["RE-ATTEMPT", "DEFER_DLV", "EDIT_DETAILS", "RTO"] if is_active else []),
                                    "customer": {
                                        "name": target["customerName"],
                                        "phone": target["customerPhone"],
                                        "address": target["customerAddress"],
                                        "city": target["customerCity"],
                                        "state": target["customerState"],
                                        "pincode": target["customerPincode"],
                                    },
                                    "payment": {
                                        "method": target["paymentMethod"],
                                        "amount": target["totalAmount"],
                                        "currency": "INR",
                                        "gateway": target["paymentGateway"],
                                    },
                                    "recentScans": [
                                        {
                                            "status": "NDR Raised · Consignee not available",
                                            "location": target["shipment"]["trackingLocation"],
                                            "remark": "Phone switched off",
                                            "scannedAt": "2026-12-20T09:00:00Z",
                                        }
                                    ],
                                    "ndrNotificationsCount": 1,
                                    "lastNdrNotifiedAt": "2026-12-20T09:05:00Z",
                                    "previousActions": [],
                                },
                            }),
                        )
                    elif "/ndr-action" in url and method == "POST":
                        oid = int(url.split("/api/orders/")[1].split("/")[0])
                        target = next((o for o in orders_state if o["id"] == oid), None)
                        action = body.get("action")
                        if target and action == "EDIT_DETAILS":
                            if body.get("phone"):
                                target["customerPhone"] = body["phone"]
                            if body.get("address"):
                                target["customerAddress"] = body["address"]
                            target["shipment"]["trackingStatus"] = "Re-attempt Requested · Details Updated (NDR)"
                        elif target and action == "RTO":
                            target["status"] = "RTO_INITIATED"
                            target["hasNdrException"] = False
                            target["shipment"]["status"] = "RTO"
                            target["shipment"]["trackingStatus"] = "Return to Origin Initiated"
                        route.fulfill(
                            status=200,
                            content_type="application/json",
                            body=json.dumps({
                                "success": True,
                                "courier": target["shipment"]["courier"] if target else "Velocity",
                                "message": f"{action} submitted via {target['shipment']['courier'] if target else 'Velocity'} API.",
                            }),
                        )
                    elif "/api/dashboard/stats" in url and method == "GET":
                        active_ndrs = [o for o in orders_state if o["status"] == "FAILED_DELIVERY"]
                        route.fulfill(
                            status=200,
                            content_type="application/json",
                            body=json.dumps({
                                "success": True,
                                "timestamp": "2026-12-21T07:30:00Z",
                                "period": "all",
                                "carriers": {
                                    "priority": "VELOCITY_FIRST",
                                    "activePriority": "VELOCITY_FIRST",
                                    "autoFailover": True,
                                    "delhivery": {"name": "Delhivery Express", "total": 1, "totalShipments": 1, "inTransit": 0, "delivered": 0, "ndr": 0, "configured": True, "status": "CONNECTED"},
                                    "velocity": {"name": "Velocity Shipping", "total": 3, "totalShipments": 3, "inTransit": 0, "delivered": 1, "ndr": len(active_ndrs), "configured": True, "status": "CONNECTED"},
                                },
                                "kpis": {
                                    "totalRevenue": 3982.10, "totalOrders": len(orders_state), "averageOrderValue": 995.5,
                                    "prepaidCount": 2, "prepaidRevenue": 2099.0, "prepaidRatio": 52.7,
                                    "codCount": 2, "codRevenue": 1883.1, "codRatio": 47.3,
                                    "readyToDispatch": 0, "prepaidPendingDispatchCount": 0,
                                    "delayedDispatchCount": 0, "activeShipments": 2, "deliveredCount": 1,
                                    "ndrExceptions": len(active_ndrs), "totalReturnsCount": 0, "returnRate": 0,
                                    "totalEstimatedLogisticsCost": 425.76,
                                },
                                "reconciliation": {
                                    "delhiveryCod": {"orderCount": 2, "totalAmount": 1883.1, "collectedAmount": 0, "remittedAmount": 0, "pendingRemittance": 0, "inTransitAmount": 1883.1, "settlementChannel": "Delhivery COD", "payoutSchedule": "Weekly", "estimatedCodFee": 0},
                                    "gokwikPrepaid": {"orderCount": 1, "totalAmount": 899, "verifiedCount": 1, "unverifiedCount": 0, "estimatedFees": 18, "estimatedPayout": 881, "settlementChannel": "GoKwik", "payoutSchedule": "T+1"},
                                    "phonepePrepaid": {"orderCount": 1, "totalAmount": 1200, "verifiedCount": 1, "unverifiedCount": 0, "estimatedFees": 24, "estimatedPayout": 1176, "settlementChannel": "PhonePe", "payoutSchedule": "T+1"},
                                    "manualPrepaid": {"orderCount": 0, "totalAmount": 0, "settlementChannel": "Direct", "payoutSchedule": "Offline"},
                                },
                                "funnel": {
                                    "intake": {"total": 0, "unverified": 0},
                                    "warehouse": {"dispatchPending": 0, "dispatched": 2},
                                    "logistics": {"shipped": 0, "inTransit": 0, "outForDelivery": 0},
                                    "finalMile": {"delivered": 1, "failedDelivery": len(active_ndrs), "rtoInitiated": 1, "rtoDelivered": 0},
                                    "returns": {"requested": 0, "dispatched": 0, "received": 0, "refunded": 0},
                                },
                                "topStates": [],
                                "actionItems": [],
                                "recentOrders": orders_state[:4],
                            }),
                        )
                    elif "/api/orders/page" in url and method == "GET":
                        # The Orders page asks the server to filter; NDR is the only filter used here.
                        active = [o for o in orders_state if o["status"] == "FAILED_DELIVERY"]
                        shown = active if "channel=NDR" in url else orders_state
                        velocity = sum(o["shipment"]["courier"] == "Velocity" for o in active)
                        metrics = dict.fromkeys(
                            "totalAmt codCount codAmt gokwikCount gokwikAmt phonepeCount phonepeAmt needsDispatchCount "
                            "delayedDispatchCount pendingAwbCount exchangeCount totalShippingCost avgShippingCost".split(), 0
                        )
                        metrics.update(totalCount=len(orders_state), ndrCount=len(active), ndrVelocityCount=velocity, ndrDelhiveryCount=len(active) - velocity)
                        route.fulfill(
                            status=200,
                            content_type="application/json",
                            body=json.dumps({"orders": shown, "total": len(shown), "page": 1, "metrics": metrics,
                                             "states": sorted({o["customerState"] for o in orders_state})}),
                        )
                    elif "/api/orders" in url and method == "GET":
                        filtered = [o for o in orders_state if o["status"] == "FAILED_DELIVERY"] if "filter=NDR" in url else orders_state
                        route.fulfill(
                            status=200,
                            content_type="application/json",
                            body=json.dumps({"orders": filtered}),
                        )
                    elif "/api/auth/me" in url:
                        route.fulfill(status=200, content_type="application/json", body=json.dumps({"id": 1, "email": "ops@youthnic.com", "role": "admin"}))
                    else:
                        route.fulfill(status=200, content_type="application/json", body="[]")

                context.route("**/api/**", handle_api)
                page = context.new_page()

                # 1. Open /orders?filter=NDR -> MUST exclude #26YOU6970 (RTO_INITIATED) and #26YOU6991 (DELIVERED), showing ONLY 2 active NDRs!
                page.goto(f"{BASE}/orders?filter=NDR")
                expect(page.locator(".filter-count strong")).to_have_text("2")
                expect(page.get_by_text("#26YOU6940")).to_be_visible()
                expect(page.get_by_text("#26YOU6985")).to_be_visible()
                expect(page.get_by_text("#26YOU6970")).to_have_count(0)
                expect(page.get_by_text("#26YOU6991")).to_have_count(0)
                expect(page.get_by_text("1 Velocity · 1 Delhivery").first).to_be_visible()
                checks.append("NDR queue excludes RTO_INITIATED and DELIVERED orders (accurate Velocity + Delhivery count)")

                # 2. Actionable row button 'Resolve NDR' replaces generic 'NDR' button
                resolve_buttons = page.get_by_role("button", name="Resolve NDR", exact=True)
                expect(resolve_buttons).to_have_count(2)

                # Switch off NDR filter briefly to verify #26YOU6970 (RTO_INITIATED) no longer shows Resolve NDR button
                page.get_by_role("button", name="Clear NDR filter").click()
                expect(page.get_by_text("#26YOU6970")).to_be_visible()
                rto_row = page.locator("tr", has_text="#26YOU6970")
                expect(rto_row.get_by_role("button", name="Resolve NDR")).to_have_count(0)
                expect(rto_row.get_by_text("RTO initiated", exact=True)).to_be_visible()
                checks.append("RTO_INITIATED rows show RTO initiated state with zero false NDR buttons")

                # Re-open NDR filter via KPI stat card
                page.get_by_role("button", name=re.compile("NDR exceptions")).click()
                expect(page.locator(".filter-count strong")).to_have_text("2")

                # 3. Open Velocity order (#26YOU6940) NDR popup & inspect rich details + Velocity-only actions
                page.locator("tr", has_text="#26YOU6940").get_by_role("button", name="Resolve NDR", exact=True).click()
                dialog = page.get_by_role("dialog", name="Resolve NDR")
                expect(dialog).to_be_visible()
                expect(dialog).to_contain_text("Velocity (Ekart Standard)")
                expect(dialog).to_contain_text("VELC9988399973")
                expect(dialog).to_contain_text("Attempt 1 / 2")
                expect(dialog).to_contain_text("Consignee not available")
                expect(dialog).to_contain_text("Phone switched off")
                expect(dialog).to_contain_text("WhatsApp buyer")
                # Velocity popup must NOT show Delhivery-only Defer delivery date card!
                expect(dialog.get_by_text("Defer delivery date")).to_have_count(0)

                page.screenshot(path=str(artifacts / "orders_velocity_ndr_modal.png"))

                # Update phone / street via Velocity Re-attempt API
                dialog.locator('input[value="EDIT_DETAILS"]').check()
                dialog.get_by_placeholder("10-digit customer phone").fill("9988776655")
                dialog.get_by_placeholder("House/flat, building, street line").fill("45 Hill Road, Bandra West")
                dialog.get_by_placeholder("Near metro, temple, society gate…").fill("Opposite Church")
                dialog.get_by_role("button", name="Update & Re-Attempt").click()
                expect(dialog).to_have_count(0)

                ndr_calls = [c for c in calls if "/orders/701/ndr-action" in c[1]]
                assert len(ndr_calls) == 1
                assert ndr_calls[0][2]["action"] == "EDIT_DETAILS"
                assert ndr_calls[0][2]["phone"] == "9988776655"
                assert ndr_calls[0][2]["address"] == "45 Hill Road, Bandra West"
                assert ndr_calls[0][2]["landmark"] == "Opposite Church"
                checks.append("Velocity NDR modal shows Ekart sub-carrier, attempt counter, scan timeline, and submits EDIT_DETAILS via Velocity API")

                # 4. Delhivery order (#26YOU6985) still shows Defer delivery date option
                page.locator("tr", has_text="#26YOU6985").get_by_role("button", name="Resolve NDR", exact=True).click()
                dialog = page.get_by_role("dialog", name="Resolve NDR")
                expect(dialog.get_by_text("Defer delivery date")).to_be_visible()
                page.keyboard.press("Escape")
                expect(dialog).to_have_count(0)
                checks.append("Delhivery NDR modal retains Defer delivery date and closes cleanly on Escape")

                # 5. Click 'Sync live NDRs' -> resolves Delhivery order to DELIVERED cleanly, leaving 1 Velocity NDR
                page.get_by_role("button", name="Sync live NDRs").click()
                expect(page.locator(".filter-count strong")).to_have_text("1")
                expect(page.get_by_text("#26YOU6940")).to_be_visible()
                expect(page.get_by_text("#26YOU6985")).to_have_count(0)
                checks.append("Sync live NDRs reconciles resolved shipment out of NDR queue")

                # 6. Dark mode & mobile 390px modal check
                page.locator(".theme-toggle-topbar").click()
                expect(page.locator("html")).to_have_attribute("data-theme", "dark")
                page.wait_for_timeout(250)
                page.locator("tr", has_text="#26YOU6940").get_by_role("button", name="Resolve NDR", exact=True).click()
                dialog = page.get_by_role("dialog", name="Resolve NDR")
                expect(dialog).to_be_visible()
                expect(dialog.get_by_text("Select Velocity NDR action")).to_be_visible()
                page.wait_for_timeout(300)
                page.screenshot(path=str(artifacts / "orders_velocity_ndr_dark.png"))
                page.keyboard.press("Escape")
                expect(dialog).to_have_count(0)

                # 7. Dashboard NDR queue modal -> Resolve NDR shortcut opens shared modal
                page.goto(f"{BASE}/")
                page.get_by_role("button", name=re.compile(r"5\. NDR & Returns")).click()
                dash_queue = page.get_by_role("dialog", name="NDR & delivery exceptions")
                expect(dash_queue).to_be_visible()
                expect(dash_queue.get_by_text("#26YOU6940")).to_be_visible()
                expect(dash_queue.get_by_text("#26YOU6970")).to_have_count(0)
                dash_queue.get_by_role("button", name="Resolve NDR", exact=True).click()
                ndr_from_dash = page.get_by_role("dialog", name="Resolve NDR")
                expect(ndr_from_dash).to_be_visible()
                expect(ndr_from_dash).to_contain_text("Velocity (Ekart Standard)")
                page.keyboard.press("Escape")
                expect(ndr_from_dash).to_have_count(0)
                page.goto(f"{BASE}/orders?filter=NDR")
                expect(page.locator(".filter-count strong")).to_have_text("1")
                checks.append("Dashboard NDR queue modal opens shared Resolve NDR modal cleanly")

                page.set_viewport_size({"width": 390, "height": 844})
                page.wait_for_timeout(250)
                overflow = page.evaluate("document.documentElement.scrollWidth > window.innerWidth")
                assert not overflow, "Mobile overflow detected on Orders page"
                checks.append("dark mode and 390px mobile checks passed")

                browser.close()

            print(json.dumps({"result": "PASS", "checks": checks, "artifacts": str(artifacts)}, indent=2))
        finally:
            server.terminate()
            server.wait()


if __name__ == "__main__":
    run()
